import { Module } from '@nestjs/common';
import { MapsModule } from '../maps/maps.module';
import { PaymentsModule } from '../payments/payments.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { TripViewService } from '../trips/trip-view.service';
import { DispatchService } from './dispatch.service';

@Module({
  imports: [RealtimeModule, MapsModule, PaymentsModule],
  providers: [DispatchService, TripViewService],
  exports: [DispatchService, TripViewService],
})
export class DispatchModule {}
