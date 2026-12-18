import { PrismaClient } from '../node_modules/.prisma/scoring-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  ObjectStorageClient,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  logStructured,
  recordTrace,
  scoreAnswerSheet,
  type AnswerKeyQuestion
} from '@pariksha/shared';

const WORKER_NAME = `scanning-scoring-worker-${process.pid}`;
const prisma = new PrismaClient();
const redis = createRedisConnection(WORKER_NAME);
const storage = new ObjectStorageClient();

const scanDlq = createQueue(QUEUES.SCAN_INGEST_DLQ, redis);
const scoringDlq = createQueue(QUEUES.SCORING_DLQ, redis);

const scanWorker = createWorkerWithDlq<{
  candidateId: string;
  applicationNo: string;
  shiftId: string;
  batchKey: string;
  hubId: string;
  imageHash: string;
  answers?: Record<string, string | null>;
  corrupt?: boolean;
  unreadable?: boolean;
  imagePayload?: string;
  correlationId: string;
}>({
  queueName: QUEUES.SCAN_INGEST,
  dlqQueueName: QUEUES.SCAN_INGEST_DLQ,
  connection: redis,
  dlqQueue: scanDlq,
  concurrency: 8,
  processor: async (job) => {
    const d = job.data;

    // Duplicate image/candidate guard (Invariant 4)
    const existing = await prisma.answerSheet.findFirst({
      where: { OR: [{ candidateId: d.candidateId }, { imageHash: d.imageHash }] }
    });
    if (existing) {
      return;
    }

    const imageKey = `sheets/${d.shiftId}/${d.candidateId}-${d.imageHash.slice(0, 8)}.json`;
    await storage.putObject(
      imageKey,
      Buffer.from(d.imagePayload ?? JSON.stringify({ candidateId: d.candidateId, answers: d.answers })),
      'application/json'
    );

    // Check attendance record (may already have arrived)
    const attendance = await prisma.attendanceRecord.findUnique({
      where: { candidateId: d.candidateId }
    });

    if (attendance?.status === 'ABSENT') {
      await prisma.$transaction(async (tx) => {
        const sheet = await tx.answerSheet.create({
          data: {
            candidateId: d.candidateId,
            applicationNo: d.applicationNo,
            batchKey: d.batchKey,
            shiftId: d.shiftId,
            imageKey,
            imageHash: d.imageHash,
            status: 'ABSENT_CONFLICT',
            flagReason: 'Candidate marked ABSENT in attendance; sheet flagged, not scored'
          }
        });
        await tx.outboxEvent.create({
          data: {
            eventType: EVENT_TYPES.SHEET_FLAGGED,
            schemaVersion: 1,
            aggregateType: 'AnswerSheet',
            aggregateId: sheet.id,
            correlationId: d.correlationId,
            payload: { sheetId: sheet.id, candidateId: d.candidateId, status: 'ABSENT_CONFLICT' }
          }
        });
      });
      return;
    }

    // Scenario 16: Corrupt image -> isolate in DB + DLQ + alert, do NOT block queue behind it
    if (d.corrupt) {
      await prisma.$transaction(async (tx) => {
        const sheet = await tx.answerSheet.create({
          data: {
            candidateId: d.candidateId,
            applicationNo: d.applicationNo,
            batchKey: d.batchKey,
            shiftId: d.shiftId,
            imageKey,
            imageHash: d.imageHash,
            status: 'CORRUPT',
            flagReason: 'Corrupt sheet image checksum/format failure'
          }
        });
        await tx.outboxEvent.create({
          data: {
            eventType: EVENT_TYPES.SHEET_FLAGGED,
            schemaVersion: 1,
            aggregateType: 'AnswerSheet',
            aggregateId: sheet.id,
            correlationId: d.correlationId,
            payload: {
              sheetId: sheet.id,
              candidateId: d.candidateId,
              hubId: d.hubId,
              status: 'CORRUPT',
              alert: 'Operator notified of corrupt sheet image'
            }
          }
        });
      });
      await scanDlq.add('corrupt-sheet', { ...d, reason: 'CORRUPT_SHEET_IMAGE' });
      return;
    }

    // Scenario 8: Unreadable sheet -> goes to manual review queue without blocking bulk scoring
    if (d.unreadable) {
      await prisma.$transaction(async (tx) => {
        const sheet = await tx.answerSheet.create({
          data: {
            candidateId: d.candidateId,
            applicationNo: d.applicationNo,
            batchKey: d.batchKey,
            shiftId: d.shiftId,
            imageKey,
            imageHash: d.imageHash,
            answersJson: d.answers ?? {},
            status: 'NEEDS_REVIEW',
            flagReason: 'OMR bubbles illegible; routed to manual review queue'
          }
        });
        await tx.outboxEvent.create({
          data: {
            eventType: EVENT_TYPES.SHEET_FLAGGED,
            schemaVersion: 1,
            aggregateType: 'AnswerSheet',
            aggregateId: sheet.id,
            correlationId: d.correlationId,
            payload: { sheetId: sheet.id, candidateId: d.candidateId, status: 'NEEDS_REVIEW' }
          }
        });
      });
      return;
    }

    await prisma.answerSheet.create({
      data: {
        candidateId: d.candidateId,
        applicationNo: d.applicationNo,
        batchKey: d.batchKey,
        shiftId: d.shiftId,
        imageKey,
        imageHash: d.imageHash,
        answersJson: d.answers ?? {},
        status: 'INGESTED'
      }
    });
  }
});

