import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { vaultAbi } from '@sm/core';
import { foundry } from 'viem/chains';
import type { Db } from '../src/db/client';
import { availableUsdc, holdUsdc, InsufficientUsdc, issueWithdrawal, releaseUsdc, type VaultEvents } from '../src/chain/vault';
import { haltState } from '../src/halts';
import { restrictedVault, startChain, type Chain } from './helpers/anvil';
import { memoryDb } from './helpers/db';
import { isFrozen, usdcAccount } from './helpers/fills';

let chain: Chain;
let db: Db;
const seen: string[] = [];
const handlers: VaultEvents = {
  async onDeposited(user, amount) { seen.push(`deposit:${user}:${amount}`); },
  async onWithdrawn(user, amount) { seen.push(`withdraw:${user}:${amount}`); },
  async onWithdrawRequested(user, amount) { seen.push(`request:${user}:${amount}`); },
};

beforeAll(async () => {
  chain = await startChain();
});
afterAll(() => chain?.stop());
beforeEach(async () => {
  db = await memoryDb();
  seen.length = 0;
  // Each test starts mirroring from the current head so earlier tests' events are not replayed.
  await db.query(`insert into kv (key, value) values ('vault_block', $1::jsonb)`, [JSON.stringify((await chain.publicClient.getBlockNumber({ cacheTime: 0 })).toString())]);
});

