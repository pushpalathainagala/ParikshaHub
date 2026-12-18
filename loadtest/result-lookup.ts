/**
 * Scaled-down Load Test for Result Lookups (GET /api/read/results/:applicationNo)
 * Reports real p50, p95, p99 latencies, RPS, and saturation knee.
 * Usage: npm run loadtest
 */
const BASE = process.env.PARIKSHA_BASE_URL ?? 'http://localhost';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runWave(appNos: string[], concurrency: number, totalRequests: number) {
  const latencies: number[] = [];
  let errors = 0;
  let nextIdx = 0;
  const startAll = performance.now();

  async function worker() {
    while (true) {
      const i = nextIdx++;
      if (i >= totalRequests) break;
      const appNo = appNos[i % appNos.length];
      const t0 = performance.now();
      try {
        const res = await fetch(`${BASE}/api/read/results/${appNo}`);
        if (!res.ok) errors++;
      } catch {
        errors++;
      }
      latencies.push(performance.now() - t0);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - startAll) / 1000;
  latencies.sort((a, b) => a - b);

  return {
    concurrency,
    totalRequests,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    rps: Math.round(totalRequests / elapsedSec),
    errors,
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2))
  };
}

async function main() {
  const meritRes = await fetch(`${BASE}/api/read/merit?limit=50`);
  if (!meritRes.ok) {
    throw new Error('No published results found to load-test. Run seed or scenarios first.');
  }
  const meritData = (await meritRes.json()) as { entries: Array<{ applicationNo: string }> };
  const appNos = meritData.entries.map((e) => e.applicationNo);
  if (appNos.length === 0) {
    throw new Error('Merit list is empty.');
  }

  console.log(`Loaded ${appNos.length} published application numbers. Starting load waves against ${BASE}...`);
  const waves = [
    { concurrency: 25, totalRequests: 500 },
    { concurrency: 75, totalRequests: 1500 },
    { concurrency: 150, totalRequests: 3000 },
    { concurrency: 300, totalRequests: 3000 }
  ];

  for (const w of waves) {
    const stats = await runWave(appNos, w.concurrency, w.totalRequests);
    console.log(JSON.stringify(stats));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
