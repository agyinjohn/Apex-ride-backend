// End-to-end check of the main flows against a running API.
// Usage: npm run dev (in one terminal), then: npm run e2e
import 'dotenv/config';
import { createHmac } from 'crypto';
import { Pool } from 'pg';
import { io, Socket } from 'socket.io-client';

const API = process.env.API_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
let failures = 0;

function check(cond: unknown, label: string) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failures++;
}

async function call<T = any>(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function login(phone: string, app: 'passenger' | 'driver' | 'admin') {
  const r = await call('POST', '/auth/otp/request', undefined, { phone });
  const v = await call('POST', '/auth/otp/verify', undefined, { phone, code: r.data.devCode, app });
  if (v.status >= 300) throw new Error(`Login failed for ${phone}: ${JSON.stringify(v.data)}`);
  return v.data.token as string;
}

function connect(token: string) {
  return new Promise<Socket>((resolve, reject) => {
    const s = io(API, { auth: { token }, transports: ['websocket'] });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

function waitFor<T = any>(s: Socket, event: string, pred: (p: T) => boolean = () => true, ms = 20000) {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), ms);
    const h = (p: T) => {
      if (pred(p)) {
        clearTimeout(t);
        s.off(event, h);
        resolve(p);
      }
    };
    s.on(event, h);
  });
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const PDF = Buffer.from('%PDF-1.4\n%test\n');

async function upload(token: string, type: string, file: Buffer, mime: string, expiresAt?: string) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(file)], { type: mime }), mime === 'application/pdf' ? 'doc.pdf' : 'doc.png');
  if (expiresAt) form.append('expiresAt', expiresAt);
  const res = await fetch(`${API}/drivers/me/documents/${type}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  return { status: res.status, data: await res.json() as any };
}

const ACCRA_MALL = { address: 'Accra Mall, Spintex Road', lat: 5.6214, lng: -0.1737 };
const MAKOLA = { address: 'Makola Market, Accra Central', lat: 5.5495, lng: -0.2087 };
const OSU = { address: 'Oxford Street, Osu', lat: 5.5560, lng: -0.1822 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolves true if the event arrives within `ms`, false otherwise. */
function arrives(s: Socket, event: string, pred: (p: any) => boolean, ms: number) {
  return waitFor(s, event, pred, ms).then(() => true, () => false);
}

async function main() {
  const health = await call('GET', '/health');
  check(health.status === 200 && health.data.db === 'up' && health.data.redis === 'up', 'health check reports database and Redis');

  // --- Auth hardening ---
  const bad = await call('POST', '/auth/otp/request', undefined, { phone: '12345' });
  check(bad.status === 400, 'rejects invalid phone numbers');
  const noTok = await call('GET', '/me');
  check(noTok.status === 401, 'rejects requests without a token');

  const passengerPhone = `+23324${Math.floor(1e6 + Math.random() * 8e6)}`;
  const pToken = await login(passengerPhone, 'passenger');
  await call('PATCH', '/me', pToken, { name: 'Test Passenger' });
  const dToken = await login('+233200000003', 'driver'); // seeded ECONOMY driver near Osu
  const adminToken = await login('+233200000000', 'admin');

  const wrongRole = await call('POST', '/quotes', dToken, { pickup: MAKOLA, dropoff: ACCRA_MALL });
  check(wrongRole.status === 403, 'drivers cannot request quotes');
  const otherApp = await call('POST', '/auth/otp/request', undefined, { phone: passengerPhone });
  const asDriver = await call('POST', '/auth/otp/verify', undefined, { phone: passengerPhone, code: otherApp.data.devCode, app: 'driver' });
  check(asDriver.status === 403, 'a passenger number cannot sign in to the driver app');

  // --- Driver goes online ---
  const dSock = await connect(dToken);
  const pSock = await connect(pToken);
  const online = await call('POST', '/drivers/me/online', dToken, { lat: OSU.lat, lng: OSU.lng });
  check(online.status === 201 && online.data.category === 'ECONOMY', 'driver goes online');
  const ack = await dSock.emitWithAck('driver:location', { lat: OSU.lat + 0.0001, lng: OSU.lng, heading: 90 });
  check(ack.ok, 'driver location accepted over socket');
  const spoof = await dSock.emitWithAck('driver:location', { lat: 6.69, lng: -1.62 }); // Kumasi, 1 second later
  check(!spoof.ok, 'implausible GPS jump is rejected');
  // Like the driver app, send a heartbeat every 4 seconds so the driver never looks stale.
  const dPos = { lat: OSU.lat + 0.0001, lng: OSU.lng };
  const heartbeat = setInterval(() => dSock.emit('driver:location', { ...dPos, heading: 0 }), 4000);

  // --- Quotes ---
  const quotes = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: ACCRA_MALL });
  check(quotes.status === 201 && quotes.data.options.length === 4, 'one quote per category');
  const eco = quotes.data.options.find((o: any) => o.category === 'ECONOMY');
  check(eco.discount > 0 && eco.total === eco.fareBeforePromo - eco.discount, 'live offer applied and shown as before/after');
  check(eco.pickupEtaS !== null, 'pickup ETA from nearest driver');
  console.log(`      ECONOMY ${eco.fareBeforePromo / 100} -> GH₵${eco.total / 100}, ${quotes.data.distanceM} m, surge x${quotes.data.surgeMultiplier}`);

  // --- Request, offer, accept ---
  const offerP = waitFor(dSock, 'trip:offer');
  const trip = await call('POST', '/trips', pToken, { quoteId: eco.quoteId, paymentMethod: 'CASH' });
  check(trip.status === 201 && trip.data.status === 'SEARCHING', 'trip requested and searching');
  const reuse = await call('POST', '/trips', pToken, { quoteId: eco.quoteId, paymentMethod: 'CASH' });
  check(reuse.status === 400, 'a quote cannot be used twice');

  const offer = await offerP;
  check(offer.tripId === trip.data.id && offer.fare === eco.total, 'nearest driver receives the offer with the fare');
  const pending = await call('GET', '/drivers/me/offer', dToken);
  check(pending.data.offer?.tripId === offer.tripId && pending.data.offer.expiresInS > 0,
    'a driver opening the app from the notification can fetch the pending offer');
  const assignedP = waitFor(pSock, 'trip:updated', (t: any) => t.status === 'DRIVER_ASSIGNED');
  const accept = await call('POST', `/trips/${offer.tripId}/accept`, dToken);
  check(accept.status === 201, 'driver accepts');
  const assigned = await assignedP;
  check(assigned.driver?.vehicle?.plate === 'GE 7734-21', 'passenger sees driver and plate');
  check(!('phone' in (assigned.driver ?? {})), 'passenger never receives the driver phone number');
  const again = await call('POST', `/trips/${offer.tripId}/accept`, dToken);
  check(again.status === 409, 'offer cannot be accepted twice');

  // --- Masked calls (needs VOICE_* settings on the server) ---
  {
    const pc = await call('POST', `/trips/${trip.data.id}/call`, pToken);
    const dc = await call('POST', `/trips/${trip.data.id}/call`, dToken);
    if (!pc.data.proxyNumber) {
      check(pc.status === 201 && pc.data.code === null, 'without a voice provider the call endpoint says calls are off');
    } else {
      check(/^\d{5}$/.test(pc.data.code) && pc.data.code !== dc.data.code, 'each side gets the Apex number and its own call code');
      const token = process.env.VOICE_WEBHOOK_TOKEN!;
      const provider = process.env.VOICE_PROVIDER!;
      const hook = async (path: string, form: Record<string, string>, tok = token) => {
        const r = await fetch(`${API}/voice/${provider}/${path}?token=${tok}`, {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form),
        });
        return { status: r.status, text: await r.text() };
      };
      const fromKey = provider === 'twilio' ? 'From' : 'callerNumber';
      const digitKey = provider === 'twilio' ? 'Digits' : 'dtmfDigits';
      const forged = await hook('inbound', { [fromKey]: passengerPhone, isActive: '1' }, 'not-the-token');
      check(forged.status === 403, 'voice webhooks reject a wrong token');
      const byNumber = await hook('inbound', { [fromKey]: passengerPhone, isActive: '1' });
      check(byNumber.text.includes('+233200000003') && byNumber.text.includes('your driver'),
        'a passenger calling the Apex number is put through to their driver');
      const driverCalls = await hook('inbound', { [fromKey]: '+233200000003', isActive: '1' });
      check(driverCalls.text.includes(passengerPhone) && !driverCalls.text.includes('+233200000003"'), 'the driver is put through to the passenger');
      const stranger = await hook('inbound', { [fromKey]: '+233209999990', isActive: '1' });
      const byCode = await hook('digits', { [digitKey]: dc.data.code });
      const wrongCode = await hook('digits', { [digitKey]: '00000' });
      check(/GetDigits|Gather/.test(stranger.text) && byCode.text.includes(passengerPhone) && /not valid/.test(wrongCode.text),
        'an unknown phone is asked for the call code, which connects the right side');
    }
  }

  // --- In-trip chat ---
  {
    const gotP = waitFor(pSock, 'trip:message');
    const sent = await call('POST', `/trips/${trip.data.id}/messages`, dToken, { body: '  I am at the   gate ' });
    const got = await gotP;
    check(sent.status === 201 && got.body === 'I am at the gate' && got.from === 'DRIVER' && got.mine === false,
      'driver message reaches the passenger live');
    const gotD = waitFor(dSock, 'trip:messages_read');
    const reply = await call('POST', `/trips/${trip.data.id}/messages`, pToken, { body: 'Coming down now' });
    const read = await call('POST', `/trips/${trip.data.id}/messages/read`, pToken);
    const receipt = await gotD;
    const list = await call('GET', `/trips/${trip.data.id}/messages`, pToken);
    check(reply.status === 201 && read.data.read === 1 && receipt.ids.includes(sent.data.id)
      && list.data.length === 2 && list.data[1].mine === true && !!list.data[0].readAt,
      'chat history, and the driver sees when the passenger has read it');
    const empty = await call('POST', `/trips/${trip.data.id}/messages`, pToken, { body: '' });
    const tooLong = await call('POST', `/trips/${trip.data.id}/messages`, pToken, { body: 'x'.repeat(501) });
    const audit = await call('GET', `/admin/trips/${trip.data.id}`, adminToken);
    check(empty.status === 400 && tooLong.status === 400 && audit.data.messages.length === 2, 'chat input is checked and support can review it');
  }

  // --- Privacy: another passenger cannot read the trip ---
  const stranger = await login(`+23355${Math.floor(1e6 + Math.random() * 8e6)}`, 'passenger');
  const peek = await call('GET', `/trips/${trip.data.id}`, stranger);
  check(peek.status === 404, 'other users cannot see the trip');
  const peekChat = await call('POST', `/trips/${trip.data.id}/messages`, stranger, { body: 'hello' });
  check(peekChat.status === 404, 'other users cannot post in the trip chat');

  // --- Live location relay, arrival, PIN, completion ---
  const locP = waitFor(pSock, 'trip:driver_location');
  dPos.lat = OSU.lat + 0.0005;
  await dSock.emitWithAck('driver:location', { ...dPos, heading: 180 });
  check((await locP).tripId === trip.data.id, 'passenger receives live driver location');

  const early = await call('POST', `/trips/${trip.data.id}/arrive`, dToken);
  check(early.status === 201, 'driver marks arrival near pickup');
  const wrongPin = await call('POST', `/trips/${trip.data.id}/start`, dToken, { pin: '0000' === assigned.pickupPin ? '1111' : '0000' });
  check(wrongPin.status === 400, 'wrong pickup PIN is rejected');

  const share = await call('POST', `/trips/${trip.data.id}/share`, pToken);
  const pub = await call('GET', `/share/${share.data.token}`);
  check(pub.status === 200 && !JSON.stringify(pub.data).includes('pickupPin'), 'public share link works and hides the PIN');

  const started = await call('POST', `/trips/${trip.data.id}/start`, dToken, { pin: assigned.pickupPin });
  check(started.data.status === 'IN_PROGRESS', 'trip starts with the right PIN');

  const edit = await call('POST', `/trips/${trip.data.id}/route`, pToken, { stops: [MAKOLA] });
  check(edit.status === 201 && edit.data.fare > eco.total, `adding a stop re-prices the trip (GH₵${edit.data.fare / 100})`);

  const farStop = await call('POST', `/trips/${trip.data.id}/stops/1/arrive`, dToken);
  const noStop = await call('POST', `/trips/${trip.data.id}/stops/9/arrive`, dToken);
  check(farStop.status === 400 && noStop.status === 404, 'a stop can only be marked reached when the driver is there');

  const carChange = await call('PUT', '/drivers/me/vehicle', dToken, { make: 'Kia', model: 'Rio', color: 'Red', plate: 'GE 7734-21', category: 'ECONOMY' });
  check(carChange.status === 400, 'driver cannot change vehicle during a trip');

  const done = await call('POST', `/trips/${trip.data.id}/complete`, dToken);
  check(done.data.status === 'COMPLETED' && done.data.commission === Math.round(done.data.fare * 0.2), 'trip completes with 20% commission');
  const afterChat = await call('POST', `/trips/${trip.data.id}/messages`, pToken, { body: 'thanks' });
  check(afterChat.status === 400, 'chat closes when the trip ends');
  const audit = await call('GET', `/admin/trips/${trip.data.id}`, adminToken);
  const endEvent = audit.data.events.find((e: any) => e.type === 'status:COMPLETED');
  check(endEvent?.data?.endedAwayFromDropoff === true && endEvent.data.toDropoffM > 1000, 'trip ended far from drop-off is flagged');

  const r1 = await call('POST', `/trips/${trip.data.id}/rate`, pToken, { stars: 5, comment: 'Smooth ride' });
  const r2 = await call('POST', `/trips/${trip.data.id}/rate`, pToken, { stars: 1 });
  check(r1.status === 201 && r2.status === 400, 'passenger can rate once');

  const hist = await call('GET', '/trips?serviceType=RIDE', pToken);
  check(hist.data.items[0]?.id === trip.data.id && hist.data.items[0].fare === done.data.fare, 'trip appears in activity history');

  // --- Driver pays the Apex fees owed from cash trips ---
  const owed = -(await call('GET', '/wallet', dToken)).data.balance;
  const tooMuch = await call('POST', '/wallet/topup', dToken, { amount: Math.max(owed, 0) + 100 });
  check(tooMuch.status === 400, 'a driver cannot pay more than the fees they owe');
  if (owed >= 100) {
    const pay = await call('POST', '/wallet/topup', dToken, { amount: owed });
    const before = await call('GET', `/payments/${pay.data.reference}`, dToken);
    const paid = await call('POST', `/payments/dev/confirm/${pay.data.reference}`, dToken);
    const after = await call('GET', `/payments/${pay.data.reference}`, dToken);
    const notTheirs = await call('GET', `/payments/${pay.data.reference}`, pToken);
    check(before.data.status === 'PENDING' && after.data.status === 'SUCCESS' && paid.data.balance === 0 && paid.data.maxDebt > 0,
      'driver fee payment clears what the driver owes');
    check(paid.data.entries[0]?.description === 'Apex fee payment' && notTheirs.status === 404, 'fee payment is on the driver statement only');
  }

  // --- Push notification devices ---
  const fakeToken = `e2e-device-${Date.now()}-abcdefghijklmnopqrstuvwxyz`;
  const reg = await call('POST', '/me/devices', pToken, { token: fakeToken, platform: 'android' });
  const regAgain = await call('POST', '/me/devices', pToken, { token: fakeToken, platform: 'android' });
  const badPlatform = await call('POST', '/me/devices', pToken, { token: fakeToken, platform: 'fridge' });
  const adminDevice = await call('POST', '/me/devices', adminToken, { token: `${fakeToken}-admin`, platform: 'ios' });
  const unreg = await call('DELETE', '/me/devices', pToken, { token: fakeToken });
  check(reg.status === 204 && regAgain.status === 204 && badPlatform.status === 400 && adminDevice.status === 400 && unreg.status === 204,
    'apps can register and remove push tokens');

  // --- Wallet top-up and wallet-paid trip ---
  const tooSmall = await call('POST', '/wallet/topup', pToken, { amount: 200 });
  check(tooSmall.status === 400, 'passenger top-ups start at GH₵5');
  const topup = await call('POST', '/wallet/topup', pToken, { amount: 20000 });
  const walletEvent = waitFor(pSock, 'wallet:updated', (e: any) => e.reference === topup.data.reference, 5000);
  const confirm = await call('POST', `/payments/dev/confirm/${topup.data.reference}`, pToken);
  check(confirm.data.balance === 20000, 'wallet top-up credited');
  check((await walletEvent.catch(() => null))?.balance === 20000, 'the app is told the wallet changed');
  const confirm2 = await call('POST', `/payments/dev/confirm/${topup.data.reference}`, pToken);
  check(confirm2.data.balance === 20000, 'payment confirmation is idempotent');
  const forged = await call('POST', '/payments/webhook/paystack', undefined, { event: 'charge.success', data: { reference: topup.data.reference, amount: 999999 } });
  check(forged.status === 401, 'unsigned payment webhook is rejected');
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (secret) {
    const t2 = await call('POST', '/wallet/topup', pToken, { amount: 5000 });
    const body = JSON.stringify({ event: 'charge.success', data: { reference: t2.data.reference, amount: 1 } });
    const res = await fetch(`${API}/payments/webhook/paystack`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', secret).update(body).digest('hex') },
    });
    const w = await call('GET', '/wallet', pToken);
    check(res.status === 200 && w.data.balance === 20000, 'signed webhook with the wrong amount is acknowledged but not credited');
  }

  const q2 = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: MAKOLA });
  const eco2 = q2.data.options.find((o: any) => o.category === 'ECONOMY');
  const offer2P = waitFor(dSock, 'trip:offer');
  const trip2 = await call('POST', '/trips', pToken, { quoteId: eco2.quoteId, paymentMethod: 'WALLET' });
  await offer2P;
  await call('POST', `/trips/${trip2.data.id}/accept`, dToken);
  await call('POST', `/trips/${trip2.data.id}/arrive`, dToken);
  const view2 = await call('GET', `/trips/${trip2.data.id}`, pToken);
  await call('POST', `/trips/${trip2.data.id}/start`, dToken, { pin: view2.data.pickupPin });
  const done2 = await call('POST', `/trips/${trip2.data.id}/complete`, dToken);
  const wallet = await call('GET', '/wallet', pToken);
  check(done2.data.paymentMethod === 'WALLET' && wallet.data.balance === 20000 - done2.data.fare, 'wallet trip debits the passenger');

  // --- Cancellation fees and no-shows ---
  {
    const cp = await login(`+23320${Math.floor(1_000_000 + Math.random() * 8_999_999)}`, 'passenger');
    const book = async () => {
      const q = await call('POST', '/quotes', cp, { pickup: OSU, dropoff: ACCRA_MALL });
      const offerP = waitFor(dSock, 'trip:offer');
      const t = await call('POST', '/trips', cp, { quoteId: q.data.options.find((o: any) => o.category === 'ECONOMY').quoteId, paymentMethod: 'CASH' });
      await offerP;
      await call('POST', `/trips/${t.data.id}/accept`, dToken);
      return t.data.id as string;
    };
    const dBefore = (await call('GET', '/wallet', dToken)).data.balance;
    const t1 = await book();
    const v1 = await call('GET', `/trips/${t1}`, cp);
    const free = await call('POST', `/trips/${t1}/cancel`, cp, { reason: 'changed my mind' });
    check(v1.data.cancelFeeNow === 0 && free.data.cancellationFee === 0 && (await call('GET', '/wallet', cp)).data.owes === 0,
      'cancelling right after a driver accepts is free');
    const t2 = await book();
    await call('POST', `/trips/${t2}/arrive`, dToken);
    const v2 = await call('GET', `/trips/${t2}`, cp);
    const late = await call('POST', `/trips/${t2}/cancel`, cp, { reason: 'too late' });
    const owes = (await call('GET', '/wallet', cp)).data.owes;
    const dAfter = (await call('GET', '/wallet', dToken)).data.balance;
    check(v2.data.cancelFeeNow === 500 && late.data.cancellationFee === 500 && owes === 500 && dAfter - dBefore === 400,
      'cancelling once the driver has arrived costs the fee; the driver gets it less commission');
    const pay = await call('POST', '/payments/outstanding', cp, {});
    await call('POST', `/payments/dev/confirm/${pay.data.reference}`, cp);
    const t3 = await book();
    await call('POST', `/trips/${t3}/arrive`, dToken);
    const tooEarly = await call('POST', `/trips/${t3}/no-show`, dToken);
    const byPassenger = await call('POST', `/trips/${t3}/no-show`, cp);
    check(tooEarly.status === 400 && /wait/i.test(tooEarly.data.message) && byPassenger.status === 403,
      'a no-show can only be reported by the driver, after the wait');
    const wait = Number(process.env.NO_SHOW_WAIT_S ?? 300);
    if (wait <= 10) {
      await new Promise((r) => setTimeout(r, wait * 1000 + 300));
      const ns = await call('POST', `/trips/${t3}/no-show`, dToken);
      const pv = await call('GET', `/trips/${t3}`, cp);
      const profile = await call('GET', '/drivers/me', dToken);
      check(ns.data.status === 'CANCELLED' && pv.data.cancelReason === 'no_show' && pv.data.cancellationFee === 500
        && (await call('GET', '/wallet', cp)).data.owes === 500 && profile.data.status === 'ONLINE',
        'a no-show charges the passenger and frees the driver');
    } else {
      await call('POST', `/trips/${t3}/cancel`, dToken, { reason: 'test' });
      console.log('      (no-show completion skipped: set NO_SHOW_WAIT_S<=10 on the server and here to test it)');
    }
  }

  // --- Scheduled rides: list, move, cancel ---
  {
    const sp = await login(`+23320${Math.floor(1_000_000 + Math.random() * 8_999_999)}`, 'passenger');
    const sq = await call('POST', '/quotes', sp, { pickup: OSU, dropoff: ACCRA_MALL });
    const inAnHour = new Date(Date.now() + 3600_000).toISOString();
    const sched = await call('POST', '/trips', sp, { quoteId: sq.data.options[0].quoteId, paymentMethod: 'CASH', scheduledFor: inAnHour });
    const list = await call('GET', '/trips/scheduled', sp);
    check(sched.data.status === 'SCHEDULED' && list.data.length === 1 && list.data[0].id === sched.data.id,
      'a scheduled ride is listed as upcoming');
    const later = new Date(Date.now() + 2 * 3600_000).toISOString();
    const moved = await call('POST', `/trips/${sched.data.id}/reschedule`, sp, { scheduledFor: later });
    const tooSoon = await call('POST', `/trips/${sched.data.id}/reschedule`, sp, { scheduledFor: new Date(Date.now() + 5 * 60_000).toISOString() });
    const notMine = await call('POST', `/trips/${sched.data.id}/reschedule`, pToken, { scheduledFor: later });
    check(moved.status === 201 && moved.data.scheduledFor === later && moved.data.fare === sched.data.fare && tooSoon.status === 400 && notMine.status === 404,
      'a scheduled ride can be moved, keeping its price');
    await call('POST', `/trips/${sched.data.id}/cancel`, sp, { reason: 'plans changed' });
    const after = await call('GET', '/trips/scheduled', sp);
    const movedAgain = await call('POST', `/trips/${sched.data.id}/reschedule`, sp, { scheduledFor: later });
    check(after.data.length === 0 && movedAgain.status === 400, 'a cancelled scheduled ride leaves the list and cannot be moved');
  }

  // --- Delivery: recipient details, and a drop-off code texted to the recipient ---
  {
    const mDriver = await login('+233200000006', 'driver'); // seeded motorbike courier
    const mSock = await connect(mDriver);
    await call('POST', '/drivers/me/online', mDriver, { lat: OSU.lat, lng: OSU.lng });
    await mSock.emitWithAck('driver:location', { lat: OSU.lat + 0.0002, lng: OSU.lng, heading: 0 });
    const beat = setInterval(() => mSock.emit('driver:location', { lat: OSU.lat + 0.0002, lng: OSU.lng, heading: 0 }), 4000);
    const sender = await login(`+23320${Math.floor(1_000_000 + Math.random() * 8_999_999)}`, 'passenger');
    const dq = await call('POST', '/quotes', sender, { pickup: OSU, dropoff: MAKOLA });
    const moto = dq.data.options.find((o: any) => o.category === 'MOTO_DELIVERY');
    const noRecipient = await call('POST', '/trips', sender, { quoteId: moto.quoteId, paymentMethod: 'CASH' });
    const ecoQ = dq.data.options.find((o: any) => o.category === 'ECONOMY');
    const rideWithRecipient = await call('POST', '/trips', sender, {
      quoteId: ecoQ.quoteId, paymentMethod: 'CASH', delivery: { recipientName: 'Esi', recipientPhone: '0244000111' } });
    check(noRecipient.status === 400 && rideWithRecipient.status === 400, 'a delivery needs a recipient, and a ride takes none');
    const dq2 = await call('POST', '/quotes', sender, { pickup: OSU, dropoff: MAKOLA });
    const moto2 = dq2.data.options.find((o: any) => o.category === 'MOTO_DELIVERY');
    const offerD = waitFor(mSock, 'trip:offer');
    const del = await call('POST', '/trips', sender, {
      quoteId: moto2.quoteId, paymentMethod: 'CASH',
      delivery: { recipientName: 'Esi Mensah', recipientPhone: '024 400 0111', note: 'Small box of documents. Call at the gate.' } });
    check(del.status === 201 && del.data.delivery?.recipientPhone === '+233244000111' && /^\d{4}$/.test(del.data.delivery.dropoffPin),
      'the sender sees the recipient and the drop-off code');
    await offerD;
    await call('POST', `/trips/${del.data.id}/accept`, mDriver);
    await call('POST', `/trips/${del.data.id}/arrive`, mDriver);
    const dv = await call('GET', `/trips/${del.data.id}`, mDriver);
    check(dv.data.delivery?.recipientName === 'Esi Mensah' && dv.data.delivery.note?.includes('gate') && !('dropoffPin' in dv.data.delivery),
      'the courier sees who to deliver to, but not the code');
    await call('POST', `/trips/${del.data.id}/start`, mDriver, { pin: del.data.pickupPin });
    const noCode = await call('POST', `/trips/${del.data.id}/complete`, mDriver);
    const badCode = await call('POST', `/trips/${del.data.id}/complete`, mDriver, { pin: del.data.delivery.dropoffPin === '0000' ? '1111' : '0000' });
    const delivered = await call('POST', `/trips/${del.data.id}/complete`, mDriver, { pin: del.data.delivery.dropoffPin });
    check(noCode.status === 400 && badCode.status === 400 && delivered.data.status === 'COMPLETED',
      'a delivery completes only with the recipient\'s code');
    const after = await call('GET', `/trips/${del.data.id}`, mDriver);
    check(after.data.delivery.recipientPhone === null, 'the courier loses the recipient\'s number after delivery');
    clearInterval(beat);
    await call('POST', '/drivers/me/offline', mDriver);
    mSock.close();
  }

  // --- MoMo trip: charged to the passenger's balance at drop-off, then paid by MoMo ---
  const mPhone = `+23324${Math.floor(1_000_000 + Math.random() * 8_999_999)}`;
  const mToken = await login(mPhone, 'passenger');
  const driverBefore = (await call('GET', '/wallet', dToken)).data.balance;
  const qm = await call('POST', '/quotes', mToken, { pickup: OSU, dropoff: MAKOLA });
  const offerMP = waitFor(dSock, 'trip:offer');
  const tm = await call('POST', '/trips', mToken, { quoteId: qm.data.options[0].quoteId, paymentMethod: 'MOMO' });
  await offerMP;
  await call('POST', `/trips/${tm.data.id}/accept`, dToken);
  await call('POST', `/trips/${tm.data.id}/arrive`, dToken);
  const vm = await call('GET', `/trips/${tm.data.id}`, mToken);
  await call('POST', `/trips/${tm.data.id}/start`, dToken, { pin: vm.data.pickupPin });
  const doneM = await call('POST', `/trips/${tm.data.id}/complete`, dToken);
  const afterM = await call('GET', `/trips/${tm.data.id}`, mToken);
  const mWallet = await call('GET', '/wallet', mToken);
  const driverAfter = (await call('GET', '/wallet', dToken)).data.balance;
  check(afterM.data.amountDue === doneM.data.fare && mWallet.data.owes === doneM.data.fare,
    'a MoMo trip leaves the fare to pay after drop-off');
  check(driverAfter - driverBefore === doneM.data.fare - doneM.data.commission, 'the driver is credited for a MoMo trip at once');
  const qBlocked = await call('POST', '/quotes', mToken, { pickup: OSU, dropoff: ACCRA_MALL });
  const owing = await call('POST', '/trips', mToken, { quoteId: qBlocked.data.options[0].quoteId, paymentMethod: 'CASH' });
  check(owing.status === 402 && owing.data.code === 'PAYMENT_DUE' && owing.data.amountDue === doneM.data.fare,
    'a passenger who owes for a MoMo trip cannot book again');
  const mMe = await call('GET', '/me', mToken);
  const unpaid = await call('GET', '/admin/unpaid-fares', adminToken);
  const money = await call('GET', '/admin/money', adminToken);
  const mRow = unpaid.data.find((r: any) => r.userId === mMe.data.id);
  check(mRow?.owed === doneM.data.fare && !!mRow.lastMomoTripAt && money.data.unpaidFares.amount >= doneM.data.fare,
    'admins see unpaid MoMo fares');
  const payDue = await call('POST', '/payments/outstanding', mToken, { tripId: tm.data.id });
  await call('POST', `/payments/dev/confirm/${payDue.data.reference}`, mToken);
  const paidView = await call('GET', `/trips/${tm.data.id}`, mToken);
  const nothingDue = await call('POST', '/payments/outstanding', mToken, {});
  check(payDue.data.amount === doneM.data.fare && paidView.data.amountDue === 0 && nothingDue.status === 400,
    'paying the MoMo amount clears it');
  const unblocked = await call('POST', '/trips', mToken, { quoteId: qBlocked.data.options[0].quoteId, paymentMethod: 'CASH' });
  check(unblocked.status === 201, 'the passenger can book again once paid');
  if (unblocked.status === 201) await call('POST', `/trips/${unblocked.data.id}/cancel`, mToken, { reason: 'test' });

  // --- Driver cash-outs to MoMo ---
  const newDriver = await login(`+23320${Math.floor(1_000_000 + Math.random() * 8_999_999)}`, 'driver');
  const noAccount = await call('POST', '/drivers/me/payouts', newDriver, { amount: 1000 });
  const badNetwork = await call('PUT', '/drivers/me/payout-account', dToken, { network: 'MPESA', number: '0241234567', name: 'Yaw Boateng' });
  const badNumber = await call('PUT', '/drivers/me/payout-account', dToken, { network: 'MTN', number: '0991234567', name: 'Yaw Boateng' });
  const acct = await call('PUT', '/drivers/me/payout-account', dToken, { network: 'MTN', number: '024 123 4567', name: 'Yaw Boateng' });
  check(badNetwork.status === 400 && badNumber.status === 400 && acct.data.account?.number === '+233241234567',
    'driver sets a MoMo number for cash-outs');
  const available = acct.data.available as number;
  const belowMin = await call('POST', '/drivers/me/payouts', dToken, { amount: 500 });
  const tooBig = await call('POST', '/drivers/me/payouts', dToken, { amount: available + 100 });
  check(noAccount.status === 400 && /MoMo number/.test(noAccount.data.message) && belowMin.status === 400 && tooBig.status === 400,
    'cash-outs need a MoMo number, the minimum, and enough balance');
  if (available >= 1000) {
    const out = await call('POST', '/drivers/me/payouts', dToken, { amount: 1000 });
    const ref = out.data.payouts?.[0]?.reference;
    check(out.data.payouts[0].status === 'PAID' && out.data.balance === acct.data.balance - 1000,
      'a cash-out is taken from the driver balance');
    const adminList = await call('GET', '/admin/payouts?status=PAID', adminToken);
    const notAdmin = await call('GET', '/admin/payouts', dToken);
    check(adminList.data.some((p: any) => p.reference === ref) && notAdmin.status === 403, 'admins see cash-outs');
    const checked = await call('POST', `/admin/payouts/${ref}/check`, adminToken);
    const missing = await call('POST', '/admin/payouts/apx-po-nope/check', adminToken);
    check(checked.data.status === 'PAID' && missing.status === 404, 'admins can re-check a cash-out');
    if (process.env.PAYSTACK_SECRET_KEY) {
      const body = JSON.stringify({ event: 'transfer.reversed', data: { reference: ref, reason: 'Wallet closed' } });
      const sign = (b: string) => createHmac('sha512', process.env.PAYSTACK_SECRET_KEY!).update(b).digest('hex');
      const post = (b: string) => fetch(`${API}/payments/webhook/paystack`, {
        method: 'POST', body: b, headers: { 'content-type': 'application/json', 'x-paystack-signature': sign(b) },
      });
      await post(body);
      await post(body); // Paystack retries: must not refund twice
      const back = await call('GET', '/drivers/me/payouts', dToken);
      check(back.data.balance === acct.data.balance && back.data.payouts[0].status === 'FAILED',
        'a reversed cash-out returns the money once');
    }
  }

  // --- Cancellation ---
  const q3 = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: ACCRA_MALL });
  const offer3P = waitFor(dSock, 'trip:offer');
  const trip3 = await call('POST', '/trips', pToken, { quoteId: q3.data.options[0].quoteId, paymentMethod: 'CASH' });
  if (trip3.status !== 201) console.log('trip3', trip3.status, trip3.data);
  await offer3P;
  const expiredP = waitFor(dSock, 'trip:offer_expired');
  const cancelled = await call('POST', `/trips/${trip3.data.id}/cancel`, pToken, { reason: 'Changed plans' });
  check(cancelled.data.status === 'CANCELLED', 'passenger cancels while searching');
  check((await expiredP).tripId === trip3.data.id, 'driver offer is withdrawn on cancel');

  // --- Double tap: two requests at once create only one trip ---
  const qa = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: ACCRA_MALL });
  for (let i = 0; i < 5; i++) await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: ACCRA_MALL });
  const qb = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: MAKOLA });
  check(qb.data.surgeMultiplier === qa.data.surgeMultiplier, 'refreshing prices does not raise surge');
  const [ra, rb] = await Promise.all([
    call('POST', '/trips', pToken, { quoteId: qa.data.options[0].quoteId, paymentMethod: 'CASH' }),
    call('POST', '/trips', pToken, { quoteId: qb.data.options[0].quoteId, paymentMethod: 'CASH' }),
  ]);
  check([ra.status, rb.status].sort().join() === '201,400', 'two requests at once create only one trip');
  const dup = ra.status === 201 ? ra : rb;
  await call('POST', `/trips/${dup.data.id}/cancel`, pToken);
  await sleep(500);

  // --- Promotion use is given back when a trip is cancelled ---
  const promoUses = async () => (await call('GET', '/admin/promotions', adminToken)).data.find((p: any) => p.autoApply)?.usedCount;
  const usesBefore = await promoUses();
  const qp = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: ACCRA_MALL });
  const promoOpt = qp.data.options.find((o: any) => o.discount > 0);
  const tp = await call('POST', '/trips', pToken, { quoteId: promoOpt.quoteId, paymentMethod: 'CASH' });
  const usesDuring = await promoUses();
  await call('POST', `/trips/${tp.data.id}/cancel`, pToken);
  check(usesDuring === usesBefore + 1 && (await promoUses()) === usesBefore, 'promotion use is counted, then given back on cancel');
  await sleep(500);

  // --- A driver who cancels is not offered the same trip again ---
  const q4 = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: ACCRA_MALL });
  const eco4 = q4.data.options.find((o: any) => o.category === 'ECONOMY');
  const offer4P = waitFor(dSock, 'trip:offer');
  const trip4 = await call('POST', '/trips', pToken, { quoteId: eco4.quoteId, paymentMethod: 'CASH' });
  await offer4P;
  await call('POST', `/trips/${trip4.data.id}/accept`, dToken);
  const backToSearch = waitFor(pSock, 'trip:updated', (t: any) => t.id === trip4.data.id && t.status === 'SEARCHING');
  const dCancel = await call('POST', `/trips/${trip4.data.id}/cancel`, dToken, { reason: 'Car trouble' });
  check(dCancel.status === 201 && (await backToSearch).driver === null, 'driver cancel sends the trip back to searching');
  const reoffered = await arrives(dSock, 'trip:offer', (o: any) => o.tripId === trip4.data.id, 4000);
  check(!reoffered, 'the driver who cancelled is not offered the same trip again');
  await call('POST', `/trips/${trip4.data.id}/cancel`, pToken);

  // --- Admin input validation ---
  const badVerify = await call('PATCH', `/admin/drivers/${assigned.driver.id}/verify`, adminToken, { verified: 'false' });
  check(badVerify.status === 400, 'admin endpoints validate their input');
  const badCat = await call('PUT', '/admin/pricing/BOAT', adminToken, { baseFare: 100 });
  check(badCat.status === 404, 'unknown pricing category is a 404');
  const badPromo = await call('POST', '/admin/promotions', adminToken, {
    code: 'TOOMUCH', title: 'Too much', kind: 'PERCENT', value: 150, autoApply: false,
    startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 86400_000).toISOString(),
  });
  check(badPromo.status === 400, 'percentage promotions cannot exceed 100%');

  // --- Suspension takes effect immediately ---
  const strangerMe = await call('GET', '/me', stranger);
  await call('PATCH', `/admin/users/${strangerMe.data.id}/suspend`, adminToken, { suspended: true });
  const blocked = await call('GET', '/me', stranger);
  check(blocked.status === 403, 'a suspended account is locked out at once, even with a valid token');
  const sockRefused = await connect(stranger).then((s) => new Promise<boolean>((res) => {
    s.on('disconnect', () => res(true));
    setTimeout(() => { s.close(); res(false); }, 1500);
  }), () => true);
  check(sockRefused, 'a suspended account cannot keep a live connection');
  await call('PATCH', `/admin/users/${strangerMe.data.id}/suspend`, adminToken, { suspended: false });
  check((await call('GET', '/me', stranger)).status === 200, 'unsuspending restores access');

  const profile = await call('GET', '/drivers/me', dToken);
  check(profile.data.canGoOnline === true && Array.isArray(profile.data.blockers), 'driver profile says whether they can go online');

  // --- Places search ---
  const ac = await call('GET', `/places/autocomplete?q=${encodeURIComponent('accra mall')}&lat=${OSU.lat}&lng=${OSU.lng}`, pToken);
  check(ac.status === 200 && ac.data.results[0]?.title && ac.data.results[0].id, `address search returns suggestions (${ac.data.source})`);
  const det = await call('GET', `/places/${encodeURIComponent(ac.data.results[0].id)}`, pToken);
  check(det.status === 200 && typeof det.data.lat === 'number' && det.data.address, 'a suggestion resolves to an address and coordinates');
  const rev = await call('GET', `/places/reverse?lat=${MAKOLA.lat}&lng=${MAKOLA.lng}`, pToken);
  check(rev.status === 200 && typeof rev.data.address === 'string', 'a map pin gets a name');
  const noAuth = await call('GET', '/places/autocomplete?q=osu');
  const badPt = await call('GET', '/places/reverse?lat=200&lng=0', pToken);
  check(noAuth.status === 401 && badPt.status === 400, 'address search needs sign-in and valid coordinates');

  // --- Driver documents ---
  const docDriver = await login(`+23320${Math.floor(1_000_000 + Math.random() * 8_999_999)}`, 'driver');
  const docMe = await call('GET', '/me', docDriver);
  await call('PUT', '/drivers/me/vehicle', docDriver, { make: 'Toyota', model: 'Vitz', color: 'Silver', plate: `GR ${Math.floor(1000 + Math.random() * 8999)}-${Math.floor(10 + Math.random() * 89)}`, category: 'ECONOMY' });
  const fresh = await call('GET', '/drivers/me', docDriver);
  check(fresh.data.blockers.includes('ADD_DOCUMENTS') && !fresh.data.canGoOnline, 'a new driver is asked to upload documents');
  const notImage = await upload(docDriver, 'PROFILE_PHOTO', Buffer.from('hello, not an image'), 'image/png');
  const noExpiry = await upload(docDriver, 'DRIVERS_LICENSE', PNG, 'image/png');
  const pastExpiry = await upload(docDriver, 'DRIVERS_LICENSE', PNG, 'image/png', '2020-01-01');
  const badType = await upload(docDriver, 'PASSPORT', PNG, 'image/png');
  check(notImage.status === 400 && noExpiry.status === 400 && pastExpiry.status === 400 && badType.status === 400,
    'uploads are checked: real image or PDF, expiry date given and in the future');
  const inAYear = new Date(Date.now() + 365 * 86400_000).toISOString().slice(0, 10);
  for (const [type, file, mime, exp] of [
    ['PROFILE_PHOTO', PNG, 'image/png'], ['DRIVERS_LICENSE', PNG, 'image/png', inAYear], ['GHANA_CARD', PNG, 'image/png', inAYear],
    ['VEHICLE_REGISTRATION', PDF, 'application/pdf'], ['ROADWORTHY', PNG, 'image/png', inAYear], ['INSURANCE', PDF, 'application/pdf', inAYear],
  ] as [string, Buffer, string, string?][]) await upload(docDriver, type, file, mime, exp);
  const uploaded = await call('GET', '/drivers/me/documents', docDriver);
  check(uploaded.data.todo.length === 0 && uploaded.data.inReview.length === 6, 'all six documents uploaded and waiting for review');
  const own = await fetch(`${API}/drivers/me/documents/INSURANCE/file`, { headers: { authorization: `Bearer ${docDriver}` } });
  check(own.headers.get('content-type') === 'application/pdf' && Buffer.from(await own.arrayBuffer()).equals(PDF), 'a driver can view what they uploaded');

  const queue = await call('GET', '/admin/documents', adminToken);
  const mine = queue.data.filter((d: any) => d.driverId === docMe.data.id);
  check(mine.length === 6 && !('content' in mine[0]) && mine[0].label, 'admin review queue lists the documents without the file');
  check((await call('GET', '/admin/documents', dToken)).status === 403, 'drivers cannot see the review queue');
  const card = mine.find((d: any) => d.type === 'GHANA_CARD');
  const img = await fetch(`${API}/admin/documents/${card.id}/file`, { headers: { authorization: `Bearer ${adminToken}` } });
  check(img.headers.get('content-type') === 'image/png' && Buffer.from(await img.arrayBuffer()).equals(PNG), 'admin can open the file');
  const noReason = await call('PATCH', `/admin/documents/${card.id}`, adminToken, { approved: false });
  const rejected = await call('PATCH', `/admin/documents/${card.id}`, adminToken, { approved: false, reason: 'The photo is blurry.' });
  check(noReason.status === 400 && rejected.data.status === 'REJECTED', 'rejecting needs a reason');
  for (const d of mine.filter((x: any) => x.type !== 'GHANA_CARD')) await call('PATCH', `/admin/documents/${d.id}`, adminToken, { approved: true });
  const partly = await call('GET', '/drivers/me', docDriver);
  const partDocs = await call('GET', '/drivers/me/documents', docDriver);
  check(!partly.data.verified && partly.data.blockers.includes('ADD_DOCUMENTS') && partDocs.data.todo.join() === 'GHANA_CARD'
    && partDocs.data.items.find((i: any) => i.type === 'GHANA_CARD').rejectReason === 'The photo is blurry.',
    'the driver sees which document was rejected and why');
  await upload(docDriver, 'GHANA_CARD', PNG, 'image/png', inAYear);
  const cardAgain = (await call('GET', '/admin/drivers/' + docMe.data.id + '/documents', adminToken)).data.items.find((i: any) => i.type === 'GHANA_CARD');
  const approvedLast = await call('PATCH', `/admin/documents/${cardAgain.id}`, adminToken, { approved: true });
  const verifiedNow = await call('GET', '/drivers/me', docDriver);
  check(approvedLast.data.driverVerified === true && verifiedNow.data.verified && verifiedNow.data.canGoOnline,
    'approving the last document verifies the driver');
  await upload(docDriver, 'INSURANCE', PDF, 'application/pdf', inAYear);
  check((await call('GET', '/drivers/me', docDriver)).data.verified === true, 'replacing a document keeps the driver verified while it is checked');

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await pool.query(`update driver_documents set expires_at = now() - interval '1 day', grace_until = now() - interval '1 day' where driver_id = $1 and type = 'INSURANCE'`, [docMe.data.id]);
  await pool.end();
  const expiredOnline = await call('POST', '/drivers/me/online', docDriver, { lat: OSU.lat, lng: OSU.lng });
  const afterExpiry = await call('GET', '/drivers/me', docDriver);
  check(expiredOnline.status === 400 && /insurance certificate has expired/.test(expiredOnline.data.message) && !afterExpiry.data.verified
    && afterExpiry.data.blockers.includes('ADD_DOCUMENTS'), 'an expired document takes the driver off the road and says why');

  // --- Admin ---
  const overview = await call('GET', '/admin/overview', adminToken);
  check(overview.status === 200 && overview.data.driversOnline >= 1, 'admin overview');
  const ledger = await call('GET', '/admin/ledger/check', adminToken);
  check(ledger.data.unbalanced.length === 0, `ledger balanced (platform revenue GH₵${ledger.data.platformRevenue / 100})`);
  const events = await call('GET', `/admin/trips/${trip.data.id}`, adminToken);
  check(events.data.events.length >= 6, `trip audit trail recorded (${events.data.events.length} events)`);
  const stuck = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: MAKOLA });
  const stuckOffer = waitFor(dSock, 'trip:offer');
  const t5 = await call('POST', '/trips', pToken, { quoteId: stuck.data.options[0].quoteId, paymentMethod: 'CASH' });
  await stuckOffer;
  await call('POST', `/trips/${t5.data.id}/accept`, dToken);
  await call('POST', `/trips/${t5.data.id}/arrive`, dToken);
  const v5 = await call('GET', `/trips/${t5.data.id}`, pToken);
  await call('POST', `/trips/${t5.data.id}/start`, dToken, { pin: v5.data.pickupPin });
  const pCantCancel = await call('POST', `/trips/${t5.data.id}/cancel`, pToken);
  const adminCancel = await call('POST', `/admin/trips/${t5.data.id}/cancel`, adminToken, { reason: 'Driver phone died' });
  const freeAgain = await call('GET', '/drivers/me', dToken);
  check(pCantCancel.status === 409 && adminCancel.data.status === 'CANCELLED' && freeAgain.data.status === 'ONLINE',
    'admin can end a stuck trip in progress and the driver is freed');

  const notAdmin = await call('GET', '/admin/overview', pToken);
  check(notAdmin.status === 403, 'passengers cannot reach admin endpoints');

  clearInterval(heartbeat);
  await call('POST', '/drivers/me/offline', dToken);
  dSock.close();
  pSock.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