describe('Vault.syncEvents', () => {
  it('mirrors a deposit into the user’s vault balance, once', async () => {
    const before = await chain.vault.balanceOf(chain.buyer.address);
    await chain.fund(chain.buyer, 100_000_000n);
    await chain.vault.syncEvents(db, handlers);
    expect((await usdcAccount(db, chain.buyer.address)).vault).toBe(100_000_000n);
    expect(await chain.vault.balanceOf(chain.buyer.address)).toBe(before + 100_000_000n);
    expect(seen).toEqual([`deposit:${chain.buyer.address.toLowerCase()}:100000000`]);

    await chain.vault.syncEvents(db, handlers);
    expect((await usdcAccount(db, chain.buyer.address)).vault).toBe(100_000_000n);
    expect(seen).toHaveLength(1);
  });

  it('issues a fast withdrawal the contract accepts, holding then releasing the amount', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const user = chain.other.address.toLowerCase();

    const w = await issueWithdrawal(db, chain.vault, user, 20_000_000n, new Date());
    expect(await usdcAccount(db, user)).toEqual({ vault: 50_000_000n, hold: 20_000_000n });
    expect(await db.tx((tx) => availableUsdc(tx, user))).toBe(30_000_000n);

    const hash = await chain.wallet(chain.other).writeContract({
      address: chain.vaultAddress, abi: vaultAbi, functionName: 'withdrawWithSig',
      args: [w.amount, w.nonce, w.deadline, w.sig], account: chain.other, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash });

    await chain.vault.syncEvents(db, handlers);
    expect(await usdcAccount(db, user)).toEqual({ vault: 30_000_000n, hold: 0n });
    expect(seen.at(-1)).toBe(`withdraw:${user}:20000000`);
    expect((await haltState(db)).halted).toBe(false);
    expect(await isFrozen(db, user)).toBe(false);
  });

  it('refuses to issue a withdrawal beyond the available balance', async () => {
    const user = chain.other.address.toLowerCase();
    await db.query(`insert into usdc_accounts (address, vault_micro, hold_micro) values ($1, 10, 4)`, [user]);
    await expect(issueWithdrawal(db, chain.vault, user, 7n, new Date())).rejects.toBeInstanceOf(InsufficientUsdc);
    expect((await usdcAccount(db, user)).hold).toBe(4n);
  });

  it('releases the hold of an issued withdrawal that was never used', async () => {
    const user = chain.other.address.toLowerCase();
    await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, 100)`, [user]);
    const issuedAt = new Date('2026-12-20T12:00:00Z');
    await issueWithdrawal(db, chain.vault, user, 60n, issuedAt);
    await chain.vault.expireWithdrawals(db, new Date(issuedAt.getTime() + 9 * 60_000));
    expect((await usdcAccount(db, user)).hold).toBe(60n);
    // Released only once the signature can no longer be used, plus a safety margin.
    await chain.vault.expireWithdrawals(db, new Date(issuedAt.getTime() + 13 * 60_000));
    expect((await usdcAccount(db, user)).hold).toBe(0n);
  });

  it('keeps a fast-withdrawal hold when an unrelated slow withdrawal of the same amount lands', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const user = chain.other.address.toLowerCase();
    const vaultBefore = (await usdcAccount(db, user)).vault;
    await issueWithdrawal(db, chain.vault, user, 20_000_000n, new Date());

    const write = async (functionName: 'requestWithdraw' | 'executeWithdraw', args: any[]) => {
      const hash = await chain.wallet(chain.other).writeContract({ address: chain.vaultAddress, abi: vaultAbi, functionName, args, account: chain.other, chain: foundry } as any);
      await chain.publicClient.waitForTransactionReceipt({ hash });
    };
    await write('requestWithdraw', [20_000_000n]);
    await chain.vault.syncEvents(db, handlers);
    const pending = await db.query<{ withdraw_pending: boolean }>('select withdraw_pending from usdc_accounts where address = $1', [user]);
    expect(pending[0]!.withdraw_pending).toBe(true);

    await chain.publicClient.request({ method: 'evm_increaseTime' as any, params: [1801] as any });
    await chain.publicClient.request({ method: 'evm_mine' as any, params: [] as any });
    await write('executeWithdraw', []);
    await chain.vault.syncEvents(db, handlers);

    // The signed fast withdrawal is still usable, so its hold must remain.
    expect(await usdcAccount(db, user)).toEqual({ vault: vaultBefore - 20_000_000n, hold: 20_000_000n });
    const after = await db.query<{ withdraw_pending: boolean }>('select withdraw_pending from usdc_accounts where address = $1', [user]);
    expect(after[0]!.withdraw_pending).toBe(false);
  });

  it('resyncs a frozen account to the balance at the mirrored block, so later events are not double-counted', async () => {
    const user = chain.other.address.toLowerCase();
    await chain.vault.syncEvents(db, handlers);
    const atCursor = await chain.vault.balanceOf(chain.other.address);
    await db.query(
      `insert into usdc_accounts (address, vault_micro, frozen) values ($1, 999999999, true)
       on conflict (address) do update set vault_micro = 999999999, frozen = true`,
      [user],
    );

    // A deposit lands after the mirrored block, before the resync.
    await chain.fund(chain.other, 7_000_000n);
    expect(await chain.vault.resyncUser(db, user)).toBe(atCursor);
    const mid = await db.query<{ vault_micro: string; frozen: boolean }>('select vault_micro, frozen from usdc_accounts where address = $1', [user]);
    expect(mid[0]).toEqual({ vault_micro: atCursor.toString(), frozen: false });

    await chain.vault.syncEvents(db, handlers);
    expect((await usdcAccount(db, user)).vault).toBe(await chain.vault.balanceOf(chain.other.address));
  });

  it('refuses to resync while the user has a fill in flight', async () => {
    const user = chain.other.address.toLowerCase();
    await chain.vault.syncEvents(db, handlers);
    await db.query(`insert into usdc_accounts (address, frozen) values ($1, true) on conflict (address) do update set frozen = true`, [user]);
    await db.query(`insert into orders (id, address, side, price_micro, msd) values ('o1', $1, 'bid', 1, 1), ('o2', '0xs', 'ask', 1, 1)`, [user]);
    await db.query(
      `insert into fills (id, trade_id, bid_order_id, ask_order_id, buyer, seller, msd, price_micro, cost_micro, deadline)
       values ('f1', '0x01', 'o1', 'o2', $1, '0xs', 1, 1, 1, now())`,
      [user],
    );
    await expect(chain.vault.resyncUser(db, user)).rejects.toThrow(/in flight/i);
  });

  it('reports a slow-withdrawal request to the handler', async () => {
    await chain.fund(chain.seller, 5_000_000n);
    const hash = await chain.wallet(chain.seller).writeContract({
      address: chain.vaultAddress, abi: vaultAbi, functionName: 'requestWithdraw', args: [5_000_000n], account: chain.seller, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash });
    await chain.vault.syncEvents(db, handlers);
    expect(seen).toContain(`request:${chain.seller.address.toLowerCase()}:5000000`);
  });
});

describe('Vault.expireWithdrawals and a mirror that is behind', () => {
  it('keeps the hold until the mirror has passed the signature’s deadline on the chain’s own clock', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const user = chain.other.address.toLowerCase();
    const issuedAt = new Date(Number(await chain.chainNow()) * 1000);
    const w = await issueWithdrawal(db, chain.vault, user, 20_000_000n, issuedAt);

    // The user withdraws in time. Our clock then runs past the deadline while the mirror is
    // still at the block before the withdrawal: releasing now would free 20 USDC the contract
    // has already paid out, with the balance not yet taken off the books.
    const hash = await chain.wallet(chain.other).writeContract({
      address: chain.vaultAddress, abi: vaultAbi, functionName: 'withdrawWithSig',
      args: [w.amount, w.nonce, w.deadline, w.sig], account: chain.other, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash });
    const later = new Date(issuedAt.getTime() + 13 * 60_000);
    await chain.vault.expireWithdrawals(db, later);
    expect(await usdcAccount(db, user)).toEqual({ vault: 50_000_000n, hold: 20_000_000n });

    // Once the mirror catches up, the withdrawal is taken off the balance and its hold with it.
    await chain.vault.syncEvents(db, handlers);
    await chain.vault.expireWithdrawals(db, later);
    expect(await usdcAccount(db, user)).toEqual({ vault: 30_000_000n, hold: 0n });
    expect((await haltState(db)).halted).toBe(false);
  });

  it('releases an unused withdrawal once the mirror is past its deadline', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const user = chain.other.address.toLowerCase();
    const before = (await usdcAccount(db, user)).vault;
    const issuedAt = new Date(Number(await chain.chainNow()) * 1000);
    await issueWithdrawal(db, chain.vault, user, 20_000_000n, issuedAt);
    const later = new Date(issuedAt.getTime() + 13 * 60_000);

    await chain.vault.expireWithdrawals(db, later);
    expect((await usdcAccount(db, user)).hold).toBe(20_000_000n);

    await chain.mine(400); // 800 seconds of blocks: past the ten-minute deadline
    await chain.vault.expireWithdrawals(db, later);
    expect((await usdcAccount(db, user)).hold).toBe(20_000_000n); // mined, but not mirrored yet

    await chain.vault.syncEvents(db, handlers);
    await chain.vault.expireWithdrawals(db, later);
    expect(await usdcAccount(db, user)).toEqual({ vault: before, hold: 0n });
  });

  it('releases nothing before the mirror has started', async () => {
    const user = chain.other.address.toLowerCase();
    await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, 100)`, [user]);
    const issuedAt = new Date('2026-12-20T12:00:00Z');
    await issueWithdrawal(db, chain.vault, user, 60n, issuedAt);
    await db.query(`delete from kv where key = 'vault_block'`);
    await chain.vault.expireWithdrawals(db, new Date(issuedAt.getTime() + 13 * 60_000));
    expect((await usdcAccount(db, user)).hold).toBe(60n);
  });
});

