# ParikshaHub — Solution & Architecture Document

## 1. Derived Requirements & Resolved Stakeholder Conflicts

The problem brief intentionally leaves conflicts and open policy questions across stakeholders. Below is each tension identified and the explicit engineering decision made:

1. **Payment Callback vs. Gateway Status Query Disagreement**
   - *Conflict:* Finance notes the payment gateway times out, sends duplicate callbacks (even an hour late), and status queries sometimes disagree with callbacks.
   - *Decision:* Enforce a unique DB constraint `(candidateId, purpose, referenceId)` in `pariksha_identity`. If a direct gateway call times out, `identity-payment` automatically queries `/sim/gateway/status/:paymentId`. If a callback reports non-success while a status query reports `SUCCEEDED` (or vice versa), `SUCCEEDED` triggers an authoritative status check before transitioning state via conditional `UPDATE ... WHERE status = 'INITIATED'`. Once `SUCCEEDED`, duplicate or late callbacks are idempotent no-ops.

2. **Unreadable OMR Sheets vs. Scoring Progress vs. Publication Gate (Scenario 8)**
   - *Conflict:* Scanning agency says some sheets need manual human review; Board Chairman demands published results must never be wrong (Invariant 6: every sheet scored against final key).
   - *Decision:* Bulk scanning and scoring **never block** on unreadable sheets — unreadable sheets are routed to `NEEDS_REVIEW` while all readable sheets proceed. **Publication** (`POST /api/scoring/publish`) is the mandatory synchronization barrier: it returns `409 Conflict` if any non-absent sheet remains in `NEEDS_REVIEW` or `INGESTED`.

3. **SMS Reliability vs. WhatsApp Cost & Late Receipts (Scenario 13)**
   - *Conflict:* SMS is cheap and fast (100/s) but silently drops ~2% of messages; WhatsApp is reliable but costs more and its delivery receipts arrive late.
   - *Decision:* Send primary notifications via rate-limited SMS (`100/sec` BullMQ limiter) and mark them `SENT_UNCONFIRMED`. A reconciliation pass queries SMS delivery receipts; only candidates without a confirmed SMS delivery are routed to WhatsApp fallback. A DB unique constraint `(candidateId, notificationKey, channel)` prevents duplicates on the same channel while guaranteeing at least one channel reaches every candidate.

4. **9 Lakh Downloads + 20 Lakh Result Lookups vs. Isolated Scoring Services (Scenario 6 & 12)**
   - *Conflict:* High-throughput candidate reads must stay online even if scoring or allocation services are overloaded or stopped.
   - *Decision:* CQRS separation. `readmodel` maintains its own `pariksha_readmodel` PostgreSQL database plus Redis read-through cache, populated asynchronously from domain events (`DomainEventLog` + projections). Stopping `scanning-scoring` or `allocation-admit` has zero impact on `GET /api/read/results/:applicationNo` or `GET /api/read/qr/:qrToken`.

5. **Centre Cancellation 3 Days Before Exam (Scenario 3)**
   - *Conflict:* Moving 900 candidates without invalidating unaffected candidates' already-downloaded admit cards.
   - *Decision:* Surgical reallocation (`reallocateCancelledCentre`) filters out only `centreId === cancelledCentreId`, preserves all other seat assignments untouched, marks displaced candidates' old admit cards `INVALIDATED` immediately (propagated to QR verification), and queues reissued admit cards on priority `1` (jumping ahead of bulk runs).

6. **Late / Out-of-Order Centre Attendance (Scenario 15)**
   - *Decision:* Attendance can arrive before or after OMR ingestion. If `ABSENT` arrives after a sheet was ingested (or even scored), the sheet is immediately transitioned to `ABSENT_CONFLICT` and any provisional `CandidateScore` row is deleted before final publication.

## 2. Architecture Diagram

```mermaid
flowchart LR
  FE["React + Vite UI / Nginx Gateway"] --> ID["identity-payment :3001"]
  FE --> AL["allocation-admit :3002"]
  FE --> SC["scanning-scoring :3003"]
  FE --> NT["notification :3004 (+WS)"]
  FE --> RM["readmodel :3005"]
  FE --> SIM["simulator :3006"]

  ID --> DB1[("pariksha_identity")]
  AL --> DB2[("pariksha_allocation")]
  SC --> DB3[("pariksha_scoring")]
  NT --> DB4[("pariksha_notify")]
  RM --> DB5[("pariksha_readmodel")]

  AL <--> S3[("MinIO S3 Storage")]
  SC <--> S3
  ID --> S3

  ID -- "Outbox Fan-Out" --> Broker[("Redis + BullMQ Queues & DLQs")]
  AL -- "Outbox Fan-Out" --> Broker
  SC -- "Outbox Fan-Out" --> Broker
  NT -- "Outbox Fan-Out" --> Broker

  Broker --> ALW["allocation-worker (scalable)"]
  Broker --> SCW["scoring-worker (scalable)"]
  Broker --> NTW["notification-worker (100/s limiter)"]
  Broker --> RM
```

## 3. Service & Worker Boundaries

