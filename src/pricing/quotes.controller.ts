import { Body, Controller, Post } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsLatitude, IsLongitude, IsOptional, IsString, Length, ValidateNested,
} from 'class-validator';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { PricingService } from './pricing.service';

export class PlaceDto {
  @IsString() @Length(1, 200) address: string;
  @IsLatitude() lat: number;
  @IsLongitude() lng: number;
}

class QuoteRequestDto {
  @ValidateNested() @Type(() => PlaceDto) pickup: PlaceDto;
  @ValidateNested() @Type(() => PlaceDto) dropoff: PlaceDto;
  @IsOptional() @IsArray() @ArrayMaxSize(2) @ValidateNested({ each: true }) @Type(() => PlaceDto) stops?: PlaceDto[];
  @IsOptional() @IsString() @Length(2, 32) promoCode?: string;
}

@Controller('quotes')
export class QuotesController {
  constructor(private readonly pricing: PricingService) {}

  /** Returns one priced option per category (car, comfort, delivery...). */
  @Post()
  @Roles('PASSENGER')
  create(@CurrentUser() user: AuthUser, @Body() dto: QuoteRequestDto) {
    return this.pricing.createQuotes(user.sub, dto.pickup, dto.dropoff, dto.stops ?? [], dto.promoCode);
  }
}
