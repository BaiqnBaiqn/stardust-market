import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client';
import { halt, haltState } from '../src/halts';
import { credit } from '../src/ledger';
import { account, memoryDb } from './helpers/db';
import { addr, alice, bob, signedBid } from './helpers/bids';
import { buildTestApp, signIn, WEB_ORIGIN, type TestApp } from './helpers/api';
import { usdcAccount } from './helpers/fills';

let db: Db;
let t: TestApp;

const ALICE = addr(alice);
const BOB = addr(bob);

beforeEach(async () => {
  db = await memoryDb();
  t = await buildTestApp(db);
});
afterEach(() => t.app.close());

const post = (url: string, cookie: string | undefined, payload: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({ method: 'POST', url, headers: { ...(cookie ? { cookie } : {}), ...headers }, payload: payload as any });
const get = (url: string, cookie?: string) => t.app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const bidPayload = (s: Awaited<ReturnType<typeof signedBid>>, ioc = false) => ({
  side: 'bid',
  ioc,
  sig: s.sig,
  bid: { buyer: s.bid.buyer, maxMsd: `${s.bid.maxMsd}`, priceMicro: `${s.bid.priceMicro}`, expiry: `${s.bid.expiry}`, nonce: `${s.bid.nonce}` },
});

describe('sign-in', () => {
  it('rejects requests without a session', async () => {
    expect((await post('/api/orders', undefined, { side: 'ask', msd: '1000', priceMicro: '30000' })).statusCode).toBe(401);
    expect((await get('/api/me')).statusCode).toBe(401);
  });

  it('signs in with a wallet signature and reports the account', async () => {
    const cookie = await signIn(t, alice);
    const me = (await get('/api/me', cookie)).json();
    expect(me).toMatchObject({
      address: ALICE,
      eligible: true,
      autoWithdraw: true,
      stardust: { free: '0', reserved: '0', pending: '0', sending: '0' },
      usdc: { vault: '0', hold: '0', withdrawPending: false, frozen: false },
    });
  });

  it('rejects a message signed for another site or with a stale nonce', async () => {
    await expect(signIn(t, alice, { domain: 'evil.test' })).rejects.toMatchObject({ statusCode: 401 });

    const nonce = await t.app.inject({ method: 'GET', url: '/api/auth/nonce' });
    const { createSiweMessage } = await import('viem/siwe');
    const message = createSiweMessage({ address: alice.address, chainId: 31337, domain: 'market.test', nonce: 'aaaaaaaaaaaaaaaa', uri: WEB_ORIGIN, version: '1', issuedAt: t.now.value });
    const res = await t.app.inject({
      method: 'POST', url: '/api/auth/verify',
      headers: { cookie: nonce.cookies.map((c) => `${c.name}=${c.value}`).join('; ') },
      payload: { message, signature: await alice.signMessage({ message }) },
    });
    expect(res.statusCode).toBe(401);
  });

  it('counts rate limits per signed-in user, not per shared proxy address', async () => {
    const a = await signIn(t, alice);
    const b = await signIn(t, bob);
    let limited = 0;
    for (let i = 0; i < 25; i++) {
      if ((await post('/api/withdrawals/usdc', a, { amount: '1' })).statusCode === 429) limited++;
    }
    expect(limited).toBe(5);
    // Bob comes from the same address but has his own allowance.
    expect((await post('/api/withdrawals/usdc', b, { amount: '1' })).statusCode).toBe(400);
  });

  it('also caps requests per address, however many wallets are behind it', async () => {
    await t.app.close();
    t = await buildTestApp(db, {}, { ipRateLimitPerMinute: 10 });
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await get('/api/market')).statusCode);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('rejects a forged session cookie', async () => {
    expect((await get('/api/me', `sm_session=${ALICE}.9999999999.forged`)).statusCode).toBe(401);
  });

  it('refuses state-changing requests from another origin', async () => {
    const cookie = await signIn(t, alice);
    const res = await post('/api/deposits', cookie, { msd: '250000' }, { origin: 'https://evil.test' });
    expect(res.statusCode).toBe(403);
  });

  it('ends the session on logout', async () => {
    const cookie = await signIn(t, alice);
    const out = await post('/api/auth/logout', cookie, {});
    const cleared = out.cookies.find((c) => c.name === 'sm_session');
    expect(cleared?.value).toBe('');
  });
});

describe('eligibility', () => {
  it('blocks deposits and orders, but not withdrawals, for a wallet the game will not send to', async () => {
    t.game.refusedRecipients.set(ALICE, 'Confirm an EOA wallet for your NFTs first');
    const cookie = await signIn(t, alice);
    await db.tx((tx) => credit(tx, ALICE, 5_000n));

    expect((await get('/api/me', cookie)).json()).toMatchObject({ eligible: false, eligibilityMessage: 'Confirm an EOA wallet for your NFTs first' });
    expect((await post('/api/deposits', cookie, { msd: '250000' })).statusCode).toBe(403);
    expect((await post('/api/orders', cookie, { side: 'ask', msd: '1000', priceMicro: '30000' })).statusCode).toBe(403);
    expect((await post('/api/withdrawals/stardust', cookie, { msd: '5000' })).statusCode).toBe(200);
  });
});

describe('deposits', () => {
  it('issues a tagged amount just at or below the request', async () => {
    const cookie = await signIn(t, alice);
    const res = await post('/api/deposits', cookie, { msd: '250000' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(BigInt(body.tagMsd)).toBeGreaterThan(249_000n);
    expect(BigInt(body.tagMsd)).toBeLessThanOrEqual(250_000n);
    expect(body.hubAddress).toBe(t.game.address);
    expect(new Date(body.expiresAt).getTime()).toBe(t.now.value.getTime() + 1_800_000);

    const list = (await get('/api/deposits', cookie)).json();
    expect(list.deposits).toEqual([expect.objectContaining({ id: body.id, tagMsd: body.tagMsd, status: 'open' })]);
  });

  it.each(['1.5', '-1', 'abc', '', '1e6'])('rejects the malformed amount %j', async (msd) => {
    const cookie = await signIn(t, alice);
    expect((await post('/api/deposits', cookie, { msd })).statusCode).toBe(400);
  });
});

describe('orders', () => {
  it('lists an ask in the public market', async () => {
    const cookie = await signIn(t, alice);
    await db.tx((tx) => credit(tx, ALICE, 2_000_000n));
    const res = await post('/api/orders', cookie, { side: 'ask', msd: '1000000', priceMicro: '30000' });
    expect(res.statusCode).toBe(200);

    const market = (await get('/api/market')).json();
    expect(market).toMatchObject({
      status: 'open',
      asks: [['30000', '1000000']],
      bids: [],
      finalAt: '2026-12-27T16:00:00.000Z',
      tradingStopsAt: '2026-12-27T10:00:00.000Z',
      converterMsdPerCapsule: '3517517',
      feeBps: '50',
    });
    const mine = (await get('/api/orders', cookie)).json();
    expect(mine.orders).toEqual([expect.objectContaining({ id: res.json().orderId, side: 'ask', status: 'open', msd: '1000000', filledMsd: '0' })]);
  });

  it('matches a signed bid against an ask and reports the fill to both sides', async () => {
    const seller = await signIn(t, alice);
    const buyer = await signIn(t, bob);
    await db.tx((tx) => credit(tx, ALICE, 1_000_000n));
    await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, 100000000)`, [BOB]);

    await post('/api/orders', seller, { side: 'ask', msd: '1000000', priceMicro: '30000' });
    const res = await post('/api/orders', buyer, bidPayload(await signedBid(bob, 1_000_000n, 30_000n, t.now.value), true));
    expect(res.statusCode).toBe(200);
    expect(res.json().fills).toEqual([{ msd: '1000000', priceMicro: '30000' }]);

    const buyerFills = (await get('/api/fills', buyer)).json().fills;
    const sellerFills = (await get('/api/fills', seller)).json().fills;
    expect(buyerFills).toEqual([expect.objectContaining({ side: 'buy', msd: '1000000', costMicro: '30000000', status: 'matched' })]);
    expect(sellerFills).toEqual([expect.objectContaining({ side: 'sell', msd: '1000000', status: 'matched' })]);
  });

  it('does not let one user cancel another’s order', async () => {
    const seller = await signIn(t, alice);
    const other = await signIn(t, bob);
    await db.tx((tx) => credit(tx, ALICE, 1_000_000n));
    const { orderId } = (await post('/api/orders', seller, { side: 'ask', msd: '1000000', priceMicro: '30000' })).json();

    expect((await t.app.inject({ method: 'DELETE', url: `/api/orders/${orderId}`, headers: { cookie: other } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'DELETE', url: `/api/orders/${orderId}`, headers: { cookie: seller } })).statusCode).toBe(200);
    expect((await account(db, ALICE)).free).toBe(1_000_000n);
  });

  it('rejects a bid whose buyer is not the signed-in user', async () => {
    const cookie = await signIn(t, alice);
    const res = await post('/api/orders', cookie, bidPayload(await signedBid(bob, 1_000_000n, 30_000n, t.now.value)));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('NOT_OWNER');
  });

  it.each([
    { side: 'ask', msd: '1.5', priceMicro: '30000' },
    { side: 'ask', msd: '-1', priceMicro: '30000' },
    { side: 'ask', msd: 'abc', priceMicro: '30000' },
    { side: 'ask', msd: '1000', priceMicro: '30050' },
    { side: 'sideways', msd: '1000', priceMicro: '30000' },
    { side: 'bid', sig: '0x12', bid: { buyer: 'nope' } },
  ])('rejects the malformed order %j', async (payload) => {
    const cookie = await signIn(t, alice);
    await db.tx((tx) => credit(tx, ALICE, 2_000_000n));
    expect((await post('/api/orders', cookie, payload)).statusCode).toBe(400);
  });

  it('reports a halt in the market and refuses orders with 503', async () => {
    const cookie = await signIn(t, alice);
    await db.tx((tx) => credit(tx, ALICE, 2_000_000n));
    await halt(db, 'hub mismatch');
    const halted = (await get('/api/market')).json();
    expect(halted).toMatchObject({ status: 'halted' });
    // The reason is for operators: it can name accounts and amounts, so the public view omits it.
    expect(JSON.stringify(halted)).not.toContain('hub mismatch');
    const res = await post('/api/orders', cookie, { side: 'ask', msd: '1000000', priceMicro: '30000' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('HALTED');
  });
});

describe('withdrawals', () => {
  it('queues a Stardust withdrawal to the user’s own game account', async () => {
    const cookie = await signIn(t, alice);
    await db.tx((tx) => credit(tx, ALICE, 5_000n));
    expect((await post('/api/withdrawals/stardust', cookie, { msd: '2000' })).statusCode).toBe(200);
    expect(await account(db, ALICE)).toMatchObject({ free: 3_000n, sending: 2_000n });
    expect(await db.query<{ address: string }>('select address from sends')).toEqual([{ address: ALICE }]);
    expect((await post('/api/withdrawals/stardust', cookie, { msd: '3001' })).statusCode).toBe(400);
  });

  it('co-signs a USDC withdrawal and holds the amount', async () => {
    const cookie = await signIn(t, bob);
    await db.query(`insert into usdc_accounts (address, vault_micro, hold_micro) values ($1, 100, 40)`, [BOB]);

    expect((await post('/api/withdrawals/usdc', cookie, { amount: '61' })).statusCode).toBe(400);
    const res = await post('/api/withdrawals/usdc', cookie, { amount: '60' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ amount: '60', sig: expect.stringMatching(/^0x/), nonce: expect.stringMatching(/^\d+$/), deadline: expect.stringMatching(/^\d+$/) });
    expect((await usdcAccount(db, BOB)).hold).toBe(100n);
  });
});

describe('settings and state', () => {
  it('lets a user switch auto-withdraw off', async () => {
    const cookie = await signIn(t, alice);
    const res = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: { cookie }, payload: { autoWithdraw: false } });
    expect(res.statusCode).toBe(200);
    expect((await get('/api/me', cookie)).json().autoWithdraw).toBe(false);
  });

  it('halts trading when the game changes its config version', async () => {
    t.game.gameState = { ...t.game.gameState, configVersion: 'ctc-2026-v10' };
    await t.market.refresh(db, t.game);
    const state = await haltState(db);
    expect(state.halted).toBe(true);
    expect(state.reason).toContain('ctc-2026-v10');
  });

  it('reports the market as closed once the engine is closed', async () => {
    await t.engine.close();
    expect((await get('/api/market')).json().status).toBe('closed');
  });
});

describe('the order list', () => {
  it('always includes every open order, however many newer finished ones there are', async () => {
    const cookie = await signIn(t, alice);
    await db.tx((tx) => credit(tx, ALICE, 100_000_000n));
    const resting = (await post('/api/orders', cookie, { side: 'ask', msd: '1000000', priceMicro: '90000' })).json().orderId;
    // Sixty immediate orders that find nothing to match: each is cancelled at once.
    for (let i = 0; i < 60; i++) {
      await t.engine.placeAsk({ address: ALICE, msd: 1_000_000n, priceMicro: 80_000n, ioc: true }, t.now.value);
    }
    const orders = (await get('/api/orders', cookie)).json().orders as { id: string; status: string }[];
    expect(orders.filter((o) => o.status === 'open').map((o) => o.id)).toEqual([resting]);
    // Recent history is still there, and still limited.
    expect(orders.filter((o) => o.status !== 'open')).toHaveLength(50);
  });
});

describe('sign-in and the game lookup', () => {
  it('does not ask the game again when a wallet known to be eligible signs in again', async () => {
    const lookup = vi.spyOn(t.game, 'lookup');
    await signIn(t, alice);
    expect(lookup).toHaveBeenCalledTimes(1);
    await signIn(t, alice);
    await signIn(t, alice);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('asks again for a wallet that was not eligible, but not more than once a minute', async () => {
    const lookup = vi.spyOn(t.game, 'lookup');
    t.game.refusedRecipients.set(ALICE, 'Confirm an EOA wallet for your NFTs first');
    await signIn(t, alice);
    await signIn(t, alice);
    expect(lookup).toHaveBeenCalledTimes(1);

    // The player confirms their wallet in the game and signs in again a little later.
    t.game.refusedRecipients.delete(ALICE);
    t.now.value = new Date(t.now.value.getTime() + 61_000);
    const cookie = await signIn(t, alice);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect((await get('/api/me', cookie)).json().eligible).toBe(true);
  });
});

describe('GET /health', () => {
  it('answers 200 with the trading status and nothing else, without a session', async () => {
    const res = await get('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'open' });
  });

  it('says halted without saying why', async () => {
    await halt(db, 'Hub account holds 1 msd but the ledger owes 2 msd for 0xabc');
    const res = await get('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, status: 'halted' });
    expect(res.body).not.toMatch(/Hub|ledger|0x/);
  });

  it('says closed after the wind-down', async () => {
    await t.engine.close();
    expect((await get('/health')).json()).toEqual({ ok: true, status: 'closed' });
  });

  it('answers 503 when the database does not', async () => {
    await t.app.close();
    const broken: Db = { ...db, query: async () => { throw new Error('connection refused at postgres://user:secret@db.internal/market'); } };
    t = await buildTestApp(db, { db: broken });
    const res = await get('/health');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false });
  });
});

describe('the live stream', () => {
  it('reads the database once per change, not once per connected client', async () => {
    await t.app.close();
    let haltReads = 0;
    const counting: Db = {
      ...db,
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes(`key = 'halt'`)) haltReads++;
        return db.query(sql, params);
      },
    } as Db;
    t = await buildTestApp(db, { db: counting });
    const base = await t.app.listen({ host: '127.0.0.1', port: 0 });

    const aborts: AbortController[] = [];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    const nextEvent = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      let text = '';
      while (!text.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      return JSON.parse(text.slice(text.indexOf('data: ') + 6));
    };
    try {
    for (let i = 0; i < 6; i++) {
      const abort = new AbortController();
      aborts.push(abort);
      const res = await fetch(`${base}/api/stream`, { signal: abort.signal });
      const reader = res.body!.getReader();
      readers.push(reader);
      expect((await nextEvent(reader)).status).toBe('open');
    }

    await db.tx((tx) => credit(tx, ALICE, 2_000_000n));
    haltReads = 0;
    const pushed = Promise.all(readers.map(nextEvent));
    await t.engine.placeAsk({ address: ALICE, msd: 1_000_000n, priceMicro: 30_000n }, t.now.value);
    const views = await pushed;
    for (const view of views) expect(view.asks).toEqual([['30000', '1000000']]);
    expect(haltReads).toBe(1);
    } finally {
      for (const abort of aborts) abort.abort();
    }
  });
});
