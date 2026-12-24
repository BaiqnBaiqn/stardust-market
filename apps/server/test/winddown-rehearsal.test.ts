/**
 * A rehearsal of the wind-down, end to end: the real engine, deposit matching, send queue,
 * settlement and USDC contract (on a local chain), with only the game stood in for.
 *
 * It sets up a market the way one looks an hour before the stop (deposits, a stray receipt,
 * resting orders on both sides, a trade matched but not yet settled, Stardust kept on the venue,
 * fees owed) and then runs the same steps the server's timers run until nothing is left. What
 * must hold at the end is the promise the site makes: every balance is back with its owner.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vaultAbi, type Bid } from '@sm/core';
import { foundry } from 'viem/chains';
import type { PrivateKeyAccount } from 'viem/accounts';
import type { Db } from '../src/db/client';
import { settlePending } from '../src/chain/settler';
import { issueWithdrawal } from '../src/chain/vault';
import { Engine, EngineError } from '../src/engine';
import { haltState } from '../src/halts';
import { createIntent, pollDeposits, resolveQuarantine } from '../src/hub/deposits';
import { processNextSend } from '../src/hub/sender';
import { MarketInfo } from '../src/market-info';
import { reconcile, reconcileUsdc } from '../src/reconcile';
import { checkWindDown, unreturned, type WindDownStatus } from '../src/winddown';
import { startChain, type Chain } from './helpers/anvil';
import { account, memoryDb, systemBalance } from './helpers/db';
import { FakeGame } from './helpers/fake-game';
import { usdcAccount } from './helpers/fills';

const OWNER = '0x00000000000000000000000000000000000000f0';
const CAROL = '0x00000000000000000000000000000000000000c0';
const LEAD_MS = 6 * 3_600_000;
const noop = { async onDeposited() {}, async onWithdrawn() {}, async onWithdrawRequested() {} };

let chain: Chain;
let db: Db;
let game: FakeGame;
let engine: Engine;
let market: MarketInfo;
let seller: string;
let buyer: string;
let other: string;
/** When trading stops, on the clock the wind-down is given. */
let STOP: Date;

beforeAll(async () => {
  chain = await startChain();
  seller = chain.seller.address.toLowerCase();
  buyer = chain.buyer.address.toLowerCase();
  other = chain.other.address.toLowerCase();
  db = await memoryDb();
  game = new FakeGame();
  game.pageSize = 50;
  STOP = new Date(Date.now() + 3_600_000);
  game.gameState = { ...game.gameState, finalAt: new Date(STOP.getTime() + LEAD_MS), closesAt: new Date(STOP.getTime() + LEAD_MS + 86_400_000) };
  market = new MarketInfo(LEAD_MS);
  await market.refresh(db, game);
  await db.query(`insert into kv (key, value) values ('vault_block', $1::jsonb)`, [JSON.stringify((await chain.publicClient.getBlockNumber()).toString())]);
  engine = await startEngine();
});
afterAll(() => chain?.stop());

const startEngine = () => Engine.start(db, { chainId: chain.chainId, vault: chain.vaultAddress, hourlyCapMicro: 10_000_000_000n });

async function signedBid(who: PrivateKeyAccount, maxMsd: bigint, priceMicro: bigint) {
  const bid: Bid = { buyer: who.address, maxMsd, priceMicro, expiry: (await chain.chainNow()) + 86_400n, nonce: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)) };
  return { bid, sig: await chain.signBid(who, bid) };
}

/** A player deposits the way the site tells them to: ask for an amount, send exactly the tag. */
async function deposit(who: string, msd: bigint): Promise<bigint> {
  const intent = await createIntent(db, who, msd, new Date());
  game.receive(intent.tagMsd, new Date());
  return intent.tagMsd;
}

/** Every send the game really carried out, added up by who received it. */
function receivedInGame(): Map<string, bigint> {
  const done = new Map<string, bigint>();
  const counted = new Set<string>();
  for (const call of game.sendCalls) {
    if (!game.usedRequestIds.has(call.requestId) || counted.has(call.requestId)) continue;
    counted.add(call.requestId);
    done.set(call.recipient.toLowerCase(), (done.get(call.recipient.toLowerCase()) ?? 0n) + call.msd);
  }
  return done;
}

/**
 * One turn of every timer the server runs, in the order they would fire, then the wind-down
 * check. Repeated until the check says closed or the turns run out.
 */
