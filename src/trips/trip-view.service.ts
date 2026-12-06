import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { DB, Database } from '../db/db.module';
import { LedgerService } from '../payments/ledger.service';
import { Role, Trip, tripStops, trips, users, vehicles } from '../db/schema';
import { ACTIVE_STATUSES } from './trip-state';
import { cancellationFeeFor, noShowWaitMs } from './cancellation';

const firstName = (n: string | null) => (n ?? '').split(' ')[0] || 'Apex user';
const rating = (sum: number, count: number) => (count ? Math.round((sum / count) * 100) / 100 : null);

/**
 * Shapes a trip for a given viewer. Each side sees only what it needs:
 * passengers never get the driver's phone (calls go through a masked number)
 * and drivers see only the passenger's first name.
 */
@Injectable()
export class TripViewService {
  constructor(@Inject(DB) private readonly db: Database, private readonly ledger: LedgerService) {}

  async load(tripId: string): Promise<Trip> {
    const [t] = await this.db.select().from(trips).where(eq(trips.id, tripId));
    if (!t) throw new NotFoundException('Trip not found');
    return t;
  }

  async view(tripOrId: Trip | string, viewer: Role) {
    const t = typeof tripOrId === 'string' ? await this.load(tripOrId) : tripOrId;
    const stops = await this.db.select().from(tripStops).where(eq(tripStops.tripId, t.id)).orderBy(asc(tripStops.seq));

    let driver = null;
    if (t.driverId) {
      const [d] = await this.db.select({
        id: users.id, name: users.name, ratingSum: users.ratingSum, ratingCount: users.ratingCount,
        verified: users.identityVerified, make: vehicles.make, model: vehicles.model,
        color: vehicles.color, plate: vehicles.plate,
      }).from(users).leftJoin(vehicles, eq(vehicles.driverId, users.id)).where(eq(users.id, t.driverId));
      if (d) {
        driver = {
          id: d.id, name: viewer === 'PASSENGER' ? firstName(d.name) : d.name, rating: rating(d.ratingSum, d.ratingCount),
          verified: d.verified, vehicle: d.plate ? { make: d.make, model: d.model, color: d.color, plate: d.plate } : null,
        };
      }
    }

    const [p] = await this.db.select({ name: users.name, ratingSum: users.ratingSum, ratingCount: users.ratingCount, phone: users.phone })
      .from(users).where(eq(users.id, t.passengerId));
    const passenger = {
      id: t.passengerId, name: viewer === 'ADMIN' ? p.name : firstName(p.name),
      rating: rating(p.ratingSum, p.ratingCount), ...(viewer === 'ADMIN' ? { phone: p.phone } : {}),
    };

    // A MoMo trip is charged to the passenger's balance at drop-off; this is what is left to pay.
    const amountDue = viewer === 'PASSENGER' && t.status === 'COMPLETED' && t.paymentMethod === 'MOMO'
      ? Math.min(t.finalFare ?? t.quotedFare, await this.ledger.passengerOwes(t.passengerId))
      : 0;

    return {
      id: t.id, code: t.code, status: t.status, amountDue, category: t.category, serviceType: t.serviceType,
      paymentMethod: t.paymentMethod, currency: 'GHS',
      fare: t.finalFare ?? t.quotedFare, discount: t.discount,
      ...(viewer !== 'PASSENGER' ? { commission: t.commission } : {}),
      pickup: { address: t.pickupAddress, lat: t.pickupLat, lng: t.pickupLng },
      dropoff: { address: t.dropoffAddress, lat: t.dropoffLat, lng: t.dropoffLng },
      stops: stops.map((s) => ({ seq: s.seq, address: s.address, lat: s.lat, lng: s.lng, reachedAt: s.reachedAt })),
      distanceM: t.distanceM, durationS: t.durationS, polyline: t.polyline,
      ...(viewer === 'PASSENGER' ? { pickupPin: t.pickupPin } : {}),
      // Deliveries: the driver needs the recipient's name and number; only the sender sees the drop-off code.
      delivery: t.serviceType === 'DELIVERY' ? {
        recipientName: t.recipientName, recipientPhone: viewer === 'DRIVER' && !ACTIVE_STATUSES.includes(t.status) ? null : t.recipientPhone,
        note: t.deliveryNote, ...(viewer === 'PASSENGER' ? { dropoffPin: t.dropoffPin } : {}),
      } : null,
      scheduledFor: t.scheduledFor, requestedAt: t.requestedAt, assignedAt: t.assignedAt, arrivedAt: t.arrivedAt,
      startedAt: t.startedAt, completedAt: t.completedAt, cancelledAt: t.cancelledAt, cancelledBy: t.cancelledBy, cancelReason: t.cancelReason,
      cancellationFee: t.cancellationFee,
      // What cancelling now would cost the passenger, shown before they confirm.
      ...(viewer === 'PASSENGER' ? { cancelFeeNow: cancellationFeeFor(t) } : {}),
      // When the driver may report a no-show.
      ...(viewer === 'DRIVER' && t.status === 'DRIVER_ARRIVED' && t.arrivedAt
        ? { noShowAt: new Date(t.arrivedAt.getTime() + noShowWaitMs()) } : {}),
      driver, passenger,
    };
  }
}
