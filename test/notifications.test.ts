// Unit tests for SMS, push and trip notification wording. The network is stubbed: nothing leaves the machine.
// Run with: npm test
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PushService } from '../src/notifications/push.service';
import { SmsService } from '../src/notifications/sms.service';
import { tripPushes, TripForPush } from '../src/notifications/trip-messages';

type Call = { url: string; init: RequestInit };
let calls: Call[] = [];
let responder: (c: Call) => Response;
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const c = { url: String(url), init };
    calls.push(c);
    return responder(c);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...savedEnv };
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('SmsService', () => {
  const setup = (provider: string, extra: Record<string, string>) => {
    process.env.NODE_ENV = 'production';
    process.env.SMS_PROVIDER = provider;
    process.env.SMS_SENDER_ID = 'ApexRide';
    Object.assign(process.env, extra);
    return new SmsService();
  };

  it('sends through Arkesel with the api-key header', async () => {
    const sms = setup('arkesel', { ARKESEL_API_KEY: 'k1' });
    responder = () => json({ status: 'success' });
    await sms.send('+233241234567', 'hello');
    assert.equal(calls[0].url, 'https://sms.arkesel.com/api/v2/sms/send');
    assert.equal((calls[0].init.headers as any)['api-key'], 'k1');
    assert.deepEqual(JSON.parse(calls[0].init.body as string), { sender: 'ApexRide', message: 'hello', recipients: ['233241234567'] });
  });

  it('sends through Hubtel with basic auth', async () => {
    const sms = setup('hubtel', { HUBTEL_CLIENT_ID: 'id', HUBTEL_CLIENT_SECRET: 'secret' });
    responder = () => json({ status: 0, messageId: 'x' }, 201);
    await sms.send('+233241234567', 'hello');
    assert.equal((calls[0].init.headers as any).authorization, `Basic ${Buffer.from('id:secret').toString('base64')}`);
    assert.deepEqual(JSON.parse(calls[0].init.body as string), { From: 'ApexRide', To: '233241234567', Content: 'hello' });
  });

  it('sends through mNotify with the key in the query', async () => {
    const sms = setup('mnotify', { MNOTIFY_API_KEY: 'a b' });
    responder = () => json({ status: 'success' });
    await sms.send('+233241234567', 'hello');
    assert.equal(calls[0].url, 'https://api.mnotify.com/api/sms/quick?key=a%20b');
    assert.deepEqual(JSON.parse(calls[0].init.body as string).recipient, ['233241234567']);
  });

  it('turns a provider failure into a 503 without leaking details', async () => {
    const sms = setup('arkesel', { ARKESEL_API_KEY: 'k1' });
    responder = () => json({ status: 'error', message: 'Insufficient balance' }, 422);
    await assert.rejects(sms.send('+233241234567', 'hello'), (e: any) => e.getStatus() === 503 && !/balance/.test(e.message));
  });

  it('reports missing configuration', () => {
    assert.match(setup('arkesel', {}).configProblems().join(), /ARKESEL_API_KEY/);
    delete process.env.SMS_PROVIDER;
    assert.match(new SmsService().configProblems().join(), /SMS_PROVIDER must be/);
    process.env.SMS_PROVIDER = 'log';
    assert.match(new SmsService().configProblems().join(), /only works in development/);
    process.env.NODE_ENV = 'development';
    delete process.env.SMS_PROVIDER;
    assert.deepEqual(new SmsService().configProblems(), []);
    process.env.SMS_SENDER_ID = 'MuchTooLongName';
    process.env.SMS_PROVIDER = 'arkesel';
    process.env.ARKESEL_API_KEY = 'k';
    assert.match(new SmsService().configProblems().join(), /at most 11/);
  });
});

