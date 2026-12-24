import { beforeEach, describe, expect, it } from 'vitest';
import { costMicro } from '@sm/core';
import type { Db } from '../src/db/client';
import { Engine, EngineError } from '../src/engine';
import { credit } from '../src/ledger';
import { memoryDb } from './helpers/db';
import { addr, alice, bob, carol, signedBid, TEST_CHAIN_ID, TEST_VAULT } from './helpers/bids';
import { usdcAccount } from './helpers/fills';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const SELLER = addr(alice);
const BUYER = addr(bob);
let db: Db;
let engine: Engine;

async function giveUsdc(address: string, micro: bigint) {
  await db.query(
    `insert into usdc_accounts (address, vault_micro) values ($1, $2)
     on conflict (address) do update set vault_micro = usdc_accounts.vault_micro + $2`,
    [address, micro],
  );
}
beforeEach(async () => {
  db = await memoryDb();
  engine = await Engine.start(db, { chainId: TEST_CHAIN_ID, vault: TEST_VAULT, hourlyCapMicro: 10_000_000_000n });
});

async function giveStardust(address: string, msd: bigint) {
  await db.tx((tx) => credit(tx, address, msd));
}
async function code(p: Promise<unknown>): Promise<string> {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(EngineError);
  return (err as EngineError).code;
}
async function paid(): Promise<{ micro: bigint; msd: bigint; count: number }> {
  const row = (await db.query<{ micro: string; msd: string; count: string }>(
    'select coalesce(sum(cost_micro), 0) as micro, coalesce(sum(msd), 0) as msd, count(*) as count from fills',
  ))[0]!;
  return { micro: BigInt(row.micro), msd: BigInt(row.msd), count: Number(row.count) };
}
async function orderOf(id: string) {
  return (await db.query<{ status: string; msd: string; filled_msd: string; hold_micro: string }>(
    'select status, msd, filled_msd, hold_micro from orders where id = $1', [id],
  ))[0]!;
}

/**
 * Before sizes came in lots, each fill's cost was rounded up on its own. Measured then:
 *  - 300 asks of 1.001 Stardust at 0.0001 USDC, bought in one order, cost 30,300 micro-USDC
 *    against a signed limit of 30,030;
 *  - a resting bid for 1,200 Stardust at 0.0301 USDC backed by exactly its hold, sold into by
 *    1,198 asks of 1.001 Stardust, was 79 micro-USDC short for its last 0.802 Stardust, and every
 *    seller who then crossed it was refused with "Not enough USDC in the vault".
 */
describe('order sizes', () => {
  it('refuses a size that is not a step of 0.01 Stardust, for asks and for bids', async () => {
    await giveStardust(SELLER, 5_000_000n);
    await giveUsdc(BUYER, 100_000_000n);
    expect(await code(engine.placeAsk({ address: SELLER, msd: 1_001n, priceMicro: 100n }, NOW))).toBe('BAD_SIZE');
    expect(await code(engine.placeAsk({ address: SELLER, msd: 990n, priceMicro: 100n }, NOW))).toBe('BAD_SIZE');
    expect(await code(engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_001n, 30_100n, NOW)) }, NOW))).toBe('BAD_SIZE');
    expect(await db.query('select 1 from orders')).toHaveLength(0);
    await engine.placeAsk({ address: SELLER, msd: 1_010n, priceMicro: 100n }, NOW);
  });
});

describe('what a bid is charged', () => {
  it('is exactly its Stardust at each ask’s price however many awkward asks fill it, at the lowest tick', async () => {
    const PRICE = 100n;
    const N = 300n;
    await giveUsdc(BUYER, 10_000_000n);
    await giveStardust(SELLER, 5_000_000n);
    for (let i = 0n; i < N; i++) await engine.placeAsk({ address: SELLER, msd: 1_010n, priceMicro: PRICE }, NOW);

    const signed = await signedBid(bob, N * 1_010n, PRICE, NOW);
    const res = await engine.placeBid({ address: BUYER, ...signed, ioc: true }, NOW);
    expect(res.fills).toHaveLength(300);
    const total = await paid();
    expect(total.msd).toBe(303_000n);
    // 303 Stardust at 0.0001 USDC: 30,300 micro-USDC, the signed limit, with nothing added.
    expect(total.micro).toBe(30_300n);
    expect(total.micro).toBe(costMicro(signed.bid.maxMsd, signed.bid.priceMicro));
    expect(await usdcAccount(db, BUYER)).toMatchObject({ hold: 30_300n });
  }, 60_000);

  it('never exceeds the signed price when a resting bid is filled in pieces at mixed sizes', async () => {
    const MAX = 50_000n;
    const PRICE = 30_100n;
    await giveUsdc(BUYER, costMicro(MAX, PRICE) + 1_000n);
    await giveStardust(SELLER, 5_000_000n);
    const { orderId } = await engine.placeBid({ address: BUYER, ...(await signedBid(bob, MAX, PRICE, NOW)) }, NOW);

    let sold = 0n;
    for (const msd of [1_010n, 1_990n, 1_230n, 3_330n, 1_070n, 9_990n, 1_110n]) {
      await engine.placeAsk({ address: SELLER, msd, priceMicro: PRICE, ioc: true }, NOW);
      sold += msd;
      const total = await paid();
      expect(total.msd).toBe(sold);
      expect(total.micro * 1_000n).toBe(sold * PRICE);
      // What the order still holds always covers its remainder.
      expect(BigInt((await orderOf(orderId)).hold_micro)).toBeGreaterThanOrEqual(costMicro(MAX - sold, PRICE));
    }
  });
});

