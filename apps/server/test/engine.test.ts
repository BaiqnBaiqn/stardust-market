import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { Engine, EngineError } from '../src/engine';
import { halt } from '../src/halts';
import { credit, ledgerTotal } from '../src/ledger';
import { account, memoryDb } from './helpers/db';
import { addr, alice, bob, carol, signedBid, TEST_CHAIN_ID, TEST_VAULT } from './helpers/bids';
import { usdcAccount } from './helpers/fills';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const SELLER = addr(alice);
const BUYER = addr(bob);
const SLACK = 1_000n;

let db: Db;
let engine: Engine;

const start = (overrides: Partial<Parameters<typeof Engine.start>[1]> = {}) =>
  Engine.start(db, { chainId: TEST_CHAIN_ID, vault: TEST_VAULT, hourlyCapMicro: 10_000_000_000n, ...overrides });

async function giveStardust(address: string, msd: bigint) {
  await db.tx((tx) => credit(tx, address, msd));
}
async function giveUsdc(address: string, micro: bigint) {
  await db.query(
    `insert into usdc_accounts (address, vault_micro) values ($1, $2)
     on conflict (address) do update set vault_micro = usdc_accounts.vault_micro + $2`,
    [address, micro],
  );
}
async function code(p: Promise<unknown>): Promise<string> {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(EngineError);
  return (err as EngineError).code;
}
async function fills() {
  return db.query<{ status: string; msd: string; price_micro: string; cost_micro: string; buyer: string; seller: string; deadline: Date; trade_id: string }>(
    'select status, msd, price_micro, cost_micro, buyer, seller, deadline, trade_id from fills order by created_at, id',
  );
}

beforeEach(async () => {
  db = await memoryDb();
  engine = await start();
  await giveStardust(SELLER, 5_000_000n);
  await giveUsdc(BUYER, 500_000_000n);
});

describe('asks', () => {
  it('reserves the seller’s Stardust and shows in the book', async () => {
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    expect(await account(db, SELLER)).toMatchObject({ free: 4_000_000n, reserved: 1_000_000n });
    expect(engine.depth(5).asks).toEqual([[30_000n, 1_000_000n]]);
  });

  it('releases the reservation when cancelled', async () => {
    const { orderId } = await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    await engine.cancel(orderId, SELLER);
    expect(await account(db, SELLER)).toMatchObject({ free: 5_000_000n, reserved: 0n });
    expect(engine.depth(5).asks).toEqual([]);
  });

  it('rejects an ask larger than the free balance and rests nothing', async () => {
    expect(await code(engine.placeAsk({ address: SELLER, msd: 5_000_010n, priceMicro: 30_000n }, NOW))).toBe('INSUFFICIENT');
    expect(engine.depth(5).asks).toEqual([]);
    expect(await db.query('select 1 from orders')).toHaveLength(0);
  });

  it('rejects a size below 1 Stardust and a price off the tick', async () => {
    expect(await code(engine.placeAsk({ address: SELLER, msd: 999n, priceMicro: 30_000n }, NOW))).toBe('BAD_SIZE');
    expect(await code(engine.placeAsk({ address: SELLER, msd: 1_001n, priceMicro: 30_000n }, NOW))).toBe('BAD_SIZE');
    expect(await code(engine.placeAsk({ address: SELLER, msd: 1_000n, priceMicro: 30_050n }, NOW))).toBe('BAD_PRICE');
  });

  it('only lets the owner cancel', async () => {
    const { orderId } = await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    expect(await code(engine.cancel(orderId, BUYER))).toBe('NOT_FOUND');
    expect(engine.depth(5).asks).toHaveLength(1);
  });
});