// Scenario 11: Crash-safe chunked scoring worker
const scoringWorker = createWorkerWithDlq<{
  runId: string;
  sheetIds: string[];
  correlationId: string;
}>({
  queueName: QUEUES.SCORING,
  dlqQueueName: QUEUES.SCORING_DLQ,
  connection: redis,
  dlqQueue: scoringDlq,
  concurrency: 4,
  processor: async (job) => {
    const { runId, sheetIds, correlationId } = job.data;
    const run = await prisma.scoringRun.findUnique({ where: { id: runId } });
    if (!run) return;

    const sheets = await prisma.answerSheet.findMany({
      where: { id: { in: sheetIds }, status: { in: ['INGESTED', 'SCORED'] } }
    });
    const keys = await prisma.answerKeyVersion.findMany({ orderBy: { version: 'desc' } });
    const latestKeyByShift = new Map<string, { version: number; questions: AnswerKeyQuestion[] }>();
    for (const k of keys) {
      if (!latestKeyByShift.has(k.shiftId)) {
        latestKeyByShift.set(k.shiftId, {
          version: k.version,
          questions: k.questionsJson as unknown as AnswerKeyQuestion[]
        });
      }
    }

    const cands = await prisma.candidateReplica.findMany({
      where: { candidateId: { in: sheets.map((s) => s.candidateId) } }
    });
    const candMap = new Map(cands.map((c) => [c.candidateId, c]));

    let chunkProcessed = 0;
    for (const sheet of sheets) {
      const key = latestKeyByShift.get(sheet.shiftId);
      if (!key) continue;

      const existing = await prisma.candidateScore.findUnique({ where: { candidateId: sheet.candidateId } });
      // Idempotency: if already scored with this exact keyVersion, skip DB mutation but still count toward run progress
      if (existing && existing.keyVersion === key.version && sheet.status === 'SCORED') {
        chunkProcessed++;
        continue;
      }

      const answers = (sheet.answersJson as Record<string, string | null>) ?? {};
      const result = scoreAnswerSheet(answers, key.questions);
      const cand = candMap.get(sheet.candidateId);

      await prisma.$transaction(async (tx) => {
        await tx.candidateScore.upsert({
          where: { candidateId: sheet.candidateId },
          update: {
            previousRawMarks: existing?.rawMarks ?? null,
            rawMarks: result.rawMarks,
            keyVersion: key.version,
            correctCount: result.correctCount,
            wrongCount: result.wrongCount,
            blankCount: result.blankCount,
            droppedCount: result.droppedCount,
            markDiffJson: {
              previousRawMarks: existing?.rawMarks ?? null,
              newRawMarks: result.rawMarks,
              previousKeyVersion: existing?.keyVersion ?? null,
              newKeyVersion: key.version,
              reason: run.reason
            }
          },
          create: {
            candidateId: sheet.candidateId,
            applicationNo: sheet.applicationNo,
            shiftId: sheet.shiftId,
            dob: cand?.dob ?? '1998-01-01',
            sheetId: sheet.id,
            sheetImageKey: sheet.imageKey,
            keyVersion: key.version,
            normalisationVersion: 1,
            rawMarks: result.rawMarks,
            correctCount: result.correctCount,
            wrongCount: result.wrongCount,
            blankCount: result.blankCount,
            droppedCount: result.droppedCount,
            markDiffJson: {
              previousRawMarks: null,
              newRawMarks: result.rawMarks,
              newKeyVersion: key.version,
              reason: run.reason
            }
          }
        });
        await tx.answerSheet.update({ where: { id: sheet.id }, data: { status: 'SCORED' } });
      });
      chunkProcessed++;
    }

    if (chunkProcessed > 0) {
      const firstCount = await redis.set(`pariksha:score-run:${runId}:${job.id}`, '1', 'EX', 3600, 'NX');
      if (firstCount) {
        const updatedRun = await prisma.scoringRun.update({
          where: { id: runId },
          data: { processedCount: { increment: chunkProcessed } }
        });
        if (updatedRun.processedCount >= updatedRun.totalSheets) {
          await prisma.scoringRun.update({ where: { id: runId }, data: { status: 'COMPLETED' } });
        }
      }
    }

    await recordTrace(redis, {
      correlationId,
      service: WORKER_NAME,
      stage: 'scoring-chunk-completed',
      message: `Scored chunk of ${chunkProcessed} sheets for run ${runId}`,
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
    await scanWorker.close();
    await scoringWorker.close();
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
