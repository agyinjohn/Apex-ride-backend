import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { DB, Database, Tx } from '../db/db.module';
import { envInt } from '../common/env';
import { ledgerAccounts, ledgerEntries, ledgerTransactions, Trip } from '../db/schema';

type AccountType = (typeof ledgerAccounts.$inferSelect)['type'];

export const COMMISSION_RATE = 0.2;

/**
 * How much commission (pesewas) a driver may owe from cash trips before they stop getting
 * offers and cannot go online. Default GH₵200. Set DRIVER_MAX_DEBT=0 to require settling every cedi.
 */
export const driverMaxDebt = () => envInt('DRIVER_MAX_DEBT', 20_000);

/**
 * Double-entry ledger. Sign convention: an account's balance is the sum of its entries.
 * Wallet balances are what the platform owes the user (a negative driver balance means
 * the driver owes commission collected in cash). Every transaction sums to zero.
 */
@Injectable()
export class LedgerService {
  constructor(@Inject(DB) private readonly db: Database) {}

  async account(tx: Tx | Database, ownerId: string | null, type: AccountType): Promise<string> {
    const where = and(ownerId ? eq(ledgerAccounts.ownerId, ownerId) : isNull(ledgerAccounts.ownerId), eq(ledgerAccounts.type, type));
    const [found] = await tx.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(where);
    if (found) return found.id;
    const [created] = await tx.insert(ledgerAccounts).values({ ownerId, type }).onConflictDoNothing().returning({ id: ledgerAccounts.id });
    if (created) return created.id;
    const [again] = await tx.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(where);
    return again.id;
  }

  async balance(tx: Tx | Database, accountId: string): Promise<number> {
    const [r] = await tx.select({ s: sql<string>`coalesce(sum(${ledgerEntries.amount}), 0)` })
      .from(ledgerEntries).where(eq(ledgerEntries.accountId, accountId));
    return Number(r.s);
  }

  /** Posts a balanced transaction. Returns false if `reference` was already posted (idempotent). */
  async post(tx: Tx, reference: string, description: string, lines: { accountId: string; amount: number }[], tripId?: string) {
    const sum = lines.reduce((s, l) => s + l.amount, 0);
    if (sum !== 0) throw new Error(`Unbalanced ledger transaction ${reference}: ${sum}`);
    const [t] = await tx.insert(ledgerTransactions).values({ reference, description, tripId })
      .onConflictDoNothing().returning({ id: ledgerTransactions.id });
    if (!t) return false;
    const nonZero = lines.filter((l) => l.amount !== 0);
    if (nonZero.length) await tx.insert(ledgerEntries).values(nonZero.map((l) => ({ ...l, transactionId: t.id })));
    return true;
  }

  /** True if the driver owes more commission than allowed (their wallet is below -limit). */
  async driverOverDebtLimit(driverId: string): Promise<boolean> {
    return (await this.walletBalance(driverId, 'DRIVER_WALLET')) < -driverMaxDebt();
  }

  async walletBalance(userId: string, type: 'PASSENGER_WALLET' | 'DRIVER_WALLET') {
    return this.balance(this.db, await this.account(this.db, userId, type));
  }

  async statement(userId: string, type: 'PASSENGER_WALLET' | 'DRIVER_WALLET', limit = 30) {
    const accountId = await this.account(this.db, userId, type);
    const rows = await this.db.select({
      amount: ledgerEntries.amount, description: ledgerTransactions.description,
      tripId: ledgerTransactions.tripId, at: ledgerEntries.createdAt,
    }).from(ledgerEntries)
      .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
      .where(eq(ledgerEntries.accountId, accountId))
      .orderBy(desc(ledgerEntries.createdAt)).limit(limit);
    return { balance: await this.balance(this.db, accountId), currency: 'GHS', entries: rows };
  }