describe('bids', () => {
  it('holds the full cost of the bid plus rounding slack, and releases it on cancel', async () => {
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    const { orderId } = await engine.placeBid({ address: BUYER, ...signed }, NOW);
    expect((await usdcAccount(db, BUYER)).hold).toBe(30_000_000n + SLACK);
    expect(engine.depth(5).bids).toEqual([[30_000n, 1_000_000n]]);

    await engine.cancel(orderId, BUYER);
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);
  });

  it('rejects a bid the buyer cannot fund', async () => {
    const signed = await signedBid(bob, 20_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: BUYER, ...signed }, NOW))).toBe('INSUFFICIENT');
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);
  });

  it('rejects a bid signed by another key, for another vault, or for another chain', async () => {
    const forged = await signedBid(carol, 1_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: BUYER, bid: { ...forged.bid, buyer: bob.address }, sig: forged.sig }, NOW))).toBe('BAD_SIGNATURE');
    const otherVault = await signedBid(bob, 1_000_000n, 30_000n, NOW, { vault: '0x2222222222222222222222222222222222222222' });
    expect(await code(engine.placeBid({ address: BUYER, ...otherVault }, NOW))).toBe('BAD_SIGNATURE');
    const otherChain = await signedBid(bob, 1_000_000n, 30_000n, NOW, { chainId: 1 });
    expect(await code(engine.placeBid({ address: BUYER, ...otherChain }, NOW))).toBe('BAD_SIGNATURE');
  });

  it('rejects signatures the contract would refuse: high-s, or v outside 27/28', async () => {
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    const r = signed.sig.slice(2, 66);
    const s = BigInt(`0x${signed.sig.slice(66, 130)}`);
    const v = parseInt(signed.sig.slice(130), 16);

    // The mirrored signature recovers to the same address but is not canonical.
    const highS = `0x${r}${(N - s).toString(16).padStart(64, '0')}${(v === 27 ? 28 : 27).toString(16)}` as const;
    expect(await code(engine.placeBid({ address: BUYER, bid: signed.bid, sig: highS }, NOW))).toBe('BAD_SIGNATURE');

    const zeroV = `0x${signed.sig.slice(2, 130)}${(v - 27).toString(16).padStart(2, '0')}` as const;
    expect(await code(engine.placeBid({ address: BUYER, bid: signed.bid, sig: zeroV }, NOW))).toBe('BAD_SIGNATURE');

    const short = signed.sig.slice(0, 130) as `0x${string}`;
    expect(await code(engine.placeBid({ address: BUYER, bid: signed.bid, sig: short }, NOW))).toBe('BAD_SIGNATURE');
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);
  });

  it('rejects the same bid signed a second time with a different signature', async () => {
    const { secp256k1 } = await import('@noble/curves/secp256k1');
    const { hashBid, vaultDomain } = await import('@sm/core');
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    await engine.placeBid({ address: BUYER, ...signed }, NOW);

    // A second valid signature over the same digest, made with fresh randomness.
    const digest = hashBid(vaultDomain(TEST_CHAIN_ID, TEST_VAULT), signed.bid);
    let resigned: `0x${string}` = signed.sig;
    for (let i = 0; resigned === signed.sig && i < 5; i++) {
      const sig = secp256k1.sign(digest.slice(2), 'b2'.repeat(32), { extraEntropy: true, lowS: true });
      resigned = `0x${sig.toCompactHex()}${(27 + sig.recovery).toString(16)}`;
    }
    expect(resigned).not.toBe(signed.sig);
    expect(await code(engine.placeBid({ address: BUYER, bid: signed.bid, sig: resigned }, NOW))).toBe('DUPLICATE');
    expect((await usdcAccount(db, BUYER)).hold).toBe(30_000_000n + SLACK);
  });

  it('rejects a bid placed by someone other than its buyer', async () => {
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: addr(carol), ...signed }, NOW))).toBe('NOT_OWNER');
  });

  it('rejects a bid that expires before a trade could settle', async () => {
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW, { expiresInS: 600 });
    expect(await code(engine.placeBid({ address: BUYER, ...signed }, NOW))).toBe('EXPIRED');
  });

  it('rejects the same signed bid submitted twice', async () => {
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    await engine.placeBid({ address: BUYER, ...signed }, NOW);
    expect(await code(engine.placeBid({ address: BUYER, ...signed }, NOW))).toBe('DUPLICATE');
    expect((await usdcAccount(db, BUYER)).hold).toBe(30_000_000n + SLACK);
  });

  it('rejects a bid while the buyer has a slow withdrawal pending', async () => {
    await db.query('update usdc_accounts set withdraw_pending = true where address = $1', [BUYER]);
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: BUYER, ...signed }, NOW))).toBe('WITHDRAW_PENDING');
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);
  });

  it('cancels bids that are about to expire and releases their holds', async () => {
    const soon = await signedBid(bob, 1_000_000n, 30_000n, NOW, { expiresInS: 3_600 });
    const later = await signedBid(bob, 1_000_000n, 29_000n, NOW, { expiresInS: 86_400 });
    await engine.placeBid({ address: BUYER, ...soon }, NOW);
    await engine.placeBid({ address: BUYER, ...later }, NOW);

    const fiftyMinutesOn = new Date(NOW.getTime() + 50 * 60_000);
    expect(await engine.cancelExpiringBids(fiftyMinutesOn)).toBe(1);
    expect(engine.depth(5).bids).toEqual([[29_000n, 1_000_000n]]);
    expect((await usdcAccount(db, BUYER)).hold).toBe(29_000_000n + SLACK);
  });
});

