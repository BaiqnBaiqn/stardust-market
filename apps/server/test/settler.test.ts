import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { loadTrades, settlePending } from '../src/chain/settler';
import { haltState } from '../src/halts';
import { restrictedVault, startChain, type Chain } from './helpers/anvil';
import { account, memoryDb, systemBalance } from './helpers/db';
import { fillStatus, seedMatchedFill, isFrozen, usdcAccount } from './helpers/fills';

let chain: Chain;
let db: Db;
let buyer: string;
let seller: string;
const noop = { async onDeposited() {}, async onWithdrawn() {}, async onWithdrawRequested() {} };

beforeAll(async () => {
  chain = await startChain();
  buyer = chain.buyer.address.toLowerCase();
  seller = chain.seller.address.toLowerCase();
});
afterAll(() => chain?.stop());

beforeEach(async () => {
  db = await memoryDb();
  await db.query(`insert into kv (key, value) values ('vault_block', $1::jsonb)`, [JSON.stringify((await chain.publicClient.getBlockNumber()).toString())]);
  // Top the buyer's vault balance up to 200 USDC and mirror exactly that.
  const onChain = await chain.vault.balanceOf(chain.buyer.address);
  if (onChain < 200_000_000n) await chain.fund(chain.buyer, 200_000_000n - onChain);
  await chain.vault.syncEvents(db, noop);
  await db.query(
    `insert into usdc_accounts (address, vault_micro) values ($1, $2) on conflict (address) do update set vault_micro = $2`,
    [buyer, await chain.vault.balanceOf(chain.buyer.address)],
  );
});

const inTenMinutes = () => new Date(Date.now() + 600_000);
const farExpiry = async () => (await chain.chainNow()) + 86_400n;

