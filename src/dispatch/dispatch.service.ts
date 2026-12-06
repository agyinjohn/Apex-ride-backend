import {
  ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { drivers, Trip } from '../db/schema';
import { MapsService } from '../maps/maps.service';
import { LocationService } from '../realtime/location.service';
import { RealtimeService } from '../realtime/realtime.service';
import { transition } from '../trips/trip-state';
import { TripViewService } from '../trips/trip-view.service';

type OfferResult = 'accepted' | 'declined' | 'cancelled' | 'timeout';

const OFFER_TIMEOUT_S = 15;
const SEARCH_DEADLINE_MS = 3 * 60_000;
const RADII_M = [2000, 4000, 7000];

// Deletes the offer only if it still belongs to this driver. Atomic, so a late accept
// and the timeout can never both win.
const CLAIM_OFFER = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0`;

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

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly locations: LocationService,
    private readonly realtime: RealtimeService,
    private readonly views: TripViewService,
    private readonly maps: MapsService,
  ) {}

  async onModuleInit() {
    this.sub = this.redis.duplicate();
    await this.sub.psubscribe('dispatch:resolved:*');
    this.sub.on('pmessage', (_p, channel, message) => {
      const tripId = channel.slice('dispatch:resolved:'.length);
      this.waiters.get(tripId)?.(message as OfferResult);
    });
  }

  async onModuleDestroy() {
    await this.sub?.quit();
  }

  /** Starts matching in the background. Safe to call twice: a Redis lock keeps one loop per trip. */
  start(tripId: string) {
    this.run(tripId).catch((err) => this.log.error(`Dispatch failed for ${tripId}: ${err.stack ?? err}`));
  }

  /** Wakes the matching loop, e.g. when the passenger cancels mid-offer. */
  async signal(tripId: string, result: OfferResult) {
    await this.redis.publish(`dispatch:resolved:${tripId}`, result);
  }

  private async run(tripId: string) {
    const runKey = `dispatch:running:${tripId}`;
    if (!(await this.redis.set(runKey, '1', 'EX', 240, 'NX'))) return;
    try {
      const deadline = Date.now() + SEARCH_DEADLINE_MS;
      const declined = new Set<string>();
      let radiusIdx = 0;

      while (Date.now() < deadline) {
        const trip = await this.views.load(tripId);
        if (trip.status !== 'SEARCHING') return;
        const pickup = { lat: trip.pickupLat, lng: trip.pickupLng };
        const candidates = (await this.locations.nearby(trip.category, pickup, RADII_M[radiusIdx], 8))
          .filter((c) => !declined.has(c.driverId));

        if (!candidates.length) {
          if (radiusIdx < RADII_M.length - 1) radiusIdx++;
          else await sleep(4000); // nobody free in range yet; drivers may come online
          continue;
        }

        for (const c of candidates) {
          if (Date.now() >= deadline) break;
          const result = await this.offer(trip, c.driverId, c.distanceM, this.maps.etaS(c, pickup));
          if (result === 'accepted' || result === 'cancelled') return;
          declined.add(c.driverId);
        }
      }

      const trip = await transition(this.db, tripId, ['SEARCHING'], 'NO_DRIVERS').catch(() => null);
      if (trip) this.realtime.toUser(trip.passengerId, 'trip:updated', await this.views.view(trip, 'PASSENGER'));
    } finally {
      await this.redis.del(runKey);
    }
  }

  private async offer(trip: Trip, driverId: string, distanceM: number, etaS: number): Promise<OfferResult> {
    // Lock the driver so two trips never offer to the same person at once.
    if (!(await this.redis.set(`driver:lock:${driverId}`, trip.id, 'EX', OFFER_TIMEOUT_S + 5, 'NX'))) return 'declined';
    await this.locations.removeFromPool(driverId);
    await this.redis.set(`offer:${trip.id}`, driverId, 'EX', OFFER_TIMEOUT_S + 1);

    const passenger = (await this.views.view(trip, 'DRIVER')).passenger;
    this.realtime.toUser(driverId, 'trip:offer', {
      tripId: trip.id, expiresInS: OFFER_TIMEOUT_S, category: trip.category, serviceType: trip.serviceType,
      paymentMethod: trip.paymentMethod, fare: trip.quotedFare, currency: 'GHS',
      pickup: { address: trip.pickupAddress, lat: trip.pickupLat, lng: trip.pickupLng },
      dropoff: { address: trip.dropoffAddress, lat: trip.dropoffLat, lng: trip.dropoffLng },
      tripDistanceM: trip.distanceM, toPickupM: distanceM, toPickupEtaS: etaS, passengerRating: passenger.rating,
    });

    const result = await new Promise<OfferResult>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), OFFER_TIMEOUT_S * 1000);
      this.waiters.set(trip.id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
    });
    this.waiters.delete(trip.id);

    if (result !== 'accepted') {
      // Expire the offer if the driver never answered; release the lock only if it is still ours.
      await this.redis.eval(CLAIM_OFFER, 1, `offer:${trip.id}`, driverId);
      if ((await this.redis.get(`driver:lock:${driverId}`)) === trip.id) await this.redis.del(`driver:lock:${driverId}`);
      this.realtime.toUser(driverId, 'trip:offer_expired', { tripId: trip.id });
    }
    return result;
  }

  async accept(driverId: string, tripId: string) {
    const claimed = await this.redis.eval(CLAIM_OFFER, 1, `offer:${tripId}`, driverId);
    if (claimed !== 1) throw new ConflictException('This offer has expired');
    try {
      const trip = await this.db.transaction(async (tx) => {
        const t = await transition(tx, tripId, ['SEARCHING'], 'DRIVER_ASSIGNED', { driverId, assignedAt: new Date() }, driverId);
        await tx.update(drivers).set({ status: 'ON_TRIP' }).where(eq(drivers.userId, driverId));
        return t;
      });
      await this.locations.setActiveTrip(driverId, trip.id, trip.passengerId);
      await this.redis.del(`driver:lock:${driverId}`);
      await this.signal(tripId, 'accepted');
      await this.broadcast(trip);
      return this.views.view(trip, 'DRIVER');
    } catch (err) {
      await this.signal(tripId, 'cancelled');
      throw err;
    }
  }

  async decline(driverId: string, tripId: string) {
    if ((await this.redis.eval(CLAIM_OFFER, 1, `offer:${tripId}`, driverId)) === 1) await this.signal(tripId, 'declined');
    return { ok: true };
  }

  /** Pushes the latest trip view to both sides. */
  async broadcast(trip: Trip) {
    this.realtime.toUser(trip.passengerId, 'trip:updated', await this.views.view(trip, 'PASSENGER'));
    if (trip.driverId) this.realtime.toUser(trip.driverId, 'trip:updated', await this.views.view(trip, 'DRIVER'));
    this.realtime.toAdmins('trip:updated', { id: trip.id, status: trip.status });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
