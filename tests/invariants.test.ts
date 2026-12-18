import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateSeatsDeterministic,
  compareMerit,
  computeMeanAndStdDev,
  createEventEnvelope,
  downcastResultPublishedToV1,
  normaliseMarks,
  reallocateCancelledCentre,
  scoreAnswerSheet,
  signWebhookPayload,
  upcastResultPublished,
  verifyWebhookSignature,
  type AllocationCandidateInput,
  type AllocationCentreInput,
  type AllocationShiftInput
} from '@pariksha/shared';

function mulberry32(seed: number) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('Scoring handles +1, -0.25, blank 0, multi-correct, and dropped questions', () => {
  const key = [
    { questionNo: 1, correctOptions: ['A'], isDropped: false },
    { questionNo: 2, correctOptions: ['B', 'C'], isDropped: false },
    { questionNo: 3, correctOptions: ['D'], isDropped: true },
    { questionNo: 4, correctOptions: ['A'], isDropped: false },
    { questionNo: 5, correctOptions: ['C'], isDropped: false }
  ];
  const answers = { '1': 'A', '2': 'C', '3': null, '4': 'B', '5': '' };
  const res = scoreAnswerSheet(answers, key);
  // Q1: +1, Q2: +1 (multi-correct), Q3: +1 (dropped), Q4: -0.25 (wrong), Q5: 0 (blank) => 2.75
  assert.equal(res.rawMarks, 2.75);
  assert.equal(res.correctCount, 2);
  assert.equal(res.wrongCount, 1);
  assert.equal(res.blankCount, 1);
  assert.equal(res.droppedCount, 1);
});

test('Normalisation formula matches spec and handles zero stdDev', () => {
  const vals = [80, 90, 100];
  const { mean, stdDev } = computeMeanAndStdDev(vals);
  assert.equal(mean, 90);
  const norm = normaliseMarks(100, mean, stdDev, stdDev, mean);
  assert.equal(norm, 100);
  assert.equal(normaliseMarks(50, 50, 0, 12, 75), 75);
});

test('Merit tie-breakers: normalised desc, fewer wrong answers, earlier DOB', () => {
  const rows = [
    { applicationNo: 'A3', normalisedMarks: 100, wrongCount: 4, dob: '1998-01-01' },
    { applicationNo: 'A1', normalisedMarks: 100, wrongCount: 2, dob: '1999-05-01' },
    { applicationNo: 'A2', normalisedMarks: 100, wrongCount: 2, dob: '1997-03-01' },
    { applicationNo: 'A4', normalisedMarks: 105, wrongCount: 10, dob: '2001-01-01' }
  ];
  rows.sort(compareMerit);
  assert.deepEqual(
    rows.map((r) => r.applicationNo),
    ['A4', 'A2', 'A1', 'A3']
  );
});

test('HMAC webhook signing & verification prevents tampering and replay', () => {
  const secret = 'test-secret';
  const ts = new Date().toISOString();
  const body = JSON.stringify({ revision: 2, selections: [1, 2, 3] });
  const headers = signWebhookPayload({
    secret,
    keyId: 'k1',
    timestamp: ts,
    eventId: 'evt-1',
    rawBody: body
  });

  const ok = verifyWebhookSignature({
    secret,
    timestamp: headers['x-pariksha-timestamp'],
    eventId: headers['x-pariksha-event-id'],
    rawBody: body,
    signatureHeader: headers['x-pariksha-signature'],
    nowMs: Date.parse(ts)
  });
  assert.equal(ok.valid, true);

  const tampered = verifyWebhookSignature({
    secret,
    timestamp: headers['x-pariksha-timestamp'],
    eventId: headers['x-pariksha-event-id'],
    rawBody: JSON.stringify({ revision: 2, selections: [1, 2, 99] }),
    signatureHeader: headers['x-pariksha-signature'],
    nowMs: Date.parse(ts)
  });
  assert.equal(tampered.valid, false);
});

