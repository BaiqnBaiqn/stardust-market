import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { Engine, EngineError } from '../src/engine';
import { createIntent, pollDeposits, resolveQuarantine } from '../src/hub/deposits';
import { processNextSend, requestWithdrawal } from '../src/hub/sender';
import { credit, finalizeFill } from '../src/ledger';
import { MarketInfo, tradingStopsAt } from '../src/market-info';
import { checkWindDown, forceWindDown, unreturned } from '../src/winddown';
import { account, memoryDb, systemBalance } from './helpers/db';
import { addr, alice, bob, signedBid, TEST_CHAIN_ID, TEST_VAULT } from './helpers/bids';
import { FakeGame } from './helpers/fake-game';
import { usdcAccount } from './helpers/fills';

const ALICE = addr(alice);
const BOB = addr(bob);
const OWNER = '0xowner';
const FINAL = new Date('2026-12-27T16:00:00.000Z');
const STOP = new Date('2026-12-27T10:00:00.000Z');
const cfg = { ownerGameAddress: OWNER };

let db: Db;
let game: FakeGame;
let engine: Engine;
let market: MarketInfo;

const run = (now: Date) => checkWindDown(db, engine, game, market, cfg, now);
const queuedSends = () =>
  db.query<{ address: string; msd: string; kind: string; status: string }>(
    `select address, msd, kind, status from sends where status = 'queued' order by seq`,
  );

beforeEach(async () => {
  db = await memoryDb();
  game = new FakeGame();
  game.pageSize = 50;
  engine = await Engine.start(db, { chainId: TEST_CHAIN_ID, vault: TEST_VAULT, hourlyCapMicro: 10_000_000_000n });
  market = new MarketInfo(6 * 3_600_000);
  await db.tx((tx) => credit(tx, ALICE, 3_000_000n));
  await db.tx((tx) => credit(tx, BOB, 500_000n));
  game.normalMsd = 3_500_000n;
  await db.query(`insert into usdc_accounts (address, vault_micro) values ($1, 100000000)`, [BOB]);
});

describe('tradingStopsAt', () => {
  it('is the lead time before the game stops sends', () => {
    expect(tradingStopsAt(FINAL, 6 * 3_600_000)).toEqual(STOP);
  });
});

