import { Body, Controller, Get, Param, ParseIntPipe, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsIn, IsInt, IsISO8601, IsLatitude, IsLongitude, IsOptional, IsString, IsUUID, Length,
  Matches, Max, Min, ValidateNested,
} from 'class-validator';
import { normalizeGhanaPhone } from '../auth/auth.service';
import { AuthUser, CurrentUser, Public, Roles } from '../common/auth';
import { PlaceDto } from '../pricing/quotes.controller';
import { DispatchService } from '../dispatch/dispatch.service';
import { ChatService } from './chat.service';
import { TripsService } from './trips.service';

class DeliveryDto {
  @IsString() @Length(2, 60) recipientName: string;
  @IsString() @Length(9, 16) recipientPhone: string;
  @IsOptional() @IsString() @Length(0, 200) note?: string;
}
class RequestTripDto {
  @IsUUID() quoteId: string;
  @IsIn(['CASH', 'MOMO', 'WALLET']) paymentMethod: 'CASH' | 'MOMO' | 'WALLET';
  @IsOptional() @IsISO8601() scheduledFor?: string;
  @IsOptional() @ValidateNested() @Type(() => DeliveryDto) delivery?: DeliveryDto;
}
class RescheduleDto {
  @IsISO8601() scheduledFor: string;
}
class MessageDto {
  @IsString() @Length(1, 500) body: string;
}
class CompleteDto {
  @IsOptional() @Matches(/^(\d{4}|DEMO)$/) pin?: string;
}
class CancelDto {
  @IsOptional() @IsString() @Length(1, 200) reason?: string;
}
class StartDto {
  @Matches(/^(\d{4}|DEMO)$/) pin: string;
}
class RateDto {
  @IsInt() @Min(1) @Max(5) stars: number;
  @IsOptional() @IsString() @Length(1, 500) comment?: string;
}
class EditRouteDto {
  @IsOptional() @ValidateNested() @Type(() => PlaceDto) dropoff?: PlaceDto;
  @IsOptional() @IsArray() @ArrayMaxSize(2) @ValidateNested({ each: true }) @Type(() => PlaceDto) stops?: PlaceDto[];
}
class SosDto {
  @IsOptional() @IsLatitude() lat?: number;
  @IsOptional() @IsLongitude() lng?: number;
}
class HistoryDto {
  @IsOptional() @IsIn(['RIDE', 'DELIVERY']) serviceType?: 'RIDE' | 'DELIVERY';
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
  @IsOptional() @IsISO8601() before?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) limit?: number;
}

const Id = () => Param('id', new ParseUUIDPipe());

@Controller('trips')
export class TripsController {
  constructor(
    private readonly trips: TripsService,
    private readonly dispatch: DispatchService,
    private readonly chat: ChatService,
  ) {}

  @Post()
  @Roles('PASSENGER')
  request(@CurrentUser() u: AuthUser, @Body() dto: RequestTripDto) {
    const delivery = dto.delivery && { ...dto.delivery, recipientPhone: normalizeGhanaPhone(dto.delivery.recipientPhone) };
    return this.trips.request(u.sub, { ...dto, delivery });
  }

  @Get('active')
  active(@CurrentUser() u: AuthUser) {
    return this.trips.active(u);
  }

  @Get('scheduled')
  @Roles('PASSENGER')
  scheduled(@CurrentUser() u: AuthUser) {
    return this.trips.scheduled(u.sub);
  }

  @Post(':id/reschedule')
  @Roles('PASSENGER')
  reschedule(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: RescheduleDto) {
    return this.trips.reschedule(u.sub, id, dto.scheduledFor);
  }

  @Get()
  history(@CurrentUser() u: AuthUser, @Query() q: HistoryDto) {
    return this.trips.history(u, q);
  }

  @Get(':id')
  get(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.trips.get(u, id);
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: CancelDto) {
    return this.trips.cancel(u, id, dto.reason);
  }

  @Post(':id/route')
  @Roles('PASSENGER')
  editRoute(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: EditRouteDto) {
    return this.trips.editRoute(u.sub, id, dto);
  }

  @Post(':id/accept')
  @Roles('DRIVER')
  accept(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.dispatch.accept(u.sub, id);
  }

  @Post(':id/decline')
  @Roles('DRIVER')
  decline(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.dispatch.decline(u.sub, id);
  }

  @Post(':id/arrive')
  @Roles('DRIVER')
  arrive(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.trips.arrive(u.sub, id);
  }

  @Post(':id/start')
  @Roles('DRIVER')
  start(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: StartDto) {
    return this.trips.start(u.sub, id, dto.pin);
  }

  @Post(':id/stops/:seq/arrive')
  @Roles('DRIVER')
  reachStop(@CurrentUser() u: AuthUser, @Id() id: string, @Param('seq', new ParseIntPipe()) seq: number) {
    return this.trips.reachStop(u.sub, id, seq);
  }

  @Get(':id/messages')
  messages(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.chat.list(u, id);
  }

  @Post(':id/messages')
  sendMessage(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: MessageDto) {
    return this.chat.send(u, id, dto.body);
  }

  @Post(':id/messages/read')
  readMessages(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.chat.markRead(u, id);
  }

  @Post(':id/no-show')
  @Roles('DRIVER')
  noShow(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.trips.noShow(u.sub, id);
  }

  @Post(':id/complete')
  @Roles('DRIVER')
  complete(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: CompleteDto) {
    return this.trips.complete(u.sub, id, dto.pin);
  }

  @Post(':id/rate')
  rate(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: RateDto) {
    return this.trips.rate(u, id, dto.stars, dto.comment);
  }

  @Post(':id/share')
  @Roles('PASSENGER')
  share(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.trips.createShareLink(u.sub, id);
  }

  @Post(':id/sos')
  sos(@CurrentUser() u: AuthUser, @Id() id: string, @Body() dto: SosDto) {
    return this.trips.sos(u, id, dto.lat != null && dto.lng != null ? { lat: dto.lat, lng: dto.lng } : undefined);
  }

  @Post(':id/call')
  call(@CurrentUser() u: AuthUser, @Id() id: string) {
    return this.trips.callProxy(u, id);
  }
}

@Public()
@Controller('share')
export class ShareController {
  constructor(private readonly trips: TripsService) {}

  @Get(':token')
  view(@Param('token') token: string) {
    return this.trips.publicShare(token);
  }
}