  /**
   * Splits a completed trip's fare between driver and platform.
   *  CASH:   driver keeps the cash; driver wallet is debited the commission.
   *  WALLET: passenger wallet pays the full fare; driver gets fare minus commission.
   *  MOMO:   the passenger's balance is charged the fare (credit there is used first), and they
   *          pay what is left by MoMo right after; driver gets fare minus commission at once.
   *          A negative passenger balance is money owed, and blocks new bookings until paid.
   * Takes a row lock on the passenger wallet so two settlements cannot overspend it.
   */
  async settleTrip(tx: Tx, trip: Trip, fare: number): Promise<{ commission: number; method: Trip['paymentMethod'] }> {
    const commission = Math.round(fare * COMMISSION_RATE);
    const driverAcc = await this.account(tx, trip.driverId!, 'DRIVER_WALLET');
    const platformAcc = await this.account(tx, null, 'PLATFORM_REVENUE');
    let method = trip.paymentMethod;

    if (method === 'WALLET') {
      const walletAcc = await this.account(tx, trip.passengerId, 'PASSENGER_WALLET');
      await tx.execute(sql`select id from ledger_accounts where id = ${walletAcc} for update`);
      if ((await this.balance(tx, walletAcc)) < fare) method = 'CASH'; // not enough funds: collect cash instead
      else {
        await this.post(tx, `trip:${trip.id}:settle`, `Trip ${trip.code}`, [
          { accountId: walletAcc, amount: -fare },
          { accountId: driverAcc, amount: fare - commission },
          { accountId: platformAcc, amount: commission },
        ], trip.id);
        return { commission, method };
      }
    }

    if (method === 'MOMO') {
      const walletAcc = await this.account(tx, trip.passengerId, 'PASSENGER_WALLET');
      await this.post(tx, `trip:${trip.id}:settle`, `Trip ${trip.code} (MoMo)`, [
        { accountId: walletAcc, amount: -fare },
        { accountId: driverAcc, amount: fare - commission },
        { accountId: platformAcc, amount: commission },
      ], trip.id);
      return { commission, method };
    }

    await this.post(tx, `trip:${trip.id}:settle`, `Trip ${trip.code} commission (cash)`, [
      { accountId: driverAcc, amount: -commission },
      { accountId: platformAcc, amount: commission },
    ], trip.id);
    return { commission, method: 'CASH' };
  }

  /**
   * A late cancellation or no-show: the fee comes off the passenger's balance (it can go below
   * zero, and they pay it before booking again); the driver gets it less commission.
   */
  async chargeCancellation(tx: Tx, trip: Trip, fee: number) {
    if (fee <= 0 || !trip.driverId) return;
    const commission = Math.round(fee * COMMISSION_RATE);
    await this.post(tx, `trip:${trip.id}:cancel-fee`, `Trip ${trip.code} cancellation fee`, [
      { accountId: await this.account(tx, trip.passengerId, 'PASSENGER_WALLET'), amount: -fee },
      { accountId: await this.account(tx, trip.driverId, 'DRIVER_WALLET'), amount: fee - commission },
      { accountId: await this.account(tx, null, 'PLATFORM_REVENUE'), amount: commission },
    ], trip.id);
  }

  /** Money paid in through the provider: a passenger top-up, or a driver paying commission owed. */
  async creditTopUp(
    tx: Tx, userId: string, reference: string, amount: number,
    wallet: 'PASSENGER_WALLET' | 'DRIVER_WALLET' = 'PASSENGER_WALLET',
    description = wallet === 'DRIVER_WALLET' ? 'Apex fee payment' : 'Wallet top-up',
  ) {
    if (amount <= 0) throw new BadRequestException('Invalid amount');
    const walletAcc = await this.account(tx, userId, wallet);
    const providerAcc = await this.account(tx, null, 'PAYMENT_PROVIDER');
    return this.post(tx, `topup:${reference}`, description, [
      { accountId: providerAcc, amount: -amount },
      { accountId: walletAcc, amount },
    ]);
  }

  /** What a passenger owes for MoMo trips not yet paid (0 if their balance is not negative). */
  async passengerOwes(userId: string, tx: Tx | Database = this.db) {
    const balance = await this.balance(tx, await this.account(tx, userId, 'PASSENGER_WALLET'));
    return balance < 0 ? -balance : 0;
  }

  /**
   * Takes a cash-out from the driver's balance (money leaves through the provider). Locks the
   * wallet so two requests cannot both spend it. Throws if the balance does not cover it.
   */
  async debitPayout(tx: Tx, driverId: string, reference: string, amount: number) {
    const walletAcc = await this.account(tx, driverId, 'DRIVER_WALLET');
    await tx.execute(sql`select id from ledger_accounts where id = ${walletAcc} for update`);
    const balance = await this.balance(tx, walletAcc);
    if (amount <= 0 || amount > balance) {
      throw new BadRequestException(`You can cash out up to GH₵${(Math.max(balance, 0) / 100).toFixed(2)}`);
    }
    const providerAcc = await this.account(tx, null, 'PAYMENT_PROVIDER');
    await this.post(tx, `payout:${reference}`, 'Cash out to MoMo', [
      { accountId: walletAcc, amount: -amount },
      { accountId: providerAcc, amount },
    ]);
  }

  /** A cash-out that failed or was reversed: the money goes back to the driver's balance. */
  async reversePayout(tx: Tx, driverId: string, reference: string, amount: number) {
    const walletAcc = await this.account(tx, driverId, 'DRIVER_WALLET');
    const providerAcc = await this.account(tx, null, 'PAYMENT_PROVIDER');
    return this.post(tx, `payout:${reference}:reversed`, 'Cash out failed, returned', [
      { accountId: providerAcc, amount: -amount },
      { accountId: walletAcc, amount },
    ]);
  }
}
