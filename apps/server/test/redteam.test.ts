/**
 * Attacks run against the whole market on one machine: the real vault on a private chain, the
 * real API over HTTP, an in-memory database and a stand-in for the game. Each test states what
 * an attacker tries and asserts that it fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { connect } from 'node:net';
import type { PrivateKeyAccount } from 'viem/accounts';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { foundry } from 'viem/chains';
import { vaultAbi, type Bid } from '@sm/core';
import { buildServer } from '../src/api/server';
import { settlePending } from '../src/chain/settler';
import type { Db } from '../src/db/client';
import { Engine } from '../src/engine';
import { haltState } from '../src/halts';
import { pollDeposits } from '../src/hub/deposits';
import { processNextSend } from '../src/hub/sender';
import { credit, ledgerTotal } from '../src/ledger';
import { MarketInfo } from '../src/market-info';
import { mockUsdcAbi, startChain, type Chain } from './helpers/anvil';
import { memoryDb } from './helpers/db';
import { FakeGame } from './helpers/fake-game';

const SECRET = 's'.repeat(48);
const noop = { async onDeposited() {}, async onWithdrawn() {}, async onWithdrawRequested() {} };

let chain: Chain;
let db: Db;
let game: FakeGame;
let engine: Engine;
let app: Awaited<ReturnType<typeof buildServer>>;
let base: string;
let origin: string;
let attacker: PrivateKeyAccount;
let victim: PrivateKeyAccount;

type Res = { status: number; json: any; cookies: string[] };

function session(initial: Record<string, string> = {}) {
  const jar = new Map<string, string>(Object.entries(initial));
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        origin,
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const cookies = res.headers.getSetCookie();
    for (const c of cookies) {
      const [pair] = c.split(';');
      const eq = pair!.indexOf('=');
      jar.set(pair!.slice(0, eq), pair!.slice(eq + 1));
    }
    return { status: res.status, json: await res.json().catch(() => null), cookies };
  };
  return Object.assign(call, { jar });
}

async function siwe(account: PrivateKeyAccount, nonce: string, over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) {
  const message = createSiweMessage({
    address: account.address, chainId: foundry.id, domain: new URL(origin).host, nonce, uri: origin, version: '1', issuedAt: new Date(), ...over,
  });
  return { message, signature: await account.signMessage({ message }) };
}

async function signIn(account: PrivateKeyAccount) {
  const s = session();
  const { json } = await s('GET', '/auth/nonce');
  const res = await s('POST', '/auth/verify', await siwe(account, json.nonce));
  expect(res.status).toBe(200);
  return s;
}

async function bidFor(account: PrivateKeyAccount, maxMsd: bigint, priceMicro: bigint, signer = account) {
  const bid: Bid = {
    buyer: account.address, maxMsd, priceMicro, expiry: (await chain.chainNow()) + 1800n,
    nonce: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
  };
  const sig = await chain.signBid(signer, bid);
  return { bid, sig, payload: { side: 'bid', sig, ioc: true, bid: { buyer: bid.buyer, maxMsd: `${maxMsd}`, priceMicro: `${priceMicro}`, expiry: `${bid.expiry}`, nonce: `${bid.nonce}` } } };
}

const onchain = async (account: PrivateKeyAccount, functionName: string, args: unknown[]) => {
  const hash = await chain.wallet(account).writeContract({ address: chain.vaultAddress, abi: vaultAbi, functionName, args, account, chain: foundry } as any);
  return chain.publicClient.waitForTransactionReceipt({ hash });
};

/** One turn of the server's background loops. */
async function tick() {
  await chain.vault.syncEvents(db, noop);
  const result = await settlePending(db, chain.vault, new Date(), { stardustFeeBps: 50n });
  for (const b of result.failedBuyers) await engine.cancelAllBids(b);
  await pollDeposits(db, game, new Date());
  await processNextSend(db, game, new Date());
  return result;
}

