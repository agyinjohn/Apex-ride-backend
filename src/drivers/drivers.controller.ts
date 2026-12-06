import { Body, Controller, Get, Inject, Post, Put } from '@nestjs/common';
import { IsIn, IsLatitude, IsLongitude, IsNumber, IsOptional, IsString, Length, Matches } from 'class-validator';
import { and, eq, gte, sql } from 'drizzle-orm';
import { DB, Database } from '../db/db.module';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { drivers, trips, vehicles } from '../db/schema';
import { LedgerService } from '../payments/ledger.service';
import { LocationService } from '../realtime/location.service';

class VehicleDto {
  @IsString() @Length(2, 30) make: string;
  @IsString() @Length(1, 30) model: string;
  @IsString() @Length(2, 20) color: string;
  @Matches(/^[A-Z0-9][A-Z0-9 -]{3,14}$/i, { message: 'Enter a valid number plate, e.g. GR 1234-24' }) plate: string;
  @IsIn(['ECONOMY', 'COMFORT', 'MOTO_DELIVERY', 'CAR_DELIVERY']) category: 'ECONOMY' | 'COMFORT' | 'MOTO_DELIVERY' | 'CAR_DELIVERY';
}
class LocationDto {
  @IsLatitude() lat: number;
  @IsLongitude() lng: number;
  @IsOptional() @IsNumber() heading?: number;
}
class LicenseDto {
  @IsString() @Length(4, 30) licenseNo: string;
}

@Roles('DRIVER')
@Controller('drivers/me')
export class DriversController {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly locations: LocationService,
    private readonly ledger: LedgerService,
  ) {}

  @Get()
  async profile(@CurrentUser() u: AuthUser) {
    const [d] = await this.db.select().from(drivers).where(eq(drivers.userId, u.sub));
    const [v] = await this.db.select().from(vehicles).where(eq(vehicles.driverId, u.sub));
    return { ...d, vehicle: v ?? null };
  }

  @Put('license')
  async license(@CurrentUser() u: AuthUser, @Body() dto: LicenseDto) {
    await this.db.update(drivers).set({ licenseNo: dto.licenseNo }).where(eq(drivers.userId, u.sub));
    return this.profile(u);
  }

  @Put('vehicle')
  async vehicle(@CurrentUser() u: AuthUser, @Body() dto: VehicleDto) {
    const plate = dto.plate.toUpperCase();
    await this.db.insert(vehicles).values({ ...dto, plate, driverId: u.sub })
      .onConflictDoUpdate({ target: vehicles.driverId, set: { ...dto, plate } });
    // A vehicle change needs re-verification before the driver can go online again.
    await this.db.update(drivers).set({ verified: false }).where(eq(drivers.userId, u.sub));
    return this.profile(u);
  }

  @Post('online')
  async online(@CurrentUser() u: AuthUser, @Body() dto: LocationDto) {
    const category = await this.locations.goOnline(u.sub);
    await this.locations.update(u.sub, dto);
    return { status: 'ONLINE', category };
  }

  @Post('offline')
  async offline(@CurrentUser() u: AuthUser) {
    await this.locations.goOffline(u.sub);
    return { status: 'OFFLINE' };
  }

  /** REST fallback for location when the socket is down. */
  @Post('location')
  async location(@CurrentUser() u: AuthUser, @Body() dto: LocationDto) {
    return { ok: await this.locations.update(u.sub, dto) };
  }

  @Get('earnings')
  async earnings(@CurrentUser() u: AuthUser) {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const [today] = await this.db.select({
      trips: sql<number>`count(*)::int`,
      gross: sql<number>`coalesce(sum(${trips.finalFare}), 0)::int`,
      commission: sql<number>`coalesce(sum(${trips.commission}), 0)::int`,
    }).from(trips).where(and(eq(trips.driverId, u.sub), eq(trips.status, 'COMPLETED'), gte(trips.completedAt, startOfDay)));
    return {
      currency: 'GHS',
      today: { ...today, net: today.gross - today.commission },
      wallet: await this.ledger.statement(u.sub, 'DRIVER_WALLET', 10),
    };
  }
}