describe('Vault.syncEvents and bids cancelled on-chain', () => {
  it('reports the cancelled bid’s digest to the handler', async () => {
    const bid = { buyer: chain.buyer.address, maxMsd: 1_000_000n, priceMicro: 30_000n, expiry: (await chain.chainNow()) + 86_400n, nonce: 77n };
    const digest = await chain.publicClient.readContract({ address: chain.vaultAddress, abi: vaultAbi, functionName: 'bidDigest', args: [bid] });
    const hash = await chain.wallet(chain.buyer).writeContract({
      address: chain.vaultAddress, abi: vaultAbi, functionName: 'cancelBid', args: [bid], account: chain.buyer, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash });
    const cancelled: string[] = [];
    await chain.vault.syncEvents(db, { ...handlers, async onBidCancelled(d, buyer) { cancelled.push(`${d}:${buyer}`); } });
    expect(cancelled).toEqual([`${digest.toLowerCase()}:${chain.buyer.address.toLowerCase()}`]);
    // A handler that does not care about cancellations is not required to say so.
    await chain.vault.syncEvents(db, handlers);
  });
});

describe('Vault defaults', () => {
  it('waits thirty blocks, about six seconds on Base, before trusting an event', async () => {
    const { Vault } = await import('../src/chain/vault');
    const vault = new Vault({ rpcUrl: chain.rpcUrl, address: chain.vaultAddress, operatorKey: `0x${'11'.repeat(32)}`, chainId: chain.chainId });
    await chain.fund(chain.seller, 1_000_000n);
    const before = (await usdcAccount(db, chain.seller.address)).vault;
    await chain.mine(28);
    await vault.syncEvents(db, handlers);
    expect((await usdcAccount(db, chain.seller.address)).vault).toBe(before);
    await chain.mine(2);
    await vault.syncEvents(db, handlers);
    expect((await usdcAccount(db, chain.seller.address)).vault).toBe(before + 1_000_000n);
  });

  it('reads the operator’s gas balance', async () => {
    expect(await chain.vault.operatorEthBalance()).toBeGreaterThan(10n ** 18n);
  });
});

