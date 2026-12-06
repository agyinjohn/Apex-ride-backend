import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { isDevEnv } from '../common/env';

type Provider = 'hubtel' | 'arkesel' | 'mnotify' | 'log';

/**
 * Sends SMS through a Ghanaian provider chosen with SMS_PROVIDER:
 *   hubtel   HUBTEL_CLIENT_ID, HUBTEL_CLIENT_SECRET
 *   arkesel  ARKESEL_API_KEY
 *   mnotify  MNOTIFY_API_KEY
 *   log      writes the message to the server log (development only)
 * SMS_SENDER_ID is the registered sender name (at most 11 characters), e.g. ApexRide.
 */
@Injectable()
export class SmsService {
  private readonly log = new Logger(SmsService.name);

  get provider(): Provider {
    const p = (process.env.SMS_PROVIDER ?? (isDevEnv() ? 'log' : '')).toLowerCase();
    return (['hubtel', 'arkesel', 'mnotify', 'log'] as const).find((x) => x === p) ?? ('' as Provider);
  }

  /** Problems with the configuration, so the server can refuse to start without working SMS. */
  configProblems(): string[] {
    const need = (...names: string[]) => names.filter((n) => !process.env[n]).map((n) => `${n} is required for SMS_PROVIDER=${this.provider}`);
    switch (this.provider) {
      case 'hubtel': return [...need('HUBTEL_CLIENT_ID', 'HUBTEL_CLIENT_SECRET'), ...this.senderProblems()];
      case 'arkesel': return [...need('ARKESEL_API_KEY'), ...this.senderProblems()];
      case 'mnotify': return [...need('MNOTIFY_API_KEY'), ...this.senderProblems()];
      case 'log': return isDevEnv() ? [] : ['SMS_PROVIDER=log only works in development'];
      default: return ['SMS_PROVIDER must be hubtel, arkesel or mnotify'];
    }
  }

  private senderProblems() {
    const s = process.env.SMS_SENDER_ID ?? '';
    return s && s.length <= 11 ? [] : ['SMS_SENDER_ID is required (your registered sender name, at most 11 characters)'];
  }

  /** Sends one message to an E.164 number such as +233241234567. Throws 503 if the provider fails. */
  async send(phone: string, message: string): Promise<void> {
    const to = phone.replace(/^\+/, ''); // providers take 233XXXXXXXXX
    const masked = `${phone.slice(0, 7)}***`;
    if (this.provider === 'log') {
      this.log.log(`SMS to ${masked}: ${isDevEnv() ? message : '[redacted]'}`);
      return;
    }
    try {
      await this.deliver(to, message);
      this.log.log(`SMS sent to ${masked} via ${this.provider}`);
    } catch (err) {
      this.log.error(`SMS to ${masked} via ${this.provider} failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('We could not send the SMS. Please try again in a moment.');
    }
  }

  private async deliver(to: string, message: string) {
    const sender = process.env.SMS_SENDER_ID!;
    const timeout = AbortSignal.timeout(10_000);
    switch (this.provider) {
      case 'hubtel': {
        const auth = Buffer.from(`${process.env.HUBTEL_CLIENT_ID}:${process.env.HUBTEL_CLIENT_SECRET}`).toString('base64');
        const res = await fetch('https://sms.hubtel.com/v1/messages/send', {
          method: 'POST',
          headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' },
          body: JSON.stringify({ From: sender, To: to, Content: message }),
          signal: timeout,
        });
        const body = await readJson(res);
        // Hubtel answers 2xx with status 0 when the message is accepted.
        if (!res.ok || (body?.status !== undefined && Number(body.status) !== 0)) throw new Error(describe(res, body));
        return;
      }
      case 'arkesel': {
        const res = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
          method: 'POST',
          headers: { 'api-key': process.env.ARKESEL_API_KEY!, 'content-type': 'application/json' },
          body: JSON.stringify({ sender, message, recipients: [to] }),
          signal: timeout,
        });
        const body = await readJson(res);
        if (!res.ok || body?.status !== 'success') throw new Error(describe(res, body));
        return;
      }
      case 'mnotify': {
        const url = `https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(process.env.MNOTIFY_API_KEY!)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recipient: [to], sender, message, is_schedule: false, schedule_date: '' }),
          signal: timeout,
        });
        const body = await readJson(res);
        if (!res.ok || body?.status !== 'success') throw new Error(describe(res, body));
        return;
      }
      default:
        throw new Error('SMS is not configured');
    }
  }
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text.slice(0, 200) };
  }
}

/** Status and provider message, without echoing the recipient or the message text. */
function describe(res: Response, body: any) {
  const msg = body?.message ?? body?.Message ?? body?.raw ?? '';
  return `HTTP ${res.status}${msg ? `: ${String(msg).slice(0, 200)}` : ''}`;
}
