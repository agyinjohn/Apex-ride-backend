import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { driverDocuments, drivers, users, vehicles } from '../db/schema';
import { PushService } from '../notifications/push.service';
import { LocationService } from '../realtime/location.service';

export type DocumentType = (typeof driverDocuments.type.enumValues)[number];
export const DOCUMENT_TYPES = driverDocuments.type.enumValues as readonly DocumentType[];

/** Every driver needs all of these approved, and in date, to be verified. */
export const REQUIRED_DOCUMENTS: readonly DocumentType[] = DOCUMENT_TYPES;
/** Documents with an expiry date; the driver enters it when uploading. */
export const EXPIRING_DOCUMENTS: readonly DocumentType[] = ['DRIVERS_LICENSE', 'GHANA_CARD', 'ROADWORTHY', 'INSURANCE'];
/** Papers that belong to the vehicle, not the driver: changing the number plate needs new ones. */
export const VEHICLE_DOCUMENTS: readonly DocumentType[] = ['VEHICLE_REGISTRATION', 'ROADWORTHY', 'INSURANCE'];

export const DOCUMENT_LABELS: Record<DocumentType, string> = {
  PROFILE_PHOTO: 'Profile photo',
  DRIVERS_LICENSE: "Driver's licence",
  GHANA_CARD: 'Ghana Card',
  VEHICLE_REGISTRATION: 'Vehicle registration',
  ROADWORTHY: 'Roadworthy certificate',
  INSURANCE: 'Insurance certificate',
};

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const GRACE_NO_EXPIRY_MS = 30 * 86400_000; // replacing a photo or registration keeps you verified for 30 days
const WARN_BEFORE_MS = 14 * 86400_000;

/** Works out the file type from its first bytes; the name and the browser's claim are not trusted. */
export function sniffMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 5 && buf.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

const listColumns = {
  id: driverDocuments.id,
  driverId: driverDocuments.driverId,
  type: driverDocuments.type,
  status: driverDocuments.status,
  mime: driverDocuments.mime,
  size: driverDocuments.size,
  expiresAt: driverDocuments.expiresAt,
  graceUntil: driverDocuments.graceUntil,
  rejectReason: driverDocuments.rejectReason,
  reviewedAt: driverDocuments.reviewedAt,
  uploadedAt: driverDocuments.uploadedAt,
};

@Injectable()
export class DocumentsService {
  private readonly log = new Logger(DocumentsService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly push: PushService,
    private readonly locations: LocationService,
  ) {}

  /** The driver's documents, with what is still needed, for the app's checklist. */
  async forDriver(driverId: string) {
    const rows = await this.db.select(listColumns).from(driverDocuments).where(eq(driverDocuments.driverId, driverId));
    const byType = new Map(rows.map((r) => [r.type, r]));
    const now = Date.now();
    const items = DOCUMENT_TYPES.map((type) => {
      const d = byType.get(type);
      const expired = !!d?.expiresAt && d.expiresAt.getTime() <= now;
      return {
        type,
        label: DOCUMENT_LABELS[type],
        needsExpiry: EXPIRING_DOCUMENTS.includes(type),
        required: REQUIRED_DOCUMENTS.includes(type),
        status: !d ? 'MISSING' : expired ? 'EXPIRED' : d.status,
        expiresAt: d?.expiresAt ?? null,
        expiresSoon: !!d?.expiresAt && !expired && d.expiresAt.getTime() - now < WARN_BEFORE_MS,
        rejectReason: d?.rejectReason ?? null,
        uploadedAt: d?.uploadedAt ?? null,
        mime: d?.mime ?? null,
      };
    });
    const [drv] = await this.db.select({ verified: drivers.verified }).from(drivers).where(eq(drivers.userId, driverId));
    return {
      verified: drv?.verified ?? false,
      items,
      /** Still to upload, or to upload again: missing, rejected or expired. */
      todo: items.filter((i) => i.required && ['MISSING', 'REJECTED', 'EXPIRED'].includes(i.status)).map((i) => i.type),
      inReview: items.filter((i) => i.status === 'PENDING').map((i) => i.type),
    };
  }

  /** True when a required document is missing, rejected or out of date. */
  async needsUpload(driverId: string) {
    return (await this.forDriver(driverId)).todo.length > 0;
  }

  async upload(driverId: string, type: DocumentType, file: { buffer: Buffer; size: number } | undefined, expiresAtRaw?: string) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose a photo or PDF to upload');
    if (file.size > MAX_DOCUMENT_BYTES) throw new BadRequestException('That file is over 5 MB. Take a new photo or send a smaller file.');
    const mime = sniffMime(file.buffer);
    if (!mime) throw new BadRequestException('Upload a photo (JPEG, PNG or WebP) or a PDF');
    if (type === 'PROFILE_PHOTO' && mime === 'application/pdf') throw new BadRequestException('Your profile photo must be a photo, not a PDF');

