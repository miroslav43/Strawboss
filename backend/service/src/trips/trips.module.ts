import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TripsController } from './trips.controller';
import { TripsService } from './trips.service';
import { TruckIdleProcessor } from './truck-idle.processor';
import { TripAutocompleteProcessor } from './trip-autocomplete.processor';
import { StalePlanSweepProcessor } from './stale-plan-sweep.processor';
import {
  QUEUE_CMR_GENERATION,
  QUEUE_TRUCK_IDLE_CHECK,
  QUEUE_TRIP_AUTOCOMPLETE,
  QUEUE_STALE_PLAN_SWEEP,
  DEFAULT_JOB_OPTIONS,
  RETRYING_JOB_OPTIONS,
} from '../jobs/queues';
import { NotificationsModule } from '../notifications/notifications.module';
import { DeliveryDestinationsModule } from '../delivery-destinations/delivery-destinations.module';
import { AlertsModule } from '../alerts/alerts.module';
import { ParcelsModule } from '../parcels/parcels.module';
import { CmrScansModule } from '../cmr-scans/cmr-scans.module';

@Module({
  imports: [
    BullModule.registerQueue(
      // F64: this module's OWN cmr-generation queue instance does not inherit the
      // JobsModule defaults — repeat the retry policy (enqueueCmr also passes it).
      {
        name: QUEUE_CMR_GENERATION,
        defaultJobOptions: { ...DEFAULT_JOB_OPTIONS, ...RETRYING_JOB_OPTIONS },
      },
      { name: QUEUE_TRUCK_IDLE_CHECK },
      { name: QUEUE_TRIP_AUTOCOMPLETE },
      { name: QUEUE_STALE_PLAN_SWEEP },
    ),
    forwardRef(() => NotificationsModule),
    DeliveryDestinationsModule,
    AlertsModule,
    ParcelsModule,
    CmrScansModule,
  ],
  controllers: [TripsController],
  providers: [TripsService, TruckIdleProcessor, TripAutocompleteProcessor, StalePlanSweepProcessor],
  exports: [TripsService],
})
export class TripsModule {}
