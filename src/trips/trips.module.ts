import { Module } from '@nestjs/common';
import { DispatchModule } from '../dispatch/dispatch.module';
import { MapsModule } from '../maps/maps.module';
import { VoiceModule } from '../voice/voice.module';
import { PaymentsModule } from '../payments/payments.module';
import { PricingModule } from '../pricing/pricing.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { ShareController, TripsController } from './trips.controller';
import { ChatService } from './chat.service';
import { TripsService } from './trips.service';

@Module({
  imports: [DispatchModule, PricingModule, PaymentsModule, MapsModule, RealtimeModule, VoiceModule],
  controllers: [TripsController, ShareController],
  providers: [TripsService, ChatService],
  exports: [TripsService, ChatService],
})
export class TripsModule {}