describe('matching', () => {
  it('creates a matched fill and moves the Stardust to the buyer as pending, not free', async () => {
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    const res = await engine.placeBid({ address: BUYER, ...signed }, NOW);

    expect(res.fills).toHaveLength(1);
    const [fill] = await fills();
    expect(fill).toMatchObject({ status: 'matched', msd: '1000000', price_micro: '30000', cost_micro: '30000000', buyer: BUYER, seller: SELLER });
    expect(fill!.deadline).toEqual(new Date(NOW.getTime() + 600_000));
    expect(fill!.trade_id).toMatch(/^0x[0-9a-f]{64}$/);

    expect(await account(db, SELLER)).toMatchObject({ free: 4_000_000n, reserved: 0n });
    expect(await account(db, BUYER)).toMatchObject({ free: 0n, pending: 1_000_000n });
    // The buyer's USDC stays held for exactly the fill's cost until settlement.
    expect((await usdcAccount(db, BUYER)).hold).toBe(30_000_000n);
    expect(engine.depth(5)).toEqual({ asks: [], bids: [] });
    expect(await db.tx((tx) => ledgerTotal(tx))).toBe(5_000_000n);
  });

  it('fills at the resting price and holds only that cost', async () => {
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    const signed = await signedBid(bob, 1_000_000n, 31_000n, NOW);
    await engine.placeBid({ address: BUYER, ...signed }, NOW);
    expect((await fills())[0]).toMatchObject({ price_micro: '30000', cost_micro: '30000000' });
    expect((await usdcAccount(db, BUYER)).hold).toBe(30_000_000n);
  });

  it('keeps a partially filled bid resting with a hold for the remainder', async () => {
    await engine.placeAsk({ address: SELLER, msd: 400_000n, priceMicro: 30_000n }, NOW);
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    await engine.placeBid({ address: BUYER, ...signed }, NOW);
    expect(engine.depth(5).bids).toEqual([[30_000n, 600_000n]]);
    // 12 USDC for the fill, 18 USDC plus slack still behind the resting remainder.
    expect((await usdcAccount(db, BUYER)).hold).toBe(12_000_000n + 18_000_000n + SLACK);
  });

  it('cancels the unfilled remainder of an immediate-or-cancel bid and releases its hold', async () => {
    await engine.placeAsk({ address: SELLER, msd: 400_000n, priceMicro: 30_000n }, NOW);
    const signed = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    const res = await engine.placeBid({ address: BUYER, ...signed, ioc: true }, NOW);
    expect(res.fills).toHaveLength(1);
    expect(engine.depth(5).bids).toEqual([]);
    expect((await usdcAccount(db, BUYER)).hold).toBe(12_000_000n);
    const orders = await db.query<{ status: string; filled_msd: string }>(`select status, filled_msd from orders where side = 'bid'`);
    expect(orders).toEqual([{ status: 'cancelled', filled_msd: '400000' }]);
  });

  it('lets an incoming ask hit a resting bid at the bid’s price', async () => {
    const signed = await signedBid(bob, 1_000_000n, 31_000n, NOW);
    await engine.placeBid({ address: BUYER, ...signed }, NOW);
    const res = await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n, ioc: true }, NOW);
    expect(res.fills).toEqual([expect.objectContaining({ msd: 1_000_000n, priceMicro: 31_000n })]);
    expect((await usdcAccount(db, BUYER)).hold).toBe(31_000_000n);
    expect(await account(db, SELLER)).toMatchObject({ free: 4_000_000n, reserved: 0n });
  });

  it('refuses an order that would trade with the same user', async () => {
    await giveUsdc(SELLER, 100_000_000n);
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    const signed = await signedBid(alice, 1_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: SELLER, ...signed }, NOW))).toBe('SELF_TRADE');
    expect((await usdcAccount(db, SELLER)).hold).toBe(0n);
    expect(engine.depth(5).asks).toEqual([[30_000n, 1_000_000n]]);
  });

  it('never fills more than an ask holds under concurrent bids', async () => {
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    const bids = await Promise.all(Array.from({ length: 20 }, () => signedBid(bob, 100_000n, 30_000n, NOW)));
    await Promise.all(bids.map((signed) => engine.placeBid({ address: BUYER, ...signed, ioc: true }, NOW)));
    const all = await fills();
    expect(all.reduce((sum, f) => sum + BigInt(f.msd), 0n)).toBe(1_000_000n);
    expect(all).toHaveLength(10);
    expect(await account(db, SELLER)).toMatchObject({ free: 4_000_000n, reserved: 0n });
    expect((await usdcAccount(db, BUYER)).hold).toBe(30_000_000n);
  });

  it('stops matching when the hourly settlement cap would be exceeded', async () => {
    engine = await start({ hourlyCapMicro: 40_000_000n });
    await engine.placeAsk({ address: SELLER, msd: 2_000_000n, priceMicro: 30_000n }, NOW);
    const first = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    await engine.placeBid({ address: BUYER, ...first, ioc: true }, NOW);
    const second = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: BUYER, ...second, ioc: true }, NOW))).toBe('CAP');
    // The refused order left no trace: the ask is intact and no USDC is held for it.
    expect(engine.depth(5).asks).toEqual([[30_000n, 1_000_000n]]);
    expect((await usdcAccount(db, BUYER)).hold).toBe(30_000_000n);
    expect(await fills()).toHaveLength(1);
  });
});

