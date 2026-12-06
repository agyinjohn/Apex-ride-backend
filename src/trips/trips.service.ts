import {
  BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException,
} from '@nestjs/common';
import { randomBytes, randomInt } from 'crypto';
import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import { DB, Database } from '../db/db.module';
import { AuthUser } from '../common/auth';
import { haversineM } from '../common/geo';
import {
  drivers, promotions, quotes, ratings, safetyIncidents, StopInput, Trip, tripEvents, tripStops, trips, users,
} from '../db/schema';
import { DispatchService } from '../dispatch/dispatch.service';
import { MapsService } from '../maps/maps.service';
import { LedgerService } from '../payments/ledger.service';
import { PricingService } from '../pricing/pricing.service';
import { LocationService } from '../realtime/location.service';
import { RealtimeService } from '../realtime/realtime.service';
import { ACTIVE_STATUSES, transition } from './trip-state';
import { TripViewService } from './trip-view.service';

const ARRIVAL_RADIUS_M = 300;
const MIN_SCHEDULE_LEAD_MS = 20 * 60_000;
const SHARE_TTL_MS = 12 * 3600_000;

export type RequestTripInput = { quoteId: string; paymentMethod: Trip['paymentMethod']; scheduledFor?: string };
export type HistoryQuery = { serviceType?: 'RIDE' | 'DELIVERY'; from?: string; to?: string; before?: string; limit?: number };

function tripCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
}

