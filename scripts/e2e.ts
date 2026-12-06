// End-to-end check of the main flows against a running API.
// Usage: npm run dev (in one terminal), then: npm run e2e
import 'dotenv/config';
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

const ACCRA_MALL = { address: 'Accra Mall, Spintex Road', lat: 5.6214, lng: -0.1737 };
const MAKOLA = { address: 'Makola Market, Accra Central', lat: 5.5495, lng: -0.2087 };
const OSU = { address: 'Oxford Street, Osu', lat: 5.5560, lng: -0.1822 };

async function main() {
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
  const assignedP = waitFor(pSock, 'trip:updated', (t: any) => t.status === 'DRIVER_ASSIGNED');
  const accept = await call('POST', `/trips/${offer.tripId}/accept`, dToken);
  check(accept.status === 201, 'driver accepts');
  const assigned = await assignedP;
  check(assigned.driver?.vehicle?.plate === 'GE 7734-21', 'passenger sees driver and plate');
  check(!('phone' in (assigned.driver ?? {})), 'passenger never receives the driver phone number');
  const again = await call('POST', `/trips/${offer.tripId}/accept`, dToken);
  check(again.status === 409, 'offer cannot be accepted twice');

  // --- Privacy: another passenger cannot read the trip ---
  const stranger = await login(`+23355${Math.floor(1e6 + Math.random() * 8e6)}`, 'passenger');
  const peek = await call('GET', `/trips/${trip.data.id}`, stranger);
  check(peek.status === 404, 'other users cannot see the trip');

  // --- Live location relay, arrival, PIN, completion ---
  const locP = waitFor(pSock, 'trip:driver_location');
  await dSock.emitWithAck('driver:location', { lat: OSU.lat + 0.0005, lng: OSU.lng, heading: 180 });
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

  const done = await call('POST', `/trips/${trip.data.id}/complete`, dToken);
  check(done.data.status === 'COMPLETED' && done.data.commission === Math.round(done.data.fare * 0.2), 'trip completes with 20% commission');

  const r1 = await call('POST', `/trips/${trip.data.id}/rate`, pToken, { stars: 5, comment: 'Smooth ride' });
  const r2 = await call('POST', `/trips/${trip.data.id}/rate`, pToken, { stars: 1 });
  check(r1.status === 201 && r2.status === 400, 'passenger can rate once');

  const hist = await call('GET', '/trips?serviceType=RIDE', pToken);
  check(hist.data.items[0]?.id === trip.data.id && hist.data.items[0].fare === done.data.fare, 'trip appears in activity history');

  // --- Wallet top-up and wallet-paid trip ---
  const topup = await call('POST', '/wallet/topup', pToken, { amount: 20000 });
  const confirm = await call('POST', `/payments/dev/confirm/${topup.data.reference}`, pToken);
  check(confirm.data.balance === 20000, 'wallet top-up credited');
  const confirm2 = await call('POST', `/payments/dev/confirm/${topup.data.reference}`, pToken);
  check(confirm2.data.balance === 20000, 'payment confirmation is idempotent');
  const forged = await call('POST', '/payments/webhook/paystack', undefined, { event: 'charge.success', data: { reference: topup.data.reference, amount: 999999 } });
  check(forged.status === 401, 'unsigned payment webhook is rejected');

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

  // --- Cancellation ---
  const q3 = await call('POST', '/quotes', pToken, { pickup: OSU, dropoff: ACCRA_MALL });
  const offer3P = waitFor(dSock, 'trip:offer');
  const trip3 = await call('POST', '/trips', pToken, { quoteId: q3.data.options[0].quoteId, paymentMethod: 'CASH' });
  await offer3P;
  const expiredP = waitFor(dSock, 'trip:offer_expired');
  const cancelled = await call('POST', `/trips/${trip3.data.id}/cancel`, pToken, { reason: 'Changed plans' });
  check(cancelled.data.status === 'CANCELLED', 'passenger cancels while searching');
  check((await expiredP).tripId === trip3.data.id, 'driver offer is withdrawn on cancel');

  // --- Admin ---
  const overview = await call('GET', '/admin/overview', adminToken);
  check(overview.status === 200 && overview.data.driversOnline >= 1, 'admin overview');
  const ledger = await call('GET', '/admin/ledger/check', adminToken);
  check(ledger.data.unbalanced.length === 0, `ledger balanced (platform revenue GH₵${ledger.data.platformRevenue / 100})`);
  const events = await call('GET', `/admin/trips/${trip.data.id}`, adminToken);
  check(events.data.events.length >= 6, `trip audit trail recorded (${events.data.events.length} events)`);
  const notAdmin = await call('GET', '/admin/overview', pToken);
  check(notAdmin.status === 403, 'passengers cannot reach admin endpoints');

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
