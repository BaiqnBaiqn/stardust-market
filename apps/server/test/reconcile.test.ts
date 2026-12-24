import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { haltState } from '../src/halts';
import { enqueueWithdrawal, processNextSend } from '../src/hub/sender';
import { credit } from '../src/ledger';
import { GameUnavailable } from '../src/game/client';
import { loadTrades, settlePending } from '../src/chain/settler';
import { reconcile, reconcileUsdc } from '../src/reconcile';
import { startChain, type Chain } from './helpers/anvil';
import { memoryDb } from './helpers/db';
import { FakeGame } from './helpers/fake-game';
import { seedMatchedFill, usdcAccount } from './helpers/fills';

let db: Db;
let game: FakeGame;

beforeEach(async () => {
  db = await memoryDb();
  game = new FakeGame();
  game.pageSize = 50;
  await db.tx((tx) => credit(tx, '0xalice', 1_000n));
});

describe('reconcile', () => {
  it('passes when the hub holds exactly what the ledger says', async () => {
    game.normalMsd = 1_000n;
    expect(await reconcile(db, game)).toEqual({ ok: true, hubMsd: 1_000n, ledgerMsd: 1_000n });
    expect((await haltState(db)).halted).toBe(false);
  });

  it('halts when the hub holds less than we owe', async () => {
    game.normalMsd = 999n;
    expect(await reconcile(db, game, { recheckMs: 0 })).toEqual({ ok: false, hubMsd: 999n, ledgerMsd: 1_000n });
    const state = await haltState(db);
    expect(state.halted).toBe(true);
    expect(state.reason).toMatch(/999.*1000|1000.*999/);
  });

  it('does not halt on a surplus, which is a deposit not yet processed', async () => {
    game.normalMsd = 1_500n;
    expect((await reconcile(db, game)).ok).toBe(true);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('allows for a send whose outcome is not yet known', async () => {
    game.receive(1_000n, new Date(Date.now() - 600_000));
    await enqueueWithdrawal(db, '0xalice', 400n, 'withdraw');
    game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
    await processNextSend(db, game, new Date());
    // The hub is 400 short of the ledger, but that is exactly the send in doubt.
    expect(game.normalMsd).toBe(600n);
    expect((await reconcile(db, game)).ok).toBe(true);
  });

  it('does not halt on a shortfall that is gone on a second look', async () => {
    // A send or deposit landing between our reads of the hub and the ledger looks like a
    // shortfall for an instant. Only one that persists is real.
    game.normalMsd = 999n;
    let reads = 0;
    const real = game.position.bind(game);
    game.position = async () => {
      if (++reads === 2) game.normalMsd = 1_000n;
      return real();
    };
    expect((await reconcile(db, game, { recheckMs: 0 })).ok).toBe(true);
    expect((await haltState(db)).halted).toBe(false);
  });
});

describe('reconcileUsdc', () => {
  let chain: Chain;
  let buyer: string;
  let seller: string;
  const noop = { async onDeposited() {}, async onWithdrawn() {}, async onWithdrawRequested() {} };
  const sync = () => chain.vault.syncEvents(db, noop);
  const check = () => reconcileUsdc(db, chain.vault, { recheckMs: 0 });
  // Deadlines are judged by the chain's clock.
  const deadlineIn = async (seconds: number) => new Date((Number(await chain.chainNow()) + seconds) * 1000);
  const farExpiry = async () => (await chain.chainNow()) + 86_400n;

  beforeAll(async () => {
    chain = await startChain();
    buyer = chain.buyer.address.toLowerCase();
    seller = chain.seller.address.toLowerCase();
  });
  afterAll(() => chain?.stop());

  // The books start in step with the contract. They cannot be rebuilt from its deposit and
  // withdrawal events alone, since earlier tests' settlements moved balances too.
  beforeEach(async () => {
    await chain.fund(chain.buyer, 100_000_000n);
    await db.query(`insert into kv (key, value) values ('vault_block', $1::jsonb)`, [JSON.stringify((await chain.publicClient.getBlockNumber({ cacheTime: 0 })).toString())]);
    for (const who of [chain.buyer, chain.seller, chain.other]) {
      const balance = await chain.vault.balanceOf(who.address);
      if (balance > 0n) await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, $2)`, [who.address.toLowerCase(), balance]);
    }
  });

  it('says nothing before the event mirror has started', async () => {
    await db.query(`delete from kv where key = 'vault_block'`);
    expect(await check()).toBeNull();
    expect((await haltState(db)).halted).toBe(false);
  });

  it('passes when every account matches the contract', async () => {
    await chain.fund(chain.other, 5_000_000n);
    await sync();
    expect(await check()).toMatchObject({ ok: true, frozen: 0, problems: [] });
    expect((await check())!.accounts).toBeGreaterThanOrEqual(2);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('halts when the books show more than the contract holds for someone', async () => {
    await db.query(`update usdc_accounts set vault_micro = vault_micro + 1 where address = $1`, [buyer]);
    const reading = await check();
    expect(reading!.ok).toBe(false);
    const state = await haltState(db);
    expect(state.halted).toBe(true);
    expect(state.reason).toContain(buyer);
  });

  it('halts when the books show less, which means an event was missed', async () => {
    await db.query(`update usdc_accounts set vault_micro = vault_micro - 1 where address = $1`, [buyer]);
    expect((await check())!.ok).toBe(false);
    expect((await haltState(db)).halted).toBe(true);
  });

  it('halts when the contract holds money for an account the books do not have', async () => {
    await db.query(`delete from usdc_accounts where address = $1`, [buyer]);
    const reading = await check();
    expect(reading!.problems.join()).toMatch(/accounts the books do not have/);
    expect((await haltState(db)).halted).toBe(true);
  });

  it('compares at the block the mirror has reached, not the chain tip', async () => {
    // A deposit the mirror has not got to yet is not a difference.
    await chain.fund(chain.buyer, 7_000_000n);
    expect((await check())!.ok).toBe(true);
    await sync();
    expect((await check())!.ok).toBe(true);
  });

  it('does not halt for a frozen account, which is already known to be wrong', async () => {
    await db.query(`update usdc_accounts set vault_micro = vault_micro + 5, frozen = true where address = $1`, [buyer]);
    expect(await check()).toMatchObject({ ok: true, frozen: 1 });
    expect((await haltState(db)).halted).toBe(false);
  });

  it('does not halt on a difference that is gone on a second look', async () => {
    let reads = 0;
    const flaky = {
      blockTime: (n: bigint) => chain.vault.blockTime(n),
      totalBalances: (n: bigint) => chain.vault.totalBalances(n),
      balanceOf: async (user: string, n?: bigint) => (await chain.vault.balanceOf(user, n)) + (reads++ === 0 ? 1n : 0n),
    };
    expect((await reconcileUsdc(db, flaky, { recheckMs: 0 }))!.ok).toBe(true);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('allows for a settlement the books have applied before the mirror reached its block', async () => {
    await seedMatchedFill(db, chain, { deadline: await deadlineIn(600), bidExpiry: await farExpiry() });
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1 });
    // The books are now 30 USDC below the contract as of the mirrored block.
    expect((await check())!.ok).toBe(true);
    await sync();
    expect((await check())!.ok).toBe(true);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('allows for a settlement that is on-chain but not yet finalised in the books', async () => {
    const { fillId } = await seedMatchedFill(db, chain, { deadline: await deadlineIn(600), bidExpiry: await farExpiry() });
    await chain.vault.settle(await loadTrades(db, [fillId]));
    await sync();
    expect((await check())!.ok).toBe(true);
  });

  it('allows no more than the trades in flight could explain', async () => {
    await seedMatchedFill(db, chain, { deadline: await deadlineIn(600), bidExpiry: await farExpiry() });
    await db.query(`update usdc_accounts set vault_micro = vault_micro + 30000001 where address = $1`, [buyer]);
    const reading = await check();
    expect(reading!.ok).toBe(false);
    expect(reading!.problems[0]).toMatch(/30000000 allowed/);
  });

  it('stops allowing for a settled fill once the mirror is past its deadline', async () => {
    // The fill is marked settled in the books but the contract never recorded it.
    const { fillId, cost } = await seedMatchedFill(db, chain, { deadline: await deadlineIn(60), bidExpiry: await farExpiry() });
    await db.query(`update fills set status = 'settled' where id = $1`, [fillId]);
    await db.query(`update usdc_accounts set vault_micro = vault_micro - $2, hold_micro = hold_micro - $2 where address = $1`, [buyer, cost]);
    await sync();
    expect((await check())!.ok).toBe(true);
    expect((await haltState(db)).halted).toBe(false);

    await chain.mine(40);
    await sync();
    expect((await check())!.ok).toBe(false);
    expect((await haltState(db)).reason).toContain(buyer);
  });

  it('counts a seller credited inside the contract, before and after the books hear of it', async () => {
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
      const { fillId } = await seedMatchedFill(db, chain, { deadline: await deadlineIn(60), bidExpiry: await farExpiry() });
      await chain.vault.settle(await loadTrades(db, [fillId]));
      await sync();
      // On-chain the seller now has a balance; the books have no account for them yet.
      expect((await check())!.ok).toBe(true);
      expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 1 });
      await chain.mine(40);
      await sync();
      expect((await check())!.ok).toBe(true);
      expect((await usdcAccount(db, seller)).vault).toBe(await chain.vault.balanceOf(seller));
    } finally {
      await setBlocked(false);
    }
  });
});
