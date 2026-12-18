# ParikshaHub — Events & Queues Catalogue

## 1. Queue Topology (BullMQ on Redis)

| Queue Name | Purpose | Priority Support | Retry / Backoff | Dead Letter Queue |
|---|---|---|---|---|
| `pariksha-events-identity-payment` | Domain events consumed by `identity-payment` | FIFO | 6 attempts, exponential 400ms | `pariksha-domain-events-dlq` |
| `pariksha-events-allocation-admit` | Domain events consumed by `allocation-admit` | FIFO | 6 attempts, exponential 400ms | `pariksha-domain-events-dlq` |
| `pariksha-events-scanning-scoring` | Domain events consumed by `scanning-scoring` | FIFO | 6 attempts, exponential 400ms | `pariksha-domain-events-dlq` |
| `pariksha-events-notification` | Domain events consumed by `notification` | FIFO | 6 attempts, exponential 400ms | `pariksha-domain-events-dlq` |
| `pariksha-events-readmodel` | Domain events consumed by `readmodel` | FIFO | 6 attempts, exponential 400ms | `pariksha-domain-events-dlq` |
| `pariksha-allocation-jobs` | Asynchronous deterministic seat allocation | Priority `1` | 5 attempts, exponential 500ms | `pariksha-allocation-dlq` |
| `pariksha-admit-card-jobs` | PDF+QR admit card generation | Urgent `1`, Bulk `10` | 5 attempts, exponential 500ms | `pariksha-admit-card-dlq` |
| `pariksha-scan-ingest-jobs` | OMR image validation & S3 persistence | Default `5` | 5 attempts, exponential 500ms | `pariksha-scan-ingest-dlq` |
| `pariksha-scoring-jobs` | Chunked answer-sheet scoring runs | Default `5` | 5 attempts, exponential 500ms | `pariksha-scoring-dlq` |
| `pariksha-notification-jobs` | SMS/WhatsApp & Dept webhook delivery (100/s limiter) | Urgent `1-2`, Bulk `5` | 5 attempts, exponential 500ms | `pariksha-notification-dlq` |

## 2. Domain Event Envelope

Every event is emitted from the producer's PostgreSQL `OutboxEvent` table in this envelope:

```json
{
  "eventId": "uuid",
  "eventType": "ResultPublished",
  "schemaVersion": 2,
  "aggregateType": "ResultPublication",
  "aggregateId": "REV-1",
  "correlationId": "uuid",
  "occurredAt": "2026-12-28T10:00:00.000Z",
  "producer": "scanning-scoring",
  "payload": {}
}
```

## 3. Event Catalogue

| Event Type | Version(s) | Producer | Consumers | Key Payload Fields |
|---|---|---|---|---|
| `CandidateApplied` | v1 | `identity-payment` | `allocation-admit`, `scanning-scoring`, `notification`, `readmodel` | `candidateId`, `applicationNo`, `name`, `dob`, `districtPrefs[3]`, `needsGroundFloor`, `needsScribe`, `photoKey` |
| `CandidatePhotoUpdated` | v1 | `identity-payment` | `allocation-admit` | `candidateId`, `photoKey`, `photoVersion` (triggers priority `1` admit card regeneration) |
| `ExamFeePaid` | v1 | `identity-payment` | `allocation-admit` | `paymentId`, `candidateId`, `amountPaise`, `gatewayTxnId` |
| `ObjectionFeePaid` | v1 | `identity-payment` | `scanning-scoring` | `paymentId`, `candidateId`, `objectionId`, `amountPaise` |
| `ObjectionUpheld` | v1 | `scanning-scoring` | `identity-payment` | `objectionId`, `candidateId`, `shiftId`, `questionNo` |
| `ObjectionRefunded` | v1 | `identity-payment` | `readmodel` | `refundId`, `objectionId`, `candidateId`, `amountPaise`, `gatewayRefundId` |
| `AllocationCompleted` | v1 | `allocation-admit` | `readmodel` | `allocatedCount`, `unallocatedCount` |
| `CentreCancelled` | v1 | `allocation-admit` | `readmodel`, `notification` | `centreId`, `centreCode`, `reason`, `displacedCount` |
| `CandidateReallocated` | v1 | `allocation-admit` | `notification` | `candidateId`, `newCentreId`, `newShiftId`, `seatNumber`, `reason` |
| `AdmitCardIssued` | v1 | `allocation-admit` | `scanning-scoring`, `readmodel` | `admitCardId`, `candidateId`, `applicationNo`, `centreId`, `shiftId`, `version`, `qrToken`, `pdfKey` |
| `AdmitCardInvalidated` | v1 | `allocation-admit` | `readmodel` | `admitCardId`, `candidateId`, `qrToken`, `version`, `status`, `reason` |
| `SheetFlagged` | v1 | `scanning-scoring` | `readmodel` | `sheetId`, `candidateId`, `status` (`CORRUPT` / `NEEDS_REVIEW` / `ABSENT_CONFLICT`) |
| `AnswerKeyPublished` | v1 | `scanning-scoring` | `readmodel` | `shiftId`, `version`, `isFinal`, `changeNotes` |
| `ResultPublished` | v1, v2 | `scanning-scoring` | `notification`, `readmodel` | v1: `examCycleId`, `revision`, `publishedAt`, `reason`, `results[]`; v2 adds `publicationBatchId`, `totalCandidates`, `checksum`, `changedFromRevision` |
| `ResultRevisionPublished` | v1 | `scanning-scoring` | `readmodel` | `revision`, `previousRevision`, `reason`, `affectedDepartments[]`, `selections[]` |
| `MeritListPublished` | v1 | `scanning-scoring` | `readmodel` | `revision`, `totalRanked`, `checksum` |
| `DepartmentNotified` | v1 | `notification` | `readmodel` | `departmentId`, `revision`, `eventId` |

## 4. Schema Evolution (v1 & v2 Side-by-Side)

Consumers (`readmodel`, `notification`) run `upcastResultPublished()` so `ResultPublished` v1 events seamlessly gain `publicationBatchId`, `totalCandidates`, and `checksum`. Legacy v1 readers can query `GET /api/read/v1/results/:applicationNo` which uses `downcastResultPublishedToV1()`.

## 5. How a Recruiting Department Verifies a Notification

Every webhook `POST` sent by `notification-worker` includes:
- `x-pariksha-key-id`: Key version (e.g. `key-2026-v1`)
- `x-pariksha-timestamp`: ISO-8601 UTC timestamp
- `x-pariksha-event-id`: Unique event ID (store to prevent replay)
- `x-pariksha-signature`: `v1=<hex_hmac_sha256>`

**Verification Algorithm:**
1. Reject if `|now - Date.parse(x-pariksha-timestamp)| > 300s`.
2. Reject if `x-pariksha-event-id` was already processed (idempotency).
3. Compute `expected = HMAC_SHA256(secret, "${timestamp}.${eventId}.${rawRequestBody}")`.
4. Compare `expected` with the hex digest in `x-pariksha-signature` using constant-time equality (`crypto.timingSafeEqual`).