describe('settlePending', () => {
  it('settles a matched fill: seller paid in USDC, buyer credited Stardust net of the fee', async () => {
    const sellerUsdcBefore = await chain.usdcBalance(seller);
    const buyerVaultBefore = (await usdcAccount(db, buyer)).vault;
    const { fillId, cost } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    expect(cost).toBe(30_000_000n);

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });

    const fill = await fillStatus(db, fillId);
    expect(fill.status).toBe('settled');
    expect(fill.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
    // USDC: seller's wallet gets cost minus 0.5%; buyer's mirrored balance and hold drop by cost.
    expect((await chain.usdcBalance(seller)) - sellerUsdcBefore).toBe(29_850_000n);
    expect(await usdcAccount(db, buyer)).toEqual({ vault: buyerVaultBefore - cost, hold: 0n });
    expect(await chain.vault.balanceOf(chain.buyer.address)).toBe(buyerVaultBefore - cost);
    // Stardust: the buyer's 995,000 msd was freed and immediately queued for auto-withdrawal.
    expect(await account(db, buyer)).toMatchObject({ pending: 0n, free: 0n, sending: 995_000n });
    expect(await systemBalance(db, 'fee')).toBe(5_000n);
    expect(await account(db, seller)).toMatchObject({ reserved: 0n, free: 0n });
    const sends = await db.query<{ address: string; msd: string }>('select address, msd from sends');
    expect(sends).toEqual([{ address: buyer, msd: '995000' }]);
  });

  it('reverses a fill whose deadline has passed, without submitting it', async () => {
    const sellerUsdcBefore = await chain.usdcBalance(seller);
    const { fillId } = await seedMatchedFill(db, chain, { deadline: new Date(Date.now() - 120_000), bidExpiry: await farExpiry() });

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 0, reversed: 1 });

    expect((await fillStatus(db, fillId)).status).toBe('reversed');
    expect(await account(db, seller)).toMatchObject({ free: 1_000_000n, reserved: 0n });
    expect(await account(db, buyer)).toMatchObject({ pending: 0n, free: 0n });
    expect((await usdcAccount(db, buyer)).hold).toBe(0n);
    expect(await chain.usdcBalance(seller)).toBe(sellerUsdcBefore);
    expect(await systemBalance(db, 'fee')).toBe(0n);
  });

  it('settles the good trades in a batch and reverses the bad one at once without halting the market', async () => {
    const good1 = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    const bad = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: (await chain.chainNow()) - 10n });
    const good2 = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });

    const result = await settlePending(db, chain.vault, new Date());
    expect(result).toMatchObject({ settled: 2, reversed: 1 });
    expect(result.failedBuyers).toEqual([buyer]);

    expect((await fillStatus(db, good1.fillId)).status).toBe('settled');
    expect((await fillStatus(db, good2.fillId)).status).toBe('settled');
    // Nothing was broadcast for it, so the seller gets their Stardust back straight away.
    expect((await fillStatus(db, bad.fillId)).status).toBe('reversed');
    expect(await isFrozen(db, buyer)).toBe(false);
    const rows = await db.query<{ settle_error: string }>('select settle_error from fills where id = $1', [bad.fillId]);
    expect(rows[0]!.settle_error).toBe('Expired');
    expect((await haltState(db)).halted).toBe(false);
  });

  it('does not let a buyer halt the market by cancelling their bid on-chain after a match', async () => {
    const { vaultAbi } = await import('@sm/core');
    const { foundry } = await import('viem/chains');
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    const [trade] = await loadTrades(db, [fillId]);
    const hash = await chain.wallet(chain.buyer).writeContract({
      address: chain.vaultAddress, abi: vaultAbi, functionName: 'cancelBid', args: [trade!.bid], account: chain.buyer, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash });

    const first = await settlePending(db, chain.vault, new Date());
    expect(first).toMatchObject({ settled: 0, reversed: 1, failedBuyers: [buyer] });
    expect((await haltState(db)).halted).toBe(false);

    // The seller is made whole at once, and the buyer cannot do it again until we have looked.
    expect((await fillStatus(db, fillId)).status).toBe('reversed');
    expect(await account(db, seller)).toMatchObject({ free: 1_000_000n });
    expect((await usdcAccount(db, buyer)).hold).toBe(0n);
    expect(await isFrozen(db, buyer)).toBe(true);
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 0, reversed: 0, failedBuyers: [] });
  });

  it('never reverses a settled fill because one read of the chain lagged behind another', async () => {
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    await chain.vault.settle(await loadTrades(db, [fillId]));
    await db.query(`update fills set deadline = now() - interval '2 minutes' where id = $1`, [fillId]);

    // A node that has not caught up says "not used" when asked at its own tip.
    const lagging = new Proxy(chain.vault, {
      get(target, prop, receiver) {
        if (prop === 'tradeUsed') return (id: `0x${string}`, block?: bigint) => (block === undefined ? Promise.resolve(false) : target.tradeUsed(id, block));
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect(await settlePending(db, lagging, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, fillId)).status).toBe('settled');
    expect(await account(db, seller)).toMatchObject({ free: 0n });
  });

  it('halts when the contract rejects a settlement for a reason no user controls', async () => {
    const { vaultAbi } = await import('@sm/core');
    const { foundry } = await import('viem/chains');
    const setPaused = async (fn: 'pause' | 'unpause') => {
      const hash = await chain.wallet(chain.owner).writeContract({ address: chain.vaultAddress, abi: vaultAbi, functionName: fn, account: chain.owner, chain: foundry });
      await chain.publicClient.waitForTransactionReceipt({ hash });
    };
    await setPaused('pause');
    try {
      const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
      expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 0, reversed: 0, failedBuyers: [] });
      expect((await haltState(db)).halted).toBe(true);
      expect((await fillStatus(db, fillId)).status).toBe('matched');
    } finally {
      await setPaused('unpause');
    }
  });

  it('fails only that fill, and freezes that buyer’s USDC, when their on-chain balance is short', async () => {
    const { vaultAbi } = await import('@sm/core');
    const { foundry } = await import('viem/chains');
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });

    // The buyer's funds leave the vault without the mirror hearing about it.
    const onChain = await chain.vault.balanceOf(chain.buyer.address);
    const deadline = (await chain.chainNow()) + 600n;
    const nonce = BigInt(Date.now());
    const sig = await chain.vault.signWithdrawal(chain.buyer.address, onChain, nonce, deadline);
    const hash = await chain.wallet(chain.buyer).writeContract({
      address: chain.vaultAddress, abi: vaultAbi, functionName: 'withdrawWithSig', args: [onChain, nonce, deadline, sig], account: chain.buyer, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash });

    const result = await settlePending(db, chain.vault, new Date());
    expect(result).toMatchObject({ settled: 0, reversed: 1, failedBuyers: [buyer] });
    expect((await haltState(db)).halted).toBe(false);
    expect((await fillStatus(db, fillId)).status).toBe('reversed');
    // The mirror is left alone (overwriting it mid-stream could double-count events); the
    // account is frozen for the owner to reconcile, and nothing new can be held against it.
    const rows = await db.query<{ frozen: boolean }>('select frozen from usdc_accounts where address = $1', [buyer]);
    expect(rows[0]!.frozen).toBe(true);
    const { holdUsdc, InsufficientUsdc } = await import('../src/chain/vault');
    await expect(db.tx((tx) => holdUsdc(tx, buyer, 1n))).rejects.toBeInstanceOf(InsufficientUsdc);
  });

  it('halts on a bad signature, which no buyer can cause after their bid was accepted', async () => {
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    await db.query(
      `update orders set bid_sig = $2 where id = (select bid_order_id from fills where id = $1)`,
      [fillId, `0x${'11'.repeat(32)}${'22'.repeat(32)}1b`],
    );
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 0, failedBuyers: [] });
    expect((await haltState(db)).halted).toBe(true);
  });

  it('judges the deadline by the chain’s clock, not ours', async () => {
    // Our clock claims the deadline passed a minute ago, but the chain has not reached it.
    const deadline = new Date((Number(await chain.chainNow()) + 300) * 1000);
    const { fillId } = await seedMatchedFill(db, chain, { deadline, bidExpiry: await farExpiry() });
    const ourClock = new Date(deadline.getTime() + 60_000);
    expect(await settlePending(db, chain.vault, ourClock)).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, fillId)).status).toBe('settled');
  });

  it('settles each fill exactly once when run twice', async () => {
    const sellerUsdcBefore = await chain.usdcBalance(seller);
    await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 0, reversed: 0 });
    expect((await chain.usdcBalance(seller)) - sellerUsdcBefore).toBe(29_850_000n);
  });

  it('finalises, without resubmitting, a fill that settled on-chain before a crash', async () => {
    const sellerUsdcBefore = await chain.usdcBalance(seller);
    const { fillId, cost } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    const buyerVaultBefore = (await usdcAccount(db, buyer)).vault;

    // Simulate the crash: the transaction lands but the database never hears about it.
    const trades = await (await import('../src/chain/settler')).loadTrades(db, [fillId]);
    await chain.vault.settle(trades);
    expect((await fillStatus(db, fillId)).status).toBe('matched');

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, fillId)).status).toBe('settled');
    expect((await chain.usdcBalance(seller)) - sellerUsdcBefore).toBe(29_850_000n);
    expect(await usdcAccount(db, buyer)).toEqual({ vault: buyerVaultBefore - cost, hold: 0n });
    expect((await haltState(db)).halted).toBe(false);
  });

  it('does not reverse an expired fill that actually settled on-chain', async () => {
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    const trades = await (await import('../src/chain/settler')).loadTrades(db, [fillId]);
    await chain.vault.settle(trades);
    // The database deadline passes before the server notices.
    await db.query(`update fills set deadline = now() - interval '1 minute' where id = $1`, [fillId]);

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, fillId)).status).toBe('settled');
    expect(await account(db, seller)).toMatchObject({ free: 0n });
  });

  it('credits the seller’s vault balance when the token refuses to pay them directly', async () => {
    const { mockUsdcAbi } = await import('./helpers/anvil');
    const { foundry } = await import('viem/chains');
    const setBlocked = async (blocked: boolean) => {
      const hash = await chain.wallet(chain.owner).writeContract({
        address: chain.usdc, abi: mockUsdcAbi, functionName: 'setBlocked', args: [chain.seller.address, blocked], account: chain.owner, chain: foundry,
      });
      await chain.publicClient.waitForTransactionReceipt({ hash });
    };
    await setBlocked(true);
    try {
      const before = (await usdcAccount(db, seller)).vault;
      await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
      expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
      expect((await usdcAccount(db, seller)).vault - before).toBe(29_850_000n);
    } finally {
      await setBlocked(false);
    }
  });
});

