import { Controller, Get, HttpException, HttpStatus, Inject, Param, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsLatitude, IsLongitude, IsOptional, IsString, Length, Matches } from 'class-validator';
import Redis from 'ioredis';
import { AuthUser, CurrentUser } from '../common/auth';
import { REDIS } from '../common/redis.module';
import { PlacesService } from './places.service';

class SearchDto {
  @IsString() @Length(0, 100) q: string;
  @IsOptional() @Type(() => Number) @IsLatitude() lat?: number;
  @IsOptional() @Type(() => Number) @IsLongitude() lng?: number;
  /** Groups one search and the pick that ends it, so Google bills them as one session. */
  @IsOptional() @Matches(/^[A-Za-z0-9-]{8,64}$/) session?: string;
}
class DetailsDto {
  @IsOptional() @Matches(/^[A-Za-z0-9-]{8,64}$/) session?: string;
}
class PointDto {
  @Type(() => Number) @IsLatitude() lat: number;
  @Type(() => Number) @IsLongitude() lng: number;
}

const PER_MINUTE = 90; // typing fast fires a request every few letters

/** Address search for the apps. The Google key stays on the server. */
@Controller('places')
export class PlacesController {
  constructor(private readonly places: PlacesService, @Inject(REDIS) private readonly redis: Redis) {}

  @Get('autocomplete')
  async autocomplete(@CurrentUser() u: AuthUser, @Query() q: SearchDto) {
    await this.limit(u.sub);
    const near = q.lat != null && q.lng != null ? { lat: q.lat, lng: q.lng } : undefined;
    return this.places.autocomplete(q.q, near, q.session);
  }

  @Get('reverse')
  async reverse(@CurrentUser() u: AuthUser, @Query() q: PointDto) {
    await this.limit(u.sub);
    return this.places.reverse({ lat: q.lat, lng: q.lng });
  }

  @Get(':id')
  async details(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: DetailsDto) {
    await this.limit(u.sub);
    return this.places.details(id, q.session);
  }

  private async limit(userId: string) {
    const key = `places:rate:${userId}:${Math.floor(Date.now() / 60_000)}`;
    const n = await this.redis.incr(key);
    if (n === 1) await this.redis.expire(key, 70);
    if (n > PER_MINUTE) throw new HttpException('Too many searches. Wait a moment and try again.', HttpStatus.TOO_MANY_REQUESTS);
  }
}
