import type { Redis } from 'ioredis';
import type { PrismaClient } from '../node_modules/.prisma/allocation-client/index.js';
import { EVENT_TYPES, allocateSeatsDeterministic, recordTrace } from '@pariksha/shared';

export async function executeDeterministicAllocation(
  prisma: PrismaClient,
  redis: Redis,
  serviceName: string,
  correlationId: string
) {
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
    service: serviceName,
    stage: 'allocation-completed',
    message: `Allocated ${assignments.length} candidates deterministically`,
    timestamp: new Date().toISOString()
  });

  return { allocatedCount: assignments.length, unallocatedCount: unallocated.length, assignments };
}
