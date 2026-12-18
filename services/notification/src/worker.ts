import { PrismaClient } from '../node_modules/.prisma/notify-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  logStructured,
  recordTrace,
  signWebhookPayload
} from '@pariksha/shared';

const WORKER_NAME = `notification-worker-${process.pid}`;
const SIMULATOR_URL = process.env.SIMULATOR_URL ?? 'http://localhost:3006';
const SELF_URL = process.env.SELF_URL ?? 'http://notification:3004';
const WEBHOOK_SECRET = process.env.WEBHOOK_HMAC_SECRET ?? 'parikshahub-local-dept-hmac-secret-change-in-prod';
const WEBHOOK_KEY_ID = process.env.WEBHOOK_KEY_ID ?? 'key-2026-v1';

const prisma = new PrismaClient();
const redis = createRedisConnection(WORKER_NAME);
const notifyDlq = createQueue(QUEUES.NOTIFICATION_DLQ, redis);

// Rate-limited worker: enforces 100 messages/second back-pressure on vendors
const notificationWorker = createWorkerWithDlq<{
  notificationId?: string;
  deliveryId?: string;
  correlationId: string;
}>({
  queueName: QUEUES.NOTIFICATION,
  dlqQueueName: QUEUES.NOTIFICATION_DLQ,
  connection: redis,
  dlqQueue: notifyDlq,
  concurrency: 10,
  limiter: { max: 100, duration: 1000 },
  processor: async (job) => {
    if (job.name === 'send-candidate-notification' && job.data.notificationId) {
      const notif = await prisma.candidateNotification.findUnique({
        where: { id: job.data.notificationId }
      });
      if (!notif || notif.status === 'DELIVERED') return;

      const contact = await prisma.candidateContact.findUnique({
        where: { candidateId: notif.candidateId }
      });
      const phone = contact?.phone ?? '9999999999';

      if (notif.channel === 'SMS') {
        const res = await fetch(`${SIMULATOR_URL}/sim/sms/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-correlation-id': job.data.correlationId },
          body: JSON.stringify({ to: phone, message: notif.message, notificationId: notif.id })
        });
        if (!res.ok) {
          throw new Error(`SMS vendor HTTP ${res.status}`);
        }
        const data = (await res.json()) as { vendorMsgId: string };
        // Mark SENT_UNCONFIRMED because SMS vendor drops ~2% silently without telling us
        await prisma.candidateNotification.update({
          where: { id: notif.id },
          data: { status: 'SENT_UNCONFIRMED', vendorMsgId: data.vendorMsgId }
        });
      } else if (notif.channel === 'WHATSAPP') {
        const res = await fetch(`${SIMULATOR_URL}/sim/whatsapp/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-correlation-id': job.data.correlationId },
          body: JSON.stringify({
            to: phone,
            message: notif.message,
            notificationId: notif.id,
            receiptCallbackUrl: `${SELF_URL}/api/notify/whatsapp/receipt`
          })
        });
        if (!res.ok) {
          throw new Error(`WhatsApp vendor HTTP ${res.status}`);
        }
        const data = (await res.json()) as { vendorMsgId: string; deliveredImmediately?: boolean };
        await prisma.candidateNotification.update({
          where: { id: notif.id },
          data: {
            status: data.deliveredImmediately ? 'DELIVERED' : 'SENT_UNCONFIRMED',
            vendorMsgId: data.vendorMsgId
          }
        });
      }
    } else if (job.name === 'send-department-webhook' && job.data.deliveryId) {
      const delivery = await prisma.departmentDelivery.findUnique({
        where: { id: job.data.deliveryId }
      });
      if (!delivery || delivery.status === 'DELIVERED') return;

      const rawBody = JSON.stringify(delivery.payloadJson);
      const timestamp = new Date().toISOString();
      const headers = signWebhookPayload({
        secret: WEBHOOK_SECRET,
        keyId: WEBHOOK_KEY_ID,
        timestamp,
        eventId: delivery.eventId,
        rawBody
      });

      const res = await fetch(delivery.endpointUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': job.data.correlationId,
          ...headers
        },
        body: rawBody
      });

      if (!res.ok) {
        const errText = await res.text();
        await prisma.departmentDelivery.update({
          where: { id: delivery.id },
          data: {
            status: 'RETRYING',
            attempts: { increment: 1 },
            lastError: `HTTP ${res.status}: ${errText}`
          }
        });
        throw new Error(`Department ${delivery.departmentId} returned ${res.status}`);
      }

      await prisma.$transaction(async (tx) => {
        await tx.departmentDelivery.update({
          where: { id: delivery.id },
          data: { status: 'DELIVERED', attempts: { increment: 1 }, lastError: null }
        });
        await tx.outboxEvent.create({
          data: {
            eventType: EVENT_TYPES.DEPARTMENT_NOTIFIED,
            schemaVersion: 1,
            aggregateType: 'DepartmentDelivery',
            aggregateId: delivery.id,
            correlationId: job.data.correlationId,
            payload: {
              departmentId: delivery.departmentId,
              revision: delivery.revision,
              eventId: delivery.eventId
            }
          }
        });
      });

      await recordTrace(redis, {
        correlationId: job.data.correlationId,
        service: WORKER_NAME,
        stage: 'department-notified',
        message: `Delivered signed webhook to ${delivery.departmentId} (rev ${delivery.revision})`,
        timestamp: new Date().toISOString()
      });
    }
  }
});

async function start() {
  logStructured({
    level: 'info',
    service: WORKER_NAME,
    correlationId: 'startup',
    stage: 'boot',
    message: `${WORKER_NAME} ready (rate limit 100/s)`
  });

  const shutdown = async () => {
    await notificationWorker.close();
    await prisma.$disconnect();
    redis.disconnect();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
