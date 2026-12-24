import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Bid } from '@sm/core';
import type { Db } from '../src/db/client';
import { settlePending } from '../src/chain/settler';
import { Engine } from '../src/engine';
import { credit } from '../src/ledger';
import { startChain, type Chain } from './helpers/anvil';
import { account, memoryDb } from './helpers/db';
import { usdcAccount } from './helpers/fills';

let chain: Chain;
let db: Db;
let buyer: string;
let seller: string;
const noop = { async onDeposited() {}, async onWithdrawn() {}, async onWithdrawRequested() {} };

const startEngine = () => Engine.start(db, { chainId: chain.chainId, vault: chain.vaultAddress, hourlyCapMicro: 10_000_000_000n });

async function bid(maxMsd: bigint, priceMicro: bigint): Promise<{ bid: Bid; sig: `0x${string}` }> {
  const b: Bid = {
    buyer: chain.buyer.address,
    maxMsd,
    priceMicro,
    expiry: (await chain.chainNow()) + 86_400n,
    nonce: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
  };
  return { bid: b, sig: await chain.signBid(chain.buyer, b) };
}

beforeAll(async () => {
  chain = await startChain();
  buyer = chain.buyer.address.toLowerCase();
  seller = chain.seller.address.toLowerCase();
});
afterAll(() => chain?.stop());

beforeEach(async () => {
  db = await memoryDb();
  const onChain = await chain.vault.balanceOf(chain.buyer.address);
  if (onChain < 200_000_000n) await chain.fund(chain.buyer, 200_000_000n - onChain);
  await db.query(`insert into kv (key, value) values ('vault_block', $1::jsonb)`, [JSON.stringify((await chain.publicClient.getBlockNumber()).toString())]);
  await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, $2)`, [buyer, await chain.vault.balanceOf(chain.buyer.address)]);
  await db.tx((tx) => credit(tx, seller, 2_000_000n));
});

describe('engine and settlement together', () => {
  it('settles a real engine match end to end', async () => {
    const engine = await startEngine();
    const sellerUsdcBefore = await chain.usdcBalance(seller);
    await engine.placeAsk({ address: seller, msd: 1_000_000n, priceMicro: 30_000n }, new Date());
    await engine.placeBid({ address: buyer, ...(await bid(1_000_000n, 31_000n)), ioc: true }, new Date());

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await chain.usdcBalance(seller)) - sellerUsdcBefore).toBe(29_850_000n);
    expect(await account(db, buyer)).toMatchObject({ pending: 0n, sending: 995_000n });
    expect((await usdcAccount(db, buyer)).hold).toBe(0n);
  });

  it('resumes a matched fill after a restart and settles it exactly once', async () => {
    const engine = await startEngine();
    await engine.placeAsk({ address: seller, msd: 2_000_000n, priceMicro: 30_000n }, new Date());
    await engine.placeBid({ address: buyer, ...(await bid(1_000_000n, 30_000n)), ioc: true }, new Date());
    const before = engine.depth(5);
    const sellerUsdcBefore = await chain.usdcBalance(seller);

    // The process dies here. A new one starts from the same database.
    const restarted = await startEngine();
    expect(restarted.depth(5)).toEqual(before);
    expect(await db.query(`select 1 from fills where status = 'matched'`)).toHaveLength(1);

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 0, reversed: 0 });
    expect((await chain.usdcBalance(seller)) - sellerUsdcBefore).toBe(29_850_000n);
    expect(await db.query(`select 1 from fills where status = 'settled'`)).toHaveLength(1);
  });

  it('still settles a match when the buyer’s other bids are cancelled right after it', async () => {
    const engine = await startEngine();
    await engine.placeAsk({ address: seller, msd: 1_000_000n, priceMicro: 30_000n }, new Date());
    await engine.placeBid({ address: buyer, ...(await bid(1_000_000n, 20_000n)) }, new Date());
    await engine.placeBid({ address: buyer, ...(await bid(1_000_000n, 30_000n)), ioc: true }, new Date());

    // What the server does when it sees the buyer start a slow withdrawal.
    expect(await engine.cancelAllBids(buyer)).toBe(1);
    expect(engine.depth(5).bids).toEqual([]);
    expect((await usdcAccount(db, buyer)).hold).toBe(30_000_000n);

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await usdcAccount(db, buyer)).hold).toBe(0n);
  });
});