async function runTimers(now: Date, turns: number): Promise<WindDownStatus> {
  let status: WindDownStatus = 'open';
  for (let i = 0; i < turns; i++) {
    await pollDeposits(db, game, new Date());
    await chain.vault.syncEvents(db, noop);
    const settled = await settlePending(db, chain.vault, new Date());
    for (const who of settled.failedBuyers) await engine.cancelAllBids(who);
    await processNextSend(db, game, now);
    await reconcile(db, game);
    await reconcileUsdc(db, chain.vault);
    status = await checkWindDown(db, engine, game, market, { ownerGameAddress: OWNER }, now);
    if (status === 'closed') break;
  }
  return status;
}

describe('wind-down rehearsal', () => {
  let sellerTag: bigint;
  let carolTag: bigint;
  let strayEntry: string;

  it('starts from a busy market', async () => {
    // Stardust in: two deposits, and one receipt that matches nothing.
    sellerTag = await deposit(seller, 10_000n);
    carolTag = await deposit(CAROL, 3_000n);
    strayEntry = game.receive(1_337n, new Date());
    expect(await pollDeposits(db, game, new Date())).toEqual({ credited: 2, quarantined: 1 });

    // USDC in: two buyers fund the contract. One keeps what they buy on the venue.
    await chain.fund(chain.buyer, 200_000_000n);
    await chain.fund(chain.other, 50_000_000n);
    await chain.vault.syncEvents(db, noop);
    await db.query(`insert into users (address, auto_withdraw) values ($1, false) on conflict (address) do update set auto_withdraw = false`, [other]);

    // Trades: the seller lists 5, two buyers take 2 and 1, and both settle.
    const before = new Date();
    await engine.placeAsk({ address: seller, msd: 5_000n, priceMicro: 30_000n }, before);
    await engine.placeBid({ address: buyer, ...(await signedBid(chain.buyer, 2_000n, 30_000n)), ioc: true }, before);
    await engine.placeBid({ address: other, ...(await signedBid(chain.other, 1_000n, 30_000n)), ioc: true }, before);
    expect(await settlePending(db, chain.vault, new Date())).toMatchObject({ settled: 2, reversed: 0 });
    expect(await processNextSend(db, game, new Date())).toMatchObject({});

    // Left open as trading stops: a resting bid, the rest of the ask, and a trade not yet settled.
    await engine.placeBid({ address: buyer, ...(await signedBid(chain.buyer, 3_000n, 20_000n)), ioc: false }, before);
    await engine.placeBid({ address: buyer, ...(await signedBid(chain.buyer, 1_000n, 30_000n)), ioc: true }, before);

    expect(await account(db, seller)).toMatchObject({ free: sellerTag - 5_000n, reserved: 1_000n });
    expect(await account(db, other)).toMatchObject({ free: 995n });
    expect(await account(db, buyer)).toMatchObject({ pending: 1_000n });
    expect((await usdcAccount(db, buyer)).hold).toBeGreaterThan(60_000n);
    expect(engine.depth(5)).toEqual({ asks: [[30_000n, 1_000n]], bids: [[20_000n, 3_000n]] });
    expect(await db.query(`select 1 from fills where status = 'matched'`)).toHaveLength(1);
  });

  const check = (now: Date) => checkWindDown(db, engine, game, market, { ownerGameAddress: OWNER }, now);

  it('does nothing until the trading stop', async () => {
    expect(await check(new Date(STOP.getTime() - 1_000))).toBe('open');
    expect(engine.isClosed).toBe(false);
    expect(engine.depth(5).asks).toHaveLength(1);
  });

  it('closes trading at the stop, cancels every order and frees what they held', async () => {
    // Carol's game account stops accepting Stardust before her return is tried.
    game.refusedRecipients.set(CAROL, 'Confirm an EOA wallet for your NFTs first');

    expect(await check(new Date(STOP.getTime() + 1_000))).toBe('closing');
    expect(engine.isClosed).toBe(true);
    expect(engine.depth(5)).toEqual({ asks: [], bids: [] });
    expect((await account(db, seller)).reserved).toBe(0n);
    // The trade matched before the stop is untouched: still to settle, its USDC still held.
    expect(await db.query(`select 1 from fills where status = 'matched'`)).toHaveLength(1);
    expect((await usdcAccount(db, buyer)).hold).toBe(30_000n);
    expect((await account(db, buyer)).pending).toBe(1_000n);
    await expect(engine.placeAsk({ address: seller, msd: 1_000n, priceMicro: 30_000n }, new Date())).rejects.toBeInstanceOf(EngineError);
    await expect(engine.placeBid({ address: buyer, ...(await signedBid(chain.buyer, 1_000n, 30_000n)), ioc: true }, new Date())).rejects.toBeInstanceOf(EngineError);
  });

  it('returns everything it can, and says plainly what it could not', async () => {
    expect(await runTimers(new Date(STOP.getTime() + 60_000), 12)).toBe('closing');
    // The trade matched before the stop settled after it.
    expect(await db.query(`select status from fills where status <> 'settled'`)).toHaveLength(0);
    expect((await usdcAccount(db, buyer)).hold).toBe(0n);

    const got = receivedInGame();
    expect(got.get(seller)).toBe(sellerTag - 4_000n);
    expect(got.get(buyer)).toBe(1_990n + 995n);
    expect(got.get(other)).toBe(995n);
    expect(got.get(OWNER)).toBe(20n);
    expect(got.get(CAROL)).toBeUndefined();

    // What is left is exactly Carol's balance and the stray receipt, each with its reason.
    expect(await unreturned(db)).toEqual([
      { address: CAROL, msd: carolTag, error: expect.stringMatching(/Confirm an EOA wallet/) },
      { address: `unclaimed receipt ${strayEntry}`, msd: 1_337n, error: expect.stringMatching(/quarantine resolve/) },
    ]);
    expect(game.normalMsd).toBe(carolTag + 1_337n);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('carries on after a restart, and finishes once the two leftovers are dealt with', async () => {
    // The server is redeployed mid wind-down. Trading stays closed.
    engine = await startEngine();
    const later = new Date(STOP.getTime() + 5 * 60_000);
    expect(await runTimers(later, 2)).toBe('closing');
    expect(engine.isClosed).toBe(true);

    // The owner credits the stray receipt to its sender, and Carol confirms her wallet.
    await resolveQuarantine(db, strayEntry, seller);
    game.refusedRecipients.delete(CAROL);
    // A refused return is left alone for ten minutes, then tried again.
    expect(await runTimers(new Date(STOP.getTime() + 20 * 60_000), 12)).toBe('closed');

    const got = receivedInGame();
    expect(got.get(CAROL)).toBe(carolTag);
    expect(got.get(seller)).toBe(sellerTag - 4_000n + 1_337n);
    // Everything the hub ever received has gone back out, and nothing more.
    expect([...got.values()].reduce((a, b) => a + b, 0n)).toBe(sellerTag + carolTag + 1_337n);
    expect(game.normalMsd).toBe(0n);
    expect(await unreturned(db)).toEqual([]);
    expect(await systemBalance(db, 'fee')).toBe(0n);
    expect(await systemBalance(db, 'quarantine')).toBe(0n);
    expect(await db.query(`select 1 from sends where status not in ('sent', 'refused')`)).toHaveLength(0);
  });

  it('leaves every buyer able to take their USDC out', async () => {
    for (const [who, paid] of [[chain.buyer, 90_000n], [chain.other, 30_000n]] as const) {
      const address = who.address.toLowerCase();
      const books = await usdcAccount(db, address);
      expect(books.hold).toBe(0n);
      expect(books.vault).toBe(await chain.vault.balanceOf(who.address));
      expect(books.vault).toBe((address === buyer ? 200_000_000n : 50_000_000n) - paid);

      const walletBefore = await chain.usdcBalance(address);
      const w = await issueWithdrawal(db, chain.vault, address, books.vault, new Date());
      const hash = await chain.wallet(who).writeContract({ address: chain.vaultAddress, abi: vaultAbi, functionName: 'withdrawWithSig', args: [w.amount, w.nonce, w.deadline, w.sig], account: who, chain: foundry });
      await chain.publicClient.waitForTransactionReceipt({ hash });
      expect((await chain.usdcBalance(address)) - walletBefore).toBe(books.vault);
      expect(await chain.vault.balanceOf(who.address)).toBe(0n);
    }
    await chain.vault.syncEvents(db, noop);
    expect((await usdcAccount(db, buyer)).vault).toBe(0n);
    // The seller was paid in full as each trade settled: 0.12 USDC less the 0.5% fee.
    expect(await chain.usdcBalance(seller)).toBe(119_400n);
    expect(await reconcileUsdc(db, chain.vault)).not.toBeNull();
    expect((await haltState(db)).halted).toBe(false);
  });

  it('does nothing more once the game has stopped sends', async () => {
    const sendsBefore = game.sendCalls.length;
    const afterFinal = new Date(game.gameState.finalAt.getTime() + 1_000);
    expect(await checkWindDown(db, engine, game, market, { ownerGameAddress: OWNER }, afterFinal)).toBe('closed');
    expect(game.sendCalls.length).toBe(sendsBefore);
  });
});
