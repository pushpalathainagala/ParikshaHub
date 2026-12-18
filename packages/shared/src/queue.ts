import { Redis } from 'ioredis';
import { Queue, Worker, type Processor, type JobsOptions } from 'bullmq';

export function createRedisConnection(name = 'default'): Redis {
  const host = process.env.REDIS_HOST ?? 'localhost';
  const port = Number(process.env.REDIS_PORT ?? 6379);
  const client = new Redis({
    host,
    port,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    connectionName: name
  });
  client.on('error', (err) => {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', component: `redis:${name}`, err: err.message }));
  });
  return client;
}

export function createQueue(queueName: string, connection: Redis): Queue {
  return new Queue(queueName, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 500
      },
      removeOnComplete: { count: 1000 },
      removeOnFail: false
    }
  });
}

export function defaultJobOptions(priority = 5, jobId?: string): JobsOptions {
  return {
    priority,
    jobId,
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 500
    }
  };
}

export function createWorkerWithDlq<T = unknown>(params: {
  queueName: string;
  dlqQueueName: string;
  connection: Redis;
  dlqQueue: Queue;
  concurrency?: number;
  limiter?: { max: number; duration: number };
  processor: Processor<T>;
}): Worker<T> {
  const worker = new Worker<T>(params.queueName, params.processor, {
    connection: params.connection,
    concurrency: params.concurrency ?? 4,
    limiter: params.limiter
  });

  worker.on('failed', async (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 5;
    if (job.attemptsMade >= maxAttempts) {
      await params.dlqQueue.add(
        'dead-letter',
        {
          originalQueue: params.queueName,
          originalJobId: job.id,
          name: job.name,
          data: job.data,
          error: err.message,
          failedAt: new Date().toISOString()
        },
        { removeOnComplete: false }
      );
    }
  });

  return worker;
}
