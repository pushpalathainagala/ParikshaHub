import { spawn, execSync } from 'node:child_process';
import path from 'node:path';

const ROOT = process.cwd();
const commonEnv = {
  ...process.env,
  REDIS_HOST: 'localhost',
  REDIS_PORT: '6379',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY: 'minioadmin',
  S3_SECRET_KEY: 'minioadmin',
  S3_BUCKET: 'parikshahub',
  SIMULATOR_URL: 'http://localhost:3006',
  JWT_SECRET: 'parikshahub-local-dev-jwt-secret-change-in-prod',
  WEBHOOK_HMAC_SECRET: 'parikshahub-local-dept-hmac-secret-change-in-prod',
  WEBHOOK_KEY_ID: 'key-2026-v1'
};

const dbServices = [
  { name: 'identity-payment', db: 'pariksha_identity', port: '3001', selfUrl: 'http://localhost:3001' },
  { name: 'allocation-admit', db: 'pariksha_allocation', port: '3002', selfUrl: 'http://localhost:3002' },
  { name: 'scanning-scoring', db: 'pariksha_scoring', port: '3003', selfUrl: 'http://localhost:3003' },
  { name: 'notification', db: 'pariksha_notify', port: '3004', selfUrl: 'http://localhost:3004' },
  { name: 'readmodel', db: 'pariksha_readmodel', port: '3005', selfUrl: 'http://localhost:3005' }
];

console.log('Running Prisma migrations against localhost PostgreSQL...');
for (const svc of dbServices) {
  const cwd = path.join(ROOT, 'services', svc.name);
  const dbUrl = `postgresql://pariksha:pariksha_dev_pass@localhost:5432/${svc.db}`;
  execSync('npx prisma migrate deploy', {
    cwd,
    env: { ...commonEnv, DATABASE_URL: dbUrl },
    stdio: 'inherit'
  });
}

const children = [];
function startProc(label, cwd, cmd, args, extraEnv = {}) {
  const p = spawn(cmd, args, {
    cwd,
    env: { ...commonEnv, ...extraEnv },
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  p.stdout.on('data', (d) => process.stdout.write(`[${label}] ${d}`));
  p.stderr.on('data', (d) => process.stderr.write(`[${label}:err] ${d}`));
  children.push(p);
  return p;
}

startProc('simulator', path.join(ROOT, 'services', 'simulator'), 'node', ['dist/index.js'], { PORT: '3006' });

for (const svc of dbServices) {
  const cwd = path.join(ROOT, 'services', svc.name);
  const env = {
    PORT: svc.port,
    SELF_URL: svc.selfUrl,
    DATABASE_URL: `postgresql://pariksha:pariksha_dev_pass@localhost:5432/${svc.db}`
  };
  startProc(svc.name, cwd, 'node', ['dist/index.js'], env);
}

startProc('alloc-worker', path.join(ROOT, 'services', 'allocation-admit'), 'node', ['dist/worker.js'], {
  DATABASE_URL: 'postgresql://pariksha:pariksha_dev_pass@localhost:5432/pariksha_allocation'
});
startProc('score-worker', path.join(ROOT, 'services', 'scanning-scoring'), 'node', ['dist/worker.js'], {
  DATABASE_URL: 'postgresql://pariksha:pariksha_dev_pass@localhost:5432/pariksha_scoring'
});
startProc('notify-worker', path.join(ROOT, 'services', 'notification'), 'node', ['dist/worker.js'], {
  SELF_URL: 'http://localhost:3004',
  DATABASE_URL: 'postgresql://pariksha:pariksha_dev_pass@localhost:5432/pariksha_notify'
});
startProc('frontend', path.join(ROOT, 'frontend'), 'npm', ['run', 'dev']);

console.log('All services & Vite UI starting (Frontend: http://localhost:5173)...');

process.on('SIGINT', () => {
  for (const c of children) c.kill();
  process.exit(0);
});
process.on('SIGTERM', () => {
  for (const c of children) c.kill();
  process.exit(0);
});