// The contract's clock, which tests that mine blocks leave far ahead of ours.
const chainDate = async () => new Date(Number(await chain.chainNow()) * 1000);

async function onchain(functionName: 'requestWithdraw' | 'executeWithdraw' | 'withdrawWithSig', args: unknown[]) {
  const hash = await chain.wallet(chain.other).writeContract({ address: chain.vaultAddress, abi: vaultAbi, functionName, args, account: chain.other, chain: foundry } as any);
  await chain.publicClient.waitForTransactionReceipt({ hash });
}

/** A fast withdrawal signed outside the server's books, as if the books had lost track of it. */
async function withdrawDirectly(amount: bigint) {
  const deadline = (await chain.chainNow()) + 600n;
  const nonce = BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`);
  await onchain('withdrawWithSig', [amount, nonce, deadline, await chain.vault.signWithdrawal(chain.other.address, amount, nonce, deadline)]);
}

describe('Vault.syncEvents on a hosted node, after an outage', () => {
  const stops: (() => void)[] = [];
  afterAll(() => stops.forEach((stop) => stop()));
  // State for the last 128 blocks only, and log queries of at most 100 blocks.
  const hosted = async () => {
    const made = await restrictedVault(chain, { stateDepth: 128n, maxLogRange: 100n }, { logChunk: 100 });
    stops.push(made.stop);
    return made;
  };
  const withdrawalStatus = async () => (await db.query<{ status: string }>('select status from usdc_withdrawals')).map((r) => r.status);

  it('mirrors a withdrawal made while it was away, and frees its hold', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const user = chain.other.address.toLowerCase();
    const w = await issueWithdrawal(db, chain.vault, user, 20_000_000n, await chainDate());
    await onchain('withdrawWithSig', [w.amount, w.nonce, w.deadline, w.sig]);
    await chain.mine(300);

    const { vault } = await hosted();
    await vault.syncEvents(db, handlers);
    expect(await usdcAccount(db, user)).toEqual({ vault: 30_000_000n, hold: 0n });
    expect(await withdrawalStatus()).toEqual(['done']);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('still frees the hold when the pass that mirrored the withdrawal failed part-way', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const user = chain.other.address.toLowerCase();
    const w = await issueWithdrawal(db, chain.vault, user, 20_000_000n, await chainDate());
    await onchain('withdrawWithSig', [w.amount, w.nonce, w.deadline, w.sig]);
    await chain.mine(300);

    const { vault, rpc } = await hosted();
    rpc.failReads = 1;
    await expect(vault.syncEvents(db, handlers)).rejects.toThrow();
    // The withdrawal is mirrored; the hold is kept, which errs on the safe side.
    expect(await usdcAccount(db, user)).toEqual({ vault: 30_000_000n, hold: 20_000_000n });

    await chain.mine(1);
    await vault.syncEvents(db, handlers);
    expect(await usdcAccount(db, user)).toEqual({ vault: 30_000_000n, hold: 0n });
    expect(await withdrawalStatus()).toEqual(['done']);
  });

  it('keeps a fast-withdrawal hold until that withdrawal itself has been mirrored', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const user = chain.other.address.toLowerCase();

    const first = await issueWithdrawal(db, chain.vault, user, 20_000_000n, await chainDate());
    const second = await issueWithdrawal(db, chain.vault, user, 20_000_000n, await chainDate());
    await onchain('withdrawWithSig', [first.amount, first.nonce, first.deadline, first.sig]);
    await chain.mine(150);
    await onchain('withdrawWithSig', [second.amount, second.nonce, second.deadline, second.sig]);
    await chain.mine(10);

    // The two withdrawals fall in different chunks. When the first is mirrored the second has
    // already happened on-chain, but the books have not taken it off the balance yet: freeing
    // its hold then would show 20 USDC as available that the contract no longer holds.
    const { vault } = await hosted();
    const states: { vault: bigint; hold: bigint }[] = [];
    await vault.syncEvents(db, { ...handlers, async onWithdrawn() { states.push(await usdcAccount(db, user)); } });
    expect(states).toEqual([
      { vault: 30_000_000n, hold: 40_000_000n },
      { vault: 10_000_000n, hold: 0n },
    ]);
    expect(await withdrawalStatus()).toEqual(['done', 'done']);
  });

  it('clears the slow-withdrawal flag from the contract’s state once the withdrawal is mirrored', async () => {
    await chain.fund(chain.other, 50_000_000n);
    const user = chain.other.address.toLowerCase();
    await onchain('requestWithdraw', [20_000_000n]);
    await chain.vault.syncEvents(db, handlers);
    await chain.publicClient.request({ method: 'evm_increaseTime' as any, params: [1801] as any });
    await chain.mine(1);
    await onchain('executeWithdraw', []);
    // A second request, made after the first was paid, is still pending when we catch up.
    await chain.mine(200);
    const pending = async () => (await db.query<{ withdraw_pending: boolean }>('select withdraw_pending from usdc_accounts where address = $1', [user]))[0]!.withdraw_pending;

    const { vault } = await hosted();
    await vault.syncEvents(db, handlers);
    expect(await pending()).toBe(false);

    await onchain('requestWithdraw', [1_000_000n]);
    await chain.publicClient.request({ method: 'evm_increaseTime' as any, params: [1801] as any });
    await chain.mine(1);
    await onchain('executeWithdraw', []);
    await onchain('requestWithdraw', [2_000_000n]);
    await chain.mine(200);
    await vault.syncEvents(db, handlers);
    expect(await pending()).toBe(true);
  });
});

describe('Vault.syncEvents when a withdrawal does not fit the books', () => {
  const user = () => chain.other.address.toLowerCase();

  it('halts and freezes the account when the contract paid out more than the books held', async () => {
    await chain.fund(chain.other, 20_000_000n);
    await chain.vault.syncEvents(db, handlers);
    await db.query(`update usdc_accounts set vault_micro = 5000000 where address = $1`, [user()]);

    await withdrawDirectly(20_000_000n);
    await chain.vault.syncEvents(db, handlers);

    expect((await usdcAccount(db, user())).vault).toBe(0n);
    expect(await isFrozen(db, user())).toBe(true);
    const state = await haltState(db);
    expect(state.halted).toBe(true);
    expect(state.reason).toMatch(/20000000.*5000000/);
    await expect(db.tx((tx) => holdUsdc(tx, user(), 1n))).rejects.toBeInstanceOf(InsufficientUsdc);
  });

  it('does the same for an account the books have never seen', async () => {
    await chain.fund(chain.other, 20_000_000n);
    await withdrawDirectly(20_000_000n);
    // The deposit is before the block mirroring starts from; only the withdrawal is seen.
    await db.query(`update kv set value = $1::jsonb where key = 'vault_block'`, [JSON.stringify(((await chain.publicClient.getBlockNumber({ cacheTime: 0 })) - 1n).toString())]);
    await chain.vault.syncEvents(db, handlers);

    expect(await isFrozen(db, user())).toBe(true);
    expect((await haltState(db)).halted).toBe(true);
  });

  it('halts and freezes, releasing nothing, when a used withdrawal’s hold is no longer there', async () => {
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, handlers);
    const w = await issueWithdrawal(db, chain.vault, user(), 20_000_000n, await chainDate());
    await db.query(`update usdc_accounts set hold_micro = 7 where address = $1`, [user()]);

    await onchain('withdrawWithSig', [w.amount, w.nonce, w.deadline, w.sig]);
    await chain.vault.syncEvents(db, handlers);

    expect(await usdcAccount(db, user())).toEqual({ vault: 30_000_000n, hold: 7n });
    expect(await isFrozen(db, user())).toBe(true);
    expect((await haltState(db)).reason).toMatch(/hold/);
  });
});

describe('usdc holds', () => {
  it('refuses any new hold while the user has a slow withdrawal pending', async () => {
    await db.query(`insert into usdc_accounts (address, vault_micro, withdraw_pending) values ('0xp', 100, true)`);
    await expect(db.tx((tx) => holdUsdc(tx, '0xp', 1n))).rejects.toBeInstanceOf(InsufficientUsdc);
    // Topping up a fill that already matched is still allowed.
    await db.tx((tx) => holdUsdc(tx, '0xp', 1n, { allowPendingWithdrawal: true }));
    expect((await usdcAccount(db, '0xp')).hold).toBe(1n);
  });


  it('holds and releases against the mirrored balance without going negative', async () => {
    await db.query(`insert into usdc_accounts (address, vault_micro) values ('0xu', 100)`);
    await db.tx((tx) => holdUsdc(tx, '0xu', 70n));
    await expect(db.tx((tx) => holdUsdc(tx, '0xu', 31n))).rejects.toBeInstanceOf(InsufficientUsdc);
    await db.tx((tx) => releaseUsdc(tx, '0xu', 70n));
    expect(await db.tx((tx) => availableUsdc(tx, '0xu'))).toBe(100n);
  });
});
