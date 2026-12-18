/**
 * Seeds realistic Saptagiri State Recruitment Board demo data against the running platform.
 * Usage: node --import tsx scripts/seed-demo.ts
 */
const BASE = process.env.PARIKSHA_BASE_URL ?? 'http://localhost';

async function req<T>(path: string, method = 'GET', body?: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    throw new Error(`${method} ${path} failed (${res.status}): ${await res.text()}`);
  }
  return res.json() as Promise<T>;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  console.log(`Seeding demo data against ${BASE}...`);
  const { token: adminToken } = await req<{ token: string }>('/api/identity/auth/demo-login', 'POST', {
    role: 'ADMIN'
  });

  // 1. Register 25 demo candidates
  const candidates: Array<{ id: string; applicationNo: string }> = [];
  for (let i = 1; i <= 25; i++) {
    const d1 = `DIST-${String(((i - 1) % 5) + 1).padStart(2, '0')}`;
    const d2 = `DIST-${String((i % 5) + 1).padStart(2, '0')}`;
    const d3 = `DIST-${String(((i + 1) % 5) + 1).padStart(2, '0')}`;
    try {
      const created = await req<{ candidate: { id: string; applicationNo: string } }>(
        '/api/identity/candidates',
        'POST',
        {
          name: `Demo Candidate ${i}`,
          email: `demo.candidate.${i}@saptagiri.gov.in`,
          phone: `98000000${String(i).padStart(2, '0')}`,
          dob: `199${i % 9}-0${(i % 9) + 1}-15`,
          districtPref1: d1,
          districtPref2: d2,
          districtPref3: d3,
          needsGroundFloor: i % 5 === 0,
          needsScribe: i % 10 === 0,
          feeWaiverEligible: i % 4 === 0
        }
      );
      candidates.push(created.candidate);
      if (i % 4 !== 0) {
        await req('/api/identity/payments/initiate', 'POST', {
          candidateId: created.candidate.id,
          purpose: 'EXAM_FEE',
          referenceId: 'EXAM'
        });
      }
    } catch {
      // ignore if already seeded
    }
  }

  console.log(`Created/verified ${candidates.length} candidates. Waiting for outbox propagation...`);
  await sleep(2000);

  // 2. Run deterministic allocation & bulk admit card generation
  const alloc = await req<{ allocatedCount: number }>('/api/allocation/run', 'POST', { mode: 'sync' }, adminToken);
  console.log(`Allocated seats: ${alloc.allocatedCount}`);
  await req('/api/allocation/admit-cards/generate-bulk', 'POST', {}, adminToken);

  // 3. Publish provisional + final 150-question answer keys for all 3 shifts
  const baseQuestions = Array.from({ length: 150 }, (_, idx) => ({
    questionNo: idx + 1,
    correctOptions: [['A', 'B', 'C', 'D'][idx % 4]],
    isDropped: false
  }));
  for (const shiftId of ['SHIFT-1', 'SHIFT-2', 'SHIFT-3']) {
    await req(
      '/api/scoring/keys',
      'POST',
      { shiftId, isFinal: true, questions: baseQuestions, changeNotes: 'Demo final key v1' },
      adminToken
    );
  }

  console.log('Demo seed complete!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
