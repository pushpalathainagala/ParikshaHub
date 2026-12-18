import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { PrismaClient } from '../node_modules/.prisma/scoring-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  SERVICE_EVENT_QUEUES,
  ObjectStorageClient,
  compareMerit,
  computeMeanAndStdDev,
  correlationMiddleware,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  defaultJobOptions,
  getSystemNow,
  logStructured,
  normaliseMarks,
  recordTrace,
  requireAuth,
  scoreAnswerSheet,
  startOutboxPoller,
  type AnswerKeyQuestion,
  type AuthedRequest,
  type EventEnvelope
} from '@pariksha/shared';

const SERVICE_NAME = 'scanning-scoring';
const PORT = Number(process.env.PORT ?? 3003);

const prisma = new PrismaClient();
const redis = createRedisConnection(SERVICE_NAME);
const storage = new ObjectStorageClient();

const targetEventQueues = SERVICE_EVENT_QUEUES.filter((q) => q !== QUEUES.EVENTS_SCORING).map((q) =>
  createQueue(q, redis)
);
const eventDlq = createQueue(QUEUES.EVENTS_DLQ, redis);
const scanIngestQueue = createQueue(QUEUES.SCAN_INGEST, redis);
const scoringQueue = createQueue(QUEUES.SCORING, redis);

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware(SERVICE_NAME, redis));

app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', service: SERVICE_NAME });
  } catch (err) {
    res.status(500).json({ status: 'error', error: String(err) });
  }
});

// Scenario 15: Attendance ingestion (supports late & out-of-order arrival)
app.post('/api/scoring/attendance', requireAuth(['ADMIN', 'HUB_OPERATOR']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { records } = req.body as {
    records: Array<{
      candidateId: string;
      centreId: string;
      shiftId: string;
      status: 'PRESENT' | 'ABSENT';
      recordedAt: string;
    }>;
  };

  if (!Array.isArray(records)) {
    res.status(400).json({ error: 'records array required' });
    return;
  }

  let flaggedConflicts = 0;
  for (const r of records) {
    await prisma.attendanceRecord.upsert({
      where: { candidateId: r.candidateId },
      update: {
        centreId: r.centreId,
        shiftId: r.shiftId,
        status: r.status,
        recordedAt: new Date(r.recordedAt)
      },
      create: {
        candidateId: r.candidateId,
        centreId: r.centreId,
        shiftId: r.shiftId,
        status: r.status,
        recordedAt: new Date(r.recordedAt)
      }
    });

    if (r.status === 'ABSENT') {
      const sheet = await prisma.answerSheet.findUnique({ where: { candidateId: r.candidateId } });
      if (sheet && sheet.status !== 'ABSENT_CONFLICT') {
        flaggedConflicts++;
        await prisma.$transaction(async (tx) => {
          await tx.answerSheet.update({
            where: { id: sheet.id },
            data: { status: 'ABSENT_CONFLICT', flagReason: 'Candidate marked ABSENT in attendance record' }
          });
          await tx.candidateScore.deleteMany({ where: { candidateId: r.candidateId } });
          await tx.outboxEvent.create({
            data: {
              eventType: EVENT_TYPES.SHEET_FLAGGED,
              schemaVersion: 1,
              aggregateType: 'AnswerSheet',
              aggregateId: sheet.id,
              correlationId,
              payload: {
                sheetId: sheet.id,
                candidateId: r.candidateId,
                status: 'ABSENT_CONFLICT',
                reason: 'Late attendance marked candidate ABSENT; sheet excluded from scoring'
              }
            }
          });
        });
      }
    }
  }

  res.json({ ok: true, processed: records.length, flaggedConflicts });
});

