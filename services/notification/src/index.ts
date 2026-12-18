import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { PrismaClient } from '../node_modules/.prisma/notify-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  SERVICE_EVENT_QUEUES,
  correlationMiddleware,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  defaultJobOptions,
  getTraceByCorrelationId,
  logStructured,
  requireAuth,
  startOutboxPoller,
  upcastResultPublished,
  type EventEnvelope,
  type ResultPublishedV1Payload,
  type ResultPublishedV2Payload
} from '@pariksha/shared';

const SERVICE_NAME = 'notification';
const PORT = Number(process.env.PORT ?? 3004);
const SIMULATOR_URL = process.env.SIMULATOR_URL ?? 'http://localhost:3006';

const prisma = new PrismaClient();
const redis = createRedisConnection(SERVICE_NAME);
const redisSub = createRedisConnection(`${SERVICE_NAME}-sub`);

const targetEventQueues = SERVICE_EVENT_QUEUES.filter((q) => q !== QUEUES.EVENTS_NOTIFICATION).map((q) =>
  createQueue(q, redis)
);
const eventDlq = createQueue(QUEUES.EVENTS_DLQ, redis);
const notificationQueue = createQueue(QUEUES.NOTIFICATION, redis);

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(correlationMiddleware(SERVICE_NAME, redis));

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', service: SERVICE_NAME });
  } catch (err) {
    res.status(500).json({ status: 'error', error: String(err) });
  }
});

