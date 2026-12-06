import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export interface PaystackTransaction { status: string; reference: string; amount: number; currency: string }
export interface PaystackTransfer { status: string; reference: string; transfer_code: string; amount: number }
export type MomoNetwork = 'MTN' | 'TELECEL' | 'AIRTELTIGO';

/**
 * A Paystack call that failed. `definite` is true when Paystack answered with a refusal, so
 * nothing happened; false when it did not answer (timeout, 5xx) and the outcome is unknown.
 */
export class PaystackError extends ServiceUnavailableException {
  constructor(message: string, readonly definite: boolean, readonly providerMessage = '') {
    super(message);
  }
}

const NETWORK_NAMES: Record<MomoNetwork, RegExp> = { MTN: /mtn/i, TELECEL: /telecel|vodafone/i, AIRTELTIGO: /airtel|tigo/i };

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
  private momoBanks: { name: string; code: string }[] | null = null;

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

  /**
   * Registers a Mobile Money wallet to send cash-outs to. The network's bank code comes from
   * Paystack's own list (GET /bank?currency=GHS&type=mobile_money), so it is never hard-coded.
   */
  async createMomoRecipient(name: string, phone: string, network: MomoNetwork): Promise<string> {
    if (!this.momoBanks) {
      this.momoBanks = await this.call<{ name: string; code: string }[]>('GET', '/bank?currency=GHS&type=mobile_money');
    }
    const bank = this.momoBanks.find((b) => NETWORK_NAMES[network].test(b.name));
    if (!bank) throw new PaystackError(`Paystack does not list ${network} Mobile Money`, true);
    const data = await this.call<{ recipient_code: string }>('POST', '/transferrecipient', {
      type: 'mobile_money', name, account_number: localNumber(phone), bank_code: bank.code, currency: 'GHS',
    }, 'We could not set up your MoMo number for cash-outs. Check the number and name.');
    return data.recipient_code;
  }

  /** Sends money from the Paystack balance to a recipient. Amount in pesewas. */
  transfer(args: { amount: number; recipient: string; reference: string; reason: string }) {
    return this.call<PaystackTransfer>('POST', '/transfer', { source: 'balance', currency: 'GHS', ...args },
      'The cash-out could not be sent. Please try again later.');
  }

  verifyTransfer(reference: string) {
    return this.call<PaystackTransfer>('GET', `/transfer/verify/${encodeURIComponent(reference)}`);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown,
    failMessage = 'The payment could not be started. Please try again.'): Promise<T> {
    if (!this.configured) throw new PaystackError('Payments are not set up yet', true);
    const what = `Paystack ${method} ${path.split(/[/?]/).slice(0, 3).join('/')}`;
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.log.error(`${what} unreachable: ${(err as Error).message}`);
      throw new PaystackError('The payment service is not responding. Please try again.', false);
    }
    const json = (await res.json().catch(() => null)) as { status?: boolean; message?: string; data?: T } | null;
    if (!res.ok || !json?.status || !json.data) {
      this.log.error(`${what} failed: HTTP ${res.status} ${json?.message ?? ''}`);
      // A 4xx with Paystack's own answer is a refusal; a 5xx or garbled reply leaves the outcome open.
      const definite = res.status >= 400 && res.status < 500 && json !== null;
      throw new PaystackError(failMessage, definite, json?.message ?? '');
    }
    return json.data;
  }
}

/** +233241234567 -> 0241234567, the form Ghanaian MoMo account numbers take. */
export function localNumber(phone: string) {
  return phone.replace(/^\+?233/, '0');
}
