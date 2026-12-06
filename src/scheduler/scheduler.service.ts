import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { and, eq, lte } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { trips } from '../db/schema';
import { DispatchService } from '../dispatch/dispatch.service';
import { transition } from '../trips/trip-state';

const DISPATCH_LEAD_MS = 10 * 60_000;

@Injectable()
export class SchedulerService {
  private readonly log = new Logger(SchedulerService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly dispatch: DispatchService,
  ) {}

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
