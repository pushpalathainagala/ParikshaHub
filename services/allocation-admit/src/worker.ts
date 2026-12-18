import crypto from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { PrismaClient } from '../node_modules/.prisma/allocation-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  ObjectStorageClient,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  logStructured,
  recordTrace
} from '@pariksha/shared';
import { executeDeterministicAllocation } from './allocator.js';

const WORKER_NAME = `allocation-admit-worker-${process.pid}`;
const prisma = new PrismaClient();
const redis = createRedisConnection(WORKER_NAME);
const storage = new ObjectStorageClient();

const allocationDlq = createQueue(QUEUES.ALLOCATION_DLQ, redis);
const admitCardDlq = createQueue(QUEUES.ADMIT_CARD_DLQ, redis);

async function renderAdmitCardPdf(params: {
  applicationNo: string;
  candidateName: string;
  dob: string;
  centreCode: string;
  centreName: string;
  shiftName: string;
  seatNumber: number;
  isGroundFloor: boolean;
  hasScribe: boolean;
  photoVersion: number;
  version: number;
  qrToken: string;
}): Promise<Buffer> {
  const qrDataUrl = await QRCode.toDataURL(
    JSON.stringify({ token: params.qrToken, appNo: params.applicationNo, v: params.version })
  );
  const qrBase64 = qrDataUrl.split(',')[1] ?? '';
  const qrBuf = Buffer.from(qrBase64, 'base64');

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (d) => chunks.push(d));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(18).text('SAPTAGIRI STATE RECRUITMENT BOARD', { align: 'center' });
    doc.fontSize(13).text('PARIKSHAHUB - OFFICIAL ADMIT CARD', { align: 'center' });
    doc.moveDown(1);

    doc.fontSize(11);
    doc.text(`Application No: ${params.applicationNo}`);
    doc.text(`Candidate Name: ${params.candidateName}`);
    doc.text(`Date of Birth: ${params.dob}`);
    doc.text(`Centre: ${params.centreCode} - ${params.centreName}`);
    doc.text(`Shift: ${params.shiftName}`);
    doc.text(`Seat Number: ${params.seatNumber}`);
    doc.text(`Accessibility: Ground Floor=${params.isGroundFloor ? 'YES' : 'NO'}, Scribe=${params.hasScribe ? 'YES' : 'NO'}`);
    doc.text(`Card Version: v${params.version} | Photo Version: v${params.photoVersion}`);
    doc.text(`Verification QR Token: ${params.qrToken}`);
    doc.moveDown(1);
    doc.image(qrBuf, { width: 130, height: 130 });
    doc.end();
  });
}

const allocationWorker = createWorkerWithDlq<{ correlationId: string }>({
  queueName: QUEUES.ALLOCATION,
  dlqQueueName: QUEUES.ALLOCATION_DLQ,
  connection: redis,
  dlqQueue: allocationDlq,
  concurrency: 1,
  processor: async (job) => {
    await executeDeterministicAllocation(prisma, redis, WORKER_NAME, job.data.correlationId);
  }
});