describe('checkWindDown', () => {
  it('still winds down on the last known schedule when the game cannot be read', async () => {
    expect(await run(new Date(STOP.getTime() - 60_000))).toBe('open');
    game.state = async () => {
      throw new Error('HTTP 503');
    };
    expect(await run(new Date(STOP.getTime() + 1))).toBe('closing');
    expect(engine.isClosed).toBe(true);
    expect((await queuedSends()).map((s) => s.address).sort()).toEqual([ALICE, BOB].sort());
  });

  it('obeys a forced wind-down even if the game has never been readable', async () => {
    game.state = async () => {
      throw new Error('HTTP 503');
    };
    expect(await run(new Date(STOP.getTime() - 86_400_000))).toBe('open');
    await forceWindDown(db);
    expect(await run(new Date(STOP.getTime() - 86_400_000))).toBe('closing');
    expect(engine.isClosed).toBe(true);
    expect(await queuedSends()).toHaveLength(2);
  });

  it('still closes and returns balances while trading is halted', async () => {
    const { halt } = await import('../src/halts');
    await halt(db, 'something needs a person');
    expect(await run(new Date(STOP.getTime() + 1))).toBe('closing');
    expect(engine.isClosed).toBe(true);
    expect(await queuedSends()).toHaveLength(2);
    // The queue is worked through whatever the halt.
    expect((await processNextSend(db, game, new Date(STOP.getTime() + 2))).outcome).toBe('sent');
  });

  it('does nothing before the trading stop', async () => {
    await engine.placeAsk({ address: ALICE, msd: 1_000_000n, priceMicro: 30_000n }, new Date(STOP.getTime() - 60_000));
    expect(await run(new Date(STOP.getTime() - 1))).toBe('open');
    expect(engine.isClosed).toBe(false);
    expect(engine.depth(5).asks).toHaveLength(1);
    expect(await queuedSends()).toEqual([]);
  });

  it('at the stop: cancels orders and queues every balance for return', async () => {
    const before = new Date(STOP.getTime() - 60_000);
    await engine.placeAsk({ address: ALICE, msd: 1_000_000n, priceMicro: 30_000n }, before);
    await engine.placeBid({ address: BOB, ...(await signedBid(bob, 1_000_000n, 20_000n, before)) }, before);
    await createIntent(db, ALICE, 250_000n, before);
    await db.tx(async (tx) => {
      await tx.query(`update stardust_accounts set pending_msd = 1000 where address = $1`, [BOB]);
      await finalizeFill(tx, BOB, 1_000n, 1_000n);
    });

    expect(await run(STOP)).toBe('closing');

    expect(engine.isClosed).toBe(true);
    expect(engine.depth(5)).toEqual({ asks: [], bids: [] });
    expect((await usdcAccount(db, BOB)).hold).toBe(0n);
    expect(await queuedSends()).toEqual([
      { address: ALICE, msd: '3000000', kind: 'return', status: 'queued' },
      { address: BOB, msd: '500000', kind: 'return', status: 'queued' },
      { address: OWNER, msd: '1000', kind: 'fee', status: 'queued' },
    ]);
    const err = await engine.placeAsk({ address: ALICE, msd: 1_000n, priceMicro: 30_000n }, STOP).catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.code).toBe('CLOSED');
  });

  it('credits a deposit sent just before the stop, though the check runs before the deposit poll, and returns it', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, new Date(STOP.getTime() - 8_000));
    game.receive(intent.tagMsd, new Date(STOP.getTime() - 3_000));

    expect(await run(STOP)).toBe('closing');
    expect(await pollDeposits(db, game, new Date(STOP.getTime() + 5_000))).toEqual({ credited: 1, quarantined: 0 });
    expect(await systemBalance(db, 'quarantine')).toBe(0n);

    // Once the first return has gone, the late credit is queued for return as well.
    await processNextSend(db, game, STOP);
    await processNextSend(db, game, STOP);
    expect(await run(new Date(STOP.getTime() + 30_000))).toBe('closing');
    expect(await queuedSends()).toEqual([{ address: ALICE, msd: `${intent.tagMsd}`, kind: 'return', status: 'queued' }]);
  });

  it('leaves open deposit intents to run out on their own, so a deposit already on its way is credited and returned', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, new Date(STOP.getTime() - 60_000));
    await run(STOP);
    expect(await db.query(`select 1 from deposit_intents where status = 'open'`)).toHaveLength(1);

    game.receive(intent.tagMsd, new Date(STOP.getTime() + 120_000));
    expect(await pollDeposits(db, game, new Date(STOP.getTime() + 125_000))).toEqual({ credited: 1, quarantined: 0 });

    await pollDeposits(db, game, new Date(STOP.getTime() + 31 * 60_000));
    expect(await db.query(`select 1 from deposit_intents where status = 'open'`)).toHaveLength(0);
  });

  it('is not closed, and lists the receipt, while a quarantined receipt is waiting for the owner', async () => {
    const entryId = game.receive(123_456n, new Date(STOP.getTime() - 60_000));
    await pollDeposits(db, game, STOP);
    await run(STOP);
    await processNextSend(db, game, STOP);
    await processNextSend(db, game, STOP);

    expect(await run(new Date(STOP.getTime() + 60_000))).toBe('closing');
    expect(await unreturned(db)).toEqual([
      { address: `unclaimed receipt ${entryId}`, msd: 123_456n, error: expect.stringMatching(/quarantine resolve/) },
    ]);

    await resolveQuarantine(db, entryId, ALICE);
    expect(await run(new Date(STOP.getTime() + 90_000))).toBe('closing');
    await processNextSend(db, game, STOP);
    expect(await run(new Date(STOP.getTime() + 120_000))).toBe('closed');
    expect(await unreturned(db)).toEqual([]);
  });

  it('queues nothing twice when called again', async () => {
    await run(STOP);
    await run(new Date(STOP.getTime() + 30_000));
    expect(await queuedSends()).toHaveLength(2);
  });

  it('reports closed once every balance has been returned', async () => {
    await run(STOP);
    await processNextSend(db, game, STOP);
    await processNextSend(db, game, STOP);
    expect(await run(new Date(STOP.getTime() + 60_000))).toBe('closed');
    expect(await account(db, ALICE)).toMatchObject({ free: 0n, sending: 0n });
    expect(game.sendCalls.map((c) => [c.recipient, c.msd])).toEqual([[ALICE, 3_000_000n], [BOB, 500_000n]]);
  });

  it('closes at once when the game moves its deadline earlier', async () => {
    const now = new Date('2026-12-25T12:00:00.000Z');
    expect(await run(now)).toBe('open');
    game.gameState = { ...game.gameState, finalAt: new Date('2026-12-25T16:00:00.000Z') };
    expect(await run(now)).toBe('closing');
    expect(engine.isClosed).toBe(true);
  });

  it('closes when the owner forces it, whatever the time', async () => {
    const now = new Date('2026-12-21T12:00:00.000Z');
    expect(await run(now)).toBe('open');
    await forceWindDown(db);
    expect(await run(now)).toBe('closing');
  });

  it('keeps retrying a refused return and lists it as unreturned', async () => {
    game.refusedRecipients.set(BOB, 'Confirm an EOA wallet for your NFTs first');
    await run(STOP);
    await processNextSend(db, game, STOP);
    await processNextSend(db, game, STOP);

    expect(await account(db, BOB)).toMatchObject({ free: 500_000n });
    expect(await unreturned(db)).toEqual([{ address: BOB, msd: 500_000n, error: 'Confirm an EOA wallet for your NFTs first' }]);

    // Not at every check: a recipient the game keeps refusing would otherwise be tried, and a
    // send row written, every 30 seconds for hours.
    expect(await run(new Date(STOP.getTime() + 30_000))).toBe('closing');
    expect(await queuedSends()).toEqual([]);
    expect(await run(new Date(STOP.getTime() + 9 * 60_000))).toBe('closing');
    expect(await queuedSends()).toEqual([]);

    expect(await run(new Date(STOP.getTime() + 10 * 60_000 + 1_000))).toBe('closing');
    expect(await queuedSends()).toEqual([{ address: BOB, msd: '500000', kind: 'return', status: 'queued' }]);
  });

  it('retries a refused return at every check in the last half hour before the deadline', async () => {
    game.refusedRecipients.set(BOB, 'nope');
    const late = new Date(FINAL.getTime() - 20 * 60_000);
    await forceWindDown(db);
    await run(late);
    await processNextSend(db, game, late);
    await processNextSend(db, game, late);
    expect(await account(db, BOB)).toMatchObject({ free: 500_000n });

    await run(new Date(late.getTime() + 30_000));
    expect(await queuedSends()).toEqual([{ address: BOB, msd: '500000', kind: 'return', status: 'queued' }]);
  });

  it('does not hold back a return because an ordinary withdrawal was refused earlier', async () => {
    game.refusedRecipients.set(BOB, 'nope');
    await requestWithdrawal(db, BOB, 500_000n);
    await processNextSend(db, game, new Date(STOP.getTime() - 60_000));
    game.refusedRecipients.clear();
    await run(STOP);
    expect((await queuedSends()).map((s) => s.address)).toContain(BOB);
  });

  it('stops queueing returns once the game no longer allows sends', async () => {
    game.refusedRecipients.set(BOB, 'nope');
    await run(STOP);
    await processNextSend(db, game, STOP);
    await processNextSend(db, game, STOP);
    expect(await run(new Date(FINAL.getTime() + 1))).toBe('closed');
    expect(await queuedSends()).toEqual([]);
    expect(await unreturned(db)).toHaveLength(1);
    expect(await systemBalance(db, 'fee')).toBe(0n);
  });
});
