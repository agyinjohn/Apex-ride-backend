import { Module } from '@nestjs/common';
import { LocationService } from './location.service';
import { RealtimeGateway } from './realtime.gateway';
import { RealtimeService } from './realtime.service';

@Module({
  providers: [RealtimeService, RealtimeGateway, LocationService],
  exports: [RealtimeService, LocationService],
})
export class RealtimeModule {}