const admitCardWorker = createWorkerWithDlq<{
  candidateId: string;
  runId?: string;
  correlationId: string;
  reason?: string;
  priorityTag?: string;
}>({
  queueName: QUEUES.ADMIT_CARD,
  dlqQueueName: QUEUES.ADMIT_CARD_DLQ,
  connection: redis,
  dlqQueue: admitCardDlq,
  concurrency: 6,
  processor: async (job) => {
    const { candidateId, runId, correlationId, priorityTag = 'BULK' } = job.data;

    const [candidate, allocation] = await Promise.all([
      prisma.candidateReplica.findUnique({ where: { candidateId } }),
      prisma.seatAllocation.findUnique({
        where: { candidateId },
        include: { centre: true, shift: true }
      })
    ]);

    if (!candidate || !allocation) {
      return;
    }

    // Check if an identical VALID card already exists (idempotency on retry/crash)
    const latestCard = await prisma.admitCard.findFirst({
      where: { candidateId },
      orderBy: { version: 'desc' }
    });

    if (
      latestCard &&
      latestCard.status === 'VALID' &&
      latestCard.centreId === allocation.centreId &&
      latestCard.shiftId === allocation.shiftId &&
      latestCard.seatNumber === allocation.seatNumber &&
      latestCard.photoVersion === candidate.photoVersion
    ) {
      if (runId) {
        const firstCount = await redis.set(`pariksha:admit-run:${runId}:${candidateId}`, '1', 'EX', 3600, 'NX');
        if (firstCount) {
          const updatedRun = await prisma.admitGenerationRun.update({
            where: { id: runId },
            data: { completedCount: { increment: 1 } }
          });
          if (updatedRun.completedCount >= updatedRun.totalRequested) {
            await prisma.admitGenerationRun.update({
              where: { id: runId },
              data: { status: 'COMPLETED' }
            });
          }
        }
      }
      return;
    }

    const nextVersion = (latestCard?.version ?? 0) + 1;
    const qrToken = `QR-${candidate.applicationNo}-V${nextVersion}-${crypto.randomBytes(6).toString('hex')}`;
    const pdfKey = `admit-cards/${candidateId}/v${nextVersion}.pdf`;

    const pdfBuf = await renderAdmitCardPdf({
      applicationNo: candidate.applicationNo,
      candidateName: candidate.name,
      dob: candidate.dob,
      centreCode: allocation.centre.centreCode,
      centreName: allocation.centre.name,
      shiftName: allocation.shift.name,
      seatNumber: allocation.seatNumber,
      isGroundFloor: allocation.isGroundFloor,
      hasScribe: allocation.hasScribe,
      photoVersion: candidate.photoVersion,
      version: nextVersion,
      qrToken
    });

    await storage.putObject(pdfKey, pdfBuf, 'application/pdf');

    await prisma.$transaction(async (tx) => {
      // Idempotency guard inside transaction
      const existingVersion = await tx.admitCard.findUnique({
        where: { candidateId_version: { candidateId, version: nextVersion } }
      });
      if (existingVersion) return;

      const prevValid = await tx.admitCard.findMany({
        where: { candidateId, status: 'VALID' }
      });
      if (prevValid.length > 0) {
        await tx.admitCard.updateMany({
          where: { id: { in: prevValid.map((p) => p.id) } },
          data: { status: 'REPLACED', invalidatedReason: `Replaced by v${nextVersion}` }
        });
        for (const old of prevValid) {
          await tx.outboxEvent.create({
            data: {
              eventType: EVENT_TYPES.ADMIT_CARD_INVALIDATED,
              schemaVersion: 1,
              aggregateType: 'AdmitCard',
              aggregateId: old.id,
              correlationId,
              payload: {
                admitCardId: old.id,
                candidateId,
                qrToken: old.qrToken,
                version: old.version,
                status: 'REPLACED',
                reason: `Replaced by v${nextVersion}`
              }
            }
          });
        }
      }

      const card = await tx.admitCard.create({
        data: {
          candidateId,
          centreId: allocation.centreId,
          centreCode: allocation.centre.centreCode,
          shiftId: allocation.shiftId,
          seatNumber: allocation.seatNumber,
          version: nextVersion,
          qrToken,
          pdfKey,
          photoKey: candidate.photoKey,
          photoVersion: candidate.photoVersion,
          status: 'VALID'
        }
      });

      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.ADMIT_CARD_ISSUED,
          schemaVersion: 1,
          aggregateType: 'AdmitCard',
          aggregateId: card.id,
          correlationId,
          payload: {
            admitCardId: card.id,
            candidateId,
            applicationNo: candidate.applicationNo,
            centreId: card.centreId,
            centreCode: card.centreCode,
            shiftId: card.shiftId,
            seatNumber: card.seatNumber,
            version: card.version,
            qrToken: card.qrToken,
            pdfKey: card.pdfKey,
            photoVersion: card.photoVersion,
            priorityTag
          }
        }
      });

      if (runId) {
        const updatedRun = await tx.admitGenerationRun.update({
          where: { id: runId },
          data: { completedCount: { increment: 1 } }
        });
        if (updatedRun.completedCount >= updatedRun.totalRequested) {
          await tx.admitGenerationRun.update({
            where: { id: runId },
            data: { status: 'COMPLETED' }
          });
        }
      }
    });

    await recordTrace(redis, {
      correlationId,
      service: WORKER_NAME,
      stage: 'admit-card-issued',
      message: `Issued admit card v${nextVersion} (${priorityTag}) for ${candidate.applicationNo}`,
      timestamp: new Date().toISOString()
    });
  }
});

async function start() {
  await storage.ensureBucket();
  logStructured({
    level: 'info',
    service: WORKER_NAME,
    correlationId: 'startup',
    stage: 'boot',
    message: `${WORKER_NAME} ready`
  });

  const shutdown = async () => {
    await allocationWorker.close();
    await admitCardWorker.close();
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
