# ParikshaHub — Operations & Scaling Runbook

## 1. Local Deployment & Measured Load Test Baseline

The local container stack runs via `docker compose up --build -d`:
- **PostgreSQL 16** (5 isolated databases: `pariksha_identity`, `pariksha_allocation`, `pariksha_scoring`, `pariksha_notify`, `pariksha_readmodel`)
- **Redis 7** (AOF enabled; dedicated cache keys `pariksha:result:*` and `pariksha:qr:*`, plus BullMQ broker queues)
- **MinIO** (S3-compatible object store for candidate photos, OMR sheets, and admit card PDFs)
- **5 Express/TypeScript API services + 3 horizontally scalable worker pools + Simulator + Nginx/React UI**

Run `npm run loadtest` after seeding/publishing results to record real local latency and saturation numbers for `GET /api/read/results/:applicationNo`.

### Measured Scaled-Down Load Test Results (Local Run via `http://localhost:5173` -> `readmodel :3005` + Redis)

| Concurrency | Requests | Elapsed (s) | Throughput (RPS) | Errors | p50 (ms) | p95 (ms) | p99 (ms) |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 25 | 500 | 2.03 | 246 | 0 | 98.64 | 119.97 | 130.00 |
| 75 | 1,500 | 4.94 | 304 | 0 | 240.27 | 306.24 | 324.57 |
| 150 | 3,000 | 10.45 | 287 | 0 | 511.37 | 658.21 | 726.74 |
| 300 | 3,000 | 10.10 | 297 | 689 | 906.55 | 1721.24 | 2022.28 |

**Observed Bottleneck:** On a single Node.js `readmodel` instance behind the single-process Vite dev proxy, throughput peaks at **~304 RPS** with zero errors up to 150 concurrent clients. At **300 concurrent connections**, p99 rises to 2.02s and socket resets/errors begin (689/3000) due to single-process event-loop + proxy socket saturation. Scaling `readmodel` horizontally behind Nginx/ALB and direct Redis pooling removes this bottleneck for the 20-lakh first-hour target (~556 avg RPS, ~2,500–4,000 burst RPS).

## 2. Handling Admit Card Release (9 Lakh Downloads in 48 Hours)

- **Traffic Profile:** 900,000 PDF downloads over 48 hours (~5.2 req/s average, ~150-300 req/s peak burst immediately after SMS release).
- **Storage & Delivery:** Each admit card PDF (~45 KB) is pre-generated asynchronously by `allocation-worker` into MinIO/S3 (`admit-cards/<candidateId>/v<n>.pdf`). Total storage = `900,000 * 45 KB ≈ 40.5 GB`.
- **Scaling Strategy:**
  - Pre-generate all 9 lakh PDFs across `16` parallel `allocation-worker` pods (~600 PDFs/sec combined -> completes in ~25 minutes).
  - Serve PDFs via S3 pre-signed URLs / CDN edge cache in production so application servers only handle auth + status metadata (`GET /api/read/admit-status/:appNo`).
  - Photo updates and centre cancellations use BullMQ `priority: 1`, preempting `priority: 10` bulk jobs in <1s.

## 3. Handling Result Day (20 Lakh Lookups in 1st Hour + 9 Lakh Notifications in 30 Mins)

- **Lookup Traffic:** 2,000,000 lookups in 3,600s = **~556 req/s average**, bursting to **~2,500–4,000 req/s** in the first 5 minutes after the announced minute.
- **What Scales:**
  - `readmodel` service is stateless and decoupled from `scanning-scoring`. Scale `readmodel` to 6–10 replicas behind a load balancer.
  - Pre-warm Redis cache (`pariksha:result:<appNo>`) before the announced publication minute; the virtual clock gate (`now >= publishedAt`) blocks early reads while keeping cache hot!
  - At ~1 KB per cached result JSON, 9 lakh candidates occupy **~900 MB** of Redis RAM (fits easily in a 2 GB Redis node).
- **What Breaks First:**
  1. Single-node PostgreSQL connection pool if Redis cache is cold at T=0 -> mitigated by pre-warming Redis during `ResultPublished` projection and PgBouncer connection pooling.
  2. Single Nginx/API gateway worker connections if keepalive/ulimit is low -> mitigated by horizontally scaling stateless API pods behind cloud ALB.
- **How Queues Drain (9 Lakh Notifications in 30 Minutes):**
  - 900,000 / 1,800s = **500 messages/sec** required.
  - Single SMS vendor capped at **100 msg/sec** would take 2.5 hours. Therefore, in production, `notification-worker` shards across 5+ SMS vendor accounts (or routes overflow directly to WhatsApp) while BullMQ's `limiter` enforces strict per-vendor back-pressure (`100/s`) so no vendor is flooded or drops connections.
  - After a 5-minute receipt reconciliation window, the ~2% silently dropped SMS (~18,000 candidates) are automatically queued to WhatsApp without duplicates (`(candidateId, notificationKey, channel)` unique constraint).

## 4. How Marks & Money Stay Correct Under Failure

- **Money:** `(candidateId, purpose, referenceId)` unique index + `Refund.objectionId` unique index + gateway status-query reconciliation guarantees zero double-charges and zero double-refunds.
- **Marks:** Every `CandidateScore` records `sheetImageKey`, `keyVersion`, `normalisationVersion`, `resultRevision`, and `markDiffJson`. Publication is blocked if any non-absent sheet is `NEEDS_REVIEW` or `INGESTED`. Post-publication fixes create a new numbered revision with an explicit reason and re-notify affected departments via durable HMAC-signed webhook retries.

## 5. Monitoring & Alerts

| Metric | Alert Threshold | Action |
|---|---|---|
| BullMQ DLQ depth (`*-dlq`) | `> 0` messages | Page on-call; inspect `SheetFlagged` / payload error |
| `notification-worker` queue lag | `> 50,000` waiting > 10m | Scale `notification-worker` replicas / shift split to WhatsApp |
| `readmodel` p99 latency | `> 250ms` | Check Redis cache hit ratio (`< 95%` triggers alert) & scale `readmodel` pods |
| `OutboxEvent` unpublished age | `> 30s` | Check outbox poller health & Redis broker connectivity |
| Department webhook `RETRYING` > 1h | Any dept | Notify department nodal officer; deliveries auto-resume when endpoint returns 200 |

## 6. Rough Monthly Cost Estimate (Production Cloud Equivalent)

| Component | Sizing | Est. Monthly Cost (USD) |
|---|---|---|
| Compute (ECS/EKS services + autoscaled workers during exam week) | 4–12 vCPU average + burst | ~$220 |
| Managed PostgreSQL (5 logical DBs / RDS db.r6g.large Multi-AZ) | 16 GB RAM, 200 GB SSD | ~$280 |
| Managed Redis (Cache + BullMQ, 4 GB) | ElastiCache r6g.large | ~$120 |
| Object Storage (S3, ~150 GB sheets + admit cards + requests) | S3 Standard | ~$15 |
| SMS + WhatsApp Vendor Usage (9 lakh exam cycle) | ~9L SMS + ~20k WA fallback | ~$1,800 (cycle month) |
| **Total (Steady State / Exam Cycle Month)** | | **~$635 base / ~$2,435 exam month** |