// Scenario 7, 8, 16: Resumable chunked batch upload + deduplication
app.post('/api/scoring/batches/upload-chunk', requireAuth(['HUB_OPERATOR', 'ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { batchKey, hubId, chunkIndex, totalChunks, sheets } = req.body as {
    batchKey: string;
    hubId: string;
    chunkIndex: number;
    totalChunks: number;
    sheets: Array<{
      candidateId: string;
      applicationNo: string;
      shiftId: string;
      answers?: Record<string, string | null>;
      corrupt?: boolean;
      unreadable?: boolean;
      imagePayload?: string;
    }>;
  };

  if (!batchKey || !hubId || !Array.isArray(sheets)) {
    res.status(400).json({ error: 'batchKey, hubId, and sheets array required' });
    return;
  }

  const existingBatch = await prisma.uploadBatch.findUnique({ where: { batchKey } });
  if (existingBatch && existingBatch.status === 'COMPLETED') {
    res.json({
      batchKey,
      duplicateBatchIgnored: true,
      message: 'Batch already completed; duplicate upload safely ignored'
    });
    return;
  }

  if (!existingBatch) {
    await prisma.uploadBatch.create({
      data: {
        batchKey,
        hubId,
        totalChunks: totalChunks ?? 1,
        receivedChunks: 0,
        status: 'UPLOADING'
      }
    });
  }

  // Enqueue each sheet into scan-ingest queue with idempotent jobId
  for (const sheet of sheets) {
    const imageHash = crypto
      .createHash('sha256')
      .update(`${sheet.candidateId}:${sheet.shiftId}:${sheet.imagePayload ?? JSON.stringify(sheet.answers ?? {})}`)
      .digest('hex');

    await scanIngestQueue.add(
      'ingest-sheet',
      {
        ...sheet,
        batchKey,
        hubId,
        imageHash,
        correlationId
      },
      defaultJobOptions(5, `scan-${sheet.candidateId}-${imageHash.slice(0, 16)}`)
    );
  }

  const nextReceived = (existingBatch?.receivedChunks ?? 0) + 1;
  const completed = nextReceived >= (totalChunks ?? 1);
  const updatedBatch = await prisma.uploadBatch.update({
    where: { batchKey },
    data: {
      receivedChunks: Math.min(nextReceived, totalChunks ?? 1),
      status: completed ? 'COMPLETED' : 'UPLOADING'
    }
  });

  res.status(202).json({
    batch: updatedBatch,
    chunkIndex,
    queuedSheets: sheets.length,
    duplicateBatchIgnored: false
  });
});

// Manual review queue (Scenario 8)
app.get('/api/scoring/review-queue', requireAuth(['ADMIN', 'HUB_OPERATOR', 'EXPERT']), async (_req, res) => {
  const sheets = await prisma.answerSheet.findMany({
    where: { status: { in: ['NEEDS_REVIEW', 'CORRUPT', 'ABSENT_CONFLICT'] } },
    orderBy: { createdAt: 'asc' }
  });
  res.json({ sheets });
});

app.post('/api/scoring/review-queue/:sheetId/resolve', requireAuth(['ADMIN', 'EXPERT']), async (req: AuthedRequest, res) => {
  const sheetId = String(req.params.sheetId);
  const { answers } = req.body as { answers: Record<string, string | null> };
  const sheet = await prisma.answerSheet.findUnique({ where: { id: sheetId } });
  if (!sheet) {
    res.status(404).json({ error: 'Sheet not found' });
    return;
  }
  const updated = await prisma.answerSheet.update({
    where: { id: sheetId },
    data: {
      answersJson: answers,
      status: 'INGESTED',
      flagReason: null,
      reviewedBy: req.user?.name ?? 'Reviewer'
    }
  });
  res.json({ sheet: updated });
});

// Strict candidate privacy (Invariant 10)
app.get('/api/scoring/sheets/:candidateId', requireAuth(['CANDIDATE', 'ADMIN']), async (req: AuthedRequest, res) => {
  const candidateId = String(req.params.candidateId);
  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    res.status(403).json({ error: 'Access denied: cannot view another candidate answer sheet' });
    return;
  }
  const sheet = await prisma.answerSheet.findUnique({ where: { candidateId } });
  if (!sheet) {
    res.status(404).json({ error: 'Answer sheet not found' });
    return;
  }
  res.json(sheet);
});

