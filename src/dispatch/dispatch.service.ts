import {
  ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { drivers, Trip, users } from '../db/schema';
import { MapsService } from '../maps/maps.service';
import { PushService } from '../notifications/push.service';
import { tripPushes, TripForPush } from '../notifications/trip-messages';
import { LedgerService } from '../payments/ledger.service';
import { CLAIM_OFFER, LocationService } from '../realtime/location.service';
import { RealtimeService } from '../realtime/realtime.service';
import { transition } from '../trips/trip-state';
import { TripViewService } from '../trips/trip-view.service';
import { isSuspended } from '../common/auth';

type OfferResult = 'accepted' | 'declined' | 'cancelled' | 'timeout';

const OFFER_TIMEOUT_S = 15;
const SEARCH_DEADLINE_MS = 3 * 60_000;
const RADII_M = [2000, 4000, 7000];
const RUN_LOCK_S = 240;
// After an offer times out but someone already claimed it (a late accept or decline),
// wait this long for their result before moving on.
const LATE_RESULT_WAIT_MS = 10_000;

/** Drivers who declined, missed or cancelled this trip. Kept in Redis so restarts and re-dispatch skip them. */
export const declinedKey = (tripId: string) => `dispatch:declined:${tripId}`;

/**
 * Matches a trip to a driver.
 * Offers go to one driver at a time, nearest first, widening the radius when nobody
 * nearby is free. Each offer lasts 15 seconds. Driver locks and offers live in Redis and
 * results travel over Redis pub/sub, so this works with several API instances behind
 * a load balancer.
 */
@Injectable()
export class DispatchService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(DispatchService.name);
  private sub!: Redis;
  private readonly waiters = new Map<string, (r: OfferResult) => void>();
  private readonly running = new Set<string>();
  private stopping = false;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly locations: LocationService,
    private readonly realtime: RealtimeService,
    private readonly views: TripViewService,
    private readonly maps: MapsService,
    private readonly ledger: LedgerService,
    private readonly push: PushService,
  ) {}

  async onModuleInit() {
    this.sub = this.redis.duplicate();
    await this.sub.psubscribe('dispatch:resolved:*');
    this.sub.on('pmessage', (_p, channel, message) => {
      const tripId = channel.slice('dispatch:resolved:'.length);
      this.waiters.get(tripId)?.(message as OfferResult);
    });
  }

  /**
   * On shutdown, stop matching and release this instance's run locks, so the orphan
   * recovery job on another instance (or after restart) takes over within seconds.
   */
  async onModuleDestroy() {
    this.stopping = true;
    for (const resolve of this.waiters.values()) resolve('cancelled');
    for (const tripId of this.running) await this.redis.del(`dispatch:running:${tripId}`).catch(() => undefined);
    await this.sub?.quit();
  }

  /** Starts matching in the background. Safe to call twice: a Redis lock keeps one loop per trip. */
  start(tripId: string) {
    if (this.stopping) return;
    this.run(tripId).catch((err) => this.log.error(`Dispatch failed for ${tripId}: ${err.stack ?? err}`));
  }

  /** Wakes the matching loop, e.g. when the passenger cancels mid-offer. */
  async signal(tripId: string, result: OfferResult) {
    await this.redis.publish(`dispatch:resolved:${tripId}`, result);
  }

  /** Never offer this trip to the driver again (they declined, missed or cancelled it). */
  async exclude(tripId: string, driverId: string) {
    await this.redis.multi().sadd(declinedKey(tripId), driverId).expire(declinedKey(tripId), 3600).exec();
  }

  private async run(tripId: string) {
    const runKey = `dispatch:running:${tripId}`;
    if (!(await this.redis.set(runKey, '1', 'EX', RUN_LOCK_S, 'NX'))) return;
    this.running.add(tripId);
    try {
      const deadline = Date.now() + SEARCH_DEADLINE_MS;
      let radiusIdx = 0;

      while (Date.now() < deadline && !this.stopping) {
        const trip = await this.views.load(tripId);
        if (trip.status !== 'SEARCHING') return;
        const declined = new Set(await this.redis.smembers(declinedKey(tripId)));
        const pickup = { lat: trip.pickupLat, lng: trip.pickupLng };
        const candidates = (await this.locations.nearby(trip.category, pickup, RADII_M[radiusIdx], 8))
          .filter((c) => !declined.has(c.driverId));

        if (!candidates.length) {
          if (radiusIdx < RADII_M.length - 1) radiusIdx++;
          else await sleep(4000); // nobody free in range yet; drivers may come online
          continue;
        }

        let offered = false;
        for (const c of candidates) {
          if (Date.now() >= deadline || this.stopping) break;
          if (!(await this.eligible(c.driverId))) continue;
          offered = true;
          const result = await this.offer(trip, c.driverId, c.distanceM, this.maps.etaS(c, pickup));
          if (result === 'accepted' || result === 'cancelled') return;
          await this.exclude(tripId, c.driverId);
          // Re-read the trip before the next offer: it may have been cancelled meanwhile.
          if ((await this.views.load(tripId)).status !== 'SEARCHING') return;
        }
        if (!offered) await sleep(2000); // everyone nearby was busy or ineligible
      }
      if (this.stopping) return; // another instance takes over via recovery

      const trip = await transition(this.db, tripId, ['SEARCHING'], 'NO_DRIVERS').catch(() => null);
      if (trip) await this.broadcast(trip);
    } finally {
      this.running.delete(tripId);
      await this.redis.del(runKey).catch(() => undefined);
    }
  }

  /**
   * A driver may get offers only if they are verified, online, not suspended, not already
   * on a trip and do not owe more commission than the allowed limit.
   */
  private async eligible(driverId: string): Promise<boolean> {
    if (await this.redis.exists(`driver:trip:${driverId}`)) return false;
    if (await isSuspended(this.redis, driverId)) return false;
    const [d] = await this.db.select({ verified: drivers.verified, status: drivers.status, suspended: users.suspended })
      .from(drivers).innerJoin(users, eq(users.id, drivers.userId)).where(eq(drivers.userId, driverId));
    if (!d || !d.verified || d.suspended || d.status !== 'ONLINE') {
      await this.locations.removeFromPool(driverId);
      return false;
    }
    return !(await this.ledger.driverOverDebtLimit(driverId));
  }

  private async offer(trip: Trip, driverId: string, distanceM: number, etaS: number): Promise<OfferResult> {
    // Lock the driver so two trips never offer to the same person at once.
    if (!(await this.redis.set(`driver:lock:${driverId}`, trip.id, 'EX', OFFER_TIMEOUT_S + 5, 'NX'))) return 'declined';
    await this.locations.removeFromPool(driverId);
    await this.redis.set(`offer:${trip.id}`, driverId, 'EX', OFFER_TIMEOUT_S + 1);

    const { passenger, stops } = await this.views.view(trip, 'DRIVER');
    const payload = {
      tripId: trip.id, expiresInS: OFFER_TIMEOUT_S, category: trip.category, serviceType: trip.serviceType,
      paymentMethod: trip.paymentMethod, fare: trip.quotedFare, currency: 'GHS',
      pickup: { address: trip.pickupAddress, lat: trip.pickupLat, lng: trip.pickupLng },
      dropoff: { address: trip.dropoffAddress, lat: trip.dropoffLat, lng: trip.dropoffLng },
      stops: stops.map((s) => ({ address: s.address, lat: s.lat, lng: s.lng })),
      tripDistanceM: trip.distanceM, tripDurationS: trip.durationS,
      toPickupM: distanceM, toPickupEtaS: etaS, passengerName: passenger.name, passengerRating: passenger.rating,
    };
    // Kept so a driver who opens the app from the notification can still see and accept it.
    await this.redis.set(`offer:payload:${driverId}`, JSON.stringify({ ...payload, sentAt: Date.now() }), 'EX', OFFER_TIMEOUT_S);
    this.realtime.toUser(driverId, 'trip:offer', payload);
    const kind = trip.serviceType === 'DELIVERY' ? 'Delivery' : 'Trip';
    this.push.notify(driverId, 'DRIVER', {
      title: `New ${kind.toLowerCase()} request · GH₵${(trip.quotedFare / 100).toFixed(2)}`,
      body: `Pickup ${Math.max(1, Math.round(etaS / 60))} min away at ${trip.pickupAddress.split(',')[0]}. Tap to respond.`,
      data: { type: 'offer', tripId: trip.id },
      channel: 'offers',
      ttlSeconds: OFFER_TIMEOUT_S,
    });

    let resolveFn!: (r: OfferResult) => void;
    const signalled = new Promise<OfferResult>((resolve) => (resolveFn = resolve));
    this.waiters.set(trip.id, resolveFn);

    let result = await Promise.race([signalled, sleep(OFFER_TIMEOUT_S * 1000).then(() => 'timeout' as const)]);
    if (result === 'timeout') {
      // Expire the offer, unless the driver claimed it a moment ago (late accept or decline).
      // In that case wait for their result rather than offering the trip to someone else.
      const expired = (await this.redis.eval(CLAIM_OFFER, 1, `offer:${trip.id}`, driverId)) === 1;
      if (!expired) {
        result = await Promise.race([signalled, sleep(LATE_RESULT_WAIT_MS).then(() => 'timeout' as const)]);
      }
    }
    this.waiters.delete(trip.id);

    await this.redis.del(`offer:payload:${driverId}`);
    if (result !== 'accepted') {
      await this.redis.eval(CLAIM_OFFER, 1, `offer:${trip.id}`, driverId);
      // Release the lock only if it is still ours.
      if ((await this.redis.get(`driver:lock:${driverId}`)) === trip.id) await this.redis.del(`driver:lock:${driverId}`);
      this.realtime.toUser(driverId, 'trip:offer_expired', { tripId: trip.id });
    }
    return result;
  }

  async accept(driverId: string, tripId: string) {
    const claimed = await this.redis.eval(CLAIM_OFFER, 1, `offer:${tripId}`, driverId);
    if (claimed !== 1) throw new ConflictException('This offer has expired');
    try {
      if (!(await this.redis.exists(`driver:category:${driverId}`))) {
        throw new ConflictException('Go online to accept trips');
      }
      const trip = await this.db.transaction(async (tx) => {
        // The driver must still be free; this also guards against two trips at once.
        const [d] = await tx.update(drivers).set({ status: 'ON_TRIP' })
          .where(and(eq(drivers.userId, driverId), eq(drivers.status, 'ONLINE'))).returning({ id: drivers.userId });
        if (!d) throw new ConflictException('You are not available for new trips');
        return transition(tx, tripId, ['SEARCHING'], 'DRIVER_ASSIGNED', { driverId, assignedAt: new Date() }, driverId);
      });
      await this.locations.setActiveTrip(driverId, trip.id, trip.passengerId);
      await this.redis.del(`driver:lock:${driverId}`);
      await this.signal(tripId, 'accepted');
      await this.broadcast(trip);
      return this.views.view(trip, 'DRIVER');
    } catch (err) {
      // The loop re-reads the trip: if it is still searching, the next driver gets the offer.
      await this.signal(tripId, 'declined');
      throw err;
    }
  }

  async decline(driverId: string, tripId: string) {
    if ((await this.redis.eval(CLAIM_OFFER, 1, `offer:${tripId}`, driverId)) === 1) await this.signal(tripId, 'declined');
    return { ok: true };
  }

  /** The offer a driver is looking at right now, if any (for an app opened from the notification). */
  async pendingOffer(driverId: string) {
    const raw = await this.redis.get(`offer:payload:${driverId}`);
    if (!raw) return null;
    const { sentAt, ...offer } = JSON.parse(raw) as { sentAt: number; tripId: string; expiresInS: number };
    if ((await this.redis.get(`offer:${offer.tripId}`)) !== driverId) return null;
    const left = Math.floor(offer.expiresInS - (Date.now() - sentAt) / 1000);
    return left >= 2 ? { ...offer, expiresInS: left } : null;
  }

  /**
   * Sends the latest trip view to both sides over the socket, and a push notification when
   * the status changed in a way the person needs to know about with the app closed.
   * `previousDriverId` is the driver who just lost the trip, when the trip no longer names one.
   */
  async broadcast(trip: Trip, previousDriverId?: string) {
    const passengerView = await this.views.view(trip, 'PASSENGER');
    this.realtime.toUser(trip.passengerId, 'trip:updated', passengerView);
    if (trip.driverId) this.realtime.toUser(trip.driverId, 'trip:updated', await this.views.view(trip, 'DRIVER'));
    this.realtime.toAdmins('trip:updated', { id: trip.id, status: trip.status });

    if (!this.push.enabled) return;
    // Only the first broadcast of each status notifies, even with several API instances.
    const prev = await this.redis.getset(`push:status:${trip.id}`, trip.status).catch(() => trip.status);
    await this.redis.expire(`push:status:${trip.id}`, 3 * 86400).catch(() => undefined);
    if (prev === trip.status) return;
    const pushes = tripPushes(prev as Trip['status'] | null, passengerView as TripForPush, trip.driverId ?? previousDriverId ?? null);
    if (pushes.passenger) this.push.notify(trip.passengerId, 'PASSENGER', pushes.passenger);
    const driverId = trip.driverId ?? previousDriverId;
    if (pushes.driver && driverId) this.push.notify(driverId, 'DRIVER', pushes.driver);
  }

  /** Tells a driver who lost a trip without their own action (e.g. they went silent). */
  notifyDriver(driverId: string, title: string, body: string, data: Record<string, string>) {
    this.push.notify(driverId, 'DRIVER', { title, body, data, channel: 'trips' });
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
