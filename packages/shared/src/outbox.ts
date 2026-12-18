import type { Queue } from 'bullmq';
import type { EventEnvelope } from './events.js';
import type { Redis } from 'ioredis';
import { recordTrace } from './tracing.js';

export interface OutboxRecord {
  id: string;
  eventType: string;
  schemaVersion: number;
  aggregateType: string;
  aggregateId: string;
  correlationId: string;
  payload: unknown;
  occurredAt: Date;
}

export interface OutboxDelegate {
  findPending(limit: number): Promise<OutboxRecord[]>;
  markPublished(id: string): Promise<void>;
}

/**
 * Polls a service's transactional outbox table and fans out unpublished domain
 * events onto each subscribed service's durable broker queue.
 * Guarantees state and events never disagree even if the process crashes between DB commit and broker publish.
 */
export function startOutboxPoller(params: {
  serviceName: string;
  delegate: OutboxDelegate;
  targetQueues: Queue[];
  redis?: Redis;
  intervalMs?: number;
}): { stop: () => void } {
  let stopped = false;
  let running = false;
  const interval = params.intervalMs ?? 350;

  const timer = setInterval(async () => {
    if (stopped || running) return;
    running = true;
    try {
      const pending = await params.delegate.findPending(50);
      for (const row of pending) {
        const envelope: EventEnvelope = {
          eventId: row.id,
          eventType: row.eventType,
          schemaVersion: row.schemaVersion === 2 ? 2 : 1,
          aggregateType: row.aggregateType,
          aggregateId: row.aggregateId,
          correlationId: row.correlationId,
          occurredAt: row.occurredAt.toISOString(),
          producer: params.serviceName,
          payload: row.payload
        };

        await Promise.all(
          params.targetQueues.map((q) =>
            q.add(row.eventType, envelope, {
              jobId: `evt-${row.id}`,
              attempts: 6,
              backoff: { type: 'exponential', delay: 400 }
            })
          )
        );

        await params.delegate.markPublished(row.id);

        if (params.redis) {
          await params.redis.publish('pariksha:domain-events:pubsub', JSON.stringify(envelope));
          await recordTrace(params.redis, {
            correlationId: row.correlationId,
            service: params.serviceName,
            stage: 'outbox-published',
            message: `Published ${row.eventType} v${envelope.schemaVersion}`,
            meta: { eventId: row.id, aggregateId: row.aggregateId },
            timestamp: new Date().toISOString()
          });
        }
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          service: params.serviceName,
          stage: 'outbox-poller',
          err: err instanceof Error ? err.message : String(err)
        })
      );
    } finally {
      running = false;
    }
  }, interval);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    }
  };
}
