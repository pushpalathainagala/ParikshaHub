import type { Redis } from 'ioredis';
import type { Request } from 'express';

const CLOCK_REDIS_KEY = 'pariksha:system_clock:fixed_iso';

export async function getSystemNow(redis?: Redis | null, req?: Request): Promise<Date> {
  const headerTime = req?.header('x-system-time');
  if (headerTime) {
    const parsed = new Date(headerTime);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  if (redis) {
    try {
      const fixedIso = await redis.get(CLOCK_REDIS_KEY);
      if (fixedIso) {
        const parsed = new Date(fixedIso);
        if (!Number.isNaN(parsed.getTime())) {
          return parsed;
        }
      }
    } catch {
      // Fallback to wall clock if Redis is transiently unreachable
    }
  }
  return new Date();
}

export async function setSystemTime(redis: Redis, isoTime: string | null): Promise<void> {
  if (!isoTime) {
    await redis.del(CLOCK_REDIS_KEY);
    return;
  }
  const parsed = new Date(isoTime);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${isoTime}`);
  }
  await redis.set(CLOCK_REDIS_KEY, parsed.toISOString());
}
