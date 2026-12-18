import express from 'express';
import cors from 'cors';
import { PrismaClient } from '../node_modules/.prisma/readmodel-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  correlationMiddleware,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  downcastResultPublishedToV1,
  getSystemNow,
  logStructured,
  requireAuth,
  setSystemTime,
  upcastResultPublished,
  type EventEnvelope,
  type ResultPublishedV1Payload,
  type ResultPublishedV2Payload
} from '@pariksha/shared';

const SERVICE_NAME = 'readmodel';
const PORT = Number(process.env.PORT ?? 3005);

const prisma = new PrismaClient();
const redis = createRedisConnection(SERVICE_NAME);
const eventDlq = createQueue(QUEUES.EVENTS_DLQ, redis);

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

// Virtual System Clock control (for testing publication minute & deadlines)
app.get('/api/read/clock', async (req, res) => {
  const now = await getSystemNow(redis, req);
  res.json({ now: now.toISOString() });
});

app.post('/api/read/clock', requireAuth(['ADMIN']), async (req, res) => {
  const { isoTime } = req.body as { isoTime: string | null };
  await setSystemTime(redis, isoTime);
  const now = await getSystemNow(redis, req);
  res.json({ now: now.toISOString(), fixed: Boolean(isoTime) });
});

// Shared idempotent, out-of-order-safe projection handler (used by live consumer AND rebuild!)
export async function applyEventToReadModels(evt: EventEnvelope, skipCache = false): Promise<void> {
  if (evt.eventType === EVENT_TYPES.ADMIT_CARD_ISSUED) {
    const p = evt.payload as {
      admitCardId: string;
      candidateId: string;
      applicationNo: string;
      centreCode: string;
      shiftId: string;
      seatNumber: number;
      version: number;
      qrToken: string;
    };
    const existing = await prisma.admitCardRead.findUnique({
      where: { candidateId_version: { candidateId: p.candidateId, version: p.version } }
    });
    // Out-of-order protection: never flip an already INVALIDATED/REPLACED version back to VALID
    if (!existing) {
      await prisma.admitCardRead.create({
        data: {
          id: p.admitCardId,
          candidateId: p.candidateId,
          applicationNo: p.applicationNo,
          centreCode: p.centreCode,
          shiftId: p.shiftId,
          seatNumber: p.seatNumber,
          version: p.version,
          qrToken: p.qrToken,
          status: 'VALID'
        }
      });
      if (!skipCache) {
        await redis.set(
          `pariksha:qr:${p.qrToken}`,
          JSON.stringify({
            valid: true,
            status: 'VALID',
            applicationNo: p.applicationNo,
            centreCode: p.centreCode,
            shiftId: p.shiftId,
            seatNumber: p.seatNumber,
            version: p.version
          }),
          'EX',
          3600
        );
      }
    }
  } else if (evt.eventType === EVENT_TYPES.ADMIT_CARD_INVALIDATED) {
    const p = evt.payload as {
      admitCardId: string;
      candidateId: string;
      qrToken: string;
      version: number;
      status: string;
      reason: string;
    };
    await prisma.admitCardRead.upsert({
      where: { candidateId_version: { candidateId: p.candidateId, version: p.version } },
      update: { status: p.status, invalidatedReason: p.reason },
      create: {
        id: p.admitCardId,
        candidateId: p.candidateId,
        applicationNo: 'UNKNOWN',
        centreCode: 'UNKNOWN',
        shiftId: 'UNKNOWN',
        seatNumber: 0,
        version: p.version,
        qrToken: p.qrToken,
        status: p.status,
        invalidatedReason: p.reason
      }
    });
    if (!skipCache) {
      await redis.set(
        `pariksha:qr:${p.qrToken}`,
        JSON.stringify({
          valid: false,
          status: p.status,
          version: p.version,
          reason: p.reason
        }),
        'EX',
        3600
      );
    }
  } else if (evt.eventType === EVENT_TYPES.RESULT_PUBLISHED) {
    // Handles both v1 and v2 event schemas (Scenario 17)
    const upcasted = upcastResultPublished(evt as EventEnvelope<ResultPublishedV1Payload | ResultPublishedV2Payload>);
    const p = upcasted.payload;
    const pubAt = new Date(p.publishedAt);

    await prisma.resultPublicationRead.upsert({
      where: { revision: p.revision },
      update: {
        publishedAt: pubAt,
        reason: p.reason,
        checksum: p.checksum
      },
      create: {
        revision: p.revision,
        examCycleId: p.examCycleId,
        publishedAt: pubAt,
        reason: p.reason,
        checksum: p.checksum
      }
    });

    const pipeline = !skipCache ? redis.pipeline() : null;

    for (const r of p.results) {
      const existing = await prisma.meritListEntry.findUnique({ where: { candidateId: r.candidateId } });
      // Out-of-order protection: never overwrite a newer revision with an older one
      if (existing && existing.revision > p.revision) {
        continue;
      }

      const extra = r as unknown as {
        previousRawMarks?: number | null;
        previousNormalised?: number | null;
        markDiff?: unknown;
      };

      const entry = await prisma.meritListEntry.upsert({
        where: { candidateId: r.candidateId },
        update: {
          shiftId: r.shiftId,
          rawMarks: r.rawMarks,
          previousRawMarks: extra.previousRawMarks ?? existing?.rawMarks ?? null,
          normalisedMarks: r.normalisedMarks,
          previousNormalised: extra.previousNormalised ?? existing?.normalisedMarks ?? null,
          wrongCount: r.wrongCount,
          dob: r.dob,
          rank: r.rank,
          selectedPost: r.selectedPost ?? null,
          departmentId: r.departmentId ?? null,
          keyVersion: r.keyVersion,
          normalisationVersion: r.normalisationVersion,
          sheetImageKey: r.sheetImageKey,
          revision: p.revision,
          reason: p.reason,
          publishedAt: pubAt,
          markDiffJson: (extra.markDiff ?? null) as object
        },
        create: {
          candidateId: r.candidateId,
          applicationNo: r.applicationNo,
          shiftId: r.shiftId,
          rawMarks: r.rawMarks,
          previousRawMarks: extra.previousRawMarks ?? null,
          normalisedMarks: r.normalisedMarks,
          previousNormalised: extra.previousNormalised ?? null,
          wrongCount: r.wrongCount,
          dob: r.dob,
          rank: r.rank,
          selectedPost: r.selectedPost ?? null,
          departmentId: r.departmentId ?? null,
          keyVersion: r.keyVersion,
          normalisationVersion: r.normalisationVersion,
          sheetImageKey: r.sheetImageKey,
          revision: p.revision,
          reason: p.reason,
          publishedAt: pubAt,
          markDiffJson: (extra.markDiff ?? null) as object
        }
      });

      if (pipeline) {
        pipeline.set(`pariksha:result:${r.applicationNo}`, JSON.stringify(entry), 'EX', 3600);
      }
    }

    if (pipeline) {
      await pipeline.exec();
    }
  }
}

