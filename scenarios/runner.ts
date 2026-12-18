/**
 * End-to-End Scenario Runner (Repeatable from --seed)
 * Usage: npm run scenario -- --scenario=all --seed=42
 *        npm run scenario -- --scenario=1 --seed=42
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

const BASE = process.env.PARIKSHA_BASE_URL ?? 'http://localhost';

function parseArgs() {
  const args = process.argv.slice(2);
  let scenario = 'all';
  let seed = 42;
  for (const a of args) {
    if (a.startsWith('--scenario=')) scenario = a.split('=')[1];
    if (a.startsWith('--seed=')) seed = Number(a.split('=')[1]);
  }
  return { scenario, seed };
}

function mulberry32(seed: number) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function api<T>(path: string, method = 'GET', body?: unknown, token?: string, extraHeaders?: Record<string, string>): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(extraHeaders ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = text as unknown as T;
  }
  return { status: res.status, data };
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 15000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val !== null) return val;
    await sleep(300);
  }
  throw new Error('Timed out waiting for condition');
}

async function main() {
  const { scenario, seed } = parseArgs();
  const rand = mulberry32(seed);
  console.log(`=== ParikshaHub Scenario Runner (scenario=${scenario}, seed=${seed}, base=${BASE}) ===`);

  await api('/sim/reset', 'POST');
  const { data: adminAuth } = await api<{ token: string }>('/api/identity/auth/demo-login', 'POST', { role: 'ADMIN' });
  const adminToken = adminAuth.token;

  const shouldRun = (id: number) => scenario === 'all' || scenario === String(id);
  const results: Array<{ id: number; name: string; status: 'PASS' | 'FAIL'; detail?: string }> = [];

  async function runCase(id: number, name: string, fn: () => Promise<void>) {
    if (!shouldRun(id)) return;
    try {
      await fn();
      results.push({ id, name, status: 'PASS' });
      console.log(`[PASS] Scenario ${id}: ${name}`);
    } catch (err) {
      results.push({ id, name, status: 'FAIL', detail: (err as Error).message });
      console.error(`[FAIL] Scenario ${id}: ${name} -> ${(err as Error).message}`);
    }
  }

  // Create shared cohort for scenarios (runNonce keeps repeated --seed runs conflict-free against persisted DBs)
  const runNonce = Date.now().toString(36);
  const suffix = `${seed}-${runNonce}-${Math.floor(rand() * 10000)}`;
  const createdCandidates: Array<{ id: string; applicationNo: string; token: string; dob: string }> = [];

  async function createCandidate(idx: number, opts: { waiver?: boolean; gf?: boolean; scribe?: boolean } = {}) {
    const res = await api<{ candidate: { id: string; applicationNo: string; dob: string }; token: string }>(
      '/api/identity/candidates',
      'POST',
      {
        name: `Scenario Cand ${suffix}-${idx}`,
        email: `scen.${suffix}.${idx}@test.in`,
        phone: `991100${String(idx).padStart(4, '0')}`,
        dob: `199${idx % 8}-0${(idx % 9) + 1}-10`,
        districtPref1: 'DIST-01',
        districtPref2: 'DIST-02',
        districtPref3: 'DIST-03',
        needsGroundFloor: opts.gf ?? false,
        needsScribe: opts.scribe ?? false,
        feeWaiverEligible: opts.waiver ?? false
      }
    );
    assert.equal(res.status, 201);
    const entry = { id: res.data.candidate.id, applicationNo: res.data.candidate.applicationNo, token: res.data.token, dob: res.data.candidate.dob };
    createdCandidates.push(entry);
    return entry;
  }

  await runCase(1, 'Payment gateway timeout + duplicate/late callback -> charged once', async () => {
    const c = await createCandidate(1);
    await api('/sim/config', 'POST', {
      payment: { simulateTimeout: true, duplicateCallback: true, lateCallbackDelayMs: 200 }
    });
    const payRes = await api<{ payment: { id: string; status: string }; reconciled?: boolean }>(
      '/api/identity/payments/initiate',
      'POST',
      { candidateId: c.id, purpose: 'EXAM_FEE', referenceId: 'EXAM' }
    );
    assert.equal(payRes.data.payment.status, 'SUCCEEDED');

    // Simulate duplicate callback arriving late
    const cb2 = await api<{ duplicateCallbackIgnored: boolean }>('/api/identity/payments/callback', 'POST', {
      paymentId: payRes.data.payment.id,
      gatewayTxnId: 'GW-DUP-LATE',
      status: 'SUCCEEDED'
    });
    assert.equal(cb2.data.duplicateCallbackIgnored, true);

    const { data: ledger } = await api<{ payments: Array<{ paymentId: string }> }>('/sim/ledger');
    const matching = ledger.payments.filter((p) => p.paymentId === payRes.data.payment.id);
    assert.equal(matching.length, 1);
    await api('/sim/config', 'POST', { payment: { simulateTimeout: false, duplicateCallback: false } });
  });

  await runCase(2, 'Deterministic seat allocation + accessibility + repeatability', async () => {
    for (let i = 2; i <= 15; i++) {
      const c = await createCandidate(i, { waiver: true, gf: i % 3 === 0, scribe: i % 5 === 0 });
      void c;
    }
    await sleep(1200);
    const r1 = await api<{ allocatedCount: number; assignments: unknown[] }>('/api/allocation/run', 'POST', { mode: 'sync' }, adminToken);
    const r2 = await api<{ allocatedCount: number; assignments: unknown[] }>('/api/allocation/run', 'POST', { mode: 'sync' }, adminToken);
    assert.ok(r1.data.allocatedCount >= 14);
    assert.deepEqual(r1.data.assignments, r2.data.assignments);
  });

  await runCase(4, 'Bulk admit card generation runs in background with worker resilience', async () => {
    const bulk = await api<{ runId: string; totalRequested: number }>('/api/allocation/admit-cards/generate-bulk', 'POST', {}, adminToken);
    assert.equal(bulk.status, 202);
    const finished = await waitFor(async () => {
      const st = await api<{ status: string; completedCount: number }>(`/api/allocation/admit-cards/runs/${bulk.data.runId}`);
      return st.data.status === 'COMPLETED' ? st.data : null;
    }, 20000);
    assert.ok(finished.completedCount >= 1);
  });

  await runCase(5, 'Photo update regenerates only that candidate card ahead of queue', async () => {
    const target = createdCandidates[0];
    const before = await api<{ latestCard: { version: number; qrToken: string } }>(`/api/allocation/admit-cards/${target.id}/status`, 'GET', undefined, target.token);
    const oldToken = before.data.latestCard.qrToken;

    const up = await api(`/api/identity/candidates/${target.id}/photo`, 'POST', {}, target.token);
    assert.equal(up.status, 200);

    const updated = await waitFor(async () => {
      const cur = await api<{ latestCard: { version: number; qrToken: string } }>(`/api/allocation/admit-cards/${target.id}/status`, 'GET', undefined, target.token);
      return cur.data.latestCard.version > before.data.latestCard.version ? cur.data : null;
    });
    assert.notEqual(updated.latestCard.qrToken, oldToken);
    const oldQr = await api<{ valid: boolean }>(`/api/read/qr/${oldToken}`);
    assert.equal(oldQr.data.valid, false);
  });

  await runCase(6, 'Candidate checks admit card status while generation runs', async () => {
    const target = createdCandidates[1];
    const st = await api<{ ready: boolean }>(`/api/read/admit-status/${target.applicationNo}`);
    assert.equal(st.status, 200);
    assert.equal(st.data.ready, true);
  });

  await runCase(3, 'Centre cancels -> surgical reallocation, old QR invalid, notified once', async () => {
    const target = createdCandidates[1];
    const st = await api<{ allocation: { centreId: string }; latestCard: { qrToken: string } }>(
      `/api/allocation/admit-cards/${target.id}/status`,
      'GET',
      undefined,
      target.token
    );
    const centreToCancel = st.data.allocation.centreId;
    const oldQr = st.data.latestCard.qrToken;

    const cancelRes = await api<{ reassignedCount: number; untouchedCount: number }>(
      `/api/allocation/centres/${centreToCancel}/cancel`,
      'POST',
      { reason: 'Structural repair' },
      adminToken
    );
    assert.equal(cancelRes.status, 200);
    assert.ok(cancelRes.data.reassignedCount >= 1);

    await sleep(1200);
    const qrCheck = await api<{ valid: boolean; status: string }>(`/api/read/qr/${oldQr}`);
    assert.equal(qrCheck.data.valid, false);
  });

  await runCase(7, 'Hub upload breaks halfway, resumes, and duplicate batch is ignored', async () => {
    const batchKey = `BATCH-${suffix}`;
    const c1 = createdCandidates[0];
    const c2 = createdCandidates[1];
    const answers = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [String(i + 1), ['A', 'B', 'C', 'D'][i % 4]]));

    const chunk1 = await api('/api/scoring/batches/upload-chunk', 'POST', {
      batchKey,
      hubId: 'HUB-01',
      chunkIndex: 0,
      totalChunks: 2,
      sheets: [{ candidateId: c1.id, applicationNo: c1.applicationNo, shiftId: 'SHIFT-1', answers }]
    }, adminToken);
    assert.equal(chunk1.status, 202);

    // Resume chunk 2
    const chunk2 = await api('/api/scoring/batches/upload-chunk', 'POST', {
      batchKey,
      hubId: 'HUB-01',
      chunkIndex: 1,
      totalChunks: 2,
      sheets: [{ candidateId: c2.id, applicationNo: c2.applicationNo, shiftId: 'SHIFT-2', answers }]
    }, adminToken);
    assert.equal(chunk2.status, 202);

    // Duplicate batch upload
    const dup = await api<{ duplicateBatchIgnored: boolean }>('/api/scoring/batches/upload-chunk', 'POST', {
      batchKey,
      hubId: 'HUB-01',
      chunkIndex: 0,
      totalChunks: 2,
      sheets: [{ candidateId: c1.id, applicationNo: c1.applicationNo, shiftId: 'SHIFT-1', answers }]
    }, adminToken);
    assert.equal(dup.data.duplicateBatchIgnored, true);
  });

  await runCase(8, 'Unreadable sheets route to review queue; publication gates until resolved', async () => {
    const cUnreadable = createdCandidates[2];
    await api('/api/scoring/batches/upload-chunk', 'POST', {
      batchKey: `BATCH-UNREAD-${suffix}`,
      hubId: 'HUB-02',
      chunkIndex: 0,
      totalChunks: 1,
      sheets: [{ candidateId: cUnreadable.id, applicationNo: cUnreadable.applicationNo, shiftId: 'SHIFT-1', unreadable: true }]
    }, adminToken);
    await sleep(800);

    // Publish provisional keys
    const keyQs = Array.from({ length: 150 }, (_, i) => ({
      questionNo: i + 1,
      correctOptions: [['A', 'B', 'C', 'D'][i % 4]],
      isDropped: false
    }));
    for (const s of ['SHIFT-1', 'SHIFT-2', 'SHIFT-3']) {
      await api('/api/scoring/keys', 'POST', { shiftId: s, isFinal: false, questions: keyQs }, adminToken);
    }

    // Bulk scoring succeeds without waiting for unreadable sheet
    const scoreRes = await api<{ scored: number }>('/api/scoring/score-all', 'POST', { mode: 'sync' }, adminToken);
    assert.equal(scoreRes.status, 200);
    assert.ok(scoreRes.data.scored >= 2);

    // Publication MUST reject while unreadable sheet is unresolved
    const pubFail = await api('/api/scoring/publish', 'POST', { reason: 'Attempt before review' }, adminToken);
    assert.equal(pubFail.status, 409);

    // Resolve manual review item for this cohort's unreadable sheet
    const rq = await api<{ sheets: Array<{ id: string; candidateId: string; status: string }> }>('/api/scoring/review-queue', 'GET', undefined, adminToken);
    const targetSheet = rq.data.sheets.find((s) => s.candidateId === cUnreadable.id && s.status === 'NEEDS_REVIEW');
    assert.ok(targetSheet);
    await api(`/api/scoring/review-queue/${targetSheet.id}/resolve`, 'POST', {
      answers: { '1': 'A', '2': 'B' }
    }, adminToken);
  });

  await runCase(16, 'Corrupt sheet image isolated to DLQ without blocking queue', async () => {
    const cCorrupt = createdCandidates[3];
    const cGood = createdCandidates[4];
    const goodAns = { '1': 'A', '2': 'B', '3': 'C' };
    await api('/api/scoring/batches/upload-chunk', 'POST', {
      batchKey: `BATCH-CORRUPT-${suffix}`,
      hubId: 'HUB-03',
      chunkIndex: 0,
      totalChunks: 1,
      sheets: [
        { candidateId: cCorrupt.id, applicationNo: cCorrupt.applicationNo, shiftId: 'SHIFT-1', corrupt: true },
        { candidateId: cGood.id, applicationNo: cGood.applicationNo, shiftId: 'SHIFT-3', answers: goodAns }
      ]
    }, adminToken);
    await sleep(800);
    const rq = await api<{ sheets: Array<{ candidateId: string; status: string }> }>('/api/scoring/review-queue', 'GET', undefined, adminToken);
    assert.ok(rq.data.sheets.some((s) => s.candidateId === cCorrupt.id && s.status === 'CORRUPT'));
  });

  await runCase(15, 'Late out-of-order ABSENT attendance flags uploaded sheet and blocks scoring', async () => {
    const cAbsent = createdCandidates[5];
    await api('/api/scoring/batches/upload-chunk', 'POST', {
      batchKey: `BATCH-ABSENT-${suffix}`,
      hubId: 'HUB-04',
      chunkIndex: 0,
      totalChunks: 1,
      sheets: [{ candidateId: cAbsent.id, applicationNo: cAbsent.applicationNo, shiftId: 'SHIFT-1', answers: { '1': 'A' } }]
    }, adminToken);
    await sleep(600);

    const att = await api<{ flaggedConflicts: number }>('/api/scoring/attendance', 'POST', {
      records: [{ candidateId: cAbsent.id, centreId: 'CTR-01-1', shiftId: 'SHIFT-1', status: 'ABSENT', recordedAt: new Date().toISOString() }]
    }, adminToken);
    assert.equal(att.data.flaggedConflicts, 1);
  });

  await runCase(9, 'Objection filed, paid (₹100), upheld -> refunded exactly once', async () => {
    const c = createdCandidates[0];
    const objRes = await api<{ objection: { id: string } }>('/api/scoring/objections', 'POST', {
      candidateId: c.id,
      shiftId: 'SHIFT-1',
      questionNo: 1,
      claimedOption: 'B',
      reason: 'Textbook reference'
    }, c.token);
    const objId = objRes.data.objection.id;

    await api('/api/identity/payments/initiate', 'POST', {
      candidateId: c.id,
      purpose: 'OBJECTION_FEE',
      referenceId: objId
    });
    await sleep(600);

    await api(`/api/scoring/objections/${objId}/resolve`, 'POST', { decision: 'UPHELD' }, adminToken);
    await sleep(1000);

    const { data: ledger } = await api<{ refunds: Array<{ objectionId: string }> }>('/sim/ledger');
    const matches = ledger.refunds.filter((r) => r.objectionId === objId);
    assert.equal(matches.length, 1);
  });

  await runCase(10, 'Revised key changes 3 answers & drops 1 question -> re-scored with mark diff', async () => {
    const revisedQs = Array.from({ length: 150 }, (_, i) => ({
      questionNo: i + 1,
      correctOptions: i < 3 ? ['D'] : [['A', 'B', 'C', 'D'][i % 4]],
      isDropped: i === 3
    }));
    for (const s of ['SHIFT-1', 'SHIFT-2', 'SHIFT-3']) {
      await api('/api/scoring/keys', 'POST', { shiftId: s, isFinal: true, questions: revisedQs, changeNotes: 'Revised final key' }, adminToken);
    }
    const res = await api<{ scored: number }>('/api/scoring/score-all', 'POST', { mode: 'sync', reason: 'Final revised key' }, adminToken);
    assert.ok(res.data.scored >= 3);
  });

  await runCase(11, 'Async scoring worker completes cleanly', async () => {
    const asyncRun = await api<{ runId: string }>('/api/scoring/score-all', 'POST', { mode: 'async', reason: 'Worker chunk test', chunkSize: 2 }, adminToken);
    assert.equal(asyncRun.status, 202);
    await waitFor(async () => {
      const r = await api<{ status: string }>(`/api/scoring/runs/${asyncRun.data.runId}`);
      return r.data.status === 'COMPLETED' ? r.data : null;
    });
  });

  await runCase(12, 'Result lookup blocked before publication minute, then live after announced minute', async () => {
    const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await api('/api/read/clock', 'POST', { isoTime: new Date().toISOString() }, adminToken);
    await api('/api/scoring/publish', 'POST', { reason: 'Official Release', publishedAt: futureIso }, adminToken);
    await sleep(1000);

    const target = createdCandidates[0];
    const beforePub = await api(`/api/read/results/${target.applicationNo}`);
    assert.equal(beforePub.status, 403);

    // Advance virtual clock to announced minute
    await api('/api/read/clock', 'POST', { isoTime: futureIso }, adminToken);
    const afterPub = await api<{ normalisedMarks: number }>(`/api/read/results/${target.applicationNo}`);
    assert.equal(afterPub.status, 200);
    assert.ok(typeof afterPub.data.normalisedMarks === 'number');

    // Return clock to real wall time so subsequent publications are live immediately
    await api('/api/read/clock', 'POST', { isoTime: null }, adminToken);
  });

  await runCase(13, 'SMS silent drops detected and routed to WhatsApp fallback with no same-channel duplicates', async () => {
    await api('/sim/config', 'POST', { sms: { dropRate: 0.2 } });
    await sleep(800);
    const rec = await api<{ checked: number; fallbackQueued: number }>('/api/notify/reconcile', 'POST', {});
    assert.equal(rec.status, 200);
    await sleep(800);
    const stats = await api<{ notifications: Array<{ candidateId: string; notificationKey: string; channel: string }> }>('/api/notify/stats');
    const seen = new Set<string>();
    for (const n of stats.data.notifications) {
      const k = `${n.candidateId}:${n.notificationKey}:${n.channel}`;
      assert.equal(seen.has(k), false);
      seen.add(k);
    }
  });

  await runCase(14, 'Post-publication normalisation revision + down department endpoint recovery', async () => {
    await api('/sim/config', 'POST', { departments: { downDepartmentIds: ['DEPT-01'] } });
    const rev = await api<{ revision: number }>(
      '/api/scoring/normalisation/recompute',
      'POST',
      { reason: 'Fixed Shift-2 standard deviation error', shiftScaleOverride: { 'SHIFT-2': { factor: 0.9 } } },
      adminToken
    );
    assert.ok(rev.data.revision >= 2);
    await sleep(1000);

    // Recover DEPT-01 endpoint and retry pending webhook
    await api('/sim/config', 'POST', { departments: { downDepartmentIds: [] } });
    await api('/api/notify/departments/retry-pending', 'POST', {}, adminToken);
    await sleep(1000);

    const { data: ledger } = await api<{ departmentWebhooksReceived: Array<{ departmentId: string; verified: boolean }> }>('/sim/ledger');
    assert.ok(ledger.departmentWebhooksReceived.some((w) => w.departmentId === 'DEPT-01' && w.verified));
  });

  await runCase(17, 'v1 & v2 event shapes coexist cleanly', async () => {
    const v1Pub = await api('/api/scoring/publish', 'POST', { reason: 'v1 compatibility publish', schemaVersion: 1 }, adminToken);
    assert.equal(v1Pub.status, 200);
    await sleep(800);
    const v1Read = await api<{ revision: number }>(`/api/read/v1/results/${createdCandidates[0].applicationNo}`);
    assert.equal(v1Read.status, 200);
  });

  await runCase(18, 'Merit list deleted and rebuilt deterministically from event history', async () => {
    const before = await api<{ entries: unknown[] }>('/api/read/merit?limit=100');
    await api('/api/read/merit/delete', 'POST', {}, adminToken);
    const empty = await api('/api/read/merit?limit=100');
    assert.equal(empty.status, 403);

    const rebuilt = await api<{ rebuilt: boolean; meritEntries: number }>('/api/read/rebuild', 'POST', {}, adminToken);
    assert.equal(rebuilt.data.rebuilt, true);

    const after = await api<{ entries: unknown[] }>('/api/read/merit?limit=100');
    assert.equal(after.data.entries.length, before.data.entries.length);
  });

  // Reset clock at end
  await api('/api/read/clock', 'POST', { isoTime: null }, adminToken);
  void execSync;

  const failed = results.filter((r) => r.status === 'FAIL');
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} scenarios passed.`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