describe('halts, closing and restarts', () => {
  it('rejects new orders while halted but still allows cancelling', async () => {
    const { orderId } = await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    await halt(db, 'test');
    expect(await code(engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW))).toBe('HALTED');
    await engine.cancel(orderId, SELLER);
    expect(await account(db, SELLER)).toMatchObject({ free: 5_000_000n });
  });

  it('rejects a bid the buyer has already cancelled or used on-chain, before it can take any listing', async () => {
    const seen: string[] = [];
    engine = await start({
      bidFilledMsd: async (digest) => {
        seen.push(digest);
        return seen.length === 1 ? 1_000_000n : 0n;
      },
    });
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    const dead = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: BUYER, ...dead, ioc: true }, NOW))).toBe('BID_USED');
    expect(engine.depth(5).asks).toHaveLength(1);
    expect(await fills()).toEqual([]);

    const live = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    expect((await engine.placeBid({ address: BUYER, ...live, ioc: true }, NOW)).fills).toHaveLength(1);
    expect(seen).toHaveLength(2);
  });

  it('rejects resting bids when they are switched off, but accepts immediate ones', async () => {
    engine = await start({ restingBidsEnabled: false });
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    const resting = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    expect(await code(engine.placeBid({ address: BUYER, ...resting }, NOW))).toBe('RESTING_DISABLED');
    const immediate = await signedBid(bob, 1_000_000n, 30_000n, NOW);
    expect((await engine.placeBid({ address: BUYER, ...immediate, ioc: true }, NOW)).fills).toHaveLength(1);
  });

  it('cancels only one user’s bids, leaving their asks and other users alone', async () => {
    await giveStardust(BUYER, 1_000_000n);
    await giveUsdc(addr(carol), 100_000_000n);
    await engine.placeAsk({ address: BUYER, msd: 1_000_000n, priceMicro: 40_000n }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 20_000n, NOW)) }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 21_000n, NOW)) }, NOW);
    await engine.placeBid({ address: addr(carol), ...(await signedBid(carol, 1_000_000n, 19_000n, NOW)) }, NOW);

    expect(await engine.cancelAllBids(BUYER)).toBe(2);
    expect(engine.depth(5)).toEqual({ asks: [[40_000n, 1_000_000n]], bids: [[19_000n, 1_000_000n]] });
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);
  });

  it('cancels everything and refuses new orders once closed', async () => {
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 20_000n, NOW)) }, NOW);
    expect(await engine.close()).toBe(2);
    expect(engine.depth(5)).toEqual({ asks: [], bids: [] });
    expect(await account(db, SELLER)).toMatchObject({ free: 5_000_000n, reserved: 0n });
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);
    expect(await code(engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW))).toBe('CLOSED');
    // Still closed after a restart.
    expect(await code((await start()).placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW))).toBe('CLOSED');
  });

  it('rebuilds an identical book after a restart, keeping time priority', async () => {
    await giveStardust(addr(carol), 1_000_000n);
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    await engine.placeAsk({ address: addr(carol), msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 300_000n, 30_000n, NOW)) }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 20_000n, NOW)) }, NOW);
    const before = engine.depth(5);

    const restarted = await start();
    expect(restarted.depth(5)).toEqual(before);
    const res = await restarted.placeBid({ address: BUYER, ...(await signedBid(bob, 100_000n, 30_000n, NOW)), ioc: true }, NOW);
    const sellers = await db.query<{ seller: string }>('select seller from fills order by created_at desc, id limit 1');
    expect(res.fills).toHaveLength(1);
    expect(sellers[0]!.seller).toBe(SELLER);
  });

  it('notifies listeners when the book changes', async () => {
    let changes = 0;
    const off = engine.onChange(() => changes++);
    const { orderId } = await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    await engine.cancel(orderId, SELLER);
    expect(changes).toBe(2);
    off();
    await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 30_000n }, NOW);
    expect(changes).toBe(2);
  });
});

