import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, NotFoundException,
  Logger, Param, Post, Req, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { and, eq } from 'drizzle-orm';
import type { Request } from 'express';
import { DB, Database } from '../db/db.module';
import { AuthUser, CurrentUser, Public, Roles } from '../common/auth';
import { payments, users } from '../db/schema';
import { RealtimeService } from '../realtime/realtime.service';
import { PushService } from '../notifications/push.service';
import { driverMaxDebt, LedgerService } from './ledger.service';
import { PaystackService } from './paystack.service';
import { PayoutsService } from './payouts.service';
import { isDevEnv } from '../common/env';

class PayOutstandingDto {
  @IsOptional() @IsUUID() tripId?: string;
}

class TopUpDto {
  @IsInt() @Min(100) @Max(500_000) amount: number; // pesewas: GH₵1 to GH₵5,000 (passengers from GH₵5)
}

const PURPOSE = { PASSENGER: 'WALLET_TOPUP', DRIVER: 'DRIVER_FEES' } as const;

@Controller()
export class PaymentsController {
  private readonly log = new Logger(PaymentsController.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly paystack: PaystackService,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
    private readonly payouts: PayoutsService,
  ) {}

  @Get('wallet')
  async wallet(@CurrentUser() user: AuthUser) {
    if (user.role !== 'DRIVER') {
      const w = await this.ledger.statement(user.sub, 'PASSENGER_WALLET');
      return { ...w, owes: w.balance < 0 ? -w.balance : 0 };
    }
    return { ...(await this.ledger.statement(user.sub, 'DRIVER_WALLET')), maxDebt: driverMaxDebt() };
  }

  /**
   * Starts a Paystack checkout (MoMo or card). Passengers top up their wallet; drivers pay the
   * Apex fees they owe from cash trips. The app opens checkoutUrl; the money is credited only
   * when Paystack confirms it (signed webhook, or a verify call from GET /payments/:reference).
   */
  @Post('wallet/topup')
  @Roles('PASSENGER', 'DRIVER')
  async topUp(@CurrentUser() user: AuthUser, @Body() dto: TopUpDto) {
    const role = user.role as 'PASSENGER' | 'DRIVER';
    if (role === 'PASSENGER' && dto.amount < 500) throw new BadRequestException('The smallest top-up is GH₵5');
    if (role === 'DRIVER') {
      const owed = -(await this.ledger.walletBalance(user.sub, 'DRIVER_WALLET'));
      if (owed <= 0) throw new BadRequestException('You do not owe any Apex fees');
      if (dto.amount > owed) throw new BadRequestException(`You owe GH₵${(owed / 100).toFixed(2)}; pay that amount or less`);
    }
    return this.checkout(user.sub, dto.amount, PURPOSE[role]);
  }

  /**
   * Pays what a passenger owes for MoMo trips (the fare is charged to their balance at drop-off).
   * Until it is paid they cannot book again.
   */
  @Post('payments/outstanding')
  @Roles('PASSENGER')
  async payOutstanding(@CurrentUser() user: AuthUser, @Body() dto: PayOutstandingDto) {
    const owes = await this.ledger.passengerOwes(user.sub);
    if (owes <= 0) throw new BadRequestException('You have nothing to pay');
    return this.checkout(user.sub, owes, 'TRIP_FARE', dto.tripId);
  }

  private async checkout(userId: string, amount: number, purpose: string, tripId?: string) {
    if (!this.paystack.configured && !isDevEnv()) throw new ServiceUnavailableException('Payments are not set up yet');
    const reference = `APX-${randomBytes(8).toString('hex')}`;
    await this.db.insert(payments).values({ userId, provider: 'paystack', reference, amount, purpose, tripId: tripId ?? null });
    if (!this.paystack.configured) {
      // Development without Paystack: the app offers POST /payments/dev/confirm/:reference instead.
      return { reference, amount, checkoutUrl: null };
    }
    const [u] = await this.db.select({ email: users.email, phone: users.phone }).from(users).where(eq(users.id, userId));
    try {
      const init = await this.paystack.initialize({ email: this.paystack.emailFor(u), amount, reference, metadata: { purpose } });
      return { reference, amount, checkoutUrl: init.authorization_url };
    } catch (err) {
      await this.db.update(payments).set({ status: 'FAILED' }).where(eq(payments.reference, reference));
      throw err;
    }
  }