// Versioned Answer Keys (Provisional & Revised)
app.post('/api/scoring/keys', requireAuth(['EXPERT', 'ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { shiftId, isFinal = false, questions, changeNotes = '' } = req.body as {
    shiftId: string;
    isFinal?: boolean;
    questions: AnswerKeyQuestion[];
    changeNotes?: string;
  };

  if (!shiftId || !Array.isArray(questions) || questions.length === 0) {
    res.status(400).json({ error: 'shiftId and questions array required' });
    return;
  }

  const latest = await prisma.answerKeyVersion.findFirst({
    where: { shiftId },
    orderBy: { version: 'desc' }
  });
  const nextVersion = (latest?.version ?? 0) + 1;
  const now = await getSystemNow(redis, req);

  const created = await prisma.$transaction(async (tx) => {
    const key = await tx.answerKeyVersion.create({
      data: {
        shiftId,
        version: nextVersion,
        isFinal,
        questionsJson: questions as unknown as object,
        changeNotes
      }
    });

    await tx.outboxEvent.create({
      data: {
        eventType: EVENT_TYPES.ANSWER_KEY_PUBLISHED,
        schemaVersion: 1,
        aggregateType: 'AnswerKey',
        aggregateId: key.id,
        correlationId,
        occurredAt: now,
        payload: {
          shiftId,
          version: nextVersion,
          isFinal,
          changeNotes
        }
      }
    });
    return key;
  });

  res.status(201).json({ key: created });
});

app.get('/api/scoring/keys', async (_req, res) => {
  const keys = await prisma.answerKeyVersion.findMany({
    orderBy: [{ shiftId: 'asc' }, { version: 'desc' }]
  });
  res.json({ keys });
});

// Objections (Scenario 9)
app.post('/api/scoring/objections', requireAuth(['CANDIDATE', 'ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { candidateId, shiftId, questionNo, claimedOption, reason } = req.body as {
    candidateId: string;
    shiftId: string;
    questionNo: number;
    claimedOption: string;
    reason: string;
  };

  if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }

  const objection = await prisma.objection.create({
    data: { candidateId, shiftId, questionNo, claimedOption, reason, status: 'PENDING_PAYMENT' }
  });

  await prisma.outboxEvent.create({
    data: {
      eventType: EVENT_TYPES.OBJECTION_FILED,
      schemaVersion: 1,
      aggregateType: 'Objection',
      aggregateId: objection.id,
      correlationId,
      payload: { objectionId: objection.id, candidateId, shiftId, questionNo }
    }
  });

  res.status(201).json({ objection });
});

app.post('/api/scoring/objections/:id/resolve', requireAuth(['EXPERT', 'ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const id = String(req.params.id);
  const { decision } = req.body as { decision: 'UPHELD' | 'REJECTED' };

  const obj = await prisma.objection.findUnique({ where: { id } });
  if (!obj) {
    res.status(404).json({ error: 'Objection not found' });
    return;
  }

  if (obj.status === 'UPHELD' || obj.status === 'REJECTED') {
    res.json({ objection: obj, alreadyResolved: true });
    return;
  }

  const now = await getSystemNow(redis, req);
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.objection.update({
      where: { id },
      data: { status: decision }
    });
    if (decision === 'UPHELD') {
      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.OBJECTION_UPHELD,
          schemaVersion: 1,
          aggregateType: 'Objection',
          aggregateId: u.id,
          correlationId,
          occurredAt: now,
          payload: {
            objectionId: u.id,
            candidateId: u.candidateId,
            shiftId: u.shiftId,
            questionNo: u.questionNo
          }
        }
      });
    }
    return u;
  });

  res.json({ objection: updated });
});

app.get('/api/scoring/objections', async (_req, res) => {
  const objections = await prisma.objection.findMany({ orderBy: { createdAt: 'desc' } });
  res.json({ objections });
});

