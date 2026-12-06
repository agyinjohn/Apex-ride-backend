import Redis from 'ioredis';
import {
  BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsBoolean, IsIn, IsInt, IsISO8601, IsOptional, IsString, Length, Max, Min, ValidateIf,
} from 'class-validator';
import { and, asc, desc, eq, gte, ilike, inArray, or, sql } from 'drizzle-orm';
import { DB, Database } from '../db/db.module';
import { AuthUser, CurrentUser, Roles, suspendedKey } from '../common/auth';
import { REDIS } from '../common/redis.module';
import { RealtimeService } from '../realtime/realtime.service';
import {
  drivers, ledgerAccounts, ledgerEntries, pricingRules, promotions, safetyIncidents, trips, users, vehicles,
} from '../db/schema';
import { LocationService } from '../realtime/location.service';
import { ACTIVE_STATUSES } from '../trips/trip-state';
import { ChatService } from '../trips/chat.service';
import { TripsService } from '../trips/trips.service';

class PricingDto {
  @IsOptional() @IsInt() @Min(0) baseFare?: number;
  @IsOptional() @IsInt() @Min(0) perKm?: number;
  @IsOptional() @IsInt() @Min(0) perMinute?: number;
  @IsOptional() @IsInt() @Min(0) minimumFare?: number;
  @IsOptional() @IsInt() @Min(0) bookingFee?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}
class PromotionDto {
  @IsOptional() @ValidateIf((o) => o.code !== null) @IsString() @Length(3, 20) code?: string | null;
  @IsString() @Length(3, 60) title: string;
  @IsIn(['PERCENT', 'FIXED']) kind: 'PERCENT' | 'FIXED';
  @IsInt() @Min(1) value: number;
  @IsOptional() @IsInt() @Min(1) maxDiscount?: number;
  @IsBoolean() autoApply: boolean;
  @IsISO8601() startsAt: string;
  @IsISO8601() endsAt: string;
  @IsOptional() @IsInt() @Min(1) usageLimit?: number;
}

function checkPromotion(dto: PromotionDto) {
  if (dto.kind === 'PERCENT' && dto.value > 100) throw new BadRequestException('A percentage discount cannot exceed 100');
  if (new Date(dto.endsAt) <= new Date(dto.startsAt)) throw new BadRequestException('The end date must be after the start date');
  if (!dto.autoApply && !dto.code) throw new BadRequestException('A promotion needs a code unless it applies automatically');
  if (dto.autoApply && dto.code) throw new BadRequestException('Automatic offers have no code');
}
class AdminCancelDto {
  @IsString() @Length(3, 200) reason: string;
}
class VerifyDto {
  @IsBoolean() verified: boolean;
}
class SuspendDto {
  @IsBoolean() suspended: boolean;
}
class ActiveDto {
  @IsBoolean() active: boolean;
}
const TRIP_STATUSES = [...trips.status.enumValues, 'ACTIVE'];
const CATEGORIES = pricingRules.category.enumValues;
class ListDto {
  @IsOptional() @IsIn(TRIP_STATUSES) status?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsIn(['PASSENGER', 'DRIVER', 'ADMIN']) role?: 'PASSENGER' | 'DRIVER' | 'ADMIN';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

@Roles('ADMIN')
@Controller('admin')
export class AdminController {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly locations: LocationService,
    private readonly tripsService: TripsService,
    private readonly chat: ChatService,
    private readonly realtime: RealtimeService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get('overview')
  async overview() {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const [t] = await this.db.select({
      active: sql<number>`count(*) filter (where ${inArray(trips.status, ACTIVE_STATUSES)})::int`,
      completedToday: sql<number>`count(*) filter (where ${trips.status} = 'COMPLETED' and ${trips.completedAt} >= ${startOfDay})::int`,
      cancelledToday: sql<number>`count(*) filter (where ${trips.status} in ('CANCELLED','NO_DRIVERS') and ${trips.requestedAt} >= ${startOfDay})::int`,
      grossToday: sql<number>`coalesce(sum(${trips.finalFare}) filter (where ${trips.completedAt} >= ${startOfDay}), 0)::int`,
      commissionToday: sql<number>`coalesce(sum(${trips.commission}) filter (where ${trips.completedAt} >= ${startOfDay}), 0)::int`,
    }).from(trips);
    const [u] = await this.db.select({
      passengers: sql<number>`count(*) filter (where ${users.role} = 'PASSENGER')::int`,
      drivers: sql<number>`count(*) filter (where ${users.role} = 'DRIVER')::int`,
    }).from(users);
    const [pending] = await this.db.select({ n: sql<number>`count(*)::int` }).from(drivers).where(eq(drivers.verified, false));
    const [sos] = await this.db.select({ n: sql<number>`count(*)::int` }).from(safetyIncidents).where(eq(safetyIncidents.resolved, false));
    const live = await this.locations.allLive();
    return {
      currency: 'GHS', trips: t, users: u, pendingDriverVerifications: pending.n, openSafetyIncidents: sos.n,
      driversOnline: live.length, driversOnTrip: live.filter((d) => d.onTrip).length,
    };
  }

