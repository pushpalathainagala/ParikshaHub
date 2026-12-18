import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { PrismaClient } from '../node_modules/.prisma/allocation-client/index.js';
import {
  EVENT_TYPES,
  QUEUES,
  SERVICE_EVENT_QUEUES,
  ObjectStorageClient,
  allocateSeatsDeterministic,
  correlationMiddleware,
  createQueue,
  createRedisConnection,
  createWorkerWithDlq,
  defaultJobOptions,
  getSystemNow,
  logStructured,
  reallocateCancelledCentre,
  recordTrace,
  requireAuth,
  startOutboxPoller,
  type AuthedRequest,
  type EventEnvelope,
  type SeatAssignment
} from '@pariksha/shared';

const SERVICE_NAME = 'allocation-admit';
const PORT = Number(process.env.PORT ?? 3002);

const prisma = new PrismaClient();
const redis = createRedisConnection(SERVICE_NAME);
const storage = new ObjectStorageClient();

const targetEventQueues = SERVICE_EVENT_QUEUES.filter((q) => q !== QUEUES.EVENTS_ALLOCATION).map((q) =>
  createQueue(q, redis)
);
const eventDlq = createQueue(QUEUES.EVENTS_DLQ, redis);
const allocationQueue = createQueue(QUEUES.ALLOCATION, redis);
const admitCardQueue = createQueue(QUEUES.ADMIT_CARD, redis);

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

// Setup districts, centres, and shifts (idempotent)
app.post('/api/allocation/setup', requireAuth(['ADMIN']), async (req, res) => {
  const { districts = [], centres = [], shifts = [] } = req.body as {
    districts?: Array<{ id: string; code: string; name: string }>;
    centres?: Array<{
      id?: string;
      centreCode: string;
      name: string;
      districtId: string;
      totalSeats: number;
      groundFloorSeats: number;
      scribeSeats: number;
    }>;
    shifts?: Array<{ id: string; name: string; examDate: string; shiftOrder: number }>;
  };

  for (const d of districts) {
    await prisma.district.upsert({
      where: { id: d.id },
      update: { code: d.code, name: d.name },
      create: d
    });
  }
  for (const s of shifts) {
    await prisma.examShift.upsert({
      where: { id: s.id },
      update: { name: s.name, examDate: s.examDate, shiftOrder: s.shiftOrder },
      create: s
    });
  }
  for (const c of centres) {
    await prisma.centre.upsert({
      where: { centreCode: c.centreCode },
      update: {
        name: c.name,
        districtId: c.districtId,
        totalSeats: c.totalSeats,
        groundFloorSeats: c.groundFloorSeats,
        scribeSeats: c.scribeSeats
      },
      create: {
        id: c.id,
        centreCode: c.centreCode,
        name: c.name,
        districtId: c.districtId,
        totalSeats: c.totalSeats,
        groundFloorSeats: c.groundFloorSeats,
        scribeSeats: c.scribeSeats
      }
    });
  }

  res.json({ ok: true, districts: districts.length, centres: centres.length, shifts: shifts.length });
});

app.get('/api/allocation/centres', async (_req, res) => {
  const centres = await prisma.centre.findMany({
    include: {
      district: true,
      allocations: {
        select: { shiftId: true, isGroundFloor: true, hasScribe: true }
      }
    },
    orderBy: { centreCode: 'asc' }
  });
  const shifts = await prisma.examShift.findMany({ orderBy: { shiftOrder: 'asc' } });
  const districts = await prisma.district.findMany({ orderBy: { code: 'asc' } });
  res.json({ centres, shifts, districts });
});