// Public QR Code verification (Invariant 8 & 10: no personal details leaked)
app.get('/api/read/qr/:qrToken', async (req, res) => {
  const { qrToken } = req.params;
  const cached = await redis.get(`pariksha:qr:${qrToken}`);
  if (cached) {
    res.json(JSON.parse(cached));
    return;
  }

  const card = await prisma.admitCardRead.findUnique({ where: { qrToken } });
  if (!card) {
    res.status(404).json({ valid: false, status: 'UNKNOWN', reason: 'QR token not recognized' });
    return;
  }

  const payload = {
    valid: card.status === 'VALID',
    status: card.status,
    applicationNo: card.applicationNo,
    centreCode: card.centreCode,
    shiftId: card.shiftId,
    seatNumber: card.seatNumber,
    version: card.version,
    reason: card.invalidatedReason ?? null
  };
  await redis.set(`pariksha:qr:${qrToken}`, JSON.stringify(payload), 'EX', 3600);
  res.json(payload);
});

// Admit card status lookup (Scenario 6: works even while bulk generation is running)
app.get('/api/read/admit-status/:applicationNo', async (req, res) => {
  const cards = await prisma.admitCardRead.findMany({
    where: { applicationNo: req.params.applicationNo },
    orderBy: { version: 'desc' }
  });
  const validCard = cards.find((c) => c.status === 'VALID') ?? null;
  res.json({
    applicationNo: req.params.applicationNo,
    ready: Boolean(validCard),
    latestCard: cards[0] ?? null,
    validCard
  });
});

// High-throughput Result Lookup (Scenario 12 + Invariant 6 virtual clock gate)
app.get('/api/read/results/:applicationNo', async (req, res) => {
  const { applicationNo } = req.params;
  const now = await getSystemNow(redis, req);

  let resultObj: Record<string, unknown> | null = null;
  const cached = await redis.get(`pariksha:result:${applicationNo}`);
  if (cached) {
    resultObj = JSON.parse(cached) as Record<string, unknown>;
  } else {
    const dbRow = await prisma.meritListEntry.findUnique({ where: { applicationNo } });
    if (dbRow) {
      resultObj = dbRow as unknown as Record<string, unknown>;
      await redis.set(`pariksha:result:${applicationNo}`, JSON.stringify(dbRow), 'EX', 3600);
    }
  }

  if (!resultObj) {
    res.status(404).json({ error: 'Result not found' });
    return;
  }

  const publishedAt = new Date(String(resultObj.publishedAt));
  if (now.getTime() < publishedAt.getTime()) {
    res.status(403).json({
      error: 'Results are not yet live before the announced publication minute',
      publishedAt: publishedAt.toISOString(),
      currentSystemTime: now.toISOString()
    });
    return;
  }

  res.json(resultObj);
});