const usdcRow = async (who: PrivateKeyAccount) =>
  (await db.query<{ vault_micro: string; hold_micro: string }>('select vault_micro, hold_micro from usdc_accounts where address = $1', [who.address.toLowerCase()]))[0];

beforeAll(async () => {
  chain = await startChain();
  db = await memoryDb();
  game = new FakeGame();
  game.pageSize = 50;
  game.gameState.finalAt = new Date(Date.now() + 7 * 86_400_000);
  game.gameState.closesAt = new Date(Date.now() + 8 * 86_400_000);
  engine = await Engine.start(db, {
    chainId: chain.chainId, vault: chain.vaultAddress, hourlyCapMicro: 10_000_000_000n, bidFilledMsd: (d) => chain.vault.filledMsd(d),
  });
  const market = new MarketInfo(6 * 3_600_000);
  await market.refresh(db, game);
  origin = 'http://127.0.0.1:18080';
  app = await buildServer({
    db, engine, game, market, vault: chain.vault,
    config: { sessionSecret: SECRET, siteDomain: new URL(origin).host, webOrigin: origin, chainId: chain.chainId, feeBps: 50n, secureCookies: false, ipRateLimitPerMinute: 1_000_000 },
  });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
  attacker = chain.other;
  victim = chain.buyer;
  await chain.vault.syncEvents(db, noop);
}, 60_000);

afterAll(async () => {
  await app?.close();
  chain?.stop();
});