// Core Scoring + Normalisation + Merit Computation
export async function recomputeNormalisationAndMerit(params: {
  reason: string;
  normalisationVersion?: number;
  shiftScaleOverride?: Record<string, { meanOffset?: number; factor?: number }>;
  correlationId: string;
  publish?: boolean;
  publishedAt?: Date;
  schemaVersion?: 1 | 2;
}) {
  const scores = await prisma.candidateScore.findMany();
  if (scores.length === 0) {
    return { scoredCount: 0, revision: 0 };
  }

  const overallStats = computeMeanAndStdDev(scores.map((s) => s.rawMarks));
  const byShift = new Map<string, number[]>();
  for (const s of scores) {
    const arr = byShift.get(s.shiftId) ?? [];
    arr.push(s.rawMarks);
    byShift.set(s.shiftId, arr);
  }

  const shiftStats: Record<string, { mean: number; stdDev: number; count: number }> = {};
  for (const [shiftId, vals] of byShift.entries()) {
    const st = computeMeanAndStdDev(vals);
    const override = params.shiftScaleOverride?.[shiftId];
    shiftStats[shiftId] = {
      mean: st.mean + (override?.meanOffset ?? 0),
      stdDev: st.stdDev * (override?.factor ?? 1),
      count: vals.length
    };
  }

  const latestPub = await prisma.resultPublication.findFirst({ orderBy: { revision: 'desc' } });
  const nextRevision = (latestPub?.revision ?? 0) + (params.publish ? 1 : 0);
  const normVersion = params.normalisationVersion ?? (latestPub?.normalisationVersion ?? 0) + 1;

  const computed = scores.map((s) => {
    const st = shiftStats[s.shiftId];
    const normalised = normaliseMarks(
      s.rawMarks,
      st.mean,
      st.stdDev,
      overallStats.stdDev,
      overallStats.mean
    );
    return {
      ...s,
      previousNormalised: s.normalisedMarks,
      normalisedMarks: normalised,
      normalisationVersion: normVersion,
      resultRevision: nextRevision
    };
  });

  computed.sort(compareMerit);

  // Assign top posts across 40 departments (for demo, top 40% or up to 3200 posts)
  const totalPosts = Math.min(3200, Math.max(1, Math.ceil(computed.length * 0.4)));
  const updatedResults = computed.map((c, idx) => {
    const rank = idx + 1;
    const selected = rank <= totalPosts;
    const deptNum = String(((rank - 1) % 40) + 1).padStart(2, '0');
    return {
      ...c,
      rank,
      selectedPost: selected ? `POST-${deptNum}` : null,
      departmentId: selected ? `DEPT-${deptNum}` : null
    };
  });

  const keyVersionsMap: Record<string, number> = {};
  for (const c of updatedResults) {
    keyVersionsMap[c.shiftId] = c.keyVersion;
  }

  const now = params.publishedAt ?? new Date();

  await prisma.$transaction(async (tx) => {
    for (const u of updatedResults) {
      await tx.candidateScore.update({
        where: { id: u.id },
        data: {
          previousNormalised: u.previousNormalised,
          normalisedMarks: u.normalisedMarks,
          normalisationVersion: u.normalisationVersion,
          resultRevision: u.resultRevision,
          rank: u.rank,
          selectedPost: u.selectedPost,
          departmentId: u.departmentId
        }
      });
    }

    if (params.publish) {
      await tx.resultPublication.create({
        data: {
          revision: nextRevision,
          examCycleId: 'CYCLE-2026',
          normalisationVersion: normVersion,
          keyVersionsJson: keyVersionsMap,
          shiftStatsJson: { overall: overallStats, shifts: shiftStats },
          publishedAt: now,
          reason: params.reason,
          status: 'PUBLISHED'
        }
      });

      const resultsPayload = updatedResults.map((r) => ({
        candidateId: r.candidateId,
        applicationNo: r.applicationNo,
        shiftId: r.shiftId,
        rawMarks: r.rawMarks,
        previousRawMarks: r.previousRawMarks,
        normalisedMarks: r.normalisedMarks,
        previousNormalised: r.previousNormalised,
        wrongCount: r.wrongCount,
        dob: r.dob,
        rank: r.rank!,
        selectedPost: r.selectedPost,
        departmentId: r.departmentId,
        keyVersion: r.keyVersion,
        normalisationVersion: r.normalisationVersion,
        sheetImageKey: r.sheetImageKey,
        markDiff: r.markDiffJson
      }));

      const schemaVer = params.schemaVersion ?? 2;
      const batchHash = crypto
        .createHash('sha256')
        .update(JSON.stringify(resultsPayload.map((x) => [x.candidateId, x.normalisedMarks, x.rank])))
        .digest('hex')
        .slice(0, 16);

      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.RESULT_PUBLISHED,
          schemaVersion: schemaVer,
          aggregateType: 'ResultPublication',
          aggregateId: `REV-${nextRevision}`,
          correlationId: params.correlationId,
          occurredAt: now,
          payload:
            schemaVer === 2
              ? {
                  examCycleId: 'CYCLE-2026',
                  revision: nextRevision,
                  publishedAt: now.toISOString(),
                  reason: params.reason,
                  results: resultsPayload,
                  publicationBatchId: `pub-${nextRevision}-${Date.now()}`,
                  totalCandidates: resultsPayload.length,
                  checksum: batchHash,
                  changedFromRevision: nextRevision > 1 ? nextRevision - 1 : null
                }
              : {
                  examCycleId: 'CYCLE-2026',
                  revision: nextRevision,
                  publishedAt: now.toISOString(),
                  reason: params.reason,
                  results: resultsPayload
                }
        }
      });

      if (nextRevision > 1) {
        await tx.outboxEvent.create({
          data: {
            eventType: EVENT_TYPES.RESULT_REVISION_PUBLISHED,
            schemaVersion: 1,
            aggregateType: 'ResultPublication',
            aggregateId: `REV-${nextRevision}`,
            correlationId: params.correlationId,
            occurredAt: now,
            payload: {
              examCycleId: 'CYCLE-2026',
              revision: nextRevision,
              previousRevision: nextRevision - 1,
              reason: params.reason,
              affectedDepartments: Array.from(
                new Set(resultsPayload.map((r) => r.departmentId).filter(Boolean))
              ),
              selections: resultsPayload
                .filter((r) => r.departmentId)
                .map((r) => ({
                  candidateId: r.candidateId,
                  applicationNo: r.applicationNo,
                  rank: r.rank,
                  selectedPost: r.selectedPost,
                  departmentId: r.departmentId,
                  normalisedMarks: r.normalisedMarks
                }))
            }
          }
        });
      }

      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.MERIT_LIST_PUBLISHED,
          schemaVersion: 1,
          aggregateType: 'MeritList',
          aggregateId: `REV-${nextRevision}`,
          correlationId: params.correlationId,
          occurredAt: now,
          payload: {
            revision: nextRevision,
            totalRanked: resultsPayload.length,
            checksum: batchHash
          }
        }
      });
    }
  });

  return { scoredCount: updatedResults.length, revision: nextRevision, normVersion };
}

