import crypto from 'node:crypto';

export type EventSchemaVersion = 1 | 2;

export interface EventEnvelope<T = unknown> {
  eventId: string;
  eventType: string;
  schemaVersion: EventSchemaVersion;
  aggregateType: string;
  aggregateId: string;
  correlationId: string;
  occurredAt: string;
  producer: string;
  payload: T;
}

export const EVENT_TYPES = {
  CANDIDATE_APPLIED: 'CandidateApplied',
  CANDIDATE_PHOTO_UPDATED: 'CandidatePhotoUpdated',
  EXAM_FEE_PAID: 'ExamFeePaid',
  OBJECTION_FEE_PAID: 'ObjectionFeePaid',
  OBJECTION_REFUNDED: 'ObjectionRefunded',
  ALLOCATION_COMPLETED: 'AllocationCompleted',
  CENTRE_CANCELLED: 'CentreCancelled',
  CANDIDATE_REALLOCATED: 'CandidateReallocated',
  ADMIT_CARD_ISSUED: 'AdmitCardIssued',
  ADMIT_CARD_INVALIDATED: 'AdmitCardInvalidated',
  ATTENDANCE_RECORDED: 'AttendanceRecorded',
  SHEET_BATCH_INGESTED: 'SheetBatchIngested',
  SHEET_SCORED: 'SheetScored',
  SHEET_FLAGGED: 'SheetFlagged',
  ANSWER_KEY_PUBLISHED: 'AnswerKeyPublished',
  OBJECTION_FILED: 'ObjectionFiled',
  OBJECTION_UPHELD: 'ObjectionUpheld',
  RESULT_PUBLISHED: 'ResultPublished',
  RESULT_REVISION_PUBLISHED: 'ResultRevisionPublished',
  MERIT_LIST_PUBLISHED: 'MeritListPublished',
  NOTIFICATION_DISPATCHED: 'NotificationDispatched',
  DEPARTMENT_NOTIFIED: 'DepartmentNotified'
} as const;

export const SERVICE_EVENT_QUEUES = [
  'pariksha-events-identity-payment',
  'pariksha-events-allocation-admit',
  'pariksha-events-scanning-scoring',
  'pariksha-events-notification',
  'pariksha-events-readmodel'
] as const;

export const QUEUES = {
  EVENTS: 'pariksha-domain-events',
  EVENTS_DLQ: 'pariksha-domain-events-dlq',
  EVENTS_IDENTITY: 'pariksha-events-identity-payment',
  EVENTS_ALLOCATION: 'pariksha-events-allocation-admit',
  EVENTS_SCORING: 'pariksha-events-scanning-scoring',
  EVENTS_NOTIFICATION: 'pariksha-events-notification',
  EVENTS_READMODEL: 'pariksha-events-readmodel',
  ALLOCATION: 'pariksha-allocation-jobs',
  ALLOCATION_DLQ: 'pariksha-allocation-dlq',
  ADMIT_CARD: 'pariksha-admit-card-jobs',
  ADMIT_CARD_DLQ: 'pariksha-admit-card-dlq',
  SCAN_INGEST: 'pariksha-scan-ingest-jobs',
  SCAN_INGEST_DLQ: 'pariksha-scan-ingest-dlq',
  SCORING: 'pariksha-scoring-jobs',
  SCORING_DLQ: 'pariksha-scoring-dlq',
  NOTIFICATION: 'pariksha-notification-jobs',
  NOTIFICATION_DLQ: 'pariksha-notification-dlq'
} as const;

export interface ResultPublishedV1Payload {
  examCycleId: string;
  revision: number;
  publishedAt: string;
  reason: string;
  results: Array<{
    candidateId: string;
    applicationNo: string;
    shiftId: string;
    rawMarks: number;
    normalisedMarks: number;
    wrongCount: number;
    dob: string;
    rank: number;
    selectedPost?: string | null;
    departmentId?: string | null;
    keyVersion: number;
    normalisationVersion: number;
    sheetImageKey: string;
  }>;
}

export interface ResultPublishedV2Payload extends ResultPublishedV1Payload {
  publicationBatchId: string;
  totalCandidates: number;
  checksum: string;
  changedFromRevision?: number | null;
}

/**
 * Upcasts v1 events to v2 shape so old producers and new consumers (and vice-versa)
 * interoperate cleanly during rolling upgrades (Scenario 17).
 */
export function upcastResultPublished(
  envelope: EventEnvelope<ResultPublishedV1Payload | ResultPublishedV2Payload>
): EventEnvelope<ResultPublishedV2Payload> {
  if (envelope.schemaVersion === 2) {
    return envelope as EventEnvelope<ResultPublishedV2Payload>;
  }
  const v1 = envelope.payload as ResultPublishedV1Payload;
  const checksum = crypto
    .createHash('sha256')
    .update(JSON.stringify(v1.results.map((r) => [r.candidateId, r.normalisedMarks, r.rank])))
    .digest('hex')
    .slice(0, 16);

  return {
    ...envelope,
    schemaVersion: 2,
    payload: {
      ...v1,
      publicationBatchId: `upcast-${envelope.eventId}`,
      totalCandidates: v1.results.length,
      checksum,
      changedFromRevision: v1.revision > 1 ? v1.revision - 1 : null
    }
  };
}

/**
 * Downcasts v2 payload cleanly to v1 shape for legacy v1 consumers.
 */
export function downcastResultPublishedToV1(
  payload: ResultPublishedV2Payload | ResultPublishedV1Payload
): ResultPublishedV1Payload {
  return {
    examCycleId: payload.examCycleId,
    revision: payload.revision,
    publishedAt: payload.publishedAt,
    reason: payload.reason,
    results: payload.results
  };
}

export function createEventEnvelope<T>(params: {
  eventId?: string;
  eventType: string;
  schemaVersion?: EventSchemaVersion;
  aggregateType: string;
  aggregateId: string;
  correlationId: string;
  occurredAt: string;
  producer: string;
  payload: T;
}): EventEnvelope<T> {
  return {
    eventId: params.eventId ?? crypto.randomUUID(),
    eventType: params.eventType,
    schemaVersion: params.schemaVersion ?? 1,
    aggregateType: params.aggregateType,
    aggregateId: params.aggregateId,
    correlationId: params.correlationId,
    occurredAt: params.occurredAt,
    producer: params.producer,
    payload: params.payload
  };
}