describe('a seller credited inside the contract who withdraws before the fill is finalised', () => {
  it('halts and freezes the seller instead of leaving them a balance the contract no longer holds', async () => {
    const { mockUsdcAbi } = await import('./helpers/anvil');
    const { vaultAbi } = await import('@sm/core');
    const { foundry } = await import('viem/chains');
    const { holdUsdc, InsufficientUsdc } = await import('../src/chain/vault');
    const setBlocked = async (blocked: boolean) => {
      const hash = await chain.wallet(chain.owner).writeContract({
        address: chain.usdc, abi: mockUsdcAbi, functionName: 'setBlocked', args: [chain.seller.address, blocked], account: chain.owner, chain: foundry,
      });
      await chain.publicClient.waitForTransactionReceipt({ hash });
    };

    // The token refuses to pay the seller, so the contract credits them; then we crash.
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    await setBlocked(true);
    try {
      await chain.vault.settle(await loadTrades(db, [fillId]));
    } finally {
      await setBlocked(false);
    }
    // The seller takes that credit out. The books have never heard of it.
    const credit = await chain.vault.balanceOf(seller);
    expect(credit).toBeGreaterThan(0n);
    const deadline = (await chain.chainNow()) + 600n;
    const nonce = BigInt(Date.now());
    const sig = await chain.vault.signWithdrawal(chain.seller.address, credit, nonce, deadline);
    const hash = await chain.wallet(chain.seller).writeContract({
      address: chain.vaultAddress, abi: vaultAbi, functionName: 'withdrawWithSig', args: [credit, nonce, deadline, sig], account: chain.seller, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash });

    // Back up: the withdrawal is mirrored first, then the fill is finalised.
    await chain.vault.syncEvents(db, noop);
    expect((await haltState(db)).reason).toMatch(/vault paid/);
    expect(await isFrozen(db, seller)).toBe(true);

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1 });
    // The books now show the credit, which is gone on-chain, but nothing can be held against it.
    expect((await usdcAccount(db, seller)).vault).toBeGreaterThan(await chain.vault.balanceOf(seller));
    await expect(db.tx((tx) => holdUsdc(tx, seller, 1n))).rejects.toBeInstanceOf(InsufficientUsdc);
  });
});