  @Get('drivers/live')
  async live() {
    const live = await this.locations.allLive();
    if (!live.length) return [];
    const rows = await this.db.select({ id: users.id, name: users.name, plate: vehicles.plate })
      .from(users).leftJoin(vehicles, eq(vehicles.driverId, users.id)).where(inArray(users.id, live.map((d) => d.driverId)));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return live.map((d) => ({ ...d, name: byId.get(d.driverId)?.name, plate: byId.get(d.driverId)?.plate }));
  }

  @Get('trips')
  listTrips(@Query() q: ListDto) {
    const conds = [];
    if (q.status === 'ACTIVE') conds.push(inArray(trips.status, ACTIVE_STATUSES));
    else if (q.status) conds.push(eq(trips.status, q.status as (typeof trips.status.enumValues)[number]));
    if (q.q) conds.push(or(ilike(trips.code, `%${q.q}%`), ilike(trips.pickupAddress, `%${q.q}%`), ilike(trips.dropoffAddress, `%${q.q}%`)));
    return this.db.select().from(trips).where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(trips.requestedAt)).limit(q.limit ?? 50);
  }

  @Get('trips/:id')
  async trip(@Param('id', new ParseUUIDPipe()) id: string) {
    return {
      trip: await this.tripsService.get({ sub: 'admin', role: 'ADMIN' }, id),
      events: await this.tripsService.events(id),
      messages: await this.chat.list({ sub: 'admin', role: 'ADMIN' }, id),
    };
  }

  @Post('trips/:id/cancel')
  cancelTrip(@CurrentUser() admin: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: AdminCancelDto) {
    return this.tripsService.adminCancel(admin.sub, id, body.reason);
  }