describe('getting in as someone else', () => {
  it('refuses requests with no session, a forged one, or one with the address swapped', async () => {
    expect((await session()('GET', '/me')).status).toBe(401);

    const exp = Math.floor(Date.now() / 1000) + 3600;
    const payload = `s:${victim.address.toLowerCase()}:${exp}`;
    const guesses = [
      `${payload}.`, `${payload}.AAAA`, payload,
      `${payload}.${createHmac('sha256', '').update(payload).digest('base64url')}`,
      `${payload}.${createHmac('sha256', 'secret').update(payload).digest('base64url')}`,
    ];
    for (const g of guesses) expect((await session({ sm_session: g })('GET', '/me')).status).toBe(401);

    const mine = await signIn(attacker);
    const [, mac] = [mine.jar.get('sm_session')!.slice(0, mine.jar.get('sm_session')!.lastIndexOf('.')), mine.jar.get('sm_session')!.split('.').pop()];
    expect((await session({ sm_session: `${payload}.${mac}` })('GET', '/me')).status).toBe(401);
  });

  it('does not accept a sign-in nonce cookie as a session', async () => {
    const s = session();
    await s('GET', '/auth/nonce');
    expect((await session({ sm_session: s.jar.get('sm_nonce')! })('GET', '/me')).status).toBe(401);
  });

  it('refuses a sign-in that names the victim but is signed by the attacker', async () => {
    const s = session();
    const { json } = await s('GET', '/auth/nonce');
    const message = createSiweMessage({ address: victim.address, chainId: foundry.id, domain: new URL(origin).host, nonce: json.nonce, uri: origin, version: '1', issuedAt: new Date() });
    const res = await s('POST', '/auth/verify', { message, signature: await attacker.signMessage({ message }) });
    expect(res.status).toBe(401);
  });

  it('refuses a sign-in signed for another site, another chain, or with a nonce we did not issue', async () => {
    for (const over of [{ domain: 'evil.example' }, { chainId: 1 }, { nonce: 'a'.repeat(32) }]) {
      const s = session();
      const { json } = await s('GET', '/auth/nonce');
      expect((await s('POST', '/auth/verify', await siwe(victim, json.nonce, over))).status).toBe(401);
    }
  });

  it('does not let a captured sign-in message and nonce cookie be used a second time', async () => {
    const s = session();
    const { json } = await s('GET', '/auth/nonce');
    const nonceCookie = s.jar.get('sm_nonce')!;
    const signed = await siwe(victim, json.nonce);
    expect((await s('POST', '/auth/verify', signed)).status).toBe(200);
    const replay = await session({ sm_nonce: nonceCookie })('POST', '/auth/verify', signed);
    expect(replay.status).toBe(401);
  });

  it('refuses state-changing requests from another origin', async () => {
    const s = await signIn(attacker);
    expect((await s('POST', '/deposits', { msd: '5000' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await s('POST', '/deposits', '{"msd":"5000"}', { origin, 'content-type': 'text/plain' })).status).toBeGreaterThanOrEqual(400);
  });
});

describe('spending what is not yours', () => {
  it('will not co-sign a USDC withdrawal for a wallet that never deposited', async () => {
    const s = await signIn(attacker);
    expect((await s('POST', '/withdrawals/usdc', { amount: '1' })).status).toBe(400);
    expect((await s('POST', '/withdrawals/usdc', { amount: '1000000' })).status).toBe(400);
  });

  it('the vault refuses a withdrawal signed by anyone but the operator, and one issued to someone else', async () => {
    await chain.fund(victim, 20_000_000n);
    await chain.vault.syncEvents(db, noop);
    const deadline = (await chain.chainNow()) + 600n;
    const forged = await attacker.signTypedData({
      domain: { name: 'StardustVault', version: '1', chainId: chain.chainId, verifyingContract: chain.vaultAddress },
      types: { Withdraw: [{ name: 'user', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Withdraw', message: { user: attacker.address, amount: 1_000_000n, nonce: 1n, deadline },
    });
    await expect(onchain(attacker, 'withdrawWithSig', [1_000_000n, 1n, deadline, forged])).rejects.toThrow(/BadSignature/);

    // The victim asks for a real one; the attacker sees it and submits it from their own wallet.
    const v = await signIn(victim);
    const w = (await v('POST', '/withdrawals/usdc', { amount: '5000000' })).json;
    const before = await chain.usdcBalance(attacker.address);
    await expect(onchain(attacker, 'withdrawWithSig', [BigInt(w.amount), BigInt(w.nonce), BigInt(w.deadline), w.sig])).rejects.toThrow(/BadSignature/);
    // The victim uses it, then tries it again, then tries a larger amount under the same signature.
    await onchain(victim, 'withdrawWithSig', [BigInt(w.amount), BigInt(w.nonce), BigInt(w.deadline), w.sig]);
    await expect(onchain(victim, 'withdrawWithSig', [BigInt(w.amount), BigInt(w.nonce), BigInt(w.deadline), w.sig])).rejects.toThrow(/NonceUsed/);
    await expect(onchain(victim, 'withdrawWithSig', [BigInt(w.amount) * 2n, BigInt(w.nonce) + 1n, BigInt(w.deadline), w.sig])).rejects.toThrow(/BadSignature/);
    expect(await chain.usdcBalance(attacker.address)).toBe(before);
    await tick();
  });

  it('nobody but the operator can record a trade, and a bid cannot be placed or signed for someone else', async () => {
    await db.tx((tx) => credit(tx, chain.seller.address.toLowerCase(), 50_000n));
    game.receive(50_000n, new Date());
    await pollDeposits(db, game, new Date()); // quarantined; ledger and hub now both include it
    const seller = await signIn(chain.seller);
    expect((await seller('POST', '/orders', { side: 'ask', msd: '10000', priceMicro: '1000000', ioc: false })).status).toBe(200);

    const a = await signIn(attacker);
    // A bid naming the victim as buyer, signed by the attacker.
    const fake = await bidFor(victim, 10_000n, 1_000_000n, attacker);
    expect((await a('POST', '/orders', fake.payload)).status).toBe(400);
    // The victim's genuine signed bid, submitted from the attacker's session.
    const real = await bidFor(victim, 10_000n, 1_000_000n);
    expect((await a('POST', '/orders', real.payload)).json.error.code).toBe('NOT_OWNER');
    // Straight at the contract, with the victim's genuine bid and the attacker as "seller".
    const trade = { id: `0x${'11'.repeat(32)}`, bid: real.bid, sig: real.sig, seller: attacker.address, msd: 10_000n, priceMicro: 1_000_000n, deadline: real.bid.expiry };
    await expect(onchain(attacker, 'settle', [[trade]])).rejects.toThrow(/NotOperator/);
    // Cancelling the victim's bid on-chain.
    await expect(onchain(attacker, 'cancelBid', [real.bid])).rejects.toThrow(/NotBuyer/);
    // Cancelling someone else's order through the API.
    const orders = (await seller('GET', '/orders')).json.orders;
    expect((await a('DELETE', `/orders/${orders[0].id}`)).status).toBe(404);
    expect((await a('GET', '/orders')).json.orders).toEqual([]);
  });
});

describe('spending the same money twice', () => {
  it('USDC: many withdrawals and bids fired at once never promise more than the balance', async () => {
    await chain.fund(attacker, 10_000_000n);
    await chain.vault.syncEvents(db, noop);
    const a = await signIn(attacker);
    const bids = await Promise.all(Array.from({ length: 8 }, () => bidFor(attacker, 9_000n, 1_000_000n)));
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => a('POST', '/withdrawals/usdc', { amount: '10000000' })),
      ...bids.map((b) => a('POST', '/orders', b.payload)),
    ]);
    const sigs = results.slice(0, 8).filter((r) => r.status === 200).map((r) => r.json);
    const filled = results.slice(8).filter((r) => r.status === 200 && r.json.fills.length > 0);
    expect(sigs.length + filled.length).toBe(1);
    const row = await usdcRow(attacker);
    expect(BigInt(row!.hold_micro)).toBeLessThanOrEqual(BigInt(row!.vault_micro));

    // Cash every signature obtained, then let settlement run: the vault never pays out twice.
    const walletBefore = await chain.usdcBalance(attacker.address);
    for (const w of sigs) await onchain(attacker, 'withdrawWithSig', [BigInt(w.amount), BigInt(w.nonce), BigInt(w.deadline), w.sig]).catch(() => {});
    await tick();
    const got = (await chain.usdcBalance(attacker.address)) - walletBefore;
    const stardust = (await a('GET', '/me')).json.stardust;
    const gotStardust = BigInt(stardust.free) + BigInt(stardust.sending) + game.sendCalls.filter((c) => c.recipient === attacker.address.toLowerCase()).reduce((s, c) => s + c.msd, 0n);
    // Either the USDC came back, or it bought Stardust; never both.
    expect(got > 0n && gotStardust > 0n).toBe(false);
    expect(await chain.vault.balanceOf(attacker.address)).toBe(10_000_000n - got - (gotStardust > 0n ? 9_000_000n : 0n));
  });

  it('USDC: money behind a resting bid cannot also be withdrawn, and the reverse', async () => {
    const who = privateKeyToAccount(generatePrivateKey());
    await chain.publicClient.request({ method: 'anvil_setBalance' as any, params: [who.address, '0x56BC75E2D63100000'] as any });
    await chain.fund(who, 10_000_000n);
    await chain.vault.syncEvents(db, noop);
    const s = await signIn(who);
    const resting = await bidFor(who, 9_000n, 900_000n);
    expect((await s('POST', '/orders', { ...resting.payload, ioc: false })).status).toBe(200);
    expect((await s('POST', '/withdrawals/usdc', { amount: '10000000' })).status).toBe(400);
    expect((await s('POST', '/withdrawals/usdc', { amount: '1900000' })).status).toBe(400);
    const ok = await s('POST', '/withdrawals/usdc', { amount: '1899000' });
    expect(ok.status).toBe(200);
    const second = await bidFor(who, 1_000n, 900_000n);
    expect((await s('POST', '/orders', { ...second.payload, ioc: false })).status).toBe(400);
  });

  it('USDC: a buyer who empties the vault after matching gets no Stardust', async () => {
    const buyer = privateKeyToAccount(generatePrivateKey());
    await chain.publicClient.request({ method: 'anvil_setBalance' as any, params: [buyer.address, '0x56BC75E2D63100000'] as any });
    // Start the slow withdrawal first, before the server is watching closely, then fund.
    await chain.fund(buyer, 10_000_000n);
    await onchain(buyer, 'requestWithdraw', [10_000_000n]);
    await chain.publicClient.request({ method: 'evm_increaseTime' as any, params: [1801] as any });
    await chain.publicClient.request({ method: 'evm_mine' as any, params: [] as any });
    // The server has not yet seen the request (it trails the chain); the buyer trades now.
    await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, 10000000) on conflict (address) do update set vault_micro = 10000000`, [buyer.address.toLowerCase()]);
    const b = await signIn(buyer);
    const bid = await bidFor(buyer, 9_000n, 1_000_000n);
    const placed = await b('POST', '/orders', bid.payload);
    await onchain(buyer, 'executeWithdraw', []);
    expect(await chain.usdcBalance(buyer.address)).toBe(10_000_000n);
    // The private chain's clock was just moved on; keep the trade's own deadline out of the way.
    await db.query(`update fills set deadline = deadline + interval '2 hours' where buyer = $1`, [buyer.address.toLowerCase()]);
    for (let i = 0; i < 3; i++) await tick();
    const me = (await b('GET', '/me')).json;
    expect(placed.json.fills.length).toBeGreaterThan(0);
    const fillRows = await db.query<{ status: string; settle_error: string }>('select status, settle_error from fills where buyer = $1', [buyer.address.toLowerCase()]);
    expect(fillRows).toEqual([{ status: 'reversed', settle_error: 'InsufficientBalance' }]);
    expect(BigInt(me.stardust.free) + BigInt(me.stardust.pending) + BigInt(me.stardust.sending)).toBe(0n);
    expect(game.sendCalls.filter((c) => c.recipient === buyer.address.toLowerCase())).toEqual([]);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('Stardust: asks and withdrawals fired at once never commit more than the balance', async () => {
    const who = privateKeyToAccount(generatePrivateKey());
    await db.tx((tx) => credit(tx, who.address.toLowerCase(), 5_000n));
    game.receive(5_000n, new Date());
    await pollDeposits(db, game, new Date());
    const before = await ledgerTotal(db);
    const s = await signIn(who);
    const results = await Promise.all([
      ...Array.from({ length: 10 }, () => s('POST', '/orders', { side: 'ask', msd: '5000', priceMicro: '5000000', ioc: false })),
      ...Array.from({ length: 10 }, () => s('POST', '/withdrawals/stardust', { msd: '5000' })),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const me = (await s('GET', '/me')).json.stardust;
    expect(BigInt(me.free) + BigInt(me.reserved) + BigInt(me.sending)).toBe(5_000n);
    expect(await ledgerTotal(db)).toBe(before);
  });
});

describe('breaking it with bad input', () => {
  it('answers absurd numbers and malformed orders with a refusal, never a crash, and the book survives', async () => {
    const a = await signIn(attacker);
    const depthBefore = (await a('GET', '/market')).json;
    const big = '9'.repeat(40);
    const good = await bidFor(attacker, 1_000n, 1_000_000n);
    const attempts: unknown[] = [
      { side: 'ask', msd: big, priceMicro: big },
      { side: 'ask', msd: '0', priceMicro: '100' },
      { side: 'ask', msd: '1000', priceMicro: '0' },
      { side: 'ask', msd: '1000', priceMicro: '150' },
      { side: 'ask', msd: '-5', priceMicro: '100' },
      { side: 'ask', msd: '1e9', priceMicro: '100' },
      { side: 'ask', msd: 1000, priceMicro: 100 },
      { ...good.payload, bid: { ...good.payload.bid, maxMsd: big } },
      { ...good.payload, bid: { ...good.payload.bid, priceMicro: big } },
      { ...good.payload, bid: { ...good.payload.bid, nonce: big } },
      { ...good.payload, bid: { ...good.payload.bid, expiry: big } },
      { ...good.payload, bid: { ...good.payload.bid, buyer: attacker.address.toLowerCase().replace(/[a-f]/, (c) => c.toUpperCase()) } },
      { ...good.payload, sig: `0x${'00'.repeat(65)}` },
      { ...good.payload, sig: `0x${'ff'.repeat(65)}` },
      { side: 'bid' }, {}, [], null, 'x',
    ];
    const statuses: number[] = [];
    for (const body of attempts) statuses.push((await a('POST', '/orders', body)).status);
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
    for (const path of ['/deposits', '/withdrawals/stardust']) {
      for (const msd of [big, '0', '-1', '1.5', '']) expect((await a('POST', path, { msd })).status).toBeLessThan(500);
    }
    for (const amount of [big, '0', '-1']) expect((await a('POST', '/withdrawals/usdc', { amount })).status).toBeLessThan(500);
    expect((await a('DELETE', "/orders/' or 1=1 --")).status).toBe(400);
    expect((await a('GET', '/market')).json.asks).toEqual(depthBefore.asks);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('does not let a user trade with themselves', async () => {
    const seller = await signIn(chain.seller);
    await chain.fund(chain.seller, 20_000_000n);
    await chain.vault.syncEvents(db, noop);
    const own = await bidFor(chain.seller, 10_000n, 1_000_000n);
    const res = await seller('POST', '/orders', own.payload);
    expect(res.json.error?.code).toBe('SELF_TRADE');
  });
});

describe('getting in everyone else’s way', () => {
  it('unsolicited Stardust sent to the hub is set aside without pausing trading', async () => {
    for (let i = 0; i < 25; i++) game.receive(1n + BigInt(i), new Date());
    expect((await pollDeposits(db, game, new Date())).quarantined).toBe(25);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('forwarding headers are ignored unless a proxy is configured as trusted', async () => {
    // With TRUSTED_PROXY_HOPS=1 the last X-Forwarded-For entry IS believed, so the API must
    // only be reachable through a proxy that sets it (see the runbook). Reached directly with
    // no trusted proxy, a client cannot pick its own identity.
    const limited = await buildServer({
      db, engine, game, market: new MarketInfo(6 * 3_600_000), vault: chain.vault,
      config: { sessionSecret: SECRET, siteDomain: 'x', webOrigin: origin, chainId: chain.chainId, feeBps: 50n, secureCookies: false, ipRateLimitPerMinute: 30, trustedProxyHops: 0 },
    });
    const url = await limited.listen({ host: '127.0.0.1', port: 0 });
    let refused = 0;
    for (let i = 0; i < 120; i++) {
      const res = await fetch(`${url}/api/auth/nonce`, { headers: { 'x-forwarded-for': `10.${i}.${i}.${i}` } });
      if (res.status === 429) refused++;
    }
    await limited.close();
    expect(refused).toBe(90);
  });

  it('one client cannot hold an unlimited number of live market streams open', async () => {
    const { port } = new URL(base);
    const sockets = await Promise.all(
      Array.from({ length: 40 }, () =>
        new Promise<{ ok: boolean; close: () => void }>((resolve) => {
          const sock = connect(Number(port), '127.0.0.1', () => sock.write('GET /api/stream HTTP/1.1\r\nHost: x\r\n\r\n'));
          sock.once('data', (d) => resolve({ ok: d.toString().startsWith('HTTP/1.1 200'), close: () => sock.destroy() }));
          sock.once('error', () => resolve({ ok: false, close: () => {} }));
        }),
      ),
    );
    const accepted = sockets.filter((s) => s.ok).length;
    for (const s of sockets) s.close();
    expect(accepted).toBeLessThanOrEqual(8);
    // Closing them frees the slots again.
    await new Promise((r) => setTimeout(r, 200));
    const again = await fetch(`${base}/api/stream`, { signal: AbortSignal.timeout(2000) });
    expect(again.status).toBe(200);
    await again.body?.cancel();
  });
});
