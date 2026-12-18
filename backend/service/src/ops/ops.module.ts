import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { DbHostWatchdogProcessor } from './db-host-watchdog.processor';
import { QUEUE_DB_HOST_WATCHDOG } from '../jobs/queues';

/**
 * Infrastructure self-checks that are not part of any business domain — today the
 * Supabase DB-host watchdog (memory / swap / ping, every 5 min).
 */
@Module({
  imports: [BullModule.registerQueue({ name: QUEUE_DB_HOST_WATCHDOG })],
  providers: [DbHostWatchdogProcessor],
})
export class OpsModule {}