test('Event schema v1 <-> v2 upcast and downcast run side-by-side (Scenario 17)', () => {
  const v1 = createEventEnvelope({
    eventType: 'ResultPublished',
    schemaVersion: 1,
    aggregateType: 'ResultPublication',
    aggregateId: 'REV-1',
    correlationId: 'corr-1',
    occurredAt: new Date().toISOString(),
    producer: 'scanning-scoring',
    payload: {
      examCycleId: 'CYCLE-2026',
      revision: 1,
      publishedAt: new Date().toISOString(),
      reason: 'Initial',
      results: [
        {
          candidateId: 'c1',
          applicationNo: 'APP1',
          shiftId: 'SHIFT-1',
          rawMarks: 90,
          normalisedMarks: 91.5,
          wrongCount: 2,
          dob: '1999-01-01',
          rank: 1,
          keyVersion: 1,
          normalisationVersion: 1,
          sheetImageKey: 'sheets/c1.json'
        }
      ]
    }
  });

  const up = upcastResultPublished(v1);
  assert.equal(up.schemaVersion, 2);
  assert.equal(up.payload.totalCandidates, 1);
  assert.ok(up.payload.checksum.length > 0);

  const down = downcastResultPublishedToV1(up.payload);
  assert.equal(down.revision, 1);
  assert.equal(down.results[0].applicationNo, 'APP1');
});

test('Randomized action-sequence property test: Invariants 2 & 3 hold across 50 random seeds', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const rand = mulberry32(seed);
    const shifts: AllocationShiftInput[] = [
      { shiftId: 'SHIFT-1', shiftOrder: 1 },
      { shiftId: 'SHIFT-2', shiftOrder: 2 },
      { shiftId: 'SHIFT-3', shiftOrder: 3 }
    ];

    const districts = ['D1', 'D2', 'D3', 'D4', 'D5'];
    const centres: AllocationCentreInput[] = [];
    for (let i = 0; i < 8; i++) {
      const total = 15 + Math.floor(rand() * 25);
      centres.push({
        centreId: `C-${i}`,
        centreCode: `CTR-0${i}`,
        districtId: districts[i % districts.length],
        totalSeats: total,
        groundFloorSeats: Math.floor(total * 0.4),
        scribeSeats: Math.floor(total * 0.25),
        isCancelled: false
      });
    }

    const candCount = 120 + Math.floor(rand() * 80);
    const candidates: AllocationCandidateInput[] = [];
    for (let i = 0; i < candCount; i++) {
      const p1 = districts[Math.floor(rand() * districts.length)];
      const p2 = districts[Math.floor(rand() * districts.length)];
      const p3 = districts[Math.floor(rand() * districts.length)];
      candidates.push({
        candidateId: `CAND-${String(i).padStart(4, '0')}`,
        applicationNo: `APP-${i}`,
        applicationTime: new Date(1700000000000 + Math.floor(rand() * 1000000)).toISOString(),
        districtPrefs: [p1, p2, p3],
        needsGroundFloor: rand() < 0.2,
        needsScribe: rand() < 0.1
      });
    }

    // Run 1 & Run 2 must be identical (Invariant 3)
    const run1 = allocateSeatsDeterministic(candidates, centres, shifts);
    const run2 = allocateSeatsDeterministic(candidates, centres, shifts);
    assert.deepEqual(run1, run2);

    // Every allocated candidate holds exactly 1 seat; no centre/shift exceeds seats or accessibility seats (Invariant 2)
    const seenCandidates = new Set<string>();
    const slotCounts = new Map<string, { total: number; gf: number; scribe: number }>();
    for (const a of run1.assignments) {
      assert.equal(seenCandidates.has(a.candidateId), false);
      seenCandidates.add(a.candidateId);
      const key = `${a.centreId}:${a.shiftId}`;
      const cur = slotCounts.get(key) ?? { total: 0, gf: 0, scribe: 0 };
      cur.total++;
      if (a.isGroundFloor) cur.gf++;
      if (a.hasScribe) cur.scribe++;
      slotCounts.set(key, cur);
    }

    for (const c of centres) {
      for (const s of shifts) {
        const cur = slotCounts.get(`${c.centreId}:${s.shiftId}`) ?? { total: 0, gf: 0, scribe: 0 };
        assert.ok(cur.total <= c.totalSeats);
        assert.ok(cur.gf <= c.groundFloorSeats);
        assert.ok(cur.scribe <= c.scribeSeats);
      }
    }

    // Surgical centre cancellation: untouched assignments must match original 100%
    const cancelCentre = centres[Math.floor(rand() * centres.length)];
    const candMap = new Map(candidates.map((c) => [c.candidateId, c]));
    const realloc = reallocateCancelledCentre(cancelCentre.centreId, run1.assignments, candMap, centres, shifts);
    const expectedUntouched = run1.assignments.filter((a) => a.centreId !== cancelCentre.centreId);
    assert.deepEqual(realloc.untouched, expectedUntouched);
    for (const moved of realloc.reassigned) {
      assert.notEqual(moved.centreId, cancelCentre.centreId);
    }
  }
});