| Component | Owned Database | Responsibility | Why Separated |
|---|---|---|---|
| `identity-payment` | `pariksha_identity` | Candidate profile, JWT/OTP auth, photo S3 upload, exam/objection payments, refunds | Isolates financial/PII invariants and gateway reconciliation |
| `allocation-admit` + `allocation-worker` | `pariksha_allocation` | Districts, centres, shifts, deterministic seat allocation, urgent/bulk PDF+QR generation | CPU/PDF generation scales horizontally via `allocation-worker` without slowing API |
| `scanning-scoring` + `scoring-worker` | `pariksha_scoring` | Chunked OMR ingest, DLQ corrupt isolation, review queue, attendance conflicts, versioned keys, scoring & normalisation | Heavy scoring/re-scoring runs in chunked `scoring-worker` jobs with crash recovery |
| `notification` + `notification-worker` | `pariksha_notify` | Rate-limited SMS + WhatsApp fallback, HMAC department webhooks, WebSocket live traces | Enforces vendor back-pressure (`100/s`) and 24h webhook retry isolation |
| `readmodel` | `pariksha_readmodel` + Redis | Immutable `DomainEventLog`, QR check, admit status, timed result lookups, merit rebuild | Survives backend service outages and serves 20-lakh peak lookups from Redis |
| `simulator` | In-memory ledger | Fault-injectable mocks for payment gateway, SMS, WhatsApp, and 40 department webhooks | Enables repeatable chaos/fault injection in automated scenarios |

## 4. Architecture Decision Records (ADRs)

- **ADR-1: Redis + BullMQ as Broker & Job Queue** — Chosen because Redis is already required for caching, BullMQ natively provides priority queues (`priority: 1` urgent vs `priority: 10` bulk), per-worker rate limiting (`limiter: { max: 100, duration: 1000 }`), stalled-job crash recovery, exponential backoff, and clean Dead Letter Queue routing without the operational footprint of JVM/Kafka in a local container stack.
- **ADR-2: Transactional Outbox + Per-Service Fan-Out Queues** — Every service writes state changes and `OutboxEvent` rows in the same PostgreSQL transaction. An outbox poller fans each event out to per-service BullMQ queues (`pariksha-events-<service>`) with `jobId: evt-<id>` and each consumer records `ProcessedEvent` for idempotency.
- **ADR-3: Separate PostgreSQL Databases per Service** — Enforces zero cross-service database reads at the connection level.
- **ADR-4: Controllable Virtual System Clock (`pariksha:system_clock:fixed_iso`)** — Stored in Redis and overrideable via `X-System-Time` header or `/api/read/clock` so publication minute gates and deadlines can be tested deterministically without waiting.
- **ADR-5: Event Schema Evolution (`schemaVersion` 1 & 2)** — `upcastResultPublished` and `downcastResultPublishedToV1` allow producers and consumers on v1 and v2 shapes to run side-by-side cleanly.

## 5. Scenario Coverage Matrix

| # | Scenario | Status | Verified By |
|---|---|---|---|
| 1 | Payment timeout + duplicate/late callback -> charged once | Pass | `scenarios/runner.ts` |
| 2 | Deterministic allocation + accessibility + repeatability | Pass | `tests/invariants.test.ts`, `scenarios/runner.ts` |
| 3 | Centre cancels -> surgical move, old QR invalid, notified once | Pass | `tests/invariants.test.ts`, `scenarios/runner.ts` |
| 4 | Background bulk admit cards + worker resilience | Pass | `scenarios/runner.ts` |
| 5 | Photo update regenerates single card with urgent priority | Pass | `scenarios/runner.ts` |
| 6 | Admit card status lookup during bulk run | Pass | `scenarios/runner.ts` |
| 7 | Resumable chunked hub upload + duplicate batch ignored | Pass | `scenarios/runner.ts` |
| 8 | Unreadable sheets -> review queue; publication gated | Pass | `scenarios/runner.ts` |
| 9 | Objections filed, paid (₹100), upheld -> refunded once | Pass | `scenarios/runner.ts` |
| 10 | Revised key changes 3 answers & drops 1 -> re-scored + diff | Pass | `scenarios/runner.ts` |
| 11 | Async chunked scoring worker resilience | Pass | `scenarios/runner.ts` |
| 12 | Timed result publication + readmodel isolation | Pass | `scenarios/runner.ts` |
| 13 | SMS 2% silent drop reconciliation + WhatsApp fallback | Pass | `scenarios/runner.ts` |
| 14 | Post-pub normalisation revision + down dept webhook recovery | Pass | `scenarios/runner.ts` |
| 15 | Late out-of-order ABSENT attendance flags sheet | Pass | `scenarios/runner.ts` |
| 16 | Corrupt sheet isolated to DLQ without blocking queue | Pass | `scenarios/runner.ts` |
| 17 | Event schema v1 & v2 coexist cleanly | Pass | `tests/invariants.test.ts`, `scenarios/runner.ts` |
| 18 | Merit list deleted and rebuilt from immutable event history | Pass | `scenarios/runner.ts` |

## 6. Known Limitations

- **Scaled-down dataset in local container runs:** Full 9-lakh candidate simulation is scaled down for local Docker memory/CPU; capacity math for full 9-lakh scale is documented in `docs/operations.md`.
- **Single Redis instance:** In local Docker Compose, Redis serves both cache and BullMQ; production deployment separates Redis Cluster (cache) from dedicated Redis/Sentinel or managed broker (queues) so cache eviction never evicts queue state.
- **Synchronous local demo seeder:** Uses HTTP APIs rather than bulk COPY; for 9-lakh ingestion, batch copy + partitioned workers would be used.

## 7. AI Tool Usage & Verification

AI coding assistance was used to scaffold TypeScript services, Prisma schemas, React views, and documentation. Every invariant (`scoreAnswerSheet`, `normaliseMarks`, `compareMerit`, `allocateSeatsDeterministic`, `reallocateCancelledCentre`, HMAC signing, event upcasting) was verified via automated Node unit tests, randomized seed property tests (`tests/invariants.test.ts`), and TypeScript strict compilation (`tsc --noEmit` / `npm run build`).