describe('settlePending, finding a settlement that is already on-chain', () => {
  const failingLookup = () =>
    new Proxy(chain.vault, {
      get(target, prop, receiver) {
        if (prop === 'findSettled') return () => Promise.reject(new Error('eth_getLogs is limited to a 500 block range'));
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  it('still settles the other fills when the lookup of one fails', async () => {
    const crashed = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    await chain.vault.settle(await loadTrades(db, [crashed.fillId]));
    const fresh = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });

    expect(await settlePending(db, failingLookup(), new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, fresh.fillId)).status).toBe('settled');
    // The one we could not read is left alone: neither settled twice nor reversed.
    expect((await fillStatus(db, crashed.fillId)).status).toBe('matched');
    expect((await haltState(db)).halted).toBe(false);

    // Once the node answers, it is finalised from its event.
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, crashed.fillId)).status).toBe('settled');
  });

  it('halts when a settled fill still cannot be read an hour after its deadline', async () => {
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    await chain.vault.settle(await loadTrades(db, [fillId]));
    await settlePending(db, failingLookup(), new Date(Date.now() + 600_000 + 3_600_000 + 1_000));
    expect((await fillStatus(db, fillId)).status).toBe('matched');
    expect((await haltState(db)).reason).toMatch(/used on-chain/);
  });

  describe('after a long outage', () => {
    // Its own chain: mining thousands of blocks moves the chain's clock far ahead of ours.
    let far: Chain;
    let tradeId: `0x${string}`;
    let settledAt: bigint;

    beforeAll(async () => {
      far = await startChain();
      db = await memoryDb();
      await far.fund(far.buyer, 200_000_000n);
      await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, 200000000)`, [buyer]);
      const seeded = await seedMatchedFill(db, far, { deadline: inTenMinutes(), bidExpiry: (await far.chainNow()) + 86_400n });
      tradeId = seeded.tradeId as `0x${string}`;
      await far.vault.settle(await loadTrades(db, [seeded.fillId]));
      settledAt = await far.publicClient.getBlockNumber();
      // Enough blocks pass that one query for all of them is refused. (Anvil mines thousands
      // of blocks slowly, so the tests use the smallest outage that shows it.)
      await far.mine(1_300);
    });
    afterAll(() => {
      for (const stop of stops) stop();
      far?.stop();
    });

    const stops: (() => void)[] = [];
    const hosted = async (...args: Parameters<typeof restrictedVault> extends [unknown, ...infer Rest] ? Rest : never) => {
      const made = await restrictedVault(far, ...args);
      stops.push(made.stop);
      return made;
    };

    const chunksBackTo = async (block: bigint, chunk: bigint) => Number(((await far.publicClient.getBlockNumber()) - block) / chunk) + 1;

    it('finds the settlement on a node that limits log queries to 1,000 blocks', async () => {
      const { vault, rpc } = await hosted({ maxLogRange: 1_000n });
      const found = await vault.findSettled(tradeId, 0n);
      expect(found).toMatchObject({ cost: 30_000_000n, paidDirect: true });
      expect(rpc.logQueries).toBe(2);
    });

    it('uses the chunk size it is given, newest blocks first', async () => {
      const { vault, rpc } = await hosted({ maxLogRange: 100n }, { logChunk: 100 });
      expect(await vault.findSettled(tradeId, 0n)).not.toBeNull();
      expect(rpc.logQueries).toBe(await chunksBackTo(settledAt, 100n));
      expect(rpc.logQueries).toBeGreaterThan(12);
    });

    it('stops looking once it is past the time the trade was made', async () => {
      const { vault, rpc } = await hosted({ maxLogRange: 100n }, { logChunk: 100 });
      const tip = await far.publicClient.getBlockNumber();
      const notBefore = (await far.publicClient.getBlock({ blockNumber: tip - 250n })).timestamp;
      const unknown = `0x${'ab'.repeat(32)}` as const;
      expect(await vault.findSettled(unknown, notBefore)).toBeNull();
      expect(rpc.logQueries).toBe(3);
      // The real one is older than that bound, so the bound hides it too.
      expect(await vault.findSettled(tradeId, notBefore)).toBeNull();
    });

    it('finalises the fill once the server is back', async () => {
      // The database is wiped between tests, so put a matched fill for that trade back.
      const { vault } = await hosted({ maxLogRange: 1_000n });
      await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, 200000000) on conflict (address) do update set vault_micro = 200000000, hold_micro = 0`, [buyer]);
      const again = await seedMatchedFill(db, far, { deadline: inTenMinutes(), bidExpiry: (await far.chainNow()) + 86_400n });
      await db.query(`update fills set trade_id = $2 where id = $1`, [again.fillId, tradeId]);

      expect(await settlePending(db, vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
      expect((await fillStatus(db, again.fillId)).status).toBe('settled');
      expect((await haltState(db)).halted).toBe(false);
    });
  });
});