// Score all sheets synchronously or via chunked worker (Scenario 10 & 11)
app.post('/api/scoring/score-all', requireAuth(['ADMIN', 'EXPERT']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { mode = 'sync', reason = 'Provisional scoring', chunkSize = 100 } = req.body as {
    mode?: 'sync' | 'async';
    reason?: string;
    chunkSize?: number;
  };

  const sheets = await prisma.answerSheet.findMany({
    where: { status: { in: ['INGESTED', 'SCORED'] } },
    orderBy: { id: 'asc' }
  });

  const keys = await prisma.answerKeyVersion.findMany({
    orderBy: { version: 'desc' }
  });
  const latestKeyByShift = new Map<string, { version: number; questions: AnswerKeyQuestion[] }>();
  for (const k of keys) {
    if (!latestKeyByShift.has(k.shiftId)) {
      latestKeyByShift.set(k.shiftId, {
        version: k.version,
        questions: k.questionsJson as unknown as AnswerKeyQuestion[]
      });
    }
  }

  if (mode === 'async') {
    const keyVersionsObj: Record<string, number> = {};
    for (const [s, v] of latestKeyByShift.entries()) keyVersionsObj[s] = v.version;

    const run = await prisma.scoringRun.create({
      data: {
        reason,
        totalSheets: sheets.length,
        keyVersions: keyVersionsObj,
        status: sheets.length === 0 ? 'COMPLETED' : 'RUNNING'
      }
    });

    for (let i = 0; i < sheets.length; i += chunkSize) {
      const chunkIds = sheets.slice(i, i + chunkSize).map((s) => s.id);
      await scoringQueue.add(
        'score-chunk',
        { runId: run.id, sheetIds: chunkIds, correlationId },
        defaultJobOptions(5, `score-${run.id}-${i}`)
      );
    }

    res.status(202).json({ runId: run.id, totalSheets: sheets.length, status: run.status });
    return;
  }

  // Synchronous path for quick deterministic runs
  const candidates = await prisma.candidateReplica.findMany();
  const candMap = new Map(candidates.map((c) => [c.candidateId, c]));

  let scored = 0;
  for (const sheet of sheets) {
    const key = latestKeyByShift.get(sheet.shiftId);
    if (!key) continue;

    const answers = (sheet.answersJson as Record<string, string | null>) ?? {};
    const result = scoreAnswerSheet(answers, key.questions);
    const existing = await prisma.candidateScore.findUnique({ where: { candidateId: sheet.candidateId } });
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
            reason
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
            reason
          }
        }
      });

      await tx.answerSheet.update({ where: { id: sheet.id }, data: { status: 'SCORED' } });
    });
    scored++;
  }

  const normSummary = await recomputeNormalisationAndMerit({
    reason,
    correlationId,
    publish: false
  });

  res.json({ scored, ...normSummary });
});

