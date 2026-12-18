# ParikshaHub — Saptagiri State Recruitment Board Platform

Resilient, event-driven state examination platform covering candidate application, idempotent fee/objection payments, deterministic seat allocation, priority admit-card PDF/QR generation, resumable OMR scanning, versioned scoring & normalisation, timed result publication, rate-limited multi-channel notifications, and HMAC-signed department webhooks.

## 1. One-Command Setup (Fresh Clone)

**Prerequisites:** Docker & Docker Compose (or Docker Desktop) and Node.js 22+ (for local test/scenario scripts).

```bash
# 1. Start PostgreSQL, Redis, MinIO, all 5 services, 3 worker pools, simulator, and React frontend
docker compose up --build -d

# 2. Seed realistic demo data (25 candidates, 30 districts, 60 centres, 3 shifts, answer keys)
npm install
npm run build
node --import tsx scripts/seed-demo.ts
```

Open **http://localhost** in your browser.

### Alternative Fast Local Mode (Infra in Docker + Node Services Locally)

If your machine has limited Docker VM RAM, run only PostgreSQL, Redis, and SeaweedFS S3 in Docker and launch all services, workers, and the Vite UI natively on Node.js:

```powershell
docker compose up -d --wait postgres redis minio
node scripts/run-local.mjs
```

Then open **http://localhost:5173** and run scripts with `$env:PARIKSHA_BASE_URL = "http://localhost:5173"`.

> **Live URL:** Not deployed (run locally per updated instructions).  
> **Walkthrough Video:** `<Add Google Drive / Loom link before submitting>`

## 2. Demo Role Logins

Use the top navigation bar in the UI (or `POST /api/identity/auth/demo-login` with `{ "role": "<ROLE>" }`):
- `CANDIDATE` — Apply, pay ₹500 fee, update photo, check admit card status, view result & mark breakdown, file ₹100 objection
- `ADMIN` — Run deterministic allocation, cancel centres, trigger bulk admit-card generation, publish results, control virtual system clock, rebuild merit list
- `EXPERT` — Publish provisional/revised answer keys (multi-correct & dropped questions), uphold/reject objections
- `HUB_OPERATOR` — Upload resumable OMR batches, monitor corrupt/unreadable sheet queues, upload late attendance
- `DEPARTMENT` — Inspect & retry HMAC-SHA256 signed department selection webhooks

## 3. Running Tests, Scenario Runner & Load Test

```bash
# Unit + Randomized Action-Sequence Property Tests (Invariants 2 & 3 across 50 random seeds)
npm test

# End-to-End Scenario Runner against live stack (repeatable from seed)
npm run scenario -- --scenario=all --seed=42
npm run scenario -- --scenario=3 --seed=42   # Run a single scenario

# Scaled-down Result Lookup Load Test
npm run loadtest
```

## 4. Scaling Workers Horizontally

Each worker pool consumes independently from BullMQ queues and can be scaled on demand:

```bash
# Scale admit-card/allocation workers to 3 replicas and scoring workers to 4 replicas
docker compose up -d --scale allocation-worker=3 --scale scoring-worker=4

# Kill a single worker mid-run to verify crash recovery (Scenario 4 / 11)
docker kill parikshahub-allocation-worker-1
```

## 5. Documentation Index

- [Solution & Architecture Document](docs/solution.md) — Derived requirements, conflicts resolved, architecture diagram, service boundaries, ADRs, scenario matrix, limitations, and AI disclosure
- [OpenAPI Specification](docs/openapi.yaml) — All public, candidate, admin, and department webhook endpoints
- [Events & Queues Catalogue](docs/events.md) — Event schemas (v1 & v2), BullMQ queues, priorities, DLQ rules, and HMAC verification guide
- [Operations & Scaling Runbook](docs/operations.md) — Admit card release & result-day capacity math, bottlenecks, monitoring, alerts, and monthly cost estimate