@Injectable()
export class TripsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly dispatch: DispatchService,
    private readonly views: TripViewService,
    private readonly ledger: LedgerService,
    private readonly pricing: PricingService,
    private readonly maps: MapsService,
    private readonly locations: LocationService,
    private readonly realtime: RealtimeService,
  ) {}

  // ---------- passenger ----------

  async request(passengerId: string, input: RequestTripInput) {
    const scheduledFor = input.scheduledFor ? new Date(input.scheduledFor) : null;
    if (scheduledFor && (isNaN(+scheduledFor) || +scheduledFor < Date.now() + MIN_SCHEDULE_LEAD_MS)) {
      throw new BadRequestException('Schedule at least 20 minutes ahead');
    }
    if (!scheduledFor) {
      const [active] = await this.db.select({ id: trips.id }).from(trips)
        .where(and(eq(trips.passengerId, passengerId), inArray(trips.status, ACTIVE_STATUSES)));
      if (active) throw new BadRequestException('You already have a trip in progress');
    }

    const trip = await this.db.transaction(async (tx) => {
      // Consume the quote exactly once; it must belong to this user and still be valid.
      const [q] = await tx.update(quotes).set({ usedAt: new Date() })
        .where(and(eq(quotes.id, input.quoteId), eq(quotes.userId, passengerId),
          sql`${quotes.usedAt} is null`, gte(quotes.expiresAt, new Date())))
        .returning();
      if (!q) throw new BadRequestException('This price has expired. Please refresh.');
      if (scheduledFor && q.serviceType !== 'RIDE') throw new BadRequestException('Only rides can be scheduled');

      if (input.paymentMethod === 'WALLET') {
        const bal = await this.ledger.balance(tx, await this.ledger.account(tx, passengerId, 'PASSENGER_WALLET'));
        if (bal < q.total) throw new BadRequestException('Not enough wallet balance for this trip');
      }
      if (q.promotionId) {
        await tx.update(promotions).set({ usedCount: sql`${promotions.usedCount} + 1` }).where(eq(promotions.id, q.promotionId));
      }

      const [t] = await tx.insert(trips).values({
        code: tripCode(), passengerId, category: q.category, serviceType: q.serviceType,
        status: scheduledFor ? 'SCHEDULED' : 'SEARCHING', paymentMethod: input.paymentMethod,
        quoteId: q.id, quotedFare: q.total, discount: q.discount,
        pickupAddress: q.pickupAddress, pickupLat: q.pickupLat, pickupLng: q.pickupLng,
        dropoffAddress: q.dropoffAddress, dropoffLat: q.dropoffLat, dropoffLng: q.dropoffLng,
        distanceM: q.distanceM, durationS: q.durationS, polyline: q.polyline, scheduledFor,
        pickupPin: randomInt(0, 10000).toString().padStart(4, '0'),
      }).returning();
      if (q.stops.length) {
        await tx.insert(tripStops).values(q.stops.map((s, i) => ({ tripId: t.id, seq: i + 1, ...s })));
      }
      await tx.insert(tripEvents).values({ tripId: t.id, type: 'requested', actorId: passengerId, data: { quoteId: q.id } });
      return t;
    });

    if (trip.status === 'SEARCHING') this.dispatch.start(trip.id);
    return this.views.view(trip, 'PASSENGER');
  }

  async cancel(user: AuthUser, tripId: string, reason?: string) {
    const trip = await this.authorized(user, tripId);

    if (user.role === 'DRIVER') {
      // Driver backs out: the trip goes back to searching for someone else.
      const t = await transition(this.db, tripId, ['DRIVER_ASSIGNED', 'DRIVER_ARRIVED'], 'SEARCHING',
        { driverId: null, assignedAt: null, arrivedAt: null }, user.sub, { reason: reason ?? 'driver_cancelled' });
      await this.releaseDriver(user.sub);
      this.realtime.toUser(user.sub, 'trip:updated', { ...(await this.views.view(trip, 'DRIVER')), status: 'CANCELLED' });
      await this.dispatch.broadcast(t);
      this.dispatch.start(t.id);
      return { ok: true };
    }

    const t = await transition(this.db, tripId, ['SCHEDULED', 'SEARCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVED'], 'CANCELLED',
      { cancelledAt: new Date(), cancelledBy: user.role, cancelReason: reason ?? null }, user.sub);
    await this.dispatch.signal(tripId, 'cancelled');
    if (trip.driverId) await this.releaseDriver(trip.driverId);
    await this.dispatch.broadcast(t);
    return this.views.view(t, user.role);
  }

  /** Change drop-off or stops before or during the trip; the fare is re-priced at the original surge. */
  async editRoute(passengerId: string, tripId: string, input: { dropoff?: StopInput; stops?: StopInput[] }) {
    const trip = await this.authorized({ sub: passengerId, role: 'PASSENGER' }, tripId);
    if (!['DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'].includes(trip.status)) {
      throw new BadRequestException('Route can only be edited once a driver is assigned');
    }
    const stops = input.stops ?? (await this.db.select().from(tripStops).where(eq(tripStops.tripId, tripId)).orderBy(asc(tripStops.seq)));
    if (stops.length > 2) throw new BadRequestException('At most 2 extra stops');
    const dropoff = input.dropoff ?? { address: trip.dropoffAddress, lat: trip.dropoffLat, lng: trip.dropoffLng };
    const route = await this.maps.route([{ lat: trip.pickupLat, lng: trip.pickupLng }, ...stops, dropoff]);

    const updated = await this.db.transaction(async (tx) => {
      const [q] = await tx.select().from(quotes).where(eq(quotes.id, trip.quoteId));
      const { fare, discount } = await this.pricing.reprice(tx, trip.category, route, q.surgeMultiplier, q.promotionId);
      await tx.delete(tripStops).where(eq(tripStops.tripId, tripId));
      if (stops.length) {
        await tx.insert(tripStops).values(stops.map((s, i) => ({ tripId, seq: i + 1, address: s.address, lat: s.lat, lng: s.lng })));
      }
      const [t] = await tx.update(trips).set({
        dropoffAddress: dropoff.address, dropoffLat: dropoff.lat, dropoffLng: dropoff.lng,
        distanceM: route.distanceM, durationS: route.durationS, polyline: route.polyline,
        quotedFare: fare, discount, version: sql`${trips.version} + 1`,
      }).where(and(eq(trips.id, tripId), eq(trips.version, trip.version))).returning();
      if (!t) throw new BadRequestException('Trip changed, please retry');
      await tx.insert(tripEvents).values({ tripId, type: 'route_edited', actorId: passengerId, data: { fare, stops: stops.length } });
      return t;
    });
    await this.dispatch.broadcast(updated);
    return this.views.view(updated, 'PASSENGER');
  }

  // ---------- driver ----------

  async arrive(driverId: string, tripId: string) {
    const trip = await this.authorized({ sub: driverId, role: 'DRIVER' }, tripId);
    const loc = await this.locations.get(driverId);
    if (!loc || haversineM(loc, { lat: trip.pickupLat, lng: trip.pickupLng }) > ARRIVAL_RADIUS_M) {
      throw new BadRequestException('You are not at the pickup point yet');
    }
    const t = await transition(this.db, tripId, ['DRIVER_ASSIGNED'], 'DRIVER_ARRIVED', { arrivedAt: new Date() }, driverId);
    await this.dispatch.broadcast(t);
    return this.views.view(t, 'DRIVER');
  }

  /** The passenger reads a 4-digit PIN to the driver, so the right person gets in the right car. */
  async start(driverId: string, tripId: string, pin: string) {
    const trip = await this.authorized({ sub: driverId, role: 'DRIVER' }, tripId);
    // DEMO_MODE lets the driver simulator start trips without a PIN. Never enabled in production.
    const demoBypass = pin === 'DEMO' && process.env.DEMO_MODE === 'true' && process.env.NODE_ENV !== 'production';
    if (!demoBypass && trip.pickupPin !== pin) throw new BadRequestException('Wrong PIN. Ask the passenger for their 4-digit code.');
    const t = await transition(this.db, tripId, ['DRIVER_ARRIVED'], 'IN_PROGRESS', { startedAt: new Date() }, driverId);
    await this.dispatch.broadcast(t);
    return this.views.view(t, 'DRIVER');
  }

  async complete(driverId: string, tripId: string) {
    await this.authorized({ sub: driverId, role: 'DRIVER' }, tripId);
    const t = await this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(trips).where(eq(trips.id, tripId)).for('update');
      const fare = current.quotedFare; // upfront price; route edits already re-priced it
      const { commission, method } = await this.ledger.settleTrip(tx, current, fare);
      const done = await transition(tx, tripId, ['IN_PROGRESS'], 'COMPLETED',
        { completedAt: new Date(), finalFare: fare, commission, paymentMethod: method }, driverId,
        method !== current.paymentMethod ? { paymentFallback: method } : {});
      await tx.update(drivers).set({ status: 'ONLINE' }).where(eq(drivers.userId, driverId));
      return done;
    });
    await this.locations.clearActiveTrip(driverId);
    await this.dispatch.broadcast(t);
    return this.views.view(t, 'DRIVER');
  }

  private async releaseDriver(driverId: string) {
    await this.db.update(drivers).set({ status: 'ONLINE' }).where(eq(drivers.userId, driverId));
    await this.locations.clearActiveTrip(driverId);
  }

  // ---------- shared ----------

  /** Loads a trip and checks the caller is its passenger, its driver, or an admin. */
  async authorized(user: AuthUser, tripId: string): Promise<Trip> {
    const trip = await this.views.load(tripId);
    const ok = user.role === 'ADMIN'
      || (user.role === 'PASSENGER' && trip.passengerId === user.sub)
      || (user.role === 'DRIVER' && trip.driverId === user.sub);
    if (!ok) throw new NotFoundException('Trip not found'); // do not reveal that the trip exists
    return trip;
  }

  async get(user: AuthUser, tripId: string) {
    return this.views.view(await this.authorized(user, tripId), user.role);
  }

  async active(user: AuthUser) {
    const col = user.role === 'DRIVER' ? trips.driverId : trips.passengerId;
    const [t] = await this.db.select().from(trips)
      .where(and(eq(col, user.sub), inArray(trips.status, ACTIVE_STATUSES)))
      .orderBy(desc(trips.requestedAt)).limit(1);
    return t ? this.views.view(t, user.role) : null;
  }

  async history(user: AuthUser, q: HistoryQuery) {
    const col = user.role === 'DRIVER' ? trips.driverId : trips.passengerId;
    const conds = [eq(col, user.sub), inArray(trips.status, ['COMPLETED', 'CANCELLED', 'NO_DRIVERS', 'SCHEDULED'])];
    if (q.serviceType) conds.push(eq(trips.serviceType, q.serviceType));
    if (q.from) conds.push(gte(trips.requestedAt, new Date(q.from)));
    if (q.to) conds.push(lte(trips.requestedAt, new Date(q.to)));
    if (q.before) conds.push(lt(trips.requestedAt, new Date(q.before)));
    const limit = Math.min(q.limit ?? 20, 50);
    const rows = await this.db.select().from(trips).where(and(...conds)).orderBy(desc(trips.requestedAt)).limit(limit);
    return {
      items: rows.map((t) => ({
        id: t.id, code: t.code, status: t.status, category: t.category, serviceType: t.serviceType,
        dropoffAddress: t.dropoffAddress, pickupAddress: t.pickupAddress,
        fare: t.status === 'COMPLETED' ? t.finalFare : 0, currency: 'GHS',
        distanceM: t.distanceM, durationS: t.durationS, polyline: t.polyline,
        requestedAt: t.requestedAt, scheduledFor: t.scheduledFor,
        pickup: { lat: t.pickupLat, lng: t.pickupLng, address: t.pickupAddress },
        dropoff: { lat: t.dropoffLat, lng: t.dropoffLng, address: t.dropoffAddress },
      })),
      nextBefore: rows.length === limit ? rows[rows.length - 1].requestedAt : null,
    };
  }

  async rate(user: AuthUser, tripId: string, stars: number, comment?: string) {
    const trip = await this.authorized(user, tripId);
    if (trip.status !== 'COMPLETED') throw new BadRequestException('You can rate after the trip is completed');
    const toUserId = user.role === 'PASSENGER' ? trip.driverId! : trip.passengerId;
    await this.db.transaction(async (tx) => {
      const [r] = await tx.insert(ratings).values({ tripId, fromUserId: user.sub, toUserId, stars, comment })
        .onConflictDoNothing().returning();
      if (!r) throw new BadRequestException('You already rated this trip');
      await tx.update(users).set({ ratingSum: sql`${users.ratingSum} + ${stars}`, ratingCount: sql`${users.ratingCount} + 1` })
        .where(eq(users.id, toUserId));
    });
    return { ok: true };
  }

  async createShareLink(passengerId: string, tripId: string) {
    const trip = await this.authorized({ sub: passengerId, role: 'PASSENGER' }, tripId);
    if (!ACTIVE_STATUSES.includes(trip.status)) throw new BadRequestException('Only active trips can be shared');
    const token = trip.shareToken ?? randomBytes(24).toString('base64url');
    await this.db.update(trips).set({ shareToken: token, shareExpiresAt: new Date(Date.now() + SHARE_TTL_MS) }).where(eq(trips.id, tripId));
    return { url: `${process.env.SHARE_BASE_URL ?? ''}/${token}`, token };
  }

  /** Public, read-only view for friends and family. No phone numbers, no PIN. */
  async publicShare(token: string) {
    const [t] = await this.db.select().from(trips).where(eq(trips.shareToken, token));
    if (!t || !t.shareExpiresAt || t.shareExpiresAt < new Date()) throw new NotFoundException('Link expired');
    const v = await this.views.view(t, 'PASSENGER');
    const live = t.driverId && ACTIVE_STATUSES.includes(t.status) ? await this.locations.get(t.driverId) : null;
    return {
      status: v.status, pickup: v.pickup.address, dropoff: v.dropoff.address,
      driver: v.driver && { name: v.driver.name, vehicle: v.driver.vehicle },
      driverLocation: live && { lat: live.lat, lng: live.lng },
      startedAt: v.startedAt, completedAt: v.completedAt,
    };
  }

  async sos(user: AuthUser, tripId: string, at?: { lat: number; lng: number }) {
    await this.authorized(user, tripId);
    const [incident] = await this.db.insert(safetyIncidents)
      .values({ tripId, userId: user.sub, type: 'SOS', lat: at?.lat, lng: at?.lng }).returning();
    await this.db.insert(tripEvents).values({ tripId, type: 'sos', actorId: user.sub, data: { ...at } });
    this.realtime.toAdmins('safety:sos', incident);
    return { ok: true, message: 'Our safety team has been alerted. If you are in danger call 112 or 191.' };
  }

  /** Masked calling: returns a proxy number so neither side sees the other's real phone. */
  async callProxy(user: AuthUser, tripId: string) {
    const trip = await this.authorized(user, tripId);
    if (!['DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'].includes(trip.status)) {
      throw new ForbiddenException('Calls are only available during an active trip');
    }
    // Integrate a voice provider (e.g. Twilio Proxy or Africa's Talking) to bridge both numbers.
    return { proxyNumber: process.env.CALL_PROXY_NUMBER ?? null, note: 'Configure a voice provider for masked calls' };
  }

  async events(tripId: string) {
    return this.db.select().from(tripEvents).where(eq(tripEvents.tripId, tripId)).orderBy(asc(tripEvents.createdAt));
  }
}

