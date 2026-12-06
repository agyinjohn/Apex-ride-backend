import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export interface PaystackTransaction { status: string; reference: string; amount: number; currency: string }

/**
 * Paystack transactions in Ghana cedis. Needs PAYSTACK_SECRET_KEY.
 * Paystack requires an email for every customer; riders sign in by phone, so users
 * without an email get <phone digits>@PAYSTACK_PLACEHOLDER_EMAIL_DOMAIN. Use a domain
 * you control, because Paystack may send receipts there.
 */
@Injectable()
export class PaystackService {
  private readonly log = new Logger(PaystackService.name);
  private readonly base = 'https://api.paystack.co';

  get configured() {
    return !!process.env.PAYSTACK_SECRET_KEY && !!process.env.PAYSTACK_PLACEHOLDER_EMAIL_DOMAIN;
  }

  emailFor(user: { email: string | null; phone: string }) {
    return user.email || `${user.phone.replace(/\D/g, '')}@${process.env.PAYSTACK_PLACEHOLDER_EMAIL_DOMAIN}`;
  }

  /** Starts a checkout and returns the page the app opens. Amount is in pesewas. */
  async initialize(args: { email: string; amount: number; reference: string; metadata: Record<string, unknown> }) {
    const body: Record<string, unknown> = {
      email: args.email,
      amount: args.amount,
      currency: 'GHS',
      reference: args.reference,
      channels: ['mobile_money', 'card'],
      metadata: args.metadata,
    };
    if (process.env.PAYSTACK_CALLBACK_URL) body.callback_url = process.env.PAYSTACK_CALLBACK_URL;
    const data = await this.call<{ authorization_url: string; access_code: string; reference: string }>(
      'POST', '/transaction/initialize', body);
    return data;
  }

  /** Asks Paystack for the transaction's current state. */
  verify(reference: string) {
    return this.call<PaystackTransaction>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    if (!this.configured) throw new ServiceUnavailableException('Payments are not set up yet');
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.log.error(`Paystack ${path.split('/').slice(0, 3).join('/')} unreachable: ${(err as Error).message}`);
      throw new ServiceUnavailableException('The payment service is not responding. Please try again.');
    }
    const json = (await res.json().catch(() => null)) as { status?: boolean; message?: string; data?: T } | null;
    if (!res.ok || !json?.status || !json.data) {
      this.log.error(`Paystack ${method} ${path.split('/').slice(0, 3).join('/')} failed: HTTP ${res.status} ${json?.message ?? ''}`);
      throw new ServiceUnavailableException('The payment could not be started. Please try again.');
    }
    return json.data;
  }
}
