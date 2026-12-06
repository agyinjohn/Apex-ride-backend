import { ConflictException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Database, Tx } from '../db/db.module';
import { Trip, TripStatus, tripEvents, trips } from '../db/schema';

/**
 * Trip state machine.
 *
 *  SCHEDULED ──> SEARCHING ──> DRIVER_ASSIGNED ──> DRIVER_ARRIVED ──> IN_PROGRESS ──> COMPLETED
 *      │             │  ▲            │                  │
 *      │             │  └────────────┴──────────────────┘  (driver cancels: back to searching)
 *      │             └──> NO_DRIVERS
 *      └─────────────┴──> CANCELLED (passenger, any time before IN_PROGRESS; admin, any time before COMPLETED)
 */
export const TRANSITIONS: Record<TripStatus, TripStatus[]> = {
  SCHEDULED: ['SEARCHING', 'CANCELLED'],
  SEARCHING: ['DRIVER_ASSIGNED', 'NO_DRIVERS', 'CANCELLED'],
  DRIVER_ASSIGNED: ['DRIVER_ARRIVED', 'SEARCHING', 'CANCELLED'],
  DRIVER_ARRIVED: ['IN_PROGRESS', 'SEARCHING', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED'], // cancelling a trip in progress is admin-only
  COMPLETED: [],
  CANCELLED: [],
  NO_DRIVERS: [],
};

export const ACTIVE_STATUSES: TripStatus[] = ['SEARCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'];

/**
 * Atomically moves a trip from one of `from` to `to`. The WHERE clause on status makes
 * concurrent requests safe: if two drivers accept at once, only one update matches.
 */
export async function transition(
  db: Database | Tx, tripId: string, from: TripStatus[], to: TripStatus,
  patch: Partial<Trip> = {}, actorId?: string, extra: Record<string, unknown> = {},
): Promise<Trip> {
  const allowed = from.filter((f) => TRANSITIONS[f].includes(to));
  if (!allowed.length) throw new Error(`Illegal transition to ${to} from ${from.join(',')}`);
  const [row] = await db.update(trips)
    .set({ ...patch, status: to, version: sql`${trips.version} + 1` })
    .where(and(eq(trips.id, tripId), inArray(trips.status, allowed)))
    .returning();
  if (!row) throw new ConflictException('Trip is no longer in a state that allows this');
  await db.insert(tripEvents).values({ tripId, type: `status:${to}`, actorId, data: extra });
  // A trip that never happened gives its promotion use back, so usage limits count real trips.
  if ((to === 'CANCELLED' || to === 'NO_DRIVERS') && row.discount > 0) {
    await db.execute(sql`update promotions set used_count = greatest(used_count - 1, 0)
      where id = (select promotion_id from quotes where id = ${row.quoteId})`);
  }
  return row;
}