describe('PushService', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  function service(tokens: string[]) {
    process.env.FCM_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'apex-test', client_email: 'push@apex-test.iam', private_key: pem });
    const deleted: unknown[] = [];
    const db = {
      select: () => ({ from: () => ({ where: async () => tokens.map((token) => ({ token })) }) }),
      delete: () => ({ where: async (w: unknown) => deleted.push(w) }),
    };
    return { push: new PushService(db as any), deleted };
  }

  it('is off without a service account', () => {
    delete process.env.FCM_SERVICE_ACCOUNT;
    assert.equal(new PushService({} as any).enabled, false);
  });

  it('signs a valid JWT, caches the token and sends an FCM v1 message', async () => {
    const { push, deleted } = service(['tok-a', 'tok-b']);
    responder = (c) => c.url.includes('oauth2') ? json({ access_token: 'at', expires_in: 3600 }) : json({ name: 'x' });
    await (push as any).sendToUser('u1', 'DRIVER', { title: 'T', body: 'B', data: { type: 'offer', tripId: 't1' }, channel: 'offers', ttlSeconds: 15 });
    await (push as any).sendToUser('u1', 'DRIVER', { title: 'T2', body: 'B2' });

    const tokenCalls = calls.filter((c) => c.url === 'https://oauth2.googleapis.com/token');
    assert.equal(tokenCalls.length, 1, 'the access token is reused');
    const assertion = new URLSearchParams(tokenCalls[0].init.body as string).get('assertion')!;
    const [h, p, sig] = assertion.split('.');
    assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url')));
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
    assert.equal(claims.iss, 'push@apex-test.iam');

    const sends = calls.filter((c) => c.url.includes('fcm.googleapis.com'));
    assert.equal(sends.length, 4);
    assert.equal(sends[0].url, 'https://fcm.googleapis.com/v1/projects/apex-test/messages:send');
    assert.equal((sends[0].init.headers as any).authorization, 'Bearer at');
    const msg = JSON.parse(sends[0].init.body as string).message;
    assert.equal(msg.token, 'tok-a');
    assert.deepEqual(msg.data, { type: 'offer', tripId: 't1' });
    assert.equal(msg.android.ttl, '15s');
    assert.equal(msg.android.notification.channel_id, 'offers');
    assert.equal(deleted.length, 0);
  });

  it('forgets tokens FCM says are no longer registered', async () => {
    const { push, deleted } = service(['dead', 'alive']);
    responder = (c) => {
      if (c.url.includes('oauth2')) return json({ access_token: 'at', expires_in: 3600 });
      const token = JSON.parse(c.init.body as string).message.token;
      return token === 'dead' ? json({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, 404) : json({});
    };
    await (push as any).sendToUser('u1', 'PASSENGER', { title: 'T', body: 'B' });
    assert.equal(deleted.length, 1);
  });

  it('never throws from notify', async () => {
    const { push } = service(['t']);
    responder = () => { throw new Error('network down'); };
    push.notify('u1', 'PASSENGER', { title: 'T', body: 'B' });
    await new Promise((r) => setTimeout(r, 20));
  });
});

describe('trip notifications', () => {
  const trip = (over: Partial<TripForPush>): TripForPush => ({
    id: 't1', code: 'APX-1', status: 'SEARCHING', serviceType: 'RIDE', fare: 3650, scheduledFor: null, cancelledBy: null,
    pickup: { address: 'Oxford Street, Osu' }, dropoff: { address: 'Accra Mall, Spintex Road' },
    driver: { name: 'Yaw', vehicle: { make: 'Toyota', model: 'Corolla', color: 'Silver', plate: 'GR 1234-21' } },
    ...over,
  });

  it('tells the passenger their driver is coming, has arrived and the fare at the end', () => {
    assert.equal(tripPushes('SEARCHING', trip({ status: 'DRIVER_ASSIGNED' }), 'd1').passenger?.title, 'Yaw is on the way');
    assert.equal(tripPushes('SEARCHING', trip({ status: 'DRIVER_ASSIGNED' }), 'd1').passenger?.body, 'Silver Toyota Corolla · GR 1234-21');
    assert.match(tripPushes('DRIVER_ASSIGNED', trip({ status: 'DRIVER_ARRIVED' }), 'd1').passenger!.body, /Oxford Street.*GR 1234-21/);
    assert.equal(tripPushes('IN_PROGRESS', trip({ status: 'COMPLETED' }), 'd1').passenger?.title, "You've arrived · GH₵36.50");
  });

  it('does not notify a passenger who is in the car, but does tell a parcel sender', () => {
    assert.deepEqual(tripPushes('DRIVER_ARRIVED', trip({ status: 'IN_PROGRESS' }), 'd1'), {});
    assert.equal(tripPushes('DRIVER_ARRIVED', trip({ status: 'IN_PROGRESS', serviceType: 'DELIVERY' }), 'd1').passenger?.title, 'Your parcel is on its way');
  });

  it('explains re-matching, scheduled starts and no drivers', () => {
    assert.equal(tripPushes('DRIVER_ASSIGNED', trip({ status: 'SEARCHING', driver: null }), null).passenger?.title, 'Finding you another driver');
    assert.equal(tripPushes(null, trip({ status: 'SEARCHING', scheduledFor: new Date() }), null).passenger?.title, 'Finding your driver');
    assert.deepEqual(tripPushes(null, trip({ status: 'SEARCHING' }), null), {});
    assert.equal(tripPushes('SEARCHING', trip({ status: 'NO_DRIVERS' }), null).passenger?.title, 'No drivers available');
  });

  it('tells the other side about a cancellation, never the person who cancelled', () => {
    const byPassenger = tripPushes('DRIVER_ASSIGNED', trip({ status: 'CANCELLED', cancelledBy: 'PASSENGER' }), 'd1');
    assert.equal(byPassenger.passenger, undefined);
    assert.match(byPassenger.driver!.body, /passenger cancelled trip APX-1/);
    const byAdmin = tripPushes('IN_PROGRESS', trip({ status: 'CANCELLED', cancelledBy: 'ADMIN' }), 'd1');
    assert.ok(byAdmin.passenger && byAdmin.driver);
    assert.deepEqual(tripPushes('SEARCHING', trip({ status: 'CANCELLED', cancelledBy: 'PASSENGER' }), null), {});
  });
});
