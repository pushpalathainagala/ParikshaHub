import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { Redis } from 'ioredis';

const TRACE_STREAM_KEY = 'pariksha:trace:events';

export interface TraceEntry {
  correlationId: string;
  service: string;
  stage: string;
  message: string;
  meta?: Record<string, unknown>;
  timestamp: string;
}

export function getCorrelationId(req: Request): string {
  const existing = req.header('x-correlation-id');
  return existing && existing.trim().length > 0 ? existing.trim() : crypto.randomUUID();
}

export function correlationMiddleware(serviceName: string, redis?: Redis) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const correlationId = getCorrelationId(req);
    (req as Request & { correlationId: string }).correlationId = correlationId;
    res.setHeader('x-correlation-id', correlationId);

    const start = Date.now();
    res.on('finish', () => {
      const durationMs = Date.now() - start;
      logStructured({
        level: 'info',
        service: serviceName,
        correlationId,
        stage: 'http',
        message: `${req.method} ${req.originalUrl} -> ${res.statusCode} (${durationMs}ms)`
      });
      if (redis && req.originalUrl !== '/health') {
        void recordTrace(redis, {
          correlationId,
          service: serviceName,
          stage: 'http',
          message: `${req.method} ${req.originalUrl} -> ${res.statusCode}`,
          meta: { statusCode: res.statusCode, durationMs },
          timestamp: new Date().toISOString()
        });
      }
    });
    next();
  };
}

export function logStructured(entry: {
  level: 'info' | 'warn' | 'error';
  service: string;
  correlationId: string;
  stage: string;
  message: string;
  meta?: Record<string, unknown>;
}): void {
  const payload = {
    ts: new Date().toISOString(),
    ...entry
  };
  if (entry.level === 'error') {
    console.error(JSON.stringify(payload));
  } else {
    console.log(JSON.stringify(payload));
  }
}

export async function recordTrace(redis: Redis | undefined, entry: TraceEntry): Promise<void> {
  if (!redis) return;
  try {
    await redis.xadd(
      TRACE_STREAM_KEY,
      'MAXLEN',
      '~',
      '5000',
      '*',
      'data',
      JSON.stringify(entry)
    );
    await redis.publish('pariksha:ws:broadcast', JSON.stringify({ type: 'TRACE', data: entry }));
  } catch {
    // Non-blocking observability
  }
}

export async function getTraceByCorrelationId(redis: Redis, correlationId: string): Promise<TraceEntry[]> {
  const rows = await redis.xrevrange(TRACE_STREAM_KEY, '+', '-', 'COUNT', 1000);
  const matches: TraceEntry[] = [];
  for (const [, fields] of rows) {
    const raw = fields[1];
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as TraceEntry;
      if (parsed.correlationId === correlationId) {
        matches.push(parsed);
      }
    } catch {
      // ignore malformed
    }
  }
  return matches.reverse();
}