// Reconciliation: detect silent SMS drops and fall back to WhatsApp (Scenario 13 & Invariant 9)
export async function reconcileAndFallbackNotifications(notificationKey?: string) {
  const unconfirmed = await prisma.candidateNotification.findMany({
    where: {
      channel: 'SMS',
      status: { in: ['SENT_UNCONFIRMED', 'FAILED'] },
      ...(notificationKey ? { notificationKey } : {})
    }
  });

  if (unconfirmed.length === 0) {
    return { checked: 0, confirmed: 0, fallbackQueued: 0 };
  }

  let confirmedIds: Set<string> = new Set();
  try {
    const r = await fetch(`${SIMULATOR_URL}/sim/sms/receipts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        vendorMsgIds: unconfirmed.map((u) => u.vendorMsgId).filter(Boolean)
      })
    });
    if (r.ok) {
      const data = (await r.json()) as { deliveredIds: string[] };
      confirmedIds = new Set(data.deliveredIds);
    }
  } catch {
    // treat as unconfirmed so fallback runs
  }

  let confirmed = 0;
  let fallbackQueued = 0;

  for (const item of unconfirmed) {
    if (item.vendorMsgId && confirmedIds.has(item.vendorMsgId)) {
      await prisma.candidateNotification.update({
        where: { id: item.id },
        data: { status: 'DELIVERED' }
      });
      confirmed++;
      continue;
    }

    // Silent drop detected -> route to WhatsApp fallback (exactly once on WHATSAPP channel)
    const existingWa = await prisma.candidateNotification.findUnique({
      where: {
        candidateId_notificationKey_channel: {
          candidateId: item.candidateId,
          notificationKey: item.notificationKey,
          channel: 'WHATSAPP'
        }
      }
    });
    if (!existingWa) {
      try {
        const waRow = await prisma.candidateNotification.create({
          data: {
            candidateId: item.candidateId,
            notificationKey: item.notificationKey,
            channel: 'WHATSAPP',
            message: item.message,
            status: 'QUEUED',
            correlationId: item.correlationId
          }
        });
        await notificationQueue.add(
          'send-candidate-notification',
          { notificationId: waRow.id, correlationId: item.correlationId },
          defaultJobOptions(2, `notif-wa-${waRow.id}`)
        );
        fallbackQueued++;
      } catch {
        // Unique constraint prevents duplicate on same channel
      }
    }
  }

  return { checked: unconfirmed.length, confirmed, fallbackQueued };
}

app.post('/api/notify/reconcile', async (req, res) => {
  const { notificationKey } = (req.body ?? {}) as { notificationKey?: string };
  const result = await reconcileAndFallbackNotifications(notificationKey);
  res.json(result);
});

// WhatsApp late delivery receipt callback
app.post('/api/notify/whatsapp/receipt', async (req, res) => {
  const { vendorMsgId, status } = req.body as { vendorMsgId: string; status: 'DELIVERED' | 'FAILED' };
  await prisma.candidateNotification.updateMany({
    where: { vendorMsgId, channel: 'WHATSAPP' },
    data: { status }
  });
  res.json({ ok: true });
});

// Retry pending department webhook deliveries (Scenario 14)
app.post('/api/notify/departments/retry-pending', requireAuth(['ADMIN', 'DEPARTMENT']), async (_req, res) => {
  const pending = await prisma.departmentDelivery.findMany({
    where: { status: { in: ['QUEUED', 'RETRYING', 'FAILED'] } }
  });
  for (const d of pending) {
    await notificationQueue.add(
      'send-department-webhook',
      { deliveryId: d.id, correlationId: d.correlationId },
      defaultJobOptions(2, `dept-retry-${d.id}-${Date.now()}`)
    );
  }
  res.json({ requeued: pending.length });
});

app.get('/api/notify/stats', async (_req, res) => {
  const [smsDelivered, smsUnconfirmed, waDelivered, waQueued, deptDelivered, deptPending] = await Promise.all([
    prisma.candidateNotification.count({ where: { channel: 'SMS', status: 'DELIVERED' } }),
    prisma.candidateNotification.count({ where: { channel: 'SMS', status: 'SENT_UNCONFIRMED' } }),
    prisma.candidateNotification.count({ where: { channel: 'WHATSAPP', status: 'DELIVERED' } }),
    prisma.candidateNotification.count({ where: { channel: 'WHATSAPP', status: { in: ['QUEUED', 'SENT_UNCONFIRMED'] } } }),
    prisma.departmentDelivery.count({ where: { status: 'DELIVERED' } }),
    prisma.departmentDelivery.count({ where: { status: { not: 'DELIVERED' } } })
  ]);
  const notifications = await prisma.candidateNotification.findMany({ take: 50, orderBy: { createdAt: 'desc' } });
  const departmentDeliveries = await prisma.departmentDelivery.findMany({ take: 50, orderBy: { createdAt: 'desc' } });
  res.json({
    summary: { smsDelivered, smsUnconfirmed, waDelivered, waQueued, deptDelivered, deptPending },
    notifications,
    departmentDeliveries
  });
});

app.get('/api/notify/trace/:correlationId', async (req, res) => {
  const entries = await getTraceByCorrelationId(redis, req.params.correlationId);
  res.json({ correlationId: req.params.correlationId, entries });
});

async function queueCandidateNotification(params: {
  candidateId: string;
  notificationKey: string;
  message: string;
  correlationId: string;
  priority?: number;
}) {
  try {
    const row = await prisma.candidateNotification.create({
      data: {
        candidateId: params.candidateId,
        notificationKey: params.notificationKey,
        channel: 'SMS',
        message: params.message,
        status: 'QUEUED',
        correlationId: params.correlationId
      }
    });
    await notificationQueue.add(
      'send-candidate-notification',
      { notificationId: row.id, correlationId: params.correlationId },
      defaultJobOptions(params.priority ?? 5, `notif-sms-${row.id}`)
    );
  } catch {
    // Unique constraint on (candidateId, notificationKey, channel) ensures no duplicate on same channel
  }
}

// Event Consumer
const eventsWorker = createWorkerWithDlq<EventEnvelope>({
  queueName: QUEUES.EVENTS_NOTIFICATION,
  dlqQueueName: QUEUES.EVENTS_DLQ,
  connection: redis,
  dlqQueue: eventDlq,
  processor: async (job) => {
    const evt = job.data;
    const seen = await prisma.processedEvent.findUnique({ where: { eventId: evt.eventId } });
    if (seen) return;

    if (evt.eventType === EVENT_TYPES.CANDIDATE_APPLIED) {
      const p = evt.payload as { candidateId: string; applicationNo: string; name: string; phone: string; email: string };
      await prisma.$transaction(async (tx) => {
        await tx.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
        await tx.candidateContact.upsert({
          where: { candidateId: p.candidateId },
          update: { name: p.name, phone: p.phone, email: p.email },
          create: { candidateId: p.candidateId, applicationNo: p.applicationNo, name: p.name, phone: p.phone, email: p.email }
        });
      });
    } else if (evt.eventType === EVENT_TYPES.CANDIDATE_REALLOCATED) {
      const p = evt.payload as { candidateId: string; newCentreId: string; newShiftId: string; reason: string };
      await prisma.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
      await queueCandidateNotification({
        candidateId: p.candidateId,
        notificationKey: `REALLOC-${evt.eventId}`,
        message: `Urgent: Your exam centre has changed (${p.reason}). Download your reissued admit card.`,
        correlationId: evt.correlationId,
        priority: 1
      });
    } else if (evt.eventType === EVENT_TYPES.RESULT_PUBLISHED) {
      // Support both v1 and v2 shapes (Scenario 17)
      const upcasted = upcastResultPublished(evt as EventEnvelope<ResultPublishedV1Payload | ResultPublishedV2Payload>);
      const p = upcasted.payload;
      await prisma.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });

      // Queue candidate notifications
      for (const r of p.results) {
        await queueCandidateNotification({
          candidateId: r.candidateId,
          notificationKey: `RESULT-REV-${p.revision}`,
          message: `ParikshaHub Result (Rev ${p.revision}): App ${r.applicationNo}, Score ${r.normalisedMarks}, Rank ${r.rank}${r.selectedPost ? `, Selected: ${r.selectedPost}` : ''}.`,
          correlationId: evt.correlationId,
          priority: 5
        });
      }

      // Queue signed department webhooks per affected department
      const byDept = new Map<string, typeof p.results>();
      for (const r of p.results) {
        if (!r.departmentId) continue;
        const list = byDept.get(r.departmentId) ?? [];
        list.push(r);
        byDept.set(r.departmentId, list);
      }

      for (const [deptId, selections] of byDept.entries()) {
        const delivery = await prisma.departmentDelivery.upsert({
          where: { departmentId_eventId: { departmentId: deptId, eventId: evt.eventId } },
          update: {},
          create: {
            departmentId: deptId,
            eventId: evt.eventId,
            revision: p.revision,
            endpointUrl: `${SIMULATOR_URL}/sim/departments/${deptId}/webhook`,
            payloadJson: {
              eventType: 'DepartmentSelectionUpdated',
              eventId: evt.eventId,
              departmentId: deptId,
              revision: p.revision,
              reason: p.reason,
              selections
            },
            status: 'QUEUED',
            correlationId: evt.correlationId
          }
        });

        await notificationQueue.add(
          'send-department-webhook',
          { deliveryId: delivery.id, correlationId: evt.correlationId },
          defaultJobOptions(3, `dept-${delivery.id}`)
        );
      }
    }
  }
});

async function start() {
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  await redisSub.subscribe('pariksha:ws:broadcast');
  redisSub.on('message', (_channel, msg) => {
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(msg);
      }
    }
  });

  const poller = startOutboxPoller({
    serviceName: SERVICE_NAME,
    redis,
    targetQueues: targetEventQueues,
    delegate: {
      findPending: (limit) =>
        prisma.outboxEvent.findMany({
          where: { publishedAt: null },
          orderBy: { occurredAt: 'asc' },
          take: limit
        }),
      markPublished: async (id) => {
        await prisma.outboxEvent.update({ where: { id }, data: { publishedAt: new Date() } });
      }
    }
  });

  server.listen(PORT, () => {
    logStructured({
      level: 'info',
      service: SERVICE_NAME,
      correlationId: 'startup',
      stage: 'boot',
      message: `${SERVICE_NAME} + WebSocket listening on port ${PORT}`
    });
  });

  const shutdown = async () => {
    poller.stop();
    await eventsWorker.close();
    wss.close();
    server.close();
    await prisma.$disconnect();
    redisSub.disconnect();
    redis.disconnect();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
