import { BadRequestException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { randomBytes } from 'crypto';
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import Redis from 'ioredis';
import { envInt, isDevEnv } from '../common/env';
import { REDIS } from '../common/redis.module';
import { DB, Database } from '../db/db.module';
import { drivers, ledgerAccounts, ledgerEntries, payouts, trips, users } from '../db/schema';
import { PushService } from '../notifications/push.service';
import { RealtimeService } from '../realtime/realtime.service';
import { LedgerService } from './ledger.service';
import { MomoNetwork, PaystackError, PaystackService } from './paystack.service';

/** Smallest cash-out, in pesewas. Default GH₵10. */
export const payoutMinimum = () => envInt('PAYOUT_MIN', 1000);

type Outcome = 'paid' | 'failed' | 'pending';

/** Maps Paystack's transfer status to what it means for the driver. */
export function transferOutcome(status: string): Outcome {
  switch (status) {
    case 'success': return 'paid';
    case 'failed': case 'reversed': case 'abandoned': case 'blocked': case 'rejected': case 'otp': return 'failed';
    default: return 'pending'; // pending, received, queued, processing
  }
}

const ghs = (p: number) => `GH₵${(p / 100).toFixed(2)}`;

/**
 * Driver cash-outs to Mobile Money through Paystack Transfers.
 * The driver's balance is debited when they ask; a failed or reversed transfer puts it back.
 * Transfers whose outcome is unknown (Paystack did not answer) stay pending and are checked
 * again by [reconcile] until Paystack says what happened. Money is never sent twice.
 */
@Injectable()
export class PayoutsService {
  private readonly log = new Logger(PayoutsService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly ledger: LedgerService,
    private readonly paystack: PaystackService,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
  ) {}

  async overview(driverId: string) {
    const [d] = await this.db.select({ network: drivers.payoutNetwork, number: drivers.payoutNumber, name: drivers.payoutName })
      .from(drivers).where(eq(drivers.userId, driverId));
    const list = await this.db.select({
      reference: payouts.reference, amount: payouts.amount, status: payouts.status, network: payouts.network,
      number: payouts.number, failureReason: payouts.failureReason, createdAt: payouts.createdAt,
    }).from(payouts).where(eq(payouts.driverId, driverId)).orderBy(desc(payouts.createdAt)).limit(20);
    const balance = await this.ledger.walletBalance(driverId, 'DRIVER_WALLET');
    return {
      account: d?.network && d.number ? { network: d.network, number: d.number, name: d.name } : null,
      balance, available: Math.max(balance, 0), minimum: payoutMinimum(), currency: 'GHS', payouts: list,
    };
  }

  async setAccount(driverId: string, network: MomoNetwork, number: string, name: string) {
    await this.db.update(drivers)
      .set({ payoutNetwork: network, payoutNumber: number, payoutName: name.trim(), paystackRecipient: null })
      .where(eq(drivers.userId, driverId));
    return this.overview(driverId);
  }

  async request(driverId: string, amount: number) {
    if (amount < payoutMinimum()) throw new BadRequestException(`The smallest cash-out is ${ghs(payoutMinimum())}`);
    const live = this.paystack.configured;
    if (!live && !isDevEnv()) throw new ServiceUnavailableException('Cash-outs are not set up yet');

    const [d] = await this.db.select().from(drivers).where(eq(drivers.userId, driverId));
    if (!d?.payoutNetwork || !d.payoutNumber) throw new BadRequestException('Add your MoMo number first');

    // Register the wallet with Paystack before taking any money, so a bad number costs nothing.
    let recipient = d.paystackRecipient;
    if (live && !recipient) {
      const [u] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, driverId));
      recipient = await this.paystack.createMomoRecipient(d.payoutName || u?.name || 'Apex driver', d.payoutNumber, d.payoutNetwork);
      await this.db.update(drivers).set({ paystackRecipient: recipient }).where(eq(drivers.userId, driverId));
    }

    const reference = `apx-po-${randomBytes(10).toString('hex')}`;
    await this.db.transaction(async (tx) => {
      await tx.insert(payouts).values({ driverId, amount, reference, network: d.payoutNetwork!, number: d.payoutNumber! });
      await this.ledger.debitPayout(tx, driverId, reference, amount);
    });

    if (!live) {
      // Development without Paystack: pretend the transfer went through.
      await this.settle(reference, 'paid');
      return this.overview(driverId);
    }
    try {
      const t = await this.paystack.transfer({ amount, recipient: recipient!, reference, reason: 'Apex Ride earnings' });
      await this.db.update(payouts).set({ transferCode: t.transfer_code }).where(eq(payouts.reference, reference));
      const outcome = transferOutcome(t.status);
      if (t.status === 'otp') this.log.error('Paystack transfers need OTP turned off (Settings, Preferences) for automatic cash-outs');
      if (outcome !== 'pending') await this.settle(reference, outcome, t.status === 'otp' ? 'Cash-outs are paused. Please contact support.' : undefined);
    } catch (err) {
      if (err instanceof PaystackError && err.definite) {
        await this.settle(reference, 'failed', err.providerMessage || 'Paystack refused the transfer');
        throw new BadRequestException('The cash-out could not be sent. Your balance has not changed.');
      }
      // No answer: it may or may not have gone. [reconcile] finds out; the money stays reserved.
      this.log.warn(`Payout ${reference}: no answer from Paystack; will check again`);
    }
    return this.overview(driverId);
  }

  /** Paystack webhook: transfer.success, transfer.failed or transfer.reversed. */
  async onTransferEvent(event: string, reference: string, reason?: string) {
    const outcome = event === 'transfer.success' ? 'paid' : 'failed';
    await this.settle(reference, outcome, reason, event === 'transfer.reversed');
  }

  /**
   * Records the final outcome once. A failure (or a reversal of a paid transfer) gives the
   * money back to the driver's balance.
   */
  async settle(reference: string, outcome: Outcome, reason?: string, reversal = false) {
    if (outcome === 'pending') return;
    const changed = await this.db.transaction(async (tx) => {
      const [p] = await tx.select().from(payouts).where(eq(payouts.reference, reference)).for('update');
      if (!p) return null;
      const reverseNow = outcome === 'failed' && (p.status === 'PENDING' || (reversal && p.status === 'PAID'));
      if (outcome === 'paid' && p.status === 'PENDING') {
        await tx.update(payouts).set({ status: 'PAID', updatedAt: new Date() }).where(eq(payouts.id, p.id));
        return { ...p, status: 'PAID' as const };
      }
      if (reverseNow) {
        await this.ledger.reversePayout(tx, p.driverId, reference, p.amount);
        await tx.update(payouts).set({ status: 'FAILED', failureReason: reason?.slice(0, 200) ?? null, updatedAt: new Date() })
          .where(eq(payouts.id, p.id));
        return { ...p, status: 'FAILED' as const };
      }
      return null; // already final, or a late duplicate
    });
    if (!changed) return;
    const balance = await this.ledger.walletBalance(changed.driverId, 'DRIVER_WALLET');
    this.realtime.toUser(changed.driverId, 'wallet:updated', { reference, amount: changed.amount, balance, payout: changed.status });
    this.push.notify(changed.driverId, 'DRIVER', changed.status === 'PAID'
      ? { title: 'Cash-out sent', body: `${ghs(changed.amount)} sent to your MoMo (${changed.number.slice(-4).padStart(8, '•')}).`, channel: 'account', data: { type: 'payout' } }
      : { title: 'Cash-out failed', body: `${ghs(changed.amount)} is back in your Apex balance. Check your MoMo details and try again.`, channel: 'account', data: { type: 'payout' } });
  }

  /** Asks Paystack about cash-outs still pending after a few minutes (missed webhooks, timeouts). */
  @Interval(120_000)
  async reconcile() {
    if (!this.paystack.configured) return;
    if (!(await this.redis.set('lock:payouts', '1', 'EX', 110, 'NX'))) return;
    const stale = await this.db.select().from(payouts)
      .where(and(eq(payouts.status, 'PENDING'), lt(payouts.createdAt, new Date(Date.now() - 3 * 60_000))));
    for (const p of stale) await this.checkOne(p);
  }

  /** Admin "check now": asks Paystack about one pending cash-out straight away. */
  async check(reference: string) {
    const [p] = await this.db.select().from(payouts).where(eq(payouts.reference, reference));
    if (!p) throw new NotFoundException('No such cash-out');
    if (p.status === 'PENDING') {
      if (!this.paystack.configured) throw new ServiceUnavailableException('Paystack is not set up');
      const reached = await this.checkOne(p);
      if (!reached) throw new ServiceUnavailableException('Could not reach Paystack. Try again in a minute.');
    }
    const [now] = await this.db.select({ reference: payouts.reference, status: payouts.status, failureReason: payouts.failureReason })
      .from(payouts).where(eq(payouts.reference, reference));
    return now;
  }

  /** Returns false when Paystack could not be reached. */
  private async checkOne(p: typeof payouts.$inferSelect) {
    try {
      const t = await this.paystack.verifyTransfer(p.reference);
      await this.settle(p.reference, transferOutcome(t.status), `Paystack: ${t.status}`);
      return true;
    } catch (err) {
      // Paystack has no transfer with this reference: the request never reached it.
      const notThere = err instanceof PaystackError && err.definite;
      if (notThere && Date.now() - p.createdAt.getTime() > 15 * 60_000) {
        await this.settle(p.reference, 'failed', 'The transfer was never created');
      }
      return notThere;
    }
  }

  /** For the admin dashboard. */
  list(status?: 'PENDING' | 'PAID' | 'FAILED') {
    const q = this.db.select({
      reference: payouts.reference, amount: payouts.amount, status: payouts.status, network: payouts.network,
      number: payouts.number, failureReason: payouts.failureReason, createdAt: payouts.createdAt,
      updatedAt: payouts.updatedAt, driverId: payouts.driverId, driverName: users.name,
    }).from(payouts).innerJoin(users, eq(users.id, payouts.driverId));
    return (status ? q.where(eq(payouts.status, status)) : q).orderBy(desc(payouts.createdAt)).limit(200);
  }

  /** Totals for the admin money page. */
  async summary() {
    const weekAgo = new Date(Date.now() - 7 * 86400_000);
    const byStatus = await this.db.select({
      status: payouts.status, count: sql<number>`count(*)::int`, amount: sql<number>`coalesce(sum(${payouts.amount}),0)::int`,
    }).from(payouts).where(gte(payouts.createdAt, weekAgo)).groupBy(payouts.status);
    const [pending] = await this.db.select({ count: sql<number>`count(*)::int`, amount: sql<number>`coalesce(sum(${payouts.amount}),0)::int` })
      .from(payouts).where(eq(payouts.status, 'PENDING'));
    const owing = await this.owing();
    const week = (s: string) => byStatus.find((r) => r.status === s) ?? { count: 0, amount: 0 };
    return {
      pending, paidThisWeek: week('PAID'), failedThisWeek: week('FAILED'),
      unpaidFares: { passengers: owing.length, amount: owing.reduce((a, r) => a + r.owed, 0) },
    };
  }

  /** Passengers whose wallet is below zero: MoMo fares they have not paid yet. */
  async owing() {
    const balance = sql<number>`(-sum(${ledgerEntries.amount}))::int`;
    const rows = await this.db.select({ userId: users.id, name: users.name, phone: users.phone, owed: balance })
      .from(ledgerAccounts)
      .innerJoin(ledgerEntries, eq(ledgerEntries.accountId, ledgerAccounts.id))
      .innerJoin(users, eq(users.id, ledgerAccounts.ownerId))
      .where(eq(ledgerAccounts.type, 'PASSENGER_WALLET'))
      .groupBy(users.id)
      .having(sql`sum(${ledgerEntries.amount}) < 0`)
      .orderBy(sql`sum(${ledgerEntries.amount})`)
      .limit(200);
    if (!rows.length) return [];
    const last = await this.db.select({
      passengerId: trips.passengerId, at: sql<string>`max(${trips.completedAt})`,
    }).from(trips)
      .where(and(eq(trips.status, 'COMPLETED'), eq(trips.paymentMethod, 'MOMO'), inArray(trips.passengerId, rows.map((r) => r.userId))))
      .groupBy(trips.passengerId);
    return rows.map((r) => ({ ...r, lastMomoTripAt: last.find((l) => l.passengerId === r.userId)?.at ?? null }));
  }
}