// Run deterministic seat allocation (Invariant 2 & 3, Scenario 2)
app.post('/api/allocation/run', requireAuth(['ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const mode = (req.body as { mode?: 'sync' | 'async' })?.mode ?? 'sync';

  if (mode === 'async') {
    const job = await allocationQueue.add(
      'run-allocation',
      { correlationId },
      defaultJobOptions(1, `alloc-${correlationId}`)
    );
    res.status(202).json({ status: 'QUEUED', jobId: job.id, correlationId });
    return;
  }

  const result = await executeDeterministicAllocation(correlationId);
  res.json(result);
});

export async function executeDeterministicAllocation(correlationId: string) {
  const [candidates, centres, shifts] = await Promise.all([
    prisma.candidateReplica.findMany({
      where: { feePaid: true },
      orderBy: [{ applicationTime: 'asc' }, { candidateId: 'asc' }]
    }),
    prisma.centre.findMany({ orderBy: { centreCode: 'asc' } }),
    prisma.examShift.findMany({ orderBy: { shiftOrder: 'asc' } })
  ]);

  const { assignments, unallocated } = allocateSeatsDeterministic(
    candidates.map((c) => ({
      candidateId: c.candidateId,
      applicationNo: c.applicationNo,
      applicationTime: c.applicationTime.toISOString(),
      districtPrefs: [c.districtPref1, c.districtPref2, c.districtPref3],
      needsGroundFloor: c.needsGroundFloor,
      needsScribe: c.needsScribe
    })),
    centres.map((c) => ({
      centreId: c.id,
      centreCode: c.centreCode,
      districtId: c.districtId,
      totalSeats: c.totalSeats,
      groundFloorSeats: c.groundFloorSeats,
      scribeSeats: c.scribeSeats,
      isCancelled: c.isCancelled
    })),
    shifts.map((s) => ({ shiftId: s.id, shiftOrder: s.shiftOrder }))
  );

  await prisma.$transaction(async (tx) => {
    await tx.seatAllocation.deleteMany({});
    const chunkSize = 500;
    for (let i = 0; i < assignments.length; i += chunkSize) {
      const chunk = assignments.slice(i, i + chunkSize);
      await tx.seatAllocation.createMany({
        data: chunk.map((a) => ({
          candidateId: a.candidateId,
          centreId: a.centreId,
          shiftId: a.shiftId,
          seatNumber: a.seatNumber,
          isGroundFloor: a.isGroundFloor,
          hasScribe: a.hasScribe,
          preferenceMatched: a.preferenceMatched,
          allocationVersion: 1
        }))
      });
    }

    await tx.outboxEvent.create({
      data: {
        eventType: EVENT_TYPES.ALLOCATION_COMPLETED,
        schemaVersion: 1,
        aggregateType: 'ExamCycle',
        aggregateId: 'CYCLE-2026',
        correlationId,
        payload: {
          allocatedCount: assignments.length,
          unallocatedCount: unallocated.length
        }
      }
    });
  });

  await recordTrace(redis, {
    correlationId,
    service: SERVICE_NAME,
    stage: 'allocation-completed',
    message: `Allocated ${assignments.length} candidates deterministically`,
    timestamp: new Date().toISOString()
  });

  return { allocatedCount: assignments.length, unallocatedCount: unallocated.length, assignments };
}

// Scenario 3: Centre cancels 3 days before exam -> surgical reallocation without disturbing others
app.post('/api/allocation/centres/:centreId/cancel', requireAuth(['ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const centreId = String(req.params.centreId);
  const reason = (req.body as { reason?: string })?.reason ?? 'Centre unavailable';

  const centre = await prisma.centre.findUnique({ where: { id: centreId } });
  if (!centre) {
    res.status(404).json({ error: 'Centre not found' });
    return;
  }

  const [existingRows, candidates, centres, shifts] = await Promise.all([
    prisma.seatAllocation.findMany(),
    prisma.candidateReplica.findMany(),
    prisma.centre.findMany({ orderBy: { centreCode: 'asc' } }),
    prisma.examShift.findMany({ orderBy: { shiftOrder: 'asc' } })
  ]);

  const existingAssignments: SeatAssignment[] = existingRows.map((r) => ({
    candidateId: r.candidateId,
    centreId: r.centreId,
    shiftId: r.shiftId,
    seatNumber: r.seatNumber,
    isGroundFloor: r.isGroundFloor,
    hasScribe: r.hasScribe,
    preferenceMatched: r.preferenceMatched
  }));

  const candMap = new Map(
    candidates.map((c) => [
      c.candidateId,
      {
        candidateId: c.candidateId,
        applicationNo: c.applicationNo,
        applicationTime: c.applicationTime.toISOString(),
        districtPrefs: [c.districtPref1, c.districtPref2, c.districtPref3] as [string, string, string],
        needsGroundFloor: c.needsGroundFloor,
        needsScribe: c.needsScribe
      }
    ])
  );

  const { untouched, reassigned, unallocated } = reallocateCancelledCentre(
    centreId,
    existingAssignments,
    candMap,
    centres.map((c) => ({
      centreId: c.id,
      centreCode: c.centreCode,
      districtId: c.districtId,
      totalSeats: c.totalSeats,
      groundFloorSeats: c.groundFloorSeats,
      scribeSeats: c.scribeSeats,
      isCancelled: c.isCancelled
    })),
    shifts.map((s) => ({ shiftId: s.id, shiftOrder: s.shiftOrder }))
  );

  const now = await getSystemNow(redis, req);
  const movedCandidateIds = reassigned.map((r) => r.candidateId);

  await prisma.$transaction(async (tx) => {
    await tx.centre.update({ where: { id: centreId }, data: { isCancelled: true } });

    for (const r of reassigned) {
      await tx.seatAllocation.update({
        where: { candidateId: r.candidateId },
        data: {
          centreId: r.centreId,
          shiftId: r.shiftId,
          seatNumber: r.seatNumber,
          preferenceMatched: r.preferenceMatched,
          allocationVersion: { increment: 1 }
        }
      });
    }

    // Invalidate previous admit cards for displaced candidates immediately (Invariant 8)
    const oldValidCards = await tx.admitCard.findMany({
      where: { candidateId: { in: movedCandidateIds }, status: 'VALID' }
    });

    if (oldValidCards.length > 0) {
      await tx.admitCard.updateMany({
        where: { id: { in: oldValidCards.map((c) => c.id) } },
        data: { status: 'INVALIDATED', invalidatedReason: `Centre ${centre.centreCode} cancelled: ${reason}` }
      });

      for (const oldCard of oldValidCards) {
        await tx.outboxEvent.create({
          data: {
            eventType: EVENT_TYPES.ADMIT_CARD_INVALIDATED,
            schemaVersion: 1,
            aggregateType: 'AdmitCard',
            aggregateId: oldCard.id,
            correlationId,
            occurredAt: now,
            payload: {
              admitCardId: oldCard.id,
              candidateId: oldCard.candidateId,
              qrToken: oldCard.qrToken,
              version: oldCard.version,
              status: 'INVALIDATED',
              reason: `Centre ${centre.centreCode} cancelled: ${reason}`
            }
          }
        });
      }
    }

    await tx.outboxEvent.create({
      data: {
        eventType: EVENT_TYPES.CENTRE_CANCELLED,
        schemaVersion: 1,
        aggregateType: 'Centre',
        aggregateId: centreId,
        correlationId,
        occurredAt: now,
        payload: {
          centreId,
          centreCode: centre.centreCode,
          reason,
          displacedCount: reassigned.length,
          untouchedCount: untouched.length
        }
      }
    });

    for (const r of reassigned) {
      const c = candMap.get(r.candidateId);
      await tx.outboxEvent.create({
        data: {
          eventType: EVENT_TYPES.CANDIDATE_REALLOCATED,
          schemaVersion: 1,
          aggregateType: 'SeatAllocation',
          aggregateId: r.candidateId,
          correlationId,
          occurredAt: now,
          payload: {
            candidateId: r.candidateId,
            applicationNo: c?.applicationNo,
            newCentreId: r.centreId,
            newShiftId: r.shiftId,
            seatNumber: r.seatNumber,
            reason: `Centre ${centre.centreCode} cancelled`
          }
        }
      });
    }
  });

  // Enqueue URGENT (priority 1) admit card reissuance for displaced candidates
  await Promise.all(
    reassigned.map((r) =>
      admitCardQueue.add(
        'issue-admit-card',
        {
          candidateId: r.candidateId,
          correlationId,
          reason: 'CENTRE_CANCELLED_REISSUE',
          priorityTag: 'URGENT'
        },
        defaultJobOptions(1, `admit-reissue-${r.candidateId}-${Date.now()}`)
      )
    )
  );

  res.json({
    cancelledCentreId: centreId,
    untouchedCount: untouched.length,
    reassignedCount: reassigned.length,
    unallocatedCount: unallocated.length,
    reassignedCandidateIds: movedCandidateIds
  });
});

// Scenario 4 & 6: Trigger bulk admit card generation in background with progress tracking
app.post('/api/allocation/admit-cards/generate-bulk', requireAuth(['ADMIN']), async (req: AuthedRequest, res) => {
  const correlationId = req.correlationId ?? crypto.randomUUID();
  const allocations = await prisma.seatAllocation.findMany({
    select: { candidateId: true, allocationVersion: true }
  });

  const run = await prisma.admitGenerationRun.create({
    data: { totalRequested: allocations.length, status: allocations.length === 0 ? 'COMPLETED' : 'RUNNING' }
  });

  // Enqueue bulk jobs with priority 10 (lower priority than urgent priority 1 jobs!)
  const chunkSize = 200;
  for (let i = 0; i < allocations.length; i += chunkSize) {
    const chunk = allocations.slice(i, i + chunkSize);
    await admitCardQueue.addBulk(
      chunk.map((a) => ({
        name: 'issue-admit-card',
        data: {
          candidateId: a.candidateId,
          runId: run.id,
          correlationId,
          priorityTag: 'BULK'
        },
        opts: defaultJobOptions(10, `admit-bulk-${run.id}-${a.candidateId}`)
      }))
    );
  }

  res.status(202).json({ runId: run.id, totalRequested: allocations.length, status: run.status });
});

app.get('/api/allocation/admit-cards/runs/:runId', async (req, res) => {
  const run = await prisma.admitGenerationRun.findUnique({ where: { id: String(req.params.runId) } });
  if (!run) {
    res.status(404).json({ error: 'Run not found' });
    return;
  }
  const issuedCount = await prisma.admitCard.count({ where: { status: 'VALID' } });
  res.json({ ...run, validAdmitCardsCount: issuedCount });
});

app.get(
  '/api/allocation/admit-cards/:candidateId/status',
  requireAuth(['CANDIDATE', 'ADMIN']),
  async (req: AuthedRequest, res) => {
    const candidateId = String(req.params.candidateId);
    if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    const [allocation, cards, latestRun] = await Promise.all([
      prisma.seatAllocation.findUnique({
        where: { candidateId },
        include: { centre: { include: { district: true } }, shift: true }
      }),
      prisma.admitCard.findMany({
        where: { candidateId },
        orderBy: { version: 'desc' }
      }),
      prisma.admitGenerationRun.findFirst({ orderBy: { createdAt: 'desc' } })
    ]);
    res.json({
      candidateId,
      allocated: Boolean(allocation),
      allocation,
      latestCard: cards[0] ?? null,
      history: cards,
      bulkGenerationStatus: latestRun
    });
  }
);

app.get(
  '/api/allocation/admit-cards/:candidateId/download',
  requireAuth(['CANDIDATE', 'ADMIN']),
  async (req: AuthedRequest, res) => {
    const candidateId = String(req.params.candidateId);
    if (req.user?.role === 'CANDIDATE' && req.user.candidateId !== candidateId) {
      res.status(403).json({ error: 'Access denied: cannot download another candidate admit card' });
      return;
    }
    const card = await prisma.admitCard.findFirst({
      where: { candidateId, status: 'VALID' },
      orderBy: { version: 'desc' }
    });
    if (!card) {
      res.status(404).json({ error: 'Admit card not yet generated or currently invalidated' });
      return;
    }
    const pdfBuf = await storage.getObjectBuffer(card.pdfKey);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="admit-${candidateId}-v${card.version}.pdf"`);
    res.send(pdfBuf);
  }
);

app.get('/api/allocation/stats', async (_req, res) => {
  const [candidatesCount, allocatedCount, validCardsCount, invalidatedCardsCount] = await Promise.all([
    prisma.candidateReplica.count(),
    prisma.seatAllocation.count(),
    prisma.admitCard.count({ where: { status: 'VALID' } }),
    prisma.admitCard.count({ where: { status: { in: ['INVALIDATED', 'REPLACED'] } } })
  ]);
  res.json({ candidatesCount, allocatedCount, validCardsCount, invalidatedCardsCount });
});

// Event Consumer: CandidateApplied, ExamFeePaid, CandidatePhotoUpdated
const eventsWorker = createWorkerWithDlq<EventEnvelope>({
  queueName: QUEUES.EVENTS_ALLOCATION,
  dlqQueueName: QUEUES.EVENTS_DLQ,
  connection: redis,
  dlqQueue: eventDlq,
  processor: async (job) => {
    const evt = job.data;
    const seen = await prisma.processedEvent.findUnique({ where: { eventId: evt.eventId } });
    if (seen) return;

    if (evt.eventType === EVENT_TYPES.CANDIDATE_APPLIED) {
      const p = evt.payload as {
        candidateId: string;
        applicationNo: string;
        name: string;
        dob: string;
        needsGroundFloor: boolean;
        needsScribe: boolean;
        districtPrefs: [string, string, string];
        applicationTime: string;
        photoKey?: string;
        photoVersion?: number;
        feeWaiverEligible?: boolean;
      };
      await prisma.$transaction(async (tx) => {
        await tx.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
        await tx.candidateReplica.upsert({
          where: { candidateId: p.candidateId },
          update: {
            name: p.name,
            photoKey: p.photoKey,
            photoVersion: p.photoVersion ?? 1
          },
          create: {
            candidateId: p.candidateId,
            applicationNo: p.applicationNo,
            name: p.name,
            dob: p.dob,
            needsGroundFloor: p.needsGroundFloor,
            needsScribe: p.needsScribe,
            districtPref1: p.districtPrefs[0],
            districtPref2: p.districtPrefs[1],
            districtPref3: p.districtPrefs[2],
            applicationTime: new Date(p.applicationTime),
            photoKey: p.photoKey,
            photoVersion: p.photoVersion ?? 1,
            feePaid: Boolean(p.feeWaiverEligible)
          }
        });
      });
    } else if (evt.eventType === EVENT_TYPES.EXAM_FEE_PAID) {
      const p = evt.payload as { candidateId: string };
      await prisma.$transaction(async (tx) => {
        await tx.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
        await tx.candidateReplica.updateMany({
          where: { candidateId: p.candidateId },
          data: { feePaid: true }
        });
      });
    } else if (evt.eventType === EVENT_TYPES.CANDIDATE_PHOTO_UPDATED) {
      const p = evt.payload as { candidateId: string; photoKey: string; photoVersion: number };
      const allocation = await prisma.$transaction(async (tx) => {
        await tx.processedEvent.create({ data: { eventId: evt.eventId, eventType: evt.eventType } });
        await tx.candidateReplica.updateMany({
          where: { candidateId: p.candidateId },
          data: { photoKey: p.photoKey, photoVersion: p.photoVersion }
        });
        return tx.seatAllocation.findUnique({ where: { candidateId: p.candidateId } });
      });

      // Scenario 5: Jump ahead of bulk run with urgent priority 1!
      if (allocation) {
        await admitCardQueue.add(
          'issue-admit-card',
          {
            candidateId: p.candidateId,
            correlationId: evt.correlationId,
            reason: 'PHOTO_UPDATED_URGENT',
            priorityTag: 'URGENT'
          },
          defaultJobOptions(1, `admit-photo-${p.candidateId}-v${p.photoVersion}`)
        );
      }
    }
  }
});

async function seedDefaultsIfEmpty() {
  const shiftCount = await prisma.examShift.count();
  if (shiftCount === 0) {
    await prisma.examShift.createMany({
      data: [
        { id: 'SHIFT-1', name: 'Day 1 Morning (09:30 - 12:00)', examDate: '2026-12-26', shiftOrder: 1 },
        { id: 'SHIFT-2', name: 'Day 1 Afternoon (14:30 - 17:00)', examDate: '2026-12-26', shiftOrder: 2 },
        { id: 'SHIFT-3', name: 'Day 2 Morning (09:30 - 12:00)', examDate: '2026-12-27', shiftOrder: 3 }
      ]
    });
  }
  const distCount = await prisma.district.count();
  if (distCount === 0) {
    const districts = Array.from({ length: 30 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, '0');
      return { id: `DIST-${n}`, code: `D${n}`, name: `Saptagiri District ${n}` };
    });
    await prisma.district.createMany({ data: districts });

    const centres = [];
    for (let i = 0; i < 30; i++) {
      const distId = districts[i].id;
      for (let c = 1; c <= 2; c++) {
        const code = `CTR-${String(i + 1).padStart(2, '0')}-${c}`;
        centres.push({
          centreCode: code,
          name: `${districts[i].name} Govt Exam Centre ${c}`,
          districtId: distId,
          totalSeats: c === 1 ? 300 : 450,
          groundFloorSeats: 50,
          scribeSeats: 20
        });
      }
    }
    await prisma.centre.createMany({ data: centres });
  }
}

async function start() {
  await storage.ensureBucket();
  await seedDefaultsIfEmpty();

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
