import { envInt } from '../common/env';
import type { Trip } from '../db/schema';

/** Fee for a late cancellation or a no-show, in pesewas. Default GH₵5. */
export const cancelFee = () => envInt('CANCEL_FEE', 500);
/** How long a driver must wait at pickup before reporting a no-show. Default 5 minutes. */
export const noShowWaitMs = () => envInt('NO_SHOW_WAIT_S', 300) * 1000;

/** Cancelling within this long of a driver accepting is free. */
export const FREE_CANCEL_MS = 2 * 60_000;
/** A driver this late (accepted this long ago and still not arrived) cannot cost the passenger a fee. */
export const DRIVER_LATE_MS = 15 * 60_000;

/**
 * What it costs the passenger to cancel this trip now. Free before a driver accepts, during
 * the first 2 minutes after, and when the driver is very late; a flat fee once the driver is
 * at the pickup or has been on the way for a while.
 */
export function cancellationFeeFor(t: Pick<Trip, 'status' | 'driverId' | 'assignedAt'>, now = Date.now()): number {
  if (!t.driverId) return 0;
  if (t.status === 'DRIVER_ARRIVED') return cancelFee();
  if (t.status === 'DRIVER_ASSIGNED' && t.assignedAt) {
    const age = now - t.assignedAt.getTime();
    if (age > FREE_CANCEL_MS && age < DRIVER_LATE_MS) return cancelFee();
  }
  return 0;
}
