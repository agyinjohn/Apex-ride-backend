import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import { and, eq, inArray, or } from 'drizzle-orm';
import Redis from 'ioredis';
import { DB, Database } from '../db/db.module';
import { REDIS } from '../common/redis.module';
import { AuthUser } from '../common/auth';
import { tripEvents, trips, users } from '../db/schema';
import { normalizeGhanaPhone } from '../auth/auth.service';

export type VoiceProvider = 'africastalking' | 'twilio';
type Side = 'PASSENGER' | 'DRIVER';

/** Calls can be made while the driver is on the way, waiting, or driving. */
export const CALL_STATUSES = ['DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS'] as const;
const CODE_TTL_S = 3 * 3600;
const MAX_CALL_S = 10 * 60;

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Masked calling. Each side calls one Apex number (VOICE_NUMBER); the voice provider asks this
 * server what to do, and the server connects the caller to the other side of their active trip,
 * showing the Apex number to both. Neither ever sees the other's real number.
 *
 * The caller is recognised by the number they call from. Calling from another phone (a second
 * SIM, a borrowed phone), they are asked for the code the app shows them.
 */
@Injectable()
export class VoiceService {
  private readonly log = new Logger(VoiceService.name);

  constructor(@Inject(DB) private readonly db: Database, @Inject(REDIS) private readonly redis: Redis) {}

  get provider(): VoiceProvider | null {
    const p = (process.env.VOICE_PROVIDER ?? '').toLowerCase();
    return p === 'africastalking' || p === 'twilio' ? p : null;
  }

  get number() {
    return process.env.VOICE_NUMBER || null;
  }

  get enabled() {
    return !!(this.provider && this.number && process.env.VOICE_WEBHOOK_TOKEN && process.env.PUBLIC_API_URL);
  }

  configProblems(): string[] {
    if (!process.env.VOICE_PROVIDER) return [];
    const missing = ['VOICE_NUMBER', 'VOICE_WEBHOOK_TOKEN', 'PUBLIC_API_URL'].filter((n) => !process.env[n]);
    return [
      ...(this.provider ? [] : ['VOICE_PROVIDER must be africastalking or twilio']),
      ...missing.map((n) => `${n} is required for masked calls`),
    ];
  }

  /**
   * What the app needs to place a call: the Apex number, and a code for calling from another phone.
   * The code is per trip and side, and stays the same for the trip.
   */
  async forApp(user: AuthUser, trip: { id: string; status: string; passengerId: string; driverId: string | null }) {
    if (!(CALL_STATUSES as readonly string[]).includes(trip.status)) {
      throw new ForbiddenException('Calls are only available during an active trip');
    }
    if (!this.enabled) return { proxyNumber: null, code: null };
    const side: Side = user.sub === trip.driverId ? 'DRIVER' : 'PASSENGER';
    const existing = await this.redis.get(`call:trip:${trip.id}:${side}`);
    if (existing) return { proxyNumber: this.number, code: existing };
    for (let i = 0; i < 20; i++) {
      const code = String(randomInt(10000, 100000));
      if (await this.redis.set(`call:code:${code}`, `${trip.id}:${side}`, 'EX', CODE_TTL_S, 'NX')) {
        // Two requests at once can both get here; keep whichever was stored first.
        await this.redis.set(`call:trip:${trip.id}:${side}`, code, 'EX', CODE_TTL_S, 'NX');
        const kept = (await this.redis.get(`call:trip:${trip.id}:${side}`))!;
        if (kept !== code) await this.redis.del(`call:code:${code}`);
        return { proxyNumber: this.number, code: kept };
      }
    }
    throw new Error('Could not allocate a call code');
  }

