import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { bullmqConnectionFromRedisUrl } from '../config/redis-bullmq';
import { JobSchedulerService } from './job-scheduler.service';
import { JobMonitorService } from './job-monitor.service';
import {
  QUEUE_ALERT_EVALUATION,
  QUEUE_RECONCILIATION,
  QUEUE_CMR_GENERATION,
  QUEUE_COMANDA_GENERATION,
  QUEUE_SYNC_CLEANUP,
  QUEUE_GEOFENCE_CHECK,
  QUEUE_TRUCK_IDLE_CHECK,
  QUEUE_OTA_DEPLOY,
  QUEUE_PIN_REGEN,
  QUEUE_MESSAGE_SEND,
  QUEUE_TRIP_AUTOCOMPLETE,
  QUEUE_PRESENCE_DEADMAN,
  QUEUE_GPS_RETENTION,
  QUEUE_STALE_PLAN_SWEEP,
  QUEUE_DB_HOST_WATCHDOG,
  DEFAULT_JOB_OPTIONS,
  RETRYING_JOB_OPTIONS,
} from './queues';

/**
 * Queues whose jobs fan out to external recipients / render documents get a retry policy
 * on top of the shared retention (F64). `defaultJobOptions` given to registerQueue()
 * REPLACES the shared one (shallow merge), hence the explicit spread of the retention.
 */
const RETRYING_QUEUE_OPTIONS = { ...DEFAULT_JOB_OPTIONS, ...RETRYING_JOB_OPTIONS };

@Module({
  imports: [
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redisUrl = config.get<string>('REDIS_URL', 'redis://localhost:6379')!;
        // F26: retention for every queue registered anywhere (registerQueue merges this
        // shared config into each queue's options).
        return {
          connection: bullmqConnectionFromRedisUrl(redisUrl),
          defaultJobOptions: DEFAULT_JOB_OPTIONS,
        };
      },
    }),
    // DiscoveryService for JobMonitorService (finds every WorkerHost in the app).
    DiscoveryModule,
    BullModule.registerQueue(
      { name: QUEUE_ALERT_EVALUATION },
      { name: QUEUE_RECONCILIATION },
      { name: QUEUE_CMR_GENERATION, defaultJobOptions: RETRYING_QUEUE_OPTIONS },
      { name: QUEUE_COMANDA_GENERATION },
      { name: QUEUE_SYNC_CLEANUP },
      { name: QUEUE_GEOFENCE_CHECK },
      { name: QUEUE_TRUCK_IDLE_CHECK },
      { name: QUEUE_OTA_DEPLOY },
      { name: QUEUE_PIN_REGEN },
      { name: QUEUE_MESSAGE_SEND, defaultJobOptions: RETRYING_QUEUE_OPTIONS },
      { name: QUEUE_TRIP_AUTOCOMPLETE },
      { name: QUEUE_PRESENCE_DEADMAN },
      { name: QUEUE_GPS_RETENTION },
      { name: QUEUE_STALE_PLAN_SWEEP },
      { name: QUEUE_DB_HOST_WATCHDOG },
    ),
  ],
  providers: [JobSchedulerService, JobMonitorService],
  exports: [BullModule],
})
export class JobsModule {}