app.get('/api/scoring/runs/:runId', async (req, res) => {
  const run = await prisma.scoringRun.findUnique({ where: { id: String(req.params.runId) } });
  if (!run) {
    res.status(404).json({ error: 'Scoring run not found' });
    return;
  }
  res.json(run);
});

// Publish Result (Invariant 6 & 7, Scenario 12 & 14 & 17)
app.post('/api/scoring/publish', requireAuth(['ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const {
    reason = 'Final result publication',
    publishedAt,
    schemaVersion = 2,
    forceIgnorePendingReview = false
  } = req.body as {
    reason?: string;
    publishedAt?: string;
    schemaVersion?: 1 | 2;
    forceIgnorePendingReview?: boolean;
  };

  // Invariant 6: A result is published only when every non-absent sheet has been scored against the final key
  if (!forceIgnorePendingReview) {
    const blockingSheets = await prisma.answerSheet.count({
      where: { status: { in: ['INGESTED', 'NEEDS_REVIEW'] } }
    });
    if (blockingSheets > 0) {
      res.status(409).json({
        error: `Cannot publish: ${blockingSheets} sheets are still unscored or pending manual review`,
        blockingSheets
      });
      return;
    }
  }

  const nonFinalKeys = await prisma.answerKeyVersion.findMany({ where: { isFinal: true } });
  const shiftsWithSheets = await prisma.answerSheet.findMany({
    where: { status: 'SCORED' },
    distinct: ['shiftId'],
    select: { shiftId: true }
  });

  for (const s of shiftsWithSheets) {
    if (!nonFinalKeys.some((k) => k.shiftId === s.shiftId)) {
      res.status(409).json({
        error: `Cannot publish: shift ${s.shiftId} does not have a FINAL answer key`
      });
      return;
    }
  }

  const pubTime = publishedAt ? new Date(publishedAt) : await getSystemNow(redis, req);
  const summary = await recomputeNormalisationAndMerit({
    reason,
    correlationId,
    publish: true,
    publishedAt: pubTime,
    schemaVersion
  });

  res.json({ published: true, publishedAt: pubTime.toISOString(), ...summary });
});

