import { BadRequestException, HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gte, isNull, lte, or, sql } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database, Tx } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { LatLng, zoneId } from '../common/geo';
import { MapsService, Route } from '../maps/maps.service';
import { LocationService } from '../realtime/location.service';
import { PricingRule, Promotion, RideCategory, StopInput, pricingRules, promotions, quotes } from '../db/schema';

export const QUOTE_TTL_MS = 5 * 60_000;
const SURGE_CAP = 2.0;
const DEMAND_WINDOW_MS = 5 * 60_000;
const QUOTE_LIMIT = 30; // price requests per passenger per 5 minutes (each may call the maps API)

export type Place = LatLng & { address: string };

/** Fare in pesewas before promotions, rounded up to a whole cedi. */
export function computeFare(rule: PricingRule, route: Pick<Route, 'distanceM' | 'durationS'>, surge: number): number {
  const raw = rule.baseFare + (rule.perKm * route.distanceM) / 1000 + (rule.perMinute * route.durationS) / 60;
  const fare = Math.max(rule.minimumFare, raw) * surge + rule.bookingFee;
  return Math.ceil(fare / 100) * 100;
}

/** Discount in pesewas. The price after discount is rounded up to a whole cedi. */
export function applyPromotion(fare: number, promo: Promotion | null): number {
  if (!promo) return 0;
  let d = promo.kind === 'PERCENT' ? Math.round((fare * promo.value) / 100) : promo.value;
  if (promo.maxDiscount != null) d = Math.min(d, promo.maxDiscount);
  d = Math.min(d, fare);
  return fare - Math.ceil((fare - d) / 100) * 100;
}

@Injectable()
export class PricingService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly maps: MapsService,
    private readonly locations: LocationService,
  ) {}

  rules() {
    return this.db.select().from(pricingRules).where(eq(pricingRules.active, true)).orderBy(asc(pricingRules.sortOrder));
  }

  /**
   * Surge from demand (distinct people asking for prices in the last 5 minutes in this
   * ~1 km zone) against supply (free drivers within 3 km). Rounded to 0.1, capped at 2.0x.
   * Demand counts people, not requests, so refreshing the price never raises it.
   */
  async surgeAt(p: LatLng, userId: string): Promise<number> {
    const key = `demand:${zoneId(p)}`;
    const now = Date.now();
    const [, , [, demand]] = (await this.redis.multi()
      .zadd(key, now, userId)
      .zremrangebyscore(key, 0, now - DEMAND_WINDOW_MS)
      .zcard(key)
      .pexpire(key, DEMAND_WINDOW_MS)
      .exec()) as [unknown, unknown, [unknown, number], unknown];
    const supply = await this.locations.supplyNear(p, 3000);
    const ratio = demand / Math.max(supply, 1);
    if (ratio <= 1.5) return 1;
    return Math.min(SURGE_CAP, Math.round((1 + (ratio - 1.5) * 0.2) * 10) / 10);
  }

  private async findPromotion(code: string | undefined): Promise<Promotion | null> {
    const now = new Date();
    const live = and(
      eq(promotions.active, true), lte(promotions.startsAt, now), gte(promotions.endsAt, now),
      or(isNull(promotions.usageLimit), sql`${promotions.usedCount} < ${promotions.usageLimit}`),
    );
    if (code) {
      const [p] = await this.db.select().from(promotions).where(and(live, eq(promotions.code, code.trim().toUpperCase())));
      if (!p) throw new BadRequestException('Promo code is invalid or expired');
      return p;
    }
    const [auto] = await this.db.select().from(promotions)
      .where(and(live, eq(promotions.autoApply, true))).orderBy(asc(promotions.createdAt)).limit(1);
    return auto ?? null;
  }

  /** One route lookup, then one locked quote per active category. */
  async createQuotes(userId: string, pickup: Place, dropoff: Place, stops: StopInput[] = [], promoCode?: string) {
    if (stops.length > 2) throw new BadRequestException('At most 2 extra stops');
    const limitKey = `quotes:count:${userId}`;
    const n = await this.redis.incr(limitKey);
    if (n === 1) await this.redis.expire(limitKey, 300);
    if (n > QUOTE_LIMIT) throw new HttpException('Too many price requests. Wait a minute and try again.', HttpStatus.TOO_MANY_REQUESTS);
    const route = await this.maps.route([pickup, ...stops, dropoff]);
    if (route.distanceM < 200) throw new BadRequestException('Pickup and drop-off are too close');
    if (route.distanceM > 150_000) throw new BadRequestException('Trip is outside the service area');

    const [rules, surge, promo] = await Promise.all([this.rules(), this.surgeAt(pickup, userId), this.findPromotion(promoCode)]);
    const expiresAt = new Date(Date.now() + QUOTE_TTL_MS);

    const options = [];
    for (const rule of rules) {
      const nearest = (await this.locations.nearby(rule.category, pickup, 5000, 1))[0];
      const fareBeforePromo = computeFare(rule, route, surge);
      const discount = applyPromotion(fareBeforePromo, promo);
      const [q] = await this.db.insert(quotes).values({
        userId, category: rule.category, serviceType: rule.serviceType,
        pickupAddress: pickup.address, pickupLat: pickup.lat, pickupLng: pickup.lng,
        dropoffAddress: dropoff.address, dropoffLat: dropoff.lat, dropoffLng: dropoff.lng,
        stops, distanceM: route.distanceM, durationS: route.durationS, polyline: route.polyline,
        fareBeforePromo, surgeMultiplier: surge, discount, total: fareBeforePromo - discount,
        promotionId: discount > 0 ? promo!.id : null, expiresAt,
      }).returning();
      options.push({
        quoteId: q.id,
        category: rule.category,
        serviceType: rule.serviceType,
        name: rule.displayName,
        description: rule.description,
        seats: rule.seats,
        pickupEtaS: nearest ? this.maps.etaS(nearest, pickup) : null, // null = no driver nearby right now
        total: q.total,
        fareBeforePromo,
        discount,
      });
    }

    return {
      distanceM: route.distanceM,
      durationS: route.durationS,
      polyline: route.polyline,
      surgeMultiplier: surge,
      promotion: promo && options.some((o) => o.discount > 0) ? { title: promo.title, code: promo.code } : null,
      expiresAt,
      currency: 'GHS',
      options,
    };
  }

  /** Re-prices a trip after a route edit, keeping the original surge and promotion. */
  async reprice(tx: Tx, category: RideCategory, route: Route, surge: number, promotionId: string | null) {
    const [rule] = await tx.select().from(pricingRules).where(eq(pricingRules.category, category));
    const fare = computeFare(rule, route, surge);
    let promo: Promotion | null = null;
    if (promotionId) [promo] = await tx.select().from(promotions).where(eq(promotions.id, promotionId));
    const discount = applyPromotion(fare, promo ?? null);
    return { fare: fare - discount, discount };
  }
}
