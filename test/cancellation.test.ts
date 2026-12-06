// When a passenger pays to cancel, and what each side is told. Run with: npm test
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cancellationFeeFor, DRIVER_LATE_MS, FREE_CANCEL_MS } from '../src/trips/cancellation';
import { tripPushes, TripForPush } from '../src/notifications/trip-messages';

const now = Date.parse('2026-12-06T12:00:00Z');
const ago = (ms: number) => new Date(now - ms);

describe('cancellation fee', () => {
  it('is free before a driver accepts', () => {
    assert.equal(cancellationFeeFor({ status: 'SEARCHING', driverId: null, assignedAt: null }, now), 0);
    assert.equal(cancellationFeeFor({ status: 'SCHEDULED', driverId: null, assignedAt: null }, now), 0);
  });
  it('is free in the first minutes after a driver accepts, then charged', () => {
    assert.equal(cancellationFeeFor({ status: 'DRIVER_ASSIGNED', driverId: 'd', assignedAt: ago(FREE_CANCEL_MS - 1000) }, now), 0);
    assert.equal(cancellationFeeFor({ status: 'DRIVER_ASSIGNED', driverId: 'd', assignedAt: ago(FREE_CANCEL_MS + 1000) }, now), 500);
  });
  it('is free when the driver is very late', () => {
    assert.equal(cancellationFeeFor({ status: 'DRIVER_ASSIGNED', driverId: 'd', assignedAt: ago(DRIVER_LATE_MS + 1000) }, now), 0);
  });
  it('is charged once the driver is at the pickup, and follows CANCEL_FEE', () => {
    assert.equal(cancellationFeeFor({ status: 'DRIVER_ARRIVED', driverId: 'd', assignedAt: ago(30_000) }, now), 500);
    process.env.CANCEL_FEE = '800';
    try {
      assert.equal(cancellationFeeFor({ status: 'DRIVER_ARRIVED', driverId: 'd', assignedAt: ago(30_000) }, now), 800);
    } finally {
      delete process.env.CANCEL_FEE;
    }
  });
});

describe('cancellation notifications', () => {
  const base: TripForPush = {
    id: 't', code: 'ABC123', status: 'CANCELLED', serviceType: 'RIDE', fare: 3000, pickup: { address: 'Oxford Street, Osu' },
    dropoff: { address: 'Accra Mall' }, cancelledBy: 'PASSENGER', scheduledFor: null,
    driver: { name: 'Yaw', vehicle: null },
  };
  it('tells the driver about the fee they get', () => {
    const p = tripPushes('DRIVER_ARRIVED', { ...base, cancellationFee: 500 }, 'd1');
    assert.match(p.driver!.body, /GH₵5\.00 cancellation fee/);
    assert.equal(p.passenger, undefined);
  });
  it('tells the passenger about a no-show', () => {
    const p = tripPushes('DRIVER_ARRIVED', { ...base, cancelledBy: 'DRIVER', cancelReason: 'no_show', cancellationFee: 500 }, 'd1');
    assert.match(p.passenger!.title, /no-show/);
    assert.match(p.passenger!.body, /Yaw waited at Oxford Street.*GH₵5\.00/);
    assert.equal(p.driver, undefined);
  });
});
