import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpCode, Inject, NotFoundException,
  Logger, Param, Post, Req, UnauthorizedException,
} from '@nestjs/common';
import { IsInt, Max, Min } from 'class-validator';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { and, eq } from 'drizzle-orm';
import type { Request } from 'express';
import { DB, Database } from '../db/db.module';
import { AuthUser, CurrentUser, Public, Roles } from '../common/auth';
import { payments } from '../db/schema';
import { LedgerService } from './ledger.service';
import { isDevEnv } from '../common/env';

class TopUpDto {
  @IsInt() @Min(500) @Max(500_000) amount: number; // pesewas: GH₵5 to GH₵5,000
}

@Controller()
export class PaymentsController {
  private readonly log = new Logger(PaymentsController.name);

  constructor(@Inject(DB) private readonly db: Database, private readonly ledger: LedgerService) {}

  @Get('wallet')
  wallet(@CurrentUser() user: AuthUser) {
    return this.ledger.statement(user.sub, user.role === 'DRIVER' ? 'DRIVER_WALLET' : 'PASSENGER_WALLET');
  }

  /**
   * Starts a MoMo/card top-up. In production this calls Paystack's
   * /transaction/initialize and returns its authorization_url; the wallet is credited
   * only by the signed webhook below, never by the client.
   */
  @Post('wallet/topup')
  @Roles('PASSENGER')
  async topUp(@CurrentUser() user: AuthUser, @Body() dto: TopUpDto) {
    const reference = `APX-${randomBytes(8).toString('hex')}`;
    await this.db.insert(payments).values({ userId: user.sub, provider: 'paystack', reference, amount: dto.amount, purpose: 'WALLET_TOPUP' });
    return { reference, amount: dto.amount, checkoutUrl: null, note: 'Connect Paystack to get a checkout URL' };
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
    const event = req.body as { event: string; data?: { reference?: string; amount?: number } };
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
    return this.ledger.statement(user.sub, 'PASSENGER_WALLET');
  }

  private async confirm(reference: string, amountPaid: number) {
    await this.db.transaction(async (tx) => {
      const [p] = await tx.select().from(payments).where(eq(payments.reference, reference)).for('update');
      if (!p) throw new NotFoundException('Unknown payment');
      if (p.status !== 'PENDING') return; // already processed or flagged (webhooks are retried)
      if (amountPaid !== p.amount) {
        await tx.update(payments).set({ status: 'FAILED' }).where(eq(payments.id, p.id));
        return; // never credit a different amount than was requested; flagged for review
      }
      await tx.update(payments).set({ status: 'SUCCESS' }).where(eq(payments.id, p.id));
      await this.ledger.creditTopUp(tx, p.userId, reference, p.amount);
    });
  }
}
