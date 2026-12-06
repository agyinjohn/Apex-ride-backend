import { Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { normalizeGhanaPhone } from '../auth/auth.service';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import type { MomoNetwork } from './paystack.service';
import { PayoutsService } from './payouts.service';

class PayoutAccountDto {
  @IsIn(['MTN', 'TELECEL', 'AIRTELTIGO']) network: MomoNetwork;
  @IsString() @Length(9, 16) number: string;
  @IsString() @Length(2, 60) name: string; // as registered on the MoMo wallet
}

class PayoutDto {
  @IsInt() @Min(1) @Max(1_000_000) amount: number; // pesewas
}

class PayoutListQuery {
  @IsOptional() @IsIn(['PENDING', 'PAID', 'FAILED']) status?: 'PENDING' | 'PAID' | 'FAILED';
}

@Controller()
export class PayoutsController {
  constructor(private readonly payouts: PayoutsService) {}

  /** Balance available to cash out, the MoMo wallet on file and recent cash-outs. */
  @Get('drivers/me/payouts')
  @Roles('DRIVER')
  overview(@CurrentUser() u: AuthUser) {
    return this.payouts.overview(u.sub);
  }

  @Put('drivers/me/payout-account')
  @Roles('DRIVER')
  account(@CurrentUser() u: AuthUser, @Body() dto: PayoutAccountDto) {
    return this.payouts.setAccount(u.sub, dto.network, normalizeGhanaPhone(dto.number), dto.name);
  }

  @Post('drivers/me/payouts')
  @Roles('DRIVER')
  request(@CurrentUser() u: AuthUser, @Body() dto: PayoutDto) {
    return this.payouts.request(u.sub, dto.amount);
  }

  @Get('admin/payouts')
  @Roles('ADMIN')
  list(@Query() q: PayoutListQuery) {
    return this.payouts.list(q.status);
  }

  @Get('admin/money')
  @Roles('ADMIN')
  money() {
    return this.payouts.summary();
  }

  @Get('admin/unpaid-fares')
  @Roles('ADMIN')
  unpaid() {
    return this.payouts.owing();
  }

  @Post('admin/payouts/:reference/check')
  @Roles('ADMIN')
  check(@Param('reference') reference: string) {
    return this.payouts.check(reference);
  }
}