describe('settlePending, when a settlement that is on-chain does not fit the books', () => {
  it('halts, freezes that buyer and still settles the fills behind it', async () => {
    const odd = await seedMatchedFill(db, chain, { msd: 2_000_000n, deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    await chain.vault.settle(await loadTrades(db, [odd.fillId]));
    // The books lose the hold this settlement needs (as a wrongly released hold would).
    await db.query(`update usdc_accounts set hold_micro = 0 where address = $1`, [buyer]);
    const behind = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });

    const result = await settlePending(db, chain.vault, new Date());
    expect(result).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, behind.fillId)).status).toBe('settled');
    // Nothing is guessed for the odd one: it stays as it is for the owner.
    expect((await fillStatus(db, odd.fillId)).status).toBe('matched');
    expect((await haltState(db)).reason).toMatch(/cannot absorb/);
    expect(await isFrozen(db, buyer)).toBe(true);
    expect(await account(db, seller)).toMatchObject({ free: 0n });

    // And it does not throw on later passes either.
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 0, reversed: 0 });
  });
});

describe('settlePending, when the chain moves between our check and our transaction', () => {
  const rpc = (method: string, params: unknown[] = []) => chain.publicClient.request({ method, params } as any) as Promise<any>;

  it('reverses just that fill, without halting, when the buyer’s cancellation is mined ahead of our settlement', async () => {
    const { vaultAbi } = await import('@sm/core');
    const { foundry } = await import('viem/chains');
    const { parseGwei } = await import('viem');
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    const [trade] = await loadTrades(db, [fillId]);

    await rpc('evm_setAutomine', [false]);
    let result;
    try {
      const pass = settlePending(db, chain.vault, new Date());
      pass.catch(() => {});
      for (let i = 0; Number((await rpc('txpool_status')).pending) < 1; i++) {
        if (i > 200) throw new Error('our settlement never reached the pool');
        await new Promise((r) => setTimeout(r, 25));
      }
      // Our settlement has passed its checks and is waiting for a block. The buyer's cancellation
      // arrives now, paying more, so it is ordered ahead of ours in that block.
      await chain.wallet(chain.buyer).writeContract({
        address: chain.vaultAddress, abi: vaultAbi, functionName: 'cancelBid', args: [trade!.bid], account: chain.buyer, chain: foundry,
        gas: 200_000n, maxFeePerGas: parseGwei('200'), maxPriorityFeePerGas: parseGwei('100'),
      });
      await chain.mine(1);
      result = await pass;
    } finally {
      await rpc('evm_setAutomine', [true]);
    }

    expect(result).toMatchObject({ settled: 0, reversed: 1, failedBuyers: [buyer] });
    expect((await haltState(db)).halted).toBe(false);
    expect((await fillStatus(db, fillId)).status).toBe('reversed');
    expect(await account(db, seller)).toMatchObject({ free: 1_000_000n });
    expect(await isFrozen(db, buyer)).toBe(true);
  });

  it('leaves a fill the contract says is already recorded for the next pass, instead of halting', async () => {
    const { fillId } = await seedMatchedFill(db, chain, { deadline: inTenMinutes(), bidExpiry: await farExpiry() });
    await chain.vault.settle(await loadTrades(db, [fillId]));
    // An earlier transaction of ours landed after this pass looked: the check says "not used".
    const stale = new Proxy(chain.vault, {
      get(target, prop, receiver) {
        if (prop === 'tradeUsed') return () => Promise.resolve(false);
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect(await settlePending(db, stale, new Date())).toMatchObject({ settled: 0, reversed: 0, failedBuyers: [] });
    expect((await haltState(db)).halted).toBe(false);
    expect((await fillStatus(db, fillId)).status).toBe('matched');

    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1, reversed: 0 });
    expect((await fillStatus(db, fillId)).status).toBe('settled');
  });
});
