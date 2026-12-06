import { Module } from '@nestjs/common';
import { MapsModule } from '../maps/maps.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { PricingService } from './pricing.service';
import { QuotesController } from './quotes.controller';

@Module({
  imports: [MapsModule, RealtimeModule],
  controllers: [QuotesController],
  providers: [PricingService],
  exports: [PricingService],
})
export class PricingModule {}