  @Get('users')
  async listUsers(@Query() q: ListDto) {
    const conds = [];
    if (q.role) conds.push(eq(users.role, q.role));
    if (q.q) conds.push(or(ilike(users.name, `%${q.q}%`), ilike(users.phone, `%${q.q}%`)));
    return this.db.select({
      id: users.id, name: users.name, phone: users.phone, role: users.role, suspended: users.suspended,
      ratingSum: users.ratingSum, ratingCount: users.ratingCount, createdAt: users.createdAt,
      driverVerified: drivers.verified, driverStatus: drivers.status, plate: vehicles.plate,
      vehicle: sql<string | null>`${vehicles.color} || ' ' || ${vehicles.make} || ' ' || ${vehicles.model}`,
      category: vehicles.category,
    }).from(users)
      .leftJoin(drivers, eq(drivers.userId, users.id))
      .leftJoin(vehicles, eq(vehicles.driverId, users.id))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(users.createdAt)).limit(q.limit ?? 100);
  }

  @Patch('drivers/:id/verify')
  async verify(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: VerifyDto) {
    const [d] = await this.db.update(drivers).set({ verified: body.verified }).where(eq(drivers.userId, id)).returning();
    if (!d) throw new NotFoundException('Driver not found');
    await this.db.update(users).set({ identityVerified: body.verified }).where(eq(users.id, id));
    // Revoked drivers go offline now; one on a trip finishes it and gets no further offers.
    if (!body.verified) await this.locations.goOffline(id).catch(() => this.locations.removeFromPool(id));
    return d;
  }

  @Patch('users/:id/suspend')
  async suspend(@CurrentUser() admin: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: SuspendDto) {
    if (id === admin.sub) throw new BadRequestException('You cannot suspend your own account');
    const [u] = await this.db.update(users).set({ suspended: body.suspended }).where(eq(users.id, id)).returning();
    if (!u) throw new NotFoundException('User not found');
    if (body.suspended) {
      await this.redis.set(suspendedKey(id), '1');
      if (u.role === 'DRIVER') await this.locations.goOffline(id).catch(() => this.locations.removeFromPool(id));
      this.realtime.disconnectUser(id);
    } else {
      await this.redis.del(suspendedKey(id));
    }
    return { id: u.id, suspended: u.suspended };
  }

  @Get('pricing')
  pricing() {
    return this.db.select().from(pricingRules).orderBy(asc(pricingRules.sortOrder));
  }

  @Put('pricing/:category')
  async updatePricing(@Param('category') category: string, @Body() dto: PricingDto) {
    if (!(CATEGORIES as readonly string[]).includes(category)) throw new NotFoundException('Unknown category');
    if (!Object.keys(dto).length) throw new BadRequestException('Nothing to update');
    const [r] = await this.db.update(pricingRules).set(dto)
      .where(eq(pricingRules.category, category as (typeof CATEGORIES)[number])).returning();
    if (!r) throw new NotFoundException('Unknown category');
    return r;
  }

  @Get('promotions')
  promotions() {
    return this.db.select().from(promotions).orderBy(desc(promotions.createdAt));
  }

  @Post('promotions')
  async createPromotion(@Body() dto: PromotionDto) {
    checkPromotion(dto);
    const [p] = await this.db.insert(promotions).values({
      ...dto, code: dto.code ? dto.code.toUpperCase() : null,
      startsAt: new Date(dto.startsAt), endsAt: new Date(dto.endsAt),
    }).returning();
    return p;
  }

  @Patch('promotions/:id')
  async togglePromotion(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: ActiveDto) {
    const [p] = await this.db.update(promotions).set({ active: body.active }).where(eq(promotions.id, id)).returning();
    if (!p) throw new NotFoundException('Promotion not found');
    return p;
  }

  @Get('incidents')
  incidents() {
    return this.db.select().from(safetyIncidents).orderBy(asc(safetyIncidents.resolved), desc(safetyIncidents.createdAt)).limit(100);
  }

  @Patch('incidents/:id/resolve')
  async resolve(@Param('id', new ParseUUIDPipe()) id: string) {
    const [i] = await this.db.update(safetyIncidents).set({ resolved: true }).where(eq(safetyIncidents.id, id)).returning();
    if (!i) throw new NotFoundException('Incident not found');
    return i;
  }

  /** Revenue by day for the last 14 days. */
  @Get('revenue')
  async revenue() {
    const since = new Date(Date.now() - 14 * 86400_000);
    return this.db.select({
      day: sql<string>`to_char(date_trunc('day', ${trips.completedAt}), 'YYYY-MM-DD')`,
      trips: sql<number>`count(*)::int`,
      gross: sql<number>`coalesce(sum(${trips.finalFare}), 0)::int`,
      commission: sql<number>`coalesce(sum(${trips.commission}), 0)::int`,
    }).from(trips).where(and(eq(trips.status, 'COMPLETED'), gte(trips.completedAt, since)))
      .groupBy(sql`1`).orderBy(sql`1`);
  }

  /** Ledger integrity check: every transaction must sum to zero. Should always return []. */
  @Get('ledger/check')
  async ledgerCheck() {
    const res = await this.db.execute(sql`
      select transaction_id, sum(amount)::int as total from ledger_entries
      group by transaction_id having sum(amount) <> 0`);
    const [platform] = await this.db.select({ total: sql<number>`coalesce(sum(${ledgerEntries.amount}),0)::int` })
      .from(ledgerEntries).innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
      .where(eq(ledgerAccounts.type, 'PLATFORM_REVENUE'));
    return { unbalanced: res.rows, platformRevenue: platform.total };
  }
}
