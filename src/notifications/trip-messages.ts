import type { PushMessage } from './push.service';

type Status = 'SCHEDULED' | 'SEARCHING' | 'DRIVER_ASSIGNED' | 'DRIVER_ARRIVED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' | 'NO_DRIVERS';

export interface TripForPush {
  id: string;
  code: string;
  status: Status;
  serviceType: 'RIDE' | 'DELIVERY';
  fare: number;
  paymentMethod?: string;
  amountDue?: number;
  pickup: { address: string };
  dropoff: { address: string };
  cancelledBy: string | null;
  cancelReason?: string | null;
  cancellationFee?: number;
  scheduledFor: Date | string | null;
  driver: { name: string | null; vehicle: { make: string | null; model: string | null; color: string | null; plate: string } | null } | null;
}

export interface TripPushes { passenger?: PushMessage; driver?: PushMessage }

const ghs = (p: number) => `GH₵${(p / 100).toFixed(2)}`;
const place = (a: string) => a.split(',')[0].trim();

/**
 * What each side is told when a trip moves from `prev` to its current status. Only changes the
 * person might miss with the app closed get a notification; everything else is socket-only.
 */
export function tripPushes(prev: Status | null, t: TripForPush, previousDriverId: string | null): TripPushes {
  const data = { type: 'trip', tripId: t.id, status: t.status };
  const delivery = t.serviceType === 'DELIVERY';
  const driver = t.driver?.name || 'Your driver';
  const v = t.driver?.vehicle;
  const car = v ? [v.color, v.make, v.model].filter(Boolean).join(' ') + ` · ${v.plate}` : '';
  const forPassenger = (title: string, body: string): PushMessage => ({ title, body, data, channel: 'trips' });
  const forDriver = (title: string, body: string): PushMessage => ({ title, body, data, channel: 'trips' });

  switch (t.status) {
    case 'DRIVER_ASSIGNED':
      return { passenger: forPassenger(
        delivery ? `${driver} is collecting your parcel` : `${driver} is on the way`,
        car || `Pickup at ${place(t.pickup.address)}`,
      ) };
    case 'DRIVER_ARRIVED':
      return { passenger: forPassenger(
        delivery ? `${driver} is at the pickup` : `${driver} has arrived`,
        delivery ? 'Hand over the parcel and share your PIN.' : `Meet them at ${place(t.pickup.address)}${v ? ` (${v.plate})` : ''}. Share your PIN when you get in.`,
      ) };
    case 'IN_PROGRESS':
      // A passenger is in the car already; a sender is not, so tell them the parcel left.
      return delivery ? { passenger: forPassenger('Your parcel is on its way', `Heading to ${place(t.dropoff.address)}`) } : {};
    case 'COMPLETED':
      if (t.amountDue) {
        return { passenger: forPassenger(
          delivery ? 'Parcel delivered' : `You've arrived · ${ghs(t.fare)}`,
          `Tap to pay ${ghs(t.amountDue)} by MoMo.`,
        ) };
      }
      return { passenger: forPassenger(
        delivery ? 'Parcel delivered' : `You've arrived · ${ghs(t.fare)}`,
        delivery ? `Delivered to ${place(t.dropoff.address)} · ${ghs(t.fare)}. Tap to rate ${driver}.` : `Thanks for riding with Apex. Tap to rate ${driver}.`,
      ) };
    case 'SEARCHING':
      if (prev === 'SCHEDULED' || (prev === null && t.scheduledFor)) return { passenger: forPassenger('Finding your driver', `Your scheduled ${delivery ? 'delivery' : 'ride'} from ${place(t.pickup.address)} is starting.`) };
      if (prev === 'DRIVER_ASSIGNED' || prev === 'DRIVER_ARRIVED') {
        return { passenger: forPassenger('Finding you another driver', 'Your driver could not make it. Hang tight, we are matching you again.') };
      }
      return {};
    case 'NO_DRIVERS':
      return { passenger: forPassenger('No drivers available', 'Everyone nearby is busy right now. Please try again in a few minutes.') };
    case 'CANCELLED': {
      const out: TripPushes = {};
      if (t.cancelledBy === 'ADMIN') out.passenger = forPassenger(`${delivery ? 'Delivery' : 'Trip'} cancelled`, 'Apex support cancelled this trip. You have not been charged.');
      if (t.cancelReason === 'no_show') {
        out.passenger = forPassenger(`${delivery ? 'Delivery' : 'Trip'} cancelled: no-show`,
          `${driver} waited at ${place(t.pickup.address)} but could not find you. A ${ghs(t.cancellationFee ?? 0)} no-show fee applies.`);
      }
      if (previousDriverId && t.cancelledBy !== 'DRIVER' && (prev === 'DRIVER_ASSIGNED' || prev === 'DRIVER_ARRIVED' || prev === 'IN_PROGRESS')) {
        const fee = t.cancellationFee ? ` You get the ${ghs(t.cancellationFee)} cancellation fee, less Apex's commission.` : '';
        out.driver = forDriver('Trip cancelled', t.cancelledBy === 'ADMIN' ? `Apex support cancelled trip ${t.code}.` : `The ${delivery ? 'sender' : 'passenger'} cancelled trip ${t.code}.${fee}`);
      }
      return out;
    }
    default:
      return {};
  }
}