describe('bids that are no longer backed', () => {
  it('cancels the resting bids of a buyer with a withdrawal pending or a frozen account, and nobody else’s', async () => {
    await giveUsdc(addr(carol), 500_000_000n);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 29_000n, NOW)) }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 28_000n, NOW)) }, NOW);
    await engine.placeBid({ address: addr(carol), ...(await signedBid(carol, 1_000_000n, 27_000n, NOW)) }, NOW);
    expect(await engine.cancelUnbackedBids()).toBe(0);

    // What a crash leaves behind: the flag is committed, the cancellation never ran.
    await db.query('update usdc_accounts set withdraw_pending = true where address = $1', [BUYER]);
    engine = await start();
    expect(engine.depth(5).bids).toHaveLength(3);
    expect(await engine.cancelUnbackedBids()).toBe(2);
    expect(engine.depth(5).bids).toEqual([[27_000n, 1_000_000n]]);
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);

    await db.query('update usdc_accounts set frozen = true where address = $1', [addr(carol)]);
    expect(await engine.cancelUnbackedBids()).toBe(1);
    expect(engine.depth(5).bids).toEqual([]);
  });

  it('cancels a resting bid by its digest when the buyer cancels it on-chain', async () => {
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 29_000n, NOW)) }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 28_000n, NOW)) }, NOW);
    const rows = await db.query<{ bid_digest: string }>(`select bid_digest from orders where price_micro = 29000`);
    expect(await engine.cancelBidByDigest(rows[0]!.bid_digest.toUpperCase().replace('0X', '0x'))).toBe(1);
    expect(engine.depth(5).bids).toEqual([[28_000n, 1_000_000n]]);
    expect((await usdcAccount(db, BUYER)).hold).toBe(28_000_000n + SLACK);
    expect(await engine.cancelBidByDigest(rows[0]!.bid_digest)).toBe(0);
    expect(await engine.cancelBidByDigest(`0x${'00'.repeat(32)}`)).toBe(0);
  });
});

describe('a slow answer from the chain while a bid is being checked', () => {
  it('does not hold up anyone else’s order or cancellation', async () => {
    let answer!: (filled: bigint) => void;
    let asked = 0;
    engine = await start({
      bidFilledMsd: () => {
        asked++;
        return new Promise<bigint>((resolve) => (answer = resolve));
      },
    });
    const { orderId } = await engine.placeAsk({ address: SELLER, msd: 1_000_000n, priceMicro: 31_000n }, NOW);
    const slow = engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 29_000n, NOW)) }, NOW);
    await new Promise((r) => setTimeout(r, 50));
    expect(asked).toBe(1);

    const cancelled = await Promise.race([
      engine.cancel(orderId, SELLER).then(() => 'cancelled'),
      new Promise((r) => setTimeout(() => r('blocked'), 1_000)),
    ]);
    expect(cancelled).toBe('cancelled');

    answer(0n);
    await slow;
    expect(engine.depth(5).bids).toEqual([[29_000n, 1_000_000n]]);
  });

  it('still refuses the bid if trading halted while the chain was being asked', async () => {
    let answer!: (filled: bigint) => void;
    engine = await start({ bidFilledMsd: () => new Promise<bigint>((resolve) => (answer = resolve)) });
    const slow = code(engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000_000n, 29_000n, NOW)) }, NOW));
    await new Promise((r) => setTimeout(r, 50));
    await halt(db, 'test');
    answer(0n);
    expect(await slow).toBe('HALTED');
    expect(engine.depth(5).bids).toEqual([]);
    expect((await usdcAccount(db, BUYER)).hold).toBe(0n);
  });
});