    let expiresAt: Date | null = null;
    if (EXPIRING_DOCUMENTS.includes(type)) {
      if (!expiresAtRaw) throw new BadRequestException(`Enter the expiry date on your ${DOCUMENT_LABELS[type].toLowerCase()}`);
      expiresAt = new Date(expiresAtRaw);
      if (Number.isNaN(expiresAt.getTime())) throw new BadRequestException('Enter a valid expiry date');
      if (expiresAt.getTime() <= Date.now()) throw new BadRequestException(`Your ${DOCUMENT_LABELS[type].toLowerCase()} has expired. Renew it, then upload the new one.`);
      if (expiresAt.getTime() > Date.now() + 15 * 365 * 86400_000) throw new BadRequestException('Check the expiry date');
    }

    const [old] = await this.db.select({ status: driverDocuments.status, expiresAt: driverDocuments.expiresAt, graceUntil: driverDocuments.graceUntil })
      .from(driverDocuments).where(and(eq(driverDocuments.driverId, driverId), eq(driverDocuments.type, type)));
    // Replacing an approved document does not take a working driver offline while the new one is checked.
    const graceUntil = old?.status === 'APPROVED'
      ? old.expiresAt ?? new Date(Date.now() + GRACE_NO_EXPIRY_MS)
      : old?.graceUntil ?? null;

