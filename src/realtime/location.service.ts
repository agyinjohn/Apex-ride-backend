import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { LatLng, haversineM, isValidLatLng } from '../common/geo';
import { drivers, vehicles, RideCategory } from '../db/schema';

/**
 * Live driver positions, kept only in Redis.
 *
 *   geo:available:<CATEGORY>  GEO set of drivers who are online and free
 *   driver:loc:<id>           hash {lat,lng,heading,ts,category}, expires after 2 min of silence
 *   driver:trip:<id>          "<tripId>:<passengerId>" while the driver has an active trip
 *
 * Drivers send a position every 3-5 seconds over the socket.
 */
export type DriverLocation = LatLng & { heading: number; ts: number; category: RideCategory };
export type NearbyDriver = { driverId: string; distanceM: number } & LatLng;

const STALE_MS = 30_000;

/**
 * Deletes an offer only if it still belongs to this driver. Atomic, so a late accept and
 * the timeout (or a decline) can never both win.
 */
export const CLAIM_OFFER = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0`;
const MAX_PLAUSIBLE_SPEED_MPS = 50; // 180 km/h; faster jumps are treated as GPS spoofing or noise

@Injectable()
export class LocationService {
  private readonly log = new Logger(LocationService.name);

  constructor(@Inject(REDIS) private readonly redis: Redis, @Inject(DB) private readonly db: Database) {}

  private geoKey(c: RideCategory) {
    return `geo:available:${c}`;
  }

  /** Marks a verified driver with a vehicle as online. Returns their category. */
  async goOnline(driverId: string): Promise<RideCategory> {
    const [row] = await this.db
      .select({ verified: drivers.verified, category: vehicles.category })
      .from(drivers)
      .leftJoin(vehicles, eq(vehicles.driverId, drivers.userId))
      .where(eq(drivers.userId, driverId));
    if (!row) throw new BadRequestException('Driver profile not found');
    if (!row.verified) throw new BadRequestException('Your documents are still being reviewed');
    if (!row.category) throw new BadRequestException('Add your vehicle before going online');
    await this.db.update(drivers).set({ status: 'ONLINE' })
      .where(and(eq(drivers.userId, driverId), eq(drivers.status, 'OFFLINE')));
    await this.redis.set(`driver:category:${driverId}`, row.category);
    return row.category;
  }

  async goOffline(driverId: string) {
    if (await this.redis.exists(`driver:trip:${driverId}`)) throw new BadRequestException('Finish your trip first');
    await this.db.update(drivers).set({ status: 'OFFLINE' })
      .where(and(eq(drivers.userId, driverId), eq(drivers.status, 'ONLINE')));
    await this.removeFromPool(driverId);
    await this.redis.del(`driver:loc:${driverId}`, `driver:category:${driverId}`);
    await this.withdrawPendingOffer(driverId);
  }

  /** If the driver has an offer on screen, decline it so the trip moves to the next driver now. */
  async withdrawPendingOffer(driverId: string) {
    const tripId = await this.redis.get(`driver:lock:${driverId}`);
    if (!tripId) return;
    if ((await this.redis.eval(CLAIM_OFFER, 1, `offer:${tripId}`, driverId)) === 1) {
      await this.redis.publish(`dispatch:resolved:${tripId}`, 'declined');
    }
  }

  async removeFromPool(driverId: string) {
    const category = (await this.redis.get(`driver:category:${driverId}`)) as RideCategory | null;
    if (category) await this.redis.zrem(this.geoKey(category), driverId);
  }

  /** Called on every GPS ping. Returns false if the ping was rejected. */
  async update(driverId: string, p: { lat: number; lng: number; heading?: number }): Promise<boolean> {
    if (!isValidLatLng(p)) return false;
    const category = (await this.redis.get(`driver:category:${driverId}`)) as RideCategory | null;
    if (!category) return false; // offline

    const prev = await this.get(driverId);
    const now = Date.now();
    if (prev) {
      const dt = (now - prev.ts) / 1000;
      const moved = haversineM(prev, p);
      // Ignore small GPS jitter; flag only real jumps that no vehicle could make.
      if (moved > 100 && dt < 120 && moved / Math.max(dt, 1) > MAX_PLAUSIBLE_SPEED_MPS) {
        this.log.warn(`Rejected implausible jump for driver ${driverId}`);
        await this.redis.incr(`driver:spoof_flags:${driverId}`);
        return false;
      }
    }

    const onTrip = await this.redis.exists(`driver:trip:${driverId}`);
    const locked = await this.redis.exists(`driver:lock:${driverId}`);
    const pipe = this.redis.multi()
      .hset(`driver:loc:${driverId}`, { lat: p.lat, lng: p.lng, heading: p.heading ?? 0, ts: now, category })
      .expire(`driver:loc:${driverId}`, 120);
    if (onTrip || locked) pipe.zrem(this.geoKey(category), driverId);
    else pipe.geoadd(this.geoKey(category), p.lng, p.lat, driverId);
    await pipe.exec();
    return true;
  }

  async get(driverId: string): Promise<DriverLocation | null> {
    const h = await this.redis.hgetall(`driver:loc:${driverId}`);
    if (!h.lat) return null;
    return { lat: +h.lat, lng: +h.lng, heading: +h.heading, ts: +h.ts, category: h.category as RideCategory };
  }

  /** Nearest free drivers, closest first, skipping any whose last ping is stale. */
  async nearby(category: RideCategory, at: LatLng, radiusM: number, count = 10): Promise<NearbyDriver[]> {
    const raw = (await this.redis.call(
      'GEOSEARCH', this.geoKey(category), 'FROMLONLAT', at.lng, at.lat,
      'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count * 2, 'WITHCOORD', 'WITHDIST',
    )) as [string, string, [string, string]][];
    const out: NearbyDriver[] = [];
    for (const [driverId, dist, [lng, lat]] of raw) {
      const loc = await this.get(driverId);
      if (!loc || Date.now() - loc.ts > STALE_MS) {
        await this.redis.zrem(this.geoKey(category), driverId);
        continue;
      }
      out.push({ driverId, distanceM: Math.round(+dist), lat: +lat, lng: +lng });
      if (out.length >= count) break;
    }
    return out;
  }

  /** Count of free drivers near a point across all categories (surge supply). */
  async supplyNear(at: LatLng, radiusM: number): Promise<number> {
    let total = 0;
    for (const c of ['ECONOMY', 'COMFORT', 'MOTO_DELIVERY', 'CAR_DELIVERY'] as RideCategory[]) {
      total += (await this.nearby(c, at, radiusM, 50)).length;
    }
    return total;
  }

  async allLive(): Promise<(DriverLocation & { driverId: string; onTrip: boolean })[]> {
    const out: (DriverLocation & { driverId: string; onTrip: boolean })[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', 'driver:loc:*', 'COUNT', 200);
      cursor = next;
      for (const key of keys) {
        const driverId = key.slice('driver:loc:'.length);
        const loc = await this.get(driverId);
        if (loc) out.push({ ...loc, driverId, onTrip: !!(await this.redis.exists(`driver:trip:${driverId}`)) });
      }
    } while (cursor !== '0');
    return out;
  }

  async setActiveTrip(driverId: string, tripId: string, passengerId: string) {
    await this.redis.set(`driver:trip:${driverId}`, `${tripId}:${passengerId}`);
    await this.removeFromPool(driverId);
  }

  /** Ends the driver's trip and puts them straight back in the pool at their last position. */
  async clearActiveTrip(driverId: string) {
    await this.redis.del(`driver:trip:${driverId}`);
    const loc = await this.get(driverId);
    const category = await this.redis.get(`driver:category:${driverId}`);
    if (loc && category && Date.now() - loc.ts < STALE_MS) {
      await this.redis.geoadd(this.geoKey(category as RideCategory), loc.lng, loc.lat, driverId);
    }
  }

  async activeTrip(driverId: string): Promise<{ tripId: string; passengerId: string } | null> {
    const v = await this.redis.get(`driver:trip:${driverId}`);
    if (!v) return null;
    const [tripId, passengerId] = v.split(':');
    return { tripId, passengerId };
  }
}