// Scenario 14: Post-publication normalisation fix -> new numbered revision + department notification
app.post('/api/scoring/normalisation/recompute', requireAuth(['ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const { reason = 'Corrected shift normalisation formula', shiftScaleOverride, schemaVersion = 2 } = req.body as {
    reason?: string;
    shiftScaleOverride?: Record<string, { meanOffset?: number; factor?: number }>;
    schemaVersion?: 1 | 2;
  };

  const now = await getSystemNow(redis, req);
  const summary = await recomputeNormalisationAndMerit({
    reason,
    shiftScaleOverride,
    correlationId,
    publish: true,
    publishedAt: now,
    schemaVersion
  });

  res.json({ republished: true, reason, ...summary });
});

app.get('/api/scoring/stats', async (_req, res) => {
  const [totalSheets, scoredSheets, needsReview, corrupt, absentConflict, publications] = await Promise.all([
    prisma.answerSheet.count(),
    prisma.answerSheet.count({ where: { status: 'SCORED' } }),
    prisma.answerSheet.count({ where: { status: 'NEEDS_REVIEW' } }),
    prisma.answerSheet.count({ where: { status: 'CORRUPT' } }),
    prisma.answerSheet.count({ where: { status: 'ABSENT_CONFLICT' } }),
    prisma.resultPublication.findMany({ orderBy: { revision: 'desc' } })
  ]);
  res.json({ totalSheets, scoredSheets, needsReview, corrupt, absentConflict, publications });
});

// Event Consumer
const eventsWorker = createWorkerWithDlq<EventEnvelope>({
  queueName: QUEUES.EVENTS_SCORING,
  dlqQueueName: QUEUES.EVENTS_DLQ,
  connection: redis,
  dlqQueue: eventDlq,
  processor: async (job) => {
    const evt = job.data;
    const seen = await prisma.processedEvent.findUnique({ where: { eventId: evt.eventId } });
    if (seen) return;

    if (evt.eventType === EVENT_TYPES.CANDIDATE_APPLIED) {
      const p = evt.payload as { candidateId: string; applicationNo: string; name: string; dob: string };
      await prisma.$transaction(async (tx) => {
        await tx.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
        await tx.candidateReplica.upsert({
          where: { candidateId: p.candidateId },
          update: { name: p.name },
          create: { candidateId: p.candidateId, applicationNo: p.applicationNo, name: p.name, dob: p.dob }
        });
      });
    } else if (evt.eventType === EVENT_TYPES.ADMIT_CARD_ISSUED) {
      const p = evt.payload as { candidateId: string; centreId: string; shiftId: string };
      await prisma.$transaction(async (tx) => {
        await tx.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
        await tx.candidateReplica.updateMany({
          where: { candidateId: p.candidateId },
          data: { centreId: p.centreId, shiftId: p.shiftId }
        });
      });
    } else if (evt.eventType === EVENT_TYPES.OBJECTION_FEE_PAID) {
      const p = evt.payload as { objectionId: string };
      await prisma.$transaction(async (tx) => {
        await tx.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
        await tx.objection.updateMany({
          where: { id: p.objectionId, status: 'PENDING_PAYMENT' },
          data: { feePaid: true, status: 'FILED' }
        });
      });
    }
  }
});

async function start() {
  await storage.ensureBucket();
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

  const server = app.listen(PORT, () => {
    logStructured({
      level: 'info',
      service: SERVICE_NAME,
      correlationId: 'startup',
      stage: 'boot',
      message: `${SERVICE_NAME} listening on port ${PORT}`
    });
  });

  const shutdown = async () => {
    poller.stop();
    await eventsWorker.close();
    server.close();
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