  /**
   * The app polls this after the checkout page closes. A pending payment is checked with
   * Paystack, so the wallet updates even if the webhook is slow or never arrives.
   */
  @Get('payments/:reference')
  async status(@CurrentUser() user: AuthUser, @Param('reference') reference: string) {
    let [p] = await this.db.select().from(payments).where(and(eq(payments.reference, reference), eq(payments.userId, user.sub)));
    if (!p) throw new NotFoundException();
    if (p.status === 'PENDING' && this.paystack.configured) {
      const tx = await this.paystack.verify(reference).catch(() => null);
      if (tx?.status === 'success' && tx.currency === 'GHS') await this.confirm(reference, Number(tx.amount));
      else if (tx && ['failed', 'abandoned', 'reversed'].includes(tx.status) && Date.now() - p.createdAt.getTime() > 30 * 60_000) {
        // Abandoned checkouts stay pending for a while: the customer may still finish on the same page.
        await this.db.update(payments).set({ status: 'FAILED' }).where(and(eq(payments.id, p.id), eq(payments.status, 'PENDING')));
      }
      [p] = await this.db.select().from(payments).where(eq(payments.id, p.id));
    }
    return { reference, amount: p.amount, status: p.status, purpose: p.purpose };
  }

  /** Paystack webhook. Verifies the HMAC-SHA512 signature over the raw body before trusting anything. */
  @Public()
  @Post('payments/webhook/paystack')
  @HttpCode(200)
  async paystackWebhook(@Req() req: Request & { rawBody?: Buffer }, @Headers('x-paystack-signature') signature?: string) {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret || !req.rawBody || !signature) throw new UnauthorizedException();
    const expected = createHmac('sha512', secret).update(req.rawBody).digest();
    const given = Buffer.from(signature, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new UnauthorizedException();

    // Once the signature is valid, always answer 200: Paystack retries anything else for days.
    // Problems are logged and recorded on the payment for follow-up instead.
    const event = req.body as { event: string; data?: { reference?: string; amount?: number; reason?: string } };
    if (['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event?.event) && event.data?.reference) {
      try {
        await this.payouts.onTransferEvent(event.event, event.data.reference, event.data.reason);
      } catch (err) {
        this.log.error(`Paystack ${event.event} for ${event.data.reference} not applied: ${(err as Error).message}`);
      }
    }
    if (event?.event === 'charge.success' && event.data?.reference) {
      try {
        await this.confirm(event.data.reference, Number(event.data.amount));
      } catch (err) {
        this.log.error(`Paystack webhook for ${event.data.reference} not applied: ${(err as Error).message}`);
      }
    }
    return { received: true };
  }

  /** Development only: simulates a successful payment so the wallet can be demoed without Paystack. */
  @Post('payments/dev/confirm/:reference')
  async devConfirm(@CurrentUser() user: AuthUser, @Param('reference') reference: string) {
    if (!isDevEnv()) throw new ForbiddenException();
    const [p] = await this.db.select().from(payments).where(and(eq(payments.reference, reference), eq(payments.userId, user.sub)));
    if (!p) throw new NotFoundException();
    await this.confirm(reference, p.amount);
    return this.wallet(user);
  }

  private async confirm(reference: string, amountPaid: number) {
    const credited = await this.db.transaction(async (tx) => {
      const [p] = await tx.select().from(payments).where(eq(payments.reference, reference)).for('update');
      if (!p) throw new NotFoundException('Unknown payment');
      if (p.status !== 'PENDING') return null; // already processed or flagged (webhooks are retried)
      if (amountPaid !== p.amount) {
        await tx.update(payments).set({ status: 'FAILED' }).where(eq(payments.id, p.id));
        this.log.error(`Payment ${reference}: paid ${amountPaid}, expected ${p.amount}; flagged for review`);
        return null; // never credit a different amount than was requested
      }
      await tx.update(payments).set({ status: 'SUCCESS' }).where(eq(payments.id, p.id));
      const wallet = p.purpose === 'DRIVER_FEES' ? 'DRIVER_WALLET' as const : 'PASSENGER_WALLET' as const;
      const description = p.purpose === 'TRIP_FARE' ? 'MoMo payment for your trip' : undefined;
      await this.ledger.creditTopUp(tx, p.userId, reference, p.amount, wallet, description);
      return { userId: p.userId, amount: p.amount, wallet, purpose: p.purpose };
    });
    if (!credited) return;
    const balance = await this.ledger.walletBalance(credited.userId, credited.wallet);
    this.realtime.toUser(credited.userId, 'wallet:updated', { reference, amount: credited.amount, balance });
    const ghs = `GH₵${(credited.amount / 100).toFixed(2)}`;
    if (credited.wallet === 'DRIVER_WALLET') {
      this.push.notify(credited.userId, 'DRIVER', {
        title: 'Payment received', body: `${ghs} paid towards your Apex fees. Thank you!`, channel: 'account', data: { type: 'wallet' },
      });
    } else if (credited.purpose === 'TRIP_FARE') {
      this.push.notify(credited.userId, 'PASSENGER', {
        title: 'Payment received', body: `${ghs} paid by MoMo. Thanks for riding with Apex!`, channel: 'account', data: { type: 'wallet' },
      });
    } else {
      this.push.notify(credited.userId, 'PASSENGER', {
        title: 'Wallet topped up', body: `${ghs} added to your Apex wallet.`, channel: 'account', data: { type: 'wallet' },
      });
    }
  }
}