describe('a resting bid can always fill its remainder', () => {
  it('fills to the end with exactly its hold in the vault, through many odd-sized asks', async () => {
    const MAX = 404_000n; // 400 asks of 1.01 Stardust
    const PRICE = 30_100n;
    const SLACK = 1_000n;
    await giveUsdc(BUYER, costMicro(MAX, PRICE) + SLACK);
    await giveStardust(SELLER, 5_000_000n);
    const { orderId } = await engine.placeBid({ address: BUYER, ...(await signedBid(bob, MAX, PRICE, NOW)) }, NOW);
    expect(await usdcAccount(db, BUYER)).toMatchObject({ vault: costMicro(MAX, PRICE) + SLACK, hold: costMicro(MAX, PRICE) + SLACK });

    let left = MAX;
    while (left > 0n) {
      const res = await engine.placeAsk({ address: SELLER, msd: 1_010n, priceMicro: PRICE, ioc: true }, NOW);
      const got = res.fills.reduce((sum, f) => sum + f.msd, 0n);
      expect(got).toBe(1_010n);
      left -= got;
    }

    expect(await orderOf(orderId)).toMatchObject({ status: 'filled', filled_msd: MAX.toString(), hold_micro: '0' });
    const total = await paid();
    expect(total.micro).toBe(costMicro(MAX, PRICE));
    // Only the fills' cost stays held; the spare 0.001 USDC is free again.
    expect(await usdcAccount(db, BUYER)).toMatchObject({ hold: costMicro(MAX, PRICE) });
    expect(engine.depth(5)).toEqual({ asks: [], bids: [] });
  }, 60_000);
});

describe('remainders under 1 Stardust', () => {
  it('cancels what is left of a resting ask, returning the Stardust, so no dust stays on the book', async () => {
    await giveStardust(SELLER, 5_000n);
    await giveUsdc(BUYER, 10_000_000n);
    const ask = await engine.placeAsk({ address: SELLER, msd: 1_500n, priceMicro: 30_000n }, NOW);
    await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_000n, 30_000n, NOW)), ioc: true }, NOW);

    expect(await orderOf(ask.orderId)).toMatchObject({ status: 'cancelled', filled_msd: '1000' });
    expect(engine.depth(5)).toEqual({ asks: [], bids: [] });
    const seller = (await db.query<{ free_msd: string; reserved_msd: string }>(
      'select free_msd, reserved_msd from stardust_accounts where address = $1', [SELLER],
    ))[0]!;
    expect(seller).toMatchObject({ free_msd: '4000', reserved_msd: '0' });
  });

  it('cancels what is left of a resting bid and releases its hold', async () => {
    await giveStardust(SELLER, 5_000n);
    await giveUsdc(BUYER, 10_000_000n);
    const bid = await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_500n, 30_000n, NOW)) }, NOW);
    await engine.placeAsk({ address: SELLER, msd: 1_000n, priceMicro: 30_000n }, NOW);

    expect(await orderOf(bid.orderId)).toMatchObject({ status: 'cancelled', filled_msd: '1000', hold_micro: '0' });
    expect(await usdcAccount(db, BUYER)).toMatchObject({ hold: 30_000n });
    expect(engine.depth(5)).toEqual({ asks: [], bids: [] });
  });

  it('does not rest an incoming remainder, and the book survives a restart the same', async () => {
    await giveStardust(SELLER, 5_000n);
    await giveStardust(addr(carol), 5_000n);
    await giveUsdc(BUYER, 10_000_000n);
    await engine.placeAsk({ address: SELLER, msd: 1_000n, priceMicro: 30_000n }, NOW);
    await engine.placeAsk({ address: addr(carol), msd: 3_000n, priceMicro: 31_000n }, NOW);
    const bid = await engine.placeBid({ address: BUYER, ...(await signedBid(bob, 1_500n, 30_000n, NOW)) }, NOW);

    expect(bid.fills).toEqual([expect.objectContaining({ msd: 1_000n, priceMicro: 30_000n })]);
    expect(await orderOf(bid.orderId)).toMatchObject({ status: 'cancelled', filled_msd: '1000', hold_micro: '0' });
    const depth = { asks: [[31_000n, 3_000n]], bids: [] };
    expect(engine.depth(5)).toEqual(depth);
    const restarted = await Engine.start(db, { chainId: TEST_CHAIN_ID, vault: TEST_VAULT, hourlyCapMicro: 10_000_000_000n });
    expect(restarted.depth(5)).toEqual(depth);
  });
});