  /** Checks the shared token in the webhook URL, and Twilio's signature when its auth token is set. */
  verify(provider: string, token: string | undefined, url: string, body: Record<string, string>, signature?: string) {
    const expected = process.env.VOICE_WEBHOOK_TOKEN ?? '';
    const ok = !!expected && !!token && token.length === expected.length && timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!ok || provider !== this.provider) return false;
    const twilioToken = process.env.TWILIO_AUTH_TOKEN;
    if (provider === 'twilio' && twilioToken) {
      const data = url + Object.keys(body).sort().map((k) => k + body[k]).join('');
      const want = createHmac('sha1', twilioToken).update(data).digest('base64');
      if (!signature || signature.length !== want.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(want))) return false;
    }
    return true;
  }

  /** A call arrives at the Apex number. Returns the provider's XML reply. */
  async inbound(provider: VoiceProvider, body: Record<string, string>, digitsUrl: string): Promise<string> {
    if (provider === 'africastalking' && body.isActive === '0') {
      // Africa's Talking reports the end of every call to the same URL; nothing to say back.
      return this.reply(provider, []);
    }
    const from = provider === 'twilio' ? body.From : body.callerNumber;
    let caller: string | null = null;
    try {
      caller = from ? normalizeGhanaPhone(from) : null;
    } catch {
      caller = null;
    }
    const match = caller ? await this.tripForCaller(caller) : null;
    if (match) return this.connect(provider, match.tripId, match.side, 'number');
    return this.askForCode(provider, digitsUrl);
  }

  /** The caller typed a code. */
  async digits(provider: VoiceProvider, body: Record<string, string>): Promise<string> {
    const code = ((provider === 'twilio' ? body.Digits : body.dtmfDigits) ?? '').replace(/\D/g, '');
    const hit = code.length === 5 ? await this.redis.get(`call:code:${code}`) : null;
    if (!hit) {
      return this.reply(provider, [{ say: 'Sorry, that code is not valid. Check the code in the Apex app and call again. Goodbye.' }]);
    }
    const [tripId, side] = hit.split(':') as [string, Side];
    return this.connect(provider, tripId, side, 'code');
  }

  private async tripForCaller(phone: string): Promise<{ tripId: string; side: Side } | null> {
    const [u] = await this.db.select({ id: users.id }).from(users).where(eq(users.phone, phone));
    if (!u) return null;
    const [t] = await this.db.select({ id: trips.id, passengerId: trips.passengerId, driverId: trips.driverId }).from(trips)
      .where(and(or(eq(trips.passengerId, u.id), eq(trips.driverId, u.id)), inArray(trips.status, [...CALL_STATUSES])))
      .limit(1);
    if (!t) return null;
    return { tripId: t.id, side: t.driverId === u.id ? 'DRIVER' : 'PASSENGER' };
  }

  private async connect(provider: VoiceProvider, tripId: string, side: Side, via: 'number' | 'code'): Promise<string> {
    const [t] = await this.db.select({ status: trips.status, passengerId: trips.passengerId, driverId: trips.driverId })
      .from(trips).where(eq(trips.id, tripId));
    if (!t || !(CALL_STATUSES as readonly string[]).includes(t.status) || !t.driverId) {
      return this.reply(provider, [{ say: 'This trip has ended, so calls through Apex are closed. Use the Apex app if you need help. Goodbye.' }]);
    }
    const calleeId = side === 'DRIVER' ? t.passengerId : t.driverId;
    const [callee] = await this.db.select({ phone: users.phone }).from(users).where(eq(users.id, calleeId));
    await this.db.insert(tripEvents).values({ tripId, type: 'call', actorId: side === 'DRIVER' ? t.driverId : t.passengerId, data: { from: side, via } });
    const who = side === 'DRIVER' ? 'your passenger' : 'your driver';
    return this.reply(provider, [{ say: `Connecting you to ${who}.` }, { dial: callee.phone }]);
  }

  private askForCode(provider: VoiceProvider, digitsUrl: string) {
    const prompt = 'Welcome to Apex. We could not match this phone to a trip. Enter the 5 digit call code shown in the Apex app, then press hash.';
    return this.reply(provider, [{ gather: { prompt, url: digitsUrl } }, { say: 'We did not get a code. Goodbye.' }]);
  }

  private reply(provider: VoiceProvider, steps: ({ say: string } | { dial: string } | { gather: { prompt: string; url: string } })[]) {
    const callerId = xml(this.number ?? '');
    const parts = steps.map((s) => {
      if ('say' in s) return `<Say>${xml(s.say)}</Say>`;
      if ('dial' in s) {
        return provider === 'twilio'
          ? `<Dial callerId="${callerId}" timeLimit="${MAX_CALL_S}"><Number>${xml(s.dial)}</Number></Dial>`
          : `<Dial phoneNumbers="${xml(s.dial)}" callerId="${callerId}" maxDuration="${MAX_CALL_S}" record="false"/>`;
      }
      const g = s.gather;
      return provider === 'twilio'
        ? `<Gather input="dtmf" numDigits="5" finishOnKey="#" timeout="15" action="${xml(g.url)}" method="POST"><Say>${xml(g.prompt)}</Say></Gather>`
        : `<GetDigits timeout="15" finishOnKey="#" numDigits="5" callbackUrl="${xml(g.url)}"><Say>${xml(g.prompt)}</Say></GetDigits>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${parts.join('')}</Response>`;
  }
}