    const fields = {
      status: 'PENDING' as const, mime, size: file.size, content: file.buffer, expiresAt, graceUntil,
      rejectReason: null, reviewedBy: null, reviewedAt: null, uploadedAt: new Date(),
    };
    await this.db.insert(driverDocuments).values({ driverId, type, ...fields })
      .onConflictDoUpdate({ target: [driverDocuments.driverId, driverDocuments.type], set: fields });
    return this.forDriver(driverId);
  }

  async file(driverId: string, type: DocumentType) {
    const [d] = await this.db.select({ mime: driverDocuments.mime, content: driverDocuments.content }).from(driverDocuments)
      .where(and(eq(driverDocuments.driverId, driverId), eq(driverDocuments.type, type)));
    if (!d) throw new NotFoundException('Not uploaded yet');
    return d;
  }

  async fileById(id: string) {
    const [d] = await this.db.select({ mime: driverDocuments.mime, content: driverDocuments.content }).from(driverDocuments)
      .where(eq(driverDocuments.id, id));
    if (!d) throw new NotFoundException('Document not found');
    return d;
  }

  /** Admin review queue: documents waiting, oldest first, with who sent them. */
  async queue(status: 'PENDING' | 'APPROVED' | 'REJECTED' = 'PENDING') {
    const rows = await this.db.select({
      ...listColumns, driverName: users.name, driverPhone: users.phone, verified: drivers.verified,
      plate: vehicles.plate, category: vehicles.category,
    }).from(driverDocuments)
      .innerJoin(users, eq(users.id, driverDocuments.driverId))
      .innerJoin(drivers, eq(drivers.userId, driverDocuments.driverId))
      .leftJoin(vehicles, eq(vehicles.driverId, driverDocuments.driverId))
      .where(eq(driverDocuments.status, status))
      .orderBy(status === 'PENDING' ? asc(driverDocuments.uploadedAt) : sql`${driverDocuments.reviewedAt} desc nulls last`)
      .limit(200);
    return rows.map((r) => ({ ...r, label: DOCUMENT_LABELS[r.type] }));
  }

  async forAdmin(driverId: string) {
    const docs = await this.forDriver(driverId);
    const ids = await this.db.select({ id: driverDocuments.id, type: driverDocuments.type }).from(driverDocuments)
      .where(eq(driverDocuments.driverId, driverId));
    const idOf = new Map(ids.map((r) => [r.type, r.id]));
    return { ...docs, items: docs.items.map((i) => ({ ...i, id: idOf.get(i.type) ?? null })) };
  }

  async review(adminId: string, id: string, approved: boolean, reason?: string) {
    const [doc] = await this.db.select(listColumns).from(driverDocuments).where(eq(driverDocuments.id, id));
    if (!doc) throw new NotFoundException('Document not found');
    const why = reason?.trim();
    if (!approved && !why) throw new BadRequestException('Say why it was rejected, so the driver knows what to fix');
    if (approved && doc.expiresAt && doc.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('This document has expired. Reject it and ask for the renewed one.');
    }
    const [updated] = await this.db.update(driverDocuments).set({
      status: approved ? 'APPROVED' : 'REJECTED',
      rejectReason: approved ? null : why,
      graceUntil: approved ? null : doc.graceUntil,
      reviewedBy: adminId,
      reviewedAt: new Date(),
    }).where(eq(driverDocuments.id, id)).returning(listColumns);

    const label = DOCUMENT_LABELS[doc.type];
    let nowVerified = false;
    if (approved) nowVerified = await this.verifyIfComplete(doc.driverId);
    if (!approved) {
      this.push.notify(doc.driverId, 'DRIVER', {
        title: `${label} not accepted`, body: `${why} Upload it again in Documents.`,
        data: { type: 'documents' }, channel: 'account',
      });
    } else if (!nowVerified) {
      this.push.notify(doc.driverId, 'DRIVER', {
        title: `${label} approved`, body: 'Thanks. We will tell you when everything is checked.',
        data: { type: 'documents' }, channel: 'account',
      });
    }
    return { ...updated, label, driverVerified: nowVerified || undefined };
  }

  /**
   * Verifies the driver when every required document is approved and in date. Returns true if
   * this call verified them. It never unverifies: expiry and admin action do that.
   */
  async verifyIfComplete(driverId: string) {
    const rows = await this.db.select({ type: driverDocuments.type, status: driverDocuments.status, expiresAt: driverDocuments.expiresAt })
      .from(driverDocuments).where(eq(driverDocuments.driverId, driverId));
    const ok = new Set(rows.filter((r) => r.status === 'APPROVED' && (!r.expiresAt || r.expiresAt.getTime() > Date.now())).map((r) => r.type));
    if (!REQUIRED_DOCUMENTS.every((t) => ok.has(t))) return false;
    const [v] = await this.db.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.driverId, driverId));
    if (!v) return false;
    const changed = await this.db.update(drivers).set({ verified: true })
      .where(and(eq(drivers.userId, driverId), eq(drivers.verified, false))).returning({ id: drivers.userId });
    if (!changed.length) return false;
    await this.db.update(users).set({ identityVerified: true }).where(eq(users.id, driverId));
    this.push.notify(driverId, 'DRIVER', {
      title: "You're approved to drive", body: 'All your documents are checked. Go online to start getting trips.',
      data: { type: 'documents' }, channel: 'account',
    });
    return true;
  }

  /** A changed number plate means the vehicle papers on file are for another vehicle. */
  async invalidate(driverId: string, types: readonly DocumentType[], reason: string) {
    await this.db.update(driverDocuments)
      .set({ status: 'REJECTED', rejectReason: reason, graceUntil: null, reviewedBy: null, reviewedAt: new Date() })
      .where(and(eq(driverDocuments.driverId, driverId), inArray(driverDocuments.type, [...types])));
  }

  /**
   * Hourly: a verified driver whose document has run out (or whose replacement was not approved
   * before the old one ran out) is unverified and taken offline, and told why. Also warns two
   * weeks before an expiry date.
   */
  async enforceExpiry(now = new Date(), onlyDriver?: string) {
    const lapsed = await this.db.select({ driverId: driverDocuments.driverId, type: driverDocuments.type })
      .from(driverDocuments)
      .innerJoin(drivers, eq(drivers.userId, driverDocuments.driverId))
      .where(and(eq(drivers.verified, true), onlyDriver ? eq(drivers.userId, onlyDriver) : undefined, sql`(
        (${driverDocuments.status} = 'APPROVED' and ${driverDocuments.expiresAt} <= ${now})
        or (${driverDocuments.status} <> 'APPROVED' and ${driverDocuments.graceUntil} <= ${now})
      )`));
    const byDriver = new Map<string, DocumentType[]>();
    for (const r of lapsed) byDriver.set(r.driverId, [...(byDriver.get(r.driverId) ?? []), r.type]);
    const lapsedTypes = [...byDriver.values()].flat();
    for (const [driverId, types] of byDriver) {
      await this.db.update(drivers).set({ verified: false }).where(eq(drivers.userId, driverId));
      await this.db.update(users).set({ identityVerified: false }).where(eq(users.id, driverId));
      // A driver on a trip finishes it; they just get no new offers.
      await this.locations.goOffline(driverId).catch(() => this.locations.removeFromPool(driverId));
      const names = types.map((t) => DOCUMENT_LABELS[t].toLowerCase()).join(' and ');
      this.push.notify(driverId, 'DRIVER', {
        title: 'You are offline: a document has expired',
        body: `Your ${names} is out of date. Upload the renewed one in Documents to drive again.`,
        data: { type: 'documents' }, channel: 'account',
      });
      this.log.log(`Driver ${driverId} unverified: ${types.join(', ')} expired`);
    }
    if (onlyDriver) return { unverified: [...byDriver.keys()], lapsedTypes, warned: 0 };

    const soon = await this.db.select({ id: driverDocuments.id, driverId: driverDocuments.driverId, type: driverDocuments.type, expiresAt: driverDocuments.expiresAt })
      .from(driverDocuments)
      .where(and(eq(driverDocuments.status, 'APPROVED'), isNotNull(driverDocuments.expiresAt),
        lt(driverDocuments.expiresAt, new Date(now.getTime() + WARN_BEFORE_MS)), sql`${driverDocuments.expiresAt} > ${now}`));
    for (const d of soon) {
      const key = `docwarn:${d.id}:${d.expiresAt!.getTime()}`;
      if (!(await this.redis.set(key, '1', 'EX', 30 * 86400, 'NX'))) continue;
      const days = Math.max(1, Math.ceil((d.expiresAt!.getTime() - now.getTime()) / 86400_000));
      this.push.notify(d.driverId, 'DRIVER', {
        title: `${DOCUMENT_LABELS[d.type]} expires in ${days} day${days === 1 ? '' : 's'}`,
        body: 'Upload the renewed one now so you can keep driving without a break.',
        data: { type: 'documents' }, channel: 'account',
      });
    }
    return { unverified: [...byDriver.keys()], lapsedTypes, warned: soon.length };
  }
}