// Legacy v1 compatibility endpoint (Scenario 17)
app.get('/api/read/v1/results/:applicationNo', async (req, res) => {
  const dbRow = await prisma.meritListEntry.findUnique({ where: { applicationNo: req.params.applicationNo } });
  if (!dbRow) {
    res.status(404).json({ error: 'Result not found' });
    return;
  }
  const now = await getSystemNow(redis, req);
  if (now.getTime() < dbRow.publishedAt.getTime()) {
    res.status(403).json({ error: 'Not yet published' });
    return;
  }
  res.json(
    downcastResultPublishedToV1({
      examCycleId: 'CYCLE-2026',
      revision: dbRow.revision,
      publishedAt: dbRow.publishedAt.toISOString(),
      reason: dbRow.reason,
      publicationBatchId: 'v1-view',
      totalCandidates: 1,
      checksum: 'v1',
      results: [
        {
          candidateId: dbRow.candidateId,
          applicationNo: dbRow.applicationNo,
          shiftId: dbRow.shiftId,
          rawMarks: dbRow.rawMarks,
          normalisedMarks: dbRow.normalisedMarks,
          wrongCount: dbRow.wrongCount,
          dob: dbRow.dob,
          rank: dbRow.rank,
          selectedPost: dbRow.selectedPost,
          departmentId: dbRow.departmentId,
          keyVersion: dbRow.keyVersion,
          normalisationVersion: dbRow.normalisationVersion,
          sheetImageKey: dbRow.sheetImageKey
        }
      ]
    })
  );
});

// Merit list query (paginated)
app.get('/api/read/merit', async (req, res) => {
  const now = await getSystemNow(redis, req);
  const latestPub = await prisma.resultPublicationRead.findFirst({ orderBy: { revision: 'desc' } });
  if (!latestPub || now.getTime() < latestPub.publishedAt.getTime()) {
    res.status(403).json({
      error: 'Merit list not yet live',
      publishedAt: latestPub?.publishedAt?.toISOString() ?? null
    });
    return;
  }

  const limit = Math.min(Number(req.query.limit ?? 100), 1000);
  const offset = Math.max(Number(req.query.offset ?? 0), 0);
  const [entries, total] = await Promise.all([
    prisma.meritListEntry.findMany({ orderBy: { rank: 'asc' }, take: limit, skip: offset }),
    prisma.meritListEntry.count()
  ]);
  const publications = await prisma.resultPublicationRead.findMany({ orderBy: { revision: 'desc' } });

  res.json({ total, revision: latestPub.revision, publications, entries });
});

// Scenario 18: Delete merit list and rebuild deterministically from immutable event history!
app.post('/api/read/merit/delete', requireAuth(['ADMIN']), async (_req, res) => {
  await prisma.meritListEntry.deleteMany({});
  await prisma.resultPublicationRead.deleteMany({});
  const keys = await redis.keys('pariksha:result:*');
  if (keys.length > 0) {
    await redis.del(...keys);
  }
  res.json({ deleted: true });
});

app.post('/api/read/rebuild', requireAuth(['ADMIN']), async (_req, res) => {
  await prisma.meritListEntry.deleteMany({});
  await prisma.resultPublicationRead.deleteMany({});
  await prisma.admitCardRead.deleteMany({});
  const keys = await redis.keys('pariksha:result:*');
  if (keys.length > 0) await redis.del(...keys);

  const events = await prisma.domainEventLog.findMany({ orderBy: { seq: 'asc' } });
  for (const row of events) {
    await applyEventToReadModels({
      eventId: row.eventId,
      eventType: row.eventType,
      schemaVersion: row.schemaVersion === 2 ? 2 : 1,
      aggregateType: 'Replay',
      aggregateId: row.aggregateId,
      correlationId: row.correlationId,
      occurredAt: row.occurredAt.toISOString(),
      producer: 'replay',
      payload: row.payload
    });
  }

  const rebuiltCount = await prisma.meritListEntry.count();
  res.json({ rebuilt: true, replayedEvents: events.length, meritEntries: rebuiltCount });
});

// Event Consumer: stores immutable event in DomainEventLog + projects into read models
const eventsWorker = createWorkerWithDlq<EventEnvelope>({
  queueName: QUEUES.EVENTS_READMODEL,
  dlqQueueName: QUEUES.EVENTS_DLQ,
  connection: redis,
  dlqQueue: eventDlq,
  processor: async (job) => {
    const evt = job.data;
    const existing = await prisma.domainEventLog.findUnique({ where: { eventId: evt.eventId } });
    if (existing) return;

    await prisma.domainEventLog.create({
      data: {
        eventId: evt.eventId,
        eventType: evt.eventType,
        schemaVersion: evt.schemaVersion,
        aggregateId: evt.aggregateId,
        correlationId: evt.correlationId,
        payload: evt.payload as object,
        occurredAt: new Date(evt.occurredAt)
      }
    });

    await applyEventToReadModels(evt);
  }
});

async function start() {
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
