import {
  BadRequestException, Body, Controller, Get, Inject, Param, ParseEnumPipe, Post, Put, StreamableFile, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsIn, IsLatitude, IsLongitude, IsNumber, IsOptional, IsString, Length, Matches } from 'class-validator';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { ACTIVE_STATUSES } from '../trips/trip-state';
import { DB, Database } from '../db/db.module';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { drivers, trips, vehicles } from '../db/schema';
import { LedgerService, driverMaxDebt } from '../payments/ledger.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { LocationService } from '../realtime/location.service';
import { DOCUMENT_LABELS, DOCUMENT_TYPES, DocumentType, DocumentsService, MAX_DOCUMENT_BYTES, VEHICLE_DOCUMENTS } from './documents.service';

const docTypePipe = new ParseEnumPipe(Object.fromEntries(DOCUMENT_TYPES.map((t) => [t, t])), {
  exceptionFactory: () => new BadRequestException('Unknown document type'),
});
class UploadDto {
  @IsOptional() @IsString() expiresAt?: string;
}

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
    private readonly dispatch: DispatchService,
    private readonly documents: DocumentsService,
  ) {}

  /** The trip offer waiting for this driver, if any; the app asks when opened from a notification. */
  @Get('offer')
  async offer(@CurrentUser() u: AuthUser) {
    return { offer: await this.dispatch.pendingOffer(u.sub) };
  }

  @Get()
  async profile(@CurrentUser() u: AuthUser) {
    const [d] = await this.db.select().from(drivers).where(eq(drivers.userId, u.sub));
    const [v] = await this.db.select().from(vehicles).where(eq(vehicles.driverId, u.sub));
    const balance = await this.ledger.walletBalance(u.sub, 'DRIVER_WALLET');
    // Everything stopping the driver from going online, so the app can say what to do next.
    const blockers: string[] = [];
    if (!v) blockers.push('ADD_VEHICLE');
    if (!d.licenseNo) blockers.push('ADD_LICENSE');
    if (!d.verified && (await this.documents.needsUpload(u.sub))) blockers.push('ADD_DOCUMENTS');
    if (!d.verified) blockers.push('AWAITING_VERIFICATION');
    if (balance < -driverMaxDebt()) blockers.push('COMMISSION_OWED');
    return {
      ...d, vehicle: v ?? null, walletBalance: balance, maxDebt: driverMaxDebt(), currency: 'GHS',
      canGoOnline: blockers.every((b) => b === 'ADD_LICENSE'), blockers,
    };
  }

  @Put('license')
  async license(@CurrentUser() u: AuthUser, @Body() dto: LicenseDto) {
    const licenseNo = dto.licenseNo.trim().toUpperCase();
    const [d] = await this.db.select({ licenseNo: drivers.licenseNo }).from(drivers).where(eq(drivers.userId, u.sub));
    if (d.licenseNo !== licenseNo) {
      await this.assertNotOnTrip(u.sub);
      // A new licence must be checked again before the driver can go online.
      await this.locations.goOffline(u.sub);
      await this.db.update(drivers).set({ licenseNo, verified: false }).where(eq(drivers.userId, u.sub));
      if (d.licenseNo) await this.documents.invalidate(u.sub, ['DRIVERS_LICENSE'], 'You changed your licence number. Upload a photo of the new licence.');
      await this.documents.verifyIfComplete(u.sub);
    }
    return this.profile(u);
  }

  @Put('vehicle')
  async vehicle(@CurrentUser() u: AuthUser, @Body() dto: VehicleDto) {
    await this.assertNotOnTrip(u.sub);
    const plate = dto.plate.trim().toUpperCase().replace(/\s+/g, ' ');
    const fields = { make: dto.make.trim(), model: dto.model.trim(), color: dto.color.trim(), plate, category: dto.category };
    const [current] = await this.db.select().from(vehicles).where(eq(vehicles.driverId, u.sub));
    const changed = !current || (Object.keys(fields) as (keyof typeof fields)[]).some((k) => current[k] !== fields[k]);
    if (changed) {
      // Go offline first: the live pool is keyed by category, and the new vehicle needs re-verification.
      await this.locations.goOffline(u.sub);
      await this.db.insert(vehicles).values({ ...fields, driverId: u.sub })
        .onConflictDoUpdate({ target: vehicles.driverId, set: fields });
      await this.db.update(drivers).set({ verified: false }).where(eq(drivers.userId, u.sub));
      if (current && current.plate !== plate) {
        await this.documents.invalidate(u.sub, VEHICLE_DOCUMENTS, 'You changed your vehicle. Upload the papers for the new one.');
      }
      await this.documents.verifyIfComplete(u.sub);
    }
    return this.profile(u);
  }

  /** Upload checklist: each document's status, and what is still needed. */
  @Get('documents')
  async listDocuments(@CurrentUser() u: AuthUser) {
    return this.documents.forDriver(u.sub);
  }

  /** Multipart upload: field `file` (JPEG, PNG, WebP or PDF, up to 5 MB) and `expiresAt` where the document has one. */
  @Post('documents/:type')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } }))
  async uploadDocument(
    @CurrentUser() u: AuthUser,
    @Param('type', docTypePipe) type: DocumentType,
    @UploadedFile() file: { buffer: Buffer; size: number } | undefined,
    @Body() dto: UploadDto,
  ) {
    return this.documents.upload(u.sub, type, file, dto.expiresAt);
  }

  @Get('documents/:type/file')
  async documentFile(@CurrentUser() u: AuthUser, @Param('type', docTypePipe) type: DocumentType) {
    const d = await this.documents.file(u.sub, type);
    return new StreamableFile(d.content, { type: d.mime, disposition: 'inline', length: d.content.length });
  }

  @Post('online')
  async online(@CurrentUser() u: AuthUser, @Body() dto: LocationDto) {
    if (await this.ledger.driverOverDebtLimit(u.sub)) {
      const owed = -(await this.ledger.walletBalance(u.sub, 'DRIVER_WALLET'));
      throw new BadRequestException(`You owe GH₵${(owed / 100).toFixed(2)} in Apex fees. Pay it to go online again.`);
    }
    // Catches a document that ran out since the hourly check.
    const lapsed = await this.documents.enforceExpiry(new Date(), u.sub);
    if (lapsed.unverified.length) {
      const names = lapsed.lapsedTypes.map((t) => DOCUMENT_LABELS[t].toLowerCase()).join(' and ');
      throw new BadRequestException(`Your ${names} has expired. Upload the renewed one in Documents to drive again.`);
    }
    const category = await this.locations.goOnline(u.sub);
    await this.locations.update(u.sub, dto);
    return { status: 'ONLINE', category };
  }

  @Post('offline')
  async offline(@CurrentUser() u: AuthUser) {
    await this.locations.goOffline(u.sub);
    return { status: 'OFFLINE' };
  }

  private async assertNotOnTrip(driverId: string) {
    const [active] = await this.db.select({ id: trips.id }).from(trips)
      .where(and(eq(trips.driverId, driverId), inArray(trips.status, ACTIVE_STATUSES)));
    if (active) throw new BadRequestException('Finish your trip first');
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
    const summary = async (since: Date) => {
      const [r] = await this.db.select({
        trips: sql<number>`count(*)::int`,
        gross: sql<number>`coalesce(sum(${trips.finalFare}), 0)::int`,
        commission: sql<number>`coalesce(sum(${trips.commission}), 0)::int`,
      }).from(trips).where(and(eq(trips.driverId, u.sub), eq(trips.status, 'COMPLETED'), gte(trips.completedAt, since)));
      return { ...r, net: r.gross - r.commission };
    };
    return {
      currency: 'GHS',
      today: await summary(startOfDay),
      last7Days: await summary(new Date(startOfDay.getTime() - 6 * 86400_000)),
      wallet: await this.ledger.statement(u.sub, 'DRIVER_WALLET', 10),
    };
  }
}
