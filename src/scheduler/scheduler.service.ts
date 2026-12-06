import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { and, eq, lte } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { drivers, trips } from '../db/schema';
import { LocationService } from '../realtime/location.service';
import { RealtimeService } from '../realtime/realtime.service';
import { TripViewService } from '../trips/trip-view.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { transition } from '../trips/trip-state';

const DISPATCH_LEAD_MS = 10 * 60_000;
const SILENT_DRIVER_MS = 3 * 60_000; // assigned driver with no GPS for this long is replaced

@Injectable()
export class SchedulerService {
  private readonly log = new Logger(SchedulerService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly dispatch: DispatchService,
    private readonly locations: LocationService,
    private readonly realtime: RealtimeService,
    private readonly views: TripViewService,
  ) {}

  /**
   * If the assigned driver goes silent before pickup (no GPS for 3 minutes: phone off, no
   * signal, app killed), the trip goes back to searching so the passenger is not left waiting.
   */
  @Interval(30_000)
  async replaceSilentDrivers() {
    if (!(await this.redis.set('lock:silent-drivers', '1', 'EX', 25, 'NX'))) return;
    const assigned = await this.db.select({ id: trips.id, driverId: trips.driverId, assignedAt: trips.assignedAt })
      .from(trips).where(eq(trips.status, 'DRIVER_ASSIGNED'));
    for (const t of assigned) {
      if (!t.driverId || !t.assignedAt) continue;
      const loc = await this.locations.get(t.driverId);
      const lastSeen = Math.max(loc?.ts ?? 0, t.assignedAt.getTime());
      if (Date.now() - lastSeen < SILENT_DRIVER_MS) continue;

      const back = await transition(this.db, t.id, ['DRIVER_ASSIGNED'], 'SEARCHING',
        { driverId: null, assignedAt: null }, undefined, { reason: 'driver_unreachable', driverId: t.driverId })
        .catch(() => null);
      if (!back) continue;
      this.log.warn(`Driver ${t.driverId} unreachable; re-dispatching trip ${back.code}`);
      await this.db.update(drivers).set({ status: 'OFFLINE' }).where(eq(drivers.userId, t.driverId));
      await this.redis.del(`driver:trip:${t.driverId}`);
      await this.locations.goOffline(t.driverId).catch(() => undefined);
      await this.dispatch.exclude(t.id, t.driverId);
      this.realtime.toUser(t.driverId, 'trip:updated',
        { ...(await this.views.view(back, 'DRIVER')), status: 'CANCELLED', cancelReason: 'driver_unreachable' });
      this.dispatch.notifyDriver(t.driverId, 'Trip reassigned',
        `We lost contact with your phone, so trip ${back.code} went to another driver and you are offline. Go online when you are ready.`,
        { type: 'trip', tripId: back.id, status: 'CANCELLED' });
      await this.dispatch.broadcast(back);
      this.dispatch.start(back.id);
    }
  }

  /** Starts dispatch for scheduled rides 10 minutes before pickup. One instance runs it at a time. */
  @Interval(30_000)
  async releaseScheduledTrips() {
    if (!(await this.redis.set('lock:scheduler', '1', 'EX', 25, 'NX'))) return;
    const due = await this.db.select({ id: trips.id }).from(trips)
      .where(and(eq(trips.status, 'SCHEDULED'), lte(trips.scheduledFor, new Date(Date.now() + DISPATCH_LEAD_MS))));
    for (const { id } of due) {
      const t = await transition(this.db, id, ['SCHEDULED'], 'SEARCHING', { requestedAt: new Date() }).catch(() => null);
      if (t) {
        this.log.log(`Releasing scheduled trip ${t.code}`);
        this.dispatch.start(t.id);
        await this.dispatch.broadcast(t);
      }
    }
  }

  /**
   * Recovers trips whose matching loop died, e.g. when an API instance restarted mid-search.
   * Restarts dispatch if nobody is running it; gives up on searches older than 15 minutes.
   */
  @Interval(20_000)
  async recoverOrphanedSearches() {
    if (!(await this.redis.set('lock:recover', '1', 'EX', 15, 'NX'))) return;
    const searching = await this.db.select({ id: trips.id, requestedAt: trips.requestedAt }).from(trips)
      .where(eq(trips.status, 'SEARCHING'));
    for (const t of searching) {
      if (await this.redis.exists(`dispatch:running:${t.id}`)) continue;
      if (Date.now() - t.requestedAt.getTime() > 15 * 60_000) {
        const done = await transition(this.db, t.id, ['SEARCHING'], 'NO_DRIVERS').catch(() => null);
        if (done) await this.dispatch.broadcast(done);
      } else {
        this.log.warn(`Restarting dispatch for orphaned trip ${t.id}`);
        this.dispatch.start(t.id);
      }
    }
  }
}
