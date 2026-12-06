// Masked calls: webhook checks and the replies sent to the voice provider. Run with: npm test
import assert from 'node:assert/strict';
import { createHmac } from 'crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { VoiceService } from '../src/voice/voice.service';

class FakeRedis {
  store = new Map<string, string>();
  async get(k: string) { return this.store.get(k) ?? null; }
  async set(k: string, v: string, ...args: unknown[]) {
    if (args.includes('NX') && this.store.has(k)) return null;
    this.store.set(k, v); return 'OK';
  }
  async del(k: string) { this.store.delete(k); return 1; }
}
const ENV = { VOICE_PROVIDER: 'africastalking', VOICE_NUMBER: '+233302000000', VOICE_WEBHOOK_TOKEN: 'secret-token-123', PUBLIC_API_URL: 'https://api.example.com' };
const saved = { ...process.env };
beforeEach(() => Object.assign(process.env, ENV));
afterEach(() => { process.env = { ...saved }; });

const trip = { id: 't1', status: 'DRIVER_ASSIGNED', passengerId: 'p1', driverId: 'd1' };

describe('voice', () => {
  it('needs every setting once a provider is chosen', () => {
    delete process.env.VOICE_NUMBER;
    const v = new VoiceService(null as never, null as never);
    assert.deepEqual(v.configProblems(), ['VOICE_NUMBER is required for masked calls']);
    assert.equal(v.enabled, false);
    process.env.VOICE_PROVIDER = 'vonage';
    assert.ok(v.configProblems().includes('VOICE_PROVIDER must be africastalking or twilio'));
    delete process.env.VOICE_PROVIDER;
    assert.deepEqual(v.configProblems(), []);
  });

  it('gives each side of a trip its own lasting 5-digit code', async () => {
    const redis = new FakeRedis();
    const v = new VoiceService(null as never, redis as never);
    const a = await v.forApp({ sub: 'p1' } as never, trip);
    const again = await v.forApp({ sub: 'p1' } as never, trip);
    const d = await v.forApp({ sub: 'd1' } as never, trip);
    assert.equal(a.proxyNumber, '+233302000000');
    assert.match(a.code!, /^\d{5}$/);
    assert.equal(again.code, a.code);
    assert.notEqual(d.code, a.code);
    assert.equal(redis.store.get(`call:code:${d.code}`), 't1:DRIVER');
    await assert.rejects(v.forApp({ sub: 'p1' } as never, { ...trip, status: 'COMPLETED' }));
  });

  it('returns no number when calls are not set up', async () => {
    delete process.env.VOICE_PROVIDER;
    const v = new VoiceService(null as never, new FakeRedis() as never);
    assert.deepEqual(await v.forApp({ sub: 'p1' } as never, trip), { proxyNumber: null, code: null });
  });

  it('accepts only the right token and provider, and checks Twilio signatures', () => {
    const v = new VoiceService(null as never, null as never);
    assert.equal(v.verify('africastalking', 'secret-token-123', '', {}), true);
    assert.equal(v.verify('africastalking', 'wrong-token-1234', '', {}), false);
    assert.equal(v.verify('africastalking', undefined, '', {}), false);
    assert.equal(v.verify('twilio', 'secret-token-123', '', {}), false);

    process.env.VOICE_PROVIDER = 'twilio';
    process.env.TWILIO_AUTH_TOKEN = 'twilio-auth';
    const url = 'https://api.example.com/voice/twilio/inbound?token=secret-token-123';
    const body = { From: '+233241234567', CallSid: 'CA1' };
    const sig = createHmac('sha1', 'twilio-auth').update(url + 'CallSidCA1From+233241234567').digest('base64');
    assert.equal(v.verify('twilio', 'secret-token-123', url, body, sig), true);
    assert.equal(v.verify('twilio', 'secret-token-123', url, { ...body, From: '+233200000000' }, sig), false);
    assert.equal(v.verify('twilio', 'secret-token-123', url, body), false);
  });

  it('asks an unknown caller for a code, and turns away a wrong one', async () => {
    const v = new VoiceService({ select: () => ({ from: () => ({ where: async () => [] }) }) } as never, new FakeRedis() as never);
    const at = await v.inbound('africastalking', { callerNumber: '+233249999999', isActive: '1' }, 'https://x/digits?token=a&b');
    assert.match(at, /<GetDigits timeout="15" finishOnKey="#" numDigits="5" callbackUrl="https:\/\/x\/digits\?token=a&amp;b">/);
    process.env.VOICE_PROVIDER = 'twilio';
    const tw = await v.inbound('twilio', { From: '+233249999999' }, 'https://x/d');
    assert.match(tw, /<Gather input="dtmf" numDigits="5"/);
    const bad = await v.digits('twilio', { Digits: '12345' });
    assert.match(bad, /not valid/);
    assert.equal(await v.inbound('africastalking', { isActive: '0' }, ''), '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  });
});
