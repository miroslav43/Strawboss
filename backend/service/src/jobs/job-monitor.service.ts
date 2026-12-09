import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { WorkerHost } from '@nestjs/bullmq';
import type { Job, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { REDIS_CONNECTION } from '../config/redis.config';
import { JOB_HEALTH_TTL_S, jobLastFailKey, jobLastOkKey } from './job-health';

/**
 * One place that watches EVERY BullMQ worker in the process (F63).
 *
 * WHY: before this, a job that threw left no trace unless its own processor happened to
 * log (geofence / presence / reconciliation did; alert-evaluation, truck-idle, pin-regen,
 * sync-cleanup, gps-retention did not) — a failing queue was only visible by reading
 * BullMQ's Redis `failed` set by hand, and nothing noticed a repeating job that simply
 * stopped running.
 *
 * HOW: after the BullMQ module has created all workers (its registrar runs in
 * `onModuleInit`, so `onApplicationBootstrap` is the first safe moment) this service walks
 * every provider that is a `WorkerHost`, attaches `completed` / `failed` listeners to its
 * worker and:
 *   - logs every failure as a structured line (warn while BullMQ will still retry, error
 *     on the final failure) plus a `flow` line for the business-transition log;
 *   - stamps `strawboss:jobs:last_ok:<queue>` / `strawboss:jobs:last_fail:<queue>` (epoch
 *     ms) in Redis for the health endpoint / external monitor (see ./job-health.ts).
 *
 * It lives in JobsModule and discovers workers through the DI container, so processors in
 * other modules (geofence, trips, location, beneficiaries, documents, meteo, ...) are
 * covered without being touched, and a processor added tomorrow is covered automatically.
 * Never throws: monitoring must not be able to break job processing.
 */
@Injectable()
export class JobMonitorService implements OnApplicationBootstrap {
  constructor(
    private readonly discovery: DiscoveryService,
    @Inject(REDIS_CONNECTION) private readonly redis: Redis,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  onApplicationBootstrap(): void {
    const queues: string[] = [];
    try {
      for (const wrapper of this.discovery.getProviders()) {
        const instance: unknown = wrapper.instance;
        if (!(instance instanceof WorkerHost)) continue;
        let worker: Worker;
        try {
          worker = instance.worker as Worker;
        } catch {
          continue; // worker not created (e.g. manual registration) — nothing to watch
        }
        this.attach(worker);
        queues.push(worker.name);
      }
    } catch (err) {
      this.winston.warn('Job monitor: worker discovery failed', {
        context: 'JobMonitorService',
        err: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    this.winston.info(`Job monitor attached to ${queues.length} worker(s)`, {
      context: 'JobMonitorService',
      queues: queues.sort(),
    });
  }

  private attach(worker: Worker): void {
    const queue = worker.name;

    worker.on('completed', () => {
      this.stamp(jobLastOkKey(queue));
    });

    worker.on('failed', (job: Job | undefined, err: Error) => {
      this.stamp(jobLastFailKey(queue));
      try {
        const attemptsMade = job?.attemptsMade ?? 0;
        const maxAttempts = job?.opts?.attempts ?? 1;
        const finalFailure = attemptsMade >= maxAttempts;
        const fields = {
          context: 'JobMonitorService',
          queue,
          jobId: job?.id,
          jobName: job?.name,
          attemptsMade,
          maxAttempts,
          finalFailure,
          err: { message: err?.message, ...(finalFailure ? { stack: err?.stack } : {}) },
        };
        this.winston.log('flow', `BullMQ job failed: ${queue}`, fields);
        if (finalFailure) this.winston.error(`BullMQ job failed (final): ${queue}`, fields);
        else this.winston.warn(`BullMQ job failed (will retry): ${queue}`, fields);
      } catch {
        // logging must never throw into the worker
      }
    });
  }

  /** Fire-and-forget SET with TTL; Redis trouble must not touch job processing. */
  private stamp(key: string): void {
    this.redis.set(key, String(Date.now()), 'EX', JOB_HEALTH_TTL_S).catch(() => undefined);
  }
}
