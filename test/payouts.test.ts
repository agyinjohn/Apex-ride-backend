// Cash-outs against the real database with Paystack replaced by a fake, so the money paths
// (refused, no answer, checked later, reversed) are exercised without a Paystack account.
// Needs PostgreSQL with migrations applied (DATABASE_URL); skipped otherwise.
import 'dotenv/config';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '../src/db/schema';
import { LedgerService } from '../src/payments/ledger.service';
import { PaystackService } from '../src/payments/paystack.service';
import { PayoutsService, transferOutcome } from '../src/payments/payouts.service';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const db = drizzle(pool, { schema });
let reachable = true;

type Reply = { status: number; body: unknown } | 'network-error';
let replies: Record<string, Reply> = {};
let calls: { method: string; path: string; body: any }[] = [];
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

before(async () => {
  try {
    await pool.query('select 1 from payouts limit 1');
  } catch {
    reachable = false;
  }
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_fake';
  process.env.PAYSTACK_PLACEHOLDER_EMAIL_DOMAIN = 'example.test';
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const path = u.pathname + u.search;
    calls.push({ method: init.method ?? 'GET', path, body: init.body ? JSON.parse(init.body as string) : null });
    const key = Object.keys(replies).filter((k) => path.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    const r = key ? replies[key] : { status: 404, body: { status: false, message: 'not stubbed' } };
    if (r === 'network-error') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  await pool.end();
});

const ok = (data: unknown) => ({ status: 200, body: { status: true, message: 'ok', data } });
const banks = ok([{ name: 'MTN', code: 'MTN' }, { name: 'Telecel Ghana', code: 'VOD' }, { name: 'AirtelTigo', code: 'ATL' }]);

describe('payouts', { skip: !process.env.DATABASE_URL }, () => {
  const ledger = new LedgerService(db as any);
  const paystack = new PaystackService();
  const pushes: string[] = [];
  const service = new PayoutsService(
    db as any, { set: async () => 'OK' } as any, ledger, paystack,
    { toUser: () => undefined } as any, { notify: (_u: string, _a: string, m: { title: string }) => pushes.push(m.title) } as any,
  );
  let driverId: string;

  const balance = () => ledger.walletBalance(driverId, 'DRIVER_WALLET');
  const latest = async () => (await service.overview(driverId)).payouts[0];
  const age = (reference: string, minutes: number) =>
    db.update(schema.payouts).set({ createdAt: new Date(Date.now() - minutes * 60_000) }).where(eq(schema.payouts.reference, reference));

  beforeEach(async (t) => {
    if (!reachable) return t.skip('database not reachable');
    calls = [];
    pushes.length = 0;
    replies = { '/bank': banks, '/transferrecipient': ok({ recipient_code: 'RCP_test' }) };
    const phone = `+23320${Math.floor(1_000_000 + Math.random() * 8_999_999)}`;
    const [u] = await db.insert(schema.users).values({ phone, role: 'DRIVER', name: 'Ama Mensah' }).returning();
    driverId = u.id;
    await db.insert(schema.drivers).values({ userId: u.id, payoutNetwork: 'TELECEL', payoutNumber: '+233201234567', payoutName: 'Ama Mensah' });
    await db.transaction((tx) => ledger.creditTopUp(tx, driverId, `seed-${u.id}`, 10_000, 'DRIVER_WALLET', 'Test earnings'));
  });

  it('maps Paystack transfer states', () => {
    assert.equal(transferOutcome('success'), 'paid');
    assert.equal(transferOutcome('reversed'), 'failed');
    assert.equal(transferOutcome('otp'), 'failed');
    assert.equal(transferOutcome('pending'), 'pending');
    assert.equal(transferOutcome('received'), 'pending');
  });

  it('registers the MoMo wallet once and sends the transfer', async () => {
    replies['/transfer'] = ok({ status: 'success', reference: 'x', transfer_code: 'TRF_1', amount: 2500 });
    await service.request(driverId, 2500);
    assert.equal((await latest()).status, 'PAID');
    assert.equal(await balance(), 7500);
    const recipient = calls.find((c) => c.path === '/transferrecipient')!;
    assert.deepEqual(recipient.body, { type: 'mobile_money', name: 'Ama Mensah', account_number: '0201234567', bank_code: 'VOD', currency: 'GHS' });
    const transfer = calls.find((c) => c.path === '/transfer')!;
    assert.equal(transfer.body.recipient, 'RCP_test');
    assert.equal(transfer.body.amount, 2500);
    assert.match(transfer.body.reference, /^apx-po-[0-9a-f]{20}$/);
    assert.deepEqual(pushes, ['Cash-out sent']);

    calls = [];
    await service.request(driverId, 1000);
    assert.equal(calls.filter((c) => c.path === '/transferrecipient').length, 0, 'recipient is reused');
  });

  it('gives the money back at once when Paystack refuses', async () => {
    replies['/transfer'] = { status: 400, body: { status: false, message: 'Your balance is not enough to fulfil this request' } };
    await assert.rejects(service.request(driverId, 4000), /could not be sent/);
    const p = await latest();
    assert.equal(p.status, 'FAILED');
    assert.match(p.failureReason!, /balance is not enough/);
    assert.equal(await balance(), 10_000);
  });

  it('keeps the money reserved when Paystack does not answer, then settles it when checked', async () => {
    replies['/transfer'] = 'network-error';
    await service.request(driverId, 3000);
    const p = await latest();
    assert.equal(p.status, 'PENDING');
    assert.equal(await balance(), 7000, 'reserved, not refunded: the transfer may have gone');
    await assert.rejects(service.request(driverId, 1000), 'only one cash-out in flight');

    replies['/transfer/verify'] = ok({ status: 'success', reference: p.reference, transfer_code: 'TRF_2', amount: 3000 });
    await service.reconcile();
    assert.equal((await latest()).status, 'PENDING', 'too recent to check yet');
    await age(p.reference, 5);
    await service.reconcile();
    assert.equal((await latest()).status, 'PAID');
    assert.equal(await balance(), 7000);
  });

  it('refunds a transfer that never reached Paystack, after a while', async () => {
    replies['/transfer'] = { status: 502, body: { message: 'Bad gateway' } };
    await service.request(driverId, 3000);
    const p = await latest();
    assert.equal(p.status, 'PENDING', 'a 5xx is not a definite refusal');
    replies['/transfer/verify'] = { status: 404, body: { status: false, message: 'Transfer not found' } };
    await age(p.reference, 5);
    await service.reconcile();
    assert.equal((await latest()).status, 'PENDING', 'not given up on yet');
    await age(p.reference, 20);
    await service.reconcile();
    assert.equal((await latest()).status, 'FAILED');
    assert.equal(await balance(), 10_000);
  });

  it('treats an OTP-protected transfer as failed and refunds it', async () => {
    replies['/transfer'] = ok({ status: 'otp', reference: 'x', transfer_code: 'TRF_3', amount: 2000 });
    await service.request(driverId, 2000);
    assert.equal((await latest()).status, 'FAILED');
    assert.equal(await balance(), 10_000);
  });

  it('returns a reversed transfer once, even if Paystack repeats the event', async () => {
    replies['/transfer'] = ok({ status: 'pending', reference: 'x', transfer_code: 'TRF_4', amount: 5000 });
    await service.request(driverId, 5000);
    const p = await latest();
    await service.onTransferEvent('transfer.success', p.reference);
    await service.onTransferEvent('transfer.success', p.reference);
    assert.equal(await balance(), 5000);
    await service.onTransferEvent('transfer.reversed', p.reference, 'Account closed');
    await service.onTransferEvent('transfer.reversed', p.reference, 'Account closed');
    assert.equal((await latest()).status, 'FAILED');
    assert.equal(await balance(), 10_000);
    assert.deepEqual(pushes, ['Cash-out sent', 'Cash-out failed']);
  });

  it('refuses more than the balance and below the minimum', async () => {
    await assert.rejects(service.request(driverId, 10_001), /cash out up to GH₵100.00/);
    await assert.rejects(service.request(driverId, 500), /smallest cash-out/);
    assert.equal(calls.filter((c) => c.path === '/transfer').length, 0);
  });
});
