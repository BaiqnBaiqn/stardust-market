import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { GameRateLimited, GameSchemaError, GameUnavailable } from '../src/game/client';
import { haltState } from '../src/halts';
import {
  enqueueAutoWithdraw,
  enqueueFeeSweep,
  enqueueWithdrawal,
  processNextSend,
  requestWithdrawal,
  resolveStuckSend,
  WithdrawalError,
} from '../src/hub/sender';
import { credit, finalizeFill, InsufficientBalance, ledgerTotal } from '../src/ledger';
import { account, memoryDb, systemBalance } from './helpers/db';
import { FakeGame } from './helpers/fake-game';

const ALICE = '0xalice';
const BOB = '0xbob';
const OWNER = '0xowner';
const T0 = new Date('2026-12-20T12:00:00.000Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

let db: Db;
let game: FakeGame;

async function fund(address: string, msd: bigint) {
  await db.tx((tx) => credit(tx, address, msd));
  game.receive(msd, at(-600));
}

async function sendRow(id: string) {
  const rows = await db.query<{ status: string; attempts: number; uncertain: boolean; error: string | null }>(
    'select status, attempts, uncertain, error from sends where id = $1',
    [id],
  );
  return rows[0]!;
}

beforeEach(async () => {
  db = await memoryDb();
  game = new FakeGame();
  game.pageSize = 50;
  let tick = 0;
  game.now = () => at(tick++);
});

describe('requestWithdrawal', () => {
  it('allows one queued withdrawal per user at a time, so nobody can flood the send queue', async () => {
    await fund(ALICE, 20_000n);
    await requestWithdrawal(db, ALICE, 5_000n);
    await expect(requestWithdrawal(db, ALICE, 5_000n)).rejects.toThrow(WithdrawalError);
    expect(await account(db, ALICE)).toMatchObject({ free: 15_000n, sending: 5_000n });

    await processNextSend(db, game, at(60));
    await expect(requestWithdrawal(db, ALICE, 5_000n)).resolves.toBeTruthy();
  });

  it('refuses less than 1 Stardust unless it is the whole balance', async () => {
    await fund(ALICE, 1_500n);
    await expect(requestWithdrawal(db, ALICE, 1n)).rejects.toThrow(/at least 1 Stardust/);
    await requestWithdrawal(db, ALICE, 1_000n);
    await processNextSend(db, game, at(60));
    await expect(requestWithdrawal(db, ALICE, 499n)).rejects.toThrow(WithdrawalError);
    await expect(requestWithdrawal(db, ALICE, 500n)).resolves.toBeTruthy();
  });

  it('does not count another user\'s queue against you', async () => {
    await fund(ALICE, 5_000n);
    await fund(BOB, 5_000n);
    await requestWithdrawal(db, ALICE, 5_000n);
    await expect(requestWithdrawal(db, BOB, 5_000n)).resolves.toBeTruthy();
  });
});

describe('enqueueWithdrawal', () => {
  it('holds the balance and sends it with the send id as the request id', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 400n });

    expect(await processNextSend(db, game, at(1))).toEqual({ outcome: 'sent' });
    expect(game.sendCalls).toEqual([{ recipient: ALICE, msd: 400n, requestId: id }]);
    expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 0n });
    expect((await sendRow(id)).status).toBe('sent');
    expect(await db.tx((tx) => ledgerTotal(tx))).toBe(game.normalMsd);
  });

  it('refuses to queue more than the free balance', async () => {
    await fund(ALICE, 1_000n);
    await expect(enqueueWithdrawal(db, ALICE, 1_001n, 'withdraw')).rejects.toBeInstanceOf(InsufficientBalance);
    expect(await db.query('select 1 from sends')).toHaveLength(0);
    expect(await account(db, ALICE)).toMatchObject({ free: 1_000n, sending: 0n });
  });
});

describe('processNextSend', () => {
  it('is idle when nothing is queued', async () => {
    expect(await processNextSend(db, game, T0)).toEqual({ outcome: 'idle' });
  });

  it('refunds the user when the game refuses the send', async () => {
    await fund(ALICE, 1_000n);
    game.refusedRecipients.set(ALICE, 'Confirm an EOA wallet for your NFTs first');
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');

    expect(await processNextSend(db, game, at(1))).toEqual({ outcome: 'refused' });
    expect(await account(db, ALICE)).toMatchObject({ free: 1_000n, sending: 0n });
    const row = await sendRow(id);
    expect(row.status).toBe('refused');
    expect(row.error).toContain('Confirm an EOA wallet');
  });

  it('leaves a rate-limited send queued and reports the delay', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.sendFailures.push(new GameRateLimited(1500));

    expect(await processNextSend(db, game, at(1))).toEqual({ outcome: 'retry-later', retryAfterMs: 1500 });
    expect(await sendRow(id)).toMatchObject({ status: 'queued', uncertain: false });
    expect(await processNextSend(db, game, at(3))).toEqual({ outcome: 'sent' });
    expect(game.sendCalls).toHaveLength(2);
    expect(game.sendCalls[1]!.requestId).toBe(id);
  });

  it('does not send again when a timed-out send turns out to have gone through', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.now = () => at(10);
    game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });

    expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');
    expect(await sendRow(id)).toMatchObject({ status: 'queued', uncertain: true });
    expect(await account(db, ALICE)).toMatchObject({ sending: 400n });

    expect(await processNextSend(db, game, at(20))).toEqual({ outcome: 'sent' });
    expect(game.sendCalls).toHaveLength(1);
    expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 0n });
    expect(await db.tx((tx) => ledgerTotal(tx))).toBe(game.normalMsd);
  });

  it('retries with the same request id when a timed-out send did not go through', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.sendFailures.push(new GameUnavailable('connection reset'));

    expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');
    // Too soon to trust that it is absent: the game may still be processing the request.
    expect((await processNextSend(db, game, at(20))).outcome).toBe('retry-later');
    expect((await processNextSend(db, game, at(129))).outcome).toBe('retry-later');
    expect(game.sendCalls).toHaveLength(1);

    expect(await processNextSend(db, game, at(131))).toEqual({ outcome: 'sent' });
    expect(game.sendCalls.map((c) => c.requestId)).toEqual([id, id]);
    expect(game.normalMsd).toBe(600n);
  });

  it('picks up a send the game completed late, after our request had timed out', async () => {
    await fund(ALICE, 1_000n);
    await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.sendFailures.push(new GameUnavailable('timeout'));
    expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');
    expect((await processNextSend(db, game, at(15))).outcome).toBe('retry-later');

    // The game finishes the original request 20 seconds after we gave up on it.
    game.now = () => at(30);
    await game.send(ALICE, 400n, 'late');
    game.sendCalls.pop();

    expect(await processNextSend(db, game, at(40))).toEqual({ outcome: 'sent' });
    expect(game.sendCalls).toHaveLength(1);
    expect(game.normalMsd).toBe(600n);
  });

  it('marks the send stuck rather than resend when history cannot be read conclusively', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.sendFailures.push(new GameUnavailable('timeout'));
    expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');

    // History claims more pages but returns nothing: we cannot see back to the attempt.
    game.history = async () => ({ entries: [], nextCursor: 'more', normalMsd: 0n, ledgerMsd: 0n, reconciled: true });
    expect(await processNextSend(db, game, at(200))).toEqual({ outcome: 'stuck' });
    expect((await sendRow(id)).status).toBe('stuck');
    expect(game.sendCalls).toHaveLength(1);
    expect((await haltState(db)).halted).toBe(true);
  });

  it('treats an unreadable success response as an unknown outcome and halts', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.now = () => at(10);
    game.sendFailures.push({ error: new GameSchemaError('action', 'missing normalMsd'), applied: true });

    expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');
    expect((await haltState(db)).halted).toBe(true);
    expect(await processNextSend(db, game, at(20))).toEqual({ outcome: 'sent' });
    expect(game.sendCalls).toHaveLength(1);
    expect((await sendRow(id)).status).toBe('sent');
  });

  it('tells two sends of the same amount apart when the first is matched to its own history entry', async () => {
    await fund(ALICE, 1_000n);
    const first = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    expect(await processNextSend(db, game, at(5))).toEqual({ outcome: 'sent' });
    const pinned = await db.query<{ history_entry_id: string | null }>('select history_entry_id from sends where id = $1', [first]);
    expect(pinned[0]!.history_entry_id).toBe(game.entries[0]!.id);

    const second = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
    expect((await processNextSend(db, game, at(30))).outcome).toBe('retry-later');
    expect(await processNextSend(db, game, at(40))).toEqual({ outcome: 'sent' });

    expect((await sendRow(second)).status).toBe('sent');
    expect(game.sendCalls).toHaveLength(2);
    expect((await haltState(db)).halted).toBe(false);
    expect(await account(db, ALICE)).toMatchObject({ free: 200n, sending: 0n });
  });

  it('refuses to guess when an identical amount was sent moments earlier and never matched to its entry', async () => {
    await fund(ALICE, 1_000n);
    const first = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    expect(await processNextSend(db, game, at(5))).toEqual({ outcome: 'sent' });
    // As if history could not be read just after the first send.
    await db.query('update sends set history_entry_id = null where id = $1', [first]);

    const second = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
    expect((await processNextSend(db, game, at(30))).outcome).toBe('retry-later');
    expect(await processNextSend(db, game, at(40))).toEqual({ outcome: 'stuck' });
    expect((await sendRow(second)).status).toBe('stuck');
    expect((await haltState(db)).halted).toBe(true);
    expect(game.sendCalls).toHaveLength(2);
    // The balance stays held until the owner resolves it, and a stuck send does not block the queue.
    expect(await account(db, ALICE)).toMatchObject({ sending: 400n });
    expect(await processNextSend(db, game, at(41))).toEqual({ outcome: 'idle' });
  });

  it('sends once when the game quietly accepts a repeat of a request it already carried out', async () => {
    // What the live game does: the retry comes back as a success and nothing more is sent.
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
    expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');
    const hidden = game.entries.shift()!; // slow to appear in history, so we retry
    expect(await processNextSend(db, game, at(200))).toEqual({ outcome: 'sent' });
    game.entries.unshift(hidden);

    expect(game.sendCalls).toHaveLength(2);
    expect(game.entries.filter((e) => e.kind === 'send')).toHaveLength(1);
    expect((await sendRow(id)).status).toBe('sent');
    expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 0n });
    expect(await db.tx((tx) => ledgerTotal(tx))).toBe(game.normalMsd);
  });

  describe('when the game says the request was already used', () => {
    beforeEach(() => {
      game.refuseRepeats = true;
    });

    // The game answers a repeated request id with a refusal. That refusal means the first try
    // went through, so it must never be treated as "nothing was sent".
    it('never refunds: with no trace in history it stops and waits for a person', async () => {
      await fund(ALICE, 1_000n);
      const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
      expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');

      // The game is slow to show the send in history, so it looks as if it never happened.
      const hidden = game.entries.shift()!;
      expect((await processNextSend(db, game, at(200))).outcome).toBe('stuck');

      expect(game.sendCalls).toHaveLength(2);
      expect((await sendRow(id)).status).toBe('stuck');
      expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 400n });
      expect((await haltState(db)).halted).toBe(true);
      game.entries.unshift(hidden);
    });

    it('marks it sent when history shows the send after all', async () => {
      await fund(ALICE, 1_000n);
      const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
      expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');

      // Hidden while we decide to retry, visible again by the time the game refuses the retry.
      const hidden = game.entries.shift()!;
      const send = game.send.bind(game);
      game.send = async (...args) => {
        game.entries.unshift(hidden);
        return send(...args);
      };
      expect(await processNextSend(db, game, at(200))).toEqual({ outcome: 'sent' });
      expect((await sendRow(id)).status).toBe('sent');
      expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 0n });
      expect(await db.tx((tx) => ledgerTotal(tx))).toBe(game.normalMsd);
    });
  });

  describe('when a retry is refused after an attempt whose outcome was unknown', () => {
    // Any refusal of a retry, not only "already used", leaves open that the first try went through.
    const lostReplyThenRefusal = async () => {
      await fund(ALICE, 1_000n);
      const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
      expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');
      const hidden = game.entries.shift()!; // the game is slow to show it
      game.usedRequestIds.clear(); // and refuses the retry for some other reason
      game.refusedRecipients.set(ALICE, 'Recipient cannot receive right now');
      return { id, hidden };
    };

    it('does not refund; it stops for a person when history shows nothing', async () => {
      const { id } = await lostReplyThenRefusal();
      expect((await processNextSend(db, game, at(200))).outcome).toBe('stuck');
      expect((await sendRow(id)).status).toBe('stuck');
      expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 400n });
      expect((await haltState(db)).halted).toBe(true);
    });

    it('still does not refund when a rate limit came in between', async () => {
      const { id } = await lostReplyThenRefusal();
      game.sendFailures.push(new GameRateLimited(1_000));
      expect((await processNextSend(db, game, at(200))).outcome).toBe('retry-later');
      expect((await processNextSend(db, game, at(202))).outcome).toBe('stuck');
      expect((await sendRow(id)).status).toBe('stuck');
      expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 400n });
    });

    it('marks it sent when history shows the send by then', async () => {
      const { id, hidden } = await lostReplyThenRefusal();
      const send = game.send.bind(game);
      game.send = async (...args) => {
        game.entries.unshift(hidden);
        return send(...args);
      };
      expect(await processNextSend(db, game, at(200))).toEqual({ outcome: 'sent' });
      expect((await sendRow(id)).status).toBe('sent');
      expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 0n });
    });

    it('still refunds a plain refusal when every earlier attempt was only rate limited', async () => {
      await fund(ALICE, 1_000n);
      const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      game.sendFailures.push(new GameRateLimited(1_000));
      expect((await processNextSend(db, game, at(1))).outcome).toBe('retry-later');
      game.refusedRecipients.set(ALICE, 'Confirm an EOA wallet for your NFTs first');
      expect(await processNextSend(db, game, at(3))).toEqual({ outcome: 'refused' });
      expect((await sendRow(id)).status).toBe('refused');
      expect(await account(db, ALICE)).toMatchObject({ free: 1_000n, sending: 0n });
    });
  });

  it('does not pin a fresh send to an entry while an unmatched send of the same amount is recent', async () => {
    await fund(ALICE, 1_000n);
    const first = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    expect(await processNextSend(db, game, at(5))).toEqual({ outcome: 'sent' });
    await db.query('update sends set history_entry_id = null where id = $1', [first]);

    const second = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    expect(await processNextSend(db, game, at(30))).toEqual({ outcome: 'sent' });
    const rows = await db.query<{ history_entry_id: string | null }>('select history_entry_id from sends where id = $1', [second]);
    expect(rows[0]!.history_entry_id).toBeNull();
  });

  describe('whatever the game\'s clock says', () => {
    it('recognises its own send when the game stamps it hours in the past', async () => {
      await fund(ALICE, 1_000n);
      await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      game.now = () => at(-7200);
      game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });
      expect((await processNextSend(db, game, at(10))).outcome).toBe('retry-later');

      expect(await processNextSend(db, game, at(200))).toEqual({ outcome: 'sent' });
      expect(game.sendCalls).toHaveLength(1);
      expect(game.normalMsd).toBe(600n);
    });

    it('does not take an earlier send of the same amount as its own', async () => {
      await fund(ALICE, 1_000n);
      await fund(BOB, 1_000n);
      // Alice's send goes through, and the game's clock runs far ahead of ours.
      await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      game.now = () => at(100_000);
      expect(await processNextSend(db, game, at(0))).toEqual({ outcome: 'sent' });

      // Much later Bob withdraws the same amount, and his request never reaches the game.
      const bob = await enqueueWithdrawal(db, BOB, 400n, 'withdraw');
      game.sendFailures.push(new GameUnavailable('connection reset'));
      expect((await processNextSend(db, game, at(1_000))).outcome).toBe('retry-later');
      expect((await processNextSend(db, game, at(1_010))).outcome).toBe('retry-later');
      expect((await sendRow(bob)).status).toBe('queued');

      // Once it is safe to conclude it did not happen, it is sent for real.
      expect(await processNextSend(db, game, at(1_200))).toEqual({ outcome: 'sent' });
      expect(game.entries.filter((e) => e.kind === 'send')).toHaveLength(2);
      expect(await account(db, BOB)).toMatchObject({ free: 600n, sending: 0n });
      expect(await db.tx((tx) => ledgerTotal(tx))).toBe(game.normalMsd);
    });
  });

  describe('when one send keeps failing', () => {
    /** Makes every send to `recipient` fail with `error()` without reaching the game. */
    const failSendsTo = (recipient: string, error: () => Error) => {
      const send = game.send.bind(game);
      game.send = async (to, msd, requestId) => {
        if (to !== recipient) return send(to, msd, requestId);
        game.sendCalls.push({ recipient: to, msd, requestId });
        throw error();
      };
    };
    /** Calls processNextSend every 10 seconds from `from` until `until` (seconds), returning the outcomes seen. */
    const drive = async (from: number, until: number) => {
      const seen = new Set<string>();
      for (let t = from; t <= until; t += 10) seen.add((await processNextSend(db, game, at(t))).outcome);
      return seen;
    };

    it('sets it aside after five attempts with no clear answer, without refunding, so the sends behind it go out', async () => {
      await fund(ALICE, 1_000n);
      await fund(BOB, 1_000n);
      const stuck = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      const behind = await enqueueWithdrawal(db, BOB, 300n, 'withdraw');
      failSendsTo(ALICE, () => new GameUnavailable('HTTP 500 for action'));

      // Four attempts, each followed by the wait for history to settle: still first in line.
      await drive(0, 470);
      expect(game.sendCalls).toHaveLength(4);
      expect(await sendRow(stuck)).toMatchObject({ status: 'queued', attempts: 4 });
      expect((await haltState(db)).halted).toBe(false);

      // The fifth gets no answer either. Once history shows it did not go through, it is set aside.
      const seen = await drive(480, 700);
      expect(seen).toContain('stuck');
      expect(game.sendCalls.filter((c) => c.recipient === ALICE)).toHaveLength(5);
      expect(await sendRow(stuck)).toMatchObject({ status: 'stuck', attempts: 5 });
      expect((await sendRow(stuck)).error).toMatch(/5 attempts/);
      expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 400n });
      expect((await haltState(db)).halted).toBe(true);

      expect((await sendRow(behind)).status).toBe('sent');
      expect(await account(db, BOB)).toMatchObject({ free: 700n, sending: 0n });
    });

    it('marks it sent, not stuck, when history shows the fifth attempt went through', async () => {
      await fund(ALICE, 1_000n);
      const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      for (let i = 0; i < 4; i++) game.sendFailures.push(new GameUnavailable('timeout'));
      game.sendFailures.push({ error: new GameUnavailable('timeout'), applied: true });

      const seen = await drive(0, 700);
      expect(seen).not.toContain('stuck');
      expect(game.sendCalls).toHaveLength(5);
      expect((await sendRow(id)).status).toBe('sent');
      expect(game.normalMsd).toBe(600n);
      expect((await haltState(db)).halted).toBe(false);
    });

    it('does not count rate limits towards setting a send aside', async () => {
      await fund(ALICE, 1_000n);
      const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      for (let i = 0; i < 12; i++) game.sendFailures.push(new GameRateLimited(1_000));
      const seen = await drive(0, 130);
      expect(seen).not.toContain('stuck');
      expect((await sendRow(id)).status).toBe('sent');
      expect((await haltState(db)).halted).toBe(false);
    });

    it('moves a send the game keeps rate limiting behind the others after five tries, and still sends it', async () => {
      await fund(ALICE, 1_000n);
      await fund(BOB, 1_000n);
      const limited = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      const behind = await enqueueWithdrawal(db, BOB, 300n, 'withdraw');
      let limits = 7;
      const send = game.send.bind(game);
      game.send = async (to, msd, requestId) => {
        if (to === ALICE && limits-- > 0) {
          game.sendCalls.push({ recipient: to, msd, requestId });
          throw new GameRateLimited(1_000);
        }
        return send(to, msd, requestId);
      };

      for (let t = 0; t < 4; t++) await processNextSend(db, game, at(t));
      expect(game.sendCalls.map((c) => c.requestId)).toEqual([limited, limited, limited, limited]);
      await processNextSend(db, game, at(4)); // the fifth rate limit in a row
      expect(await processNextSend(db, game, at(5))).toEqual({ outcome: 'sent' });
      expect((await sendRow(behind)).status).toBe('sent');
      expect(await sendRow(limited)).toMatchObject({ status: 'queued', uncertain: false });

      for (let t = 6; t < 9; t++) await processNextSend(db, game, at(t));
      expect((await sendRow(limited)).status).toBe('sent');
      expect(game.sendCalls.filter((c) => c.recipient === ALICE).every((c) => c.requestId === limited)).toBe(true);
      expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 0n });
      expect(await db.tx((tx) => ledgerTotal(tx))).toBe(game.normalMsd);
    });

    it('never moves a send behind others once one of its attempts had an unknown outcome', async () => {
      await fund(ALICE, 1_000n);
      await fund(BOB, 1_000n);
      const first = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
      const behind = await enqueueWithdrawal(db, BOB, 300n, 'withdraw');
      game.sendFailures.push(new GameUnavailable('connection reset'));
      for (let i = 0; i < 8; i++) game.sendFailures.push(new GameRateLimited(1_000));

      await drive(0, 230);
      // Nine attempts, all for the first send, before anything else was tried.
      expect(game.sendCalls.slice(0, 9).map((c) => c.requestId)).toEqual(Array(9).fill(first));
      expect(game.sendCalls[9]?.requestId).toBe(first);
      expect((await sendRow(first)).status).toBe('sent');
      expect((await sendRow(behind)).status).toBe('sent');
    });
  });

  it('attempts a send once when two copies of the server pick it up together', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    const outcomes = await Promise.all([processNextSend(db, game, at(1)), processNextSend(db, game, at(1))]);

    expect(game.sendCalls).toHaveLength(1);
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(['retry-later', 'sent']);
    expect((await sendRow(id)).status).toBe('sent');
    expect(await account(db, ALICE)).toMatchObject({ free: 600n, sending: 0n });
  });

  it('does not attempt a send when it cannot first read where history stands', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueWithdrawal(db, ALICE, 400n, 'withdraw');
    const history = game.history.bind(game);
    game.history = async () => {
      throw new GameUnavailable('history down');
    };
    expect((await processNextSend(db, game, at(1))).outcome).toBe('retry-later');
    expect(game.sendCalls).toHaveLength(0);
    expect(await sendRow(id)).toMatchObject({ status: 'queued', uncertain: false, attempts: 0 });
    game.history = history;
    expect(await processNextSend(db, game, at(2))).toEqual({ outcome: 'sent' });
  });

  it('processes sends strictly in the order they were queued, one per call', async () => {
    await fund(ALICE, 1_000n);
    await fund(BOB, 1_000n);
    const first = await enqueueWithdrawal(db, BOB, 100n, 'withdraw');
    const second = await enqueueWithdrawal(db, ALICE, 200n, 'withdraw');
    await processNextSend(db, game, at(1));
    expect(game.sendCalls.map((c) => c.requestId)).toEqual([first]);
    await processNextSend(db, game, at(2));
    expect(game.sendCalls.map((c) => c.requestId)).toEqual([first, second]);
  });
});

describe('enqueueAutoWithdraw', () => {
  it('queues the whole free balance', async () => {
    await fund(ALICE, 1_000n);
    const id = await enqueueAutoWithdraw(db, ALICE);
    expect(id).not.toBeNull();
    expect(await account(db, ALICE)).toMatchObject({ free: 0n, sending: 1_000n });
  });

  it('does nothing when a send is already queued for that user', async () => {
    await fund(ALICE, 1_000n);
    await enqueueWithdrawal(db, ALICE, 100n, 'withdraw');
    expect(await enqueueAutoWithdraw(db, ALICE)).toBeNull();
    expect(await account(db, ALICE)).toMatchObject({ free: 900n, sending: 100n });
  });

  it('does nothing when the user switched it off, or has nothing', async () => {
    expect(await enqueueAutoWithdraw(db, BOB)).toBeNull();
    await fund(ALICE, 1_000n);
    await db.query(`insert into users (address, auto_withdraw) values ($1, false)`, [ALICE]);
    expect(await enqueueAutoWithdraw(db, ALICE)).toBeNull();
    expect(await account(db, ALICE)).toMatchObject({ free: 1_000n });
  });
});

describe('enqueueFeeSweep', () => {
  async function earnFee(msd: bigint) {
    await db.tx(async (tx) => {
      await tx.query(`insert into stardust_accounts (address, pending_msd) values ('0xtmp', $1)
                      on conflict (address) do update set pending_msd = stardust_accounts.pending_msd + $1`, [msd]);
      await finalizeFill(tx, '0xtmp', msd, msd);
    });
    game.receive(msd, at(-600));
  }

  it('sends the whole fee balance to the owner and removes it from the ledger', async () => {
    await earnFee(5_000n);
    const id = await enqueueFeeSweep(db, OWNER);
    expect(id).not.toBeNull();
    expect(await processNextSend(db, game, at(1))).toEqual({ outcome: 'sent' });
    expect(game.sendCalls[0]).toMatchObject({ recipient: OWNER, msd: 5_000n });
    expect(await systemBalance(db, 'fee')).toBe(0n);
    expect(await db.tx((tx) => ledgerTotal(tx))).toBe(game.normalMsd);
  });

  it('returns null when there are no fees, or a sweep is already queued', async () => {
    expect(await enqueueFeeSweep(db, OWNER)).toBeNull();
    await earnFee(5_000n);
    expect(await enqueueFeeSweep(db, OWNER)).not.toBeNull();
    expect(await enqueueFeeSweep(db, OWNER)).toBeNull();
  });

  it('keeps the fees when the game refuses the sweep', async () => {
    await earnFee(5_000n);
    game.refusedRecipients.set(OWNER, 'nope');
    await enqueueFeeSweep(db, OWNER);
    expect(await processNextSend(db, game, at(1))).toEqual({ outcome: 'refused' });
    expect(await systemBalance(db, 'fee')).toBe(5_000n);
  });
});

describe('resolveStuckSend', () => {
  async function stuckSend(address: string, msd: bigint) {
    await fund(address, msd);
    const id = await enqueueWithdrawal(db, address, msd, 'withdraw');
    await db.query(`update sends set status = 'stuck', uncertain = true where id = $1`, [id]);
    return id;
  }
  const entryOf = async (id: string) =>
    (await db.query<{ history_entry_id: string | null }>('select history_entry_id from sends where id = $1', [id]))[0]!.history_entry_id;

  it('marks a stuck send sent and pins it to the history entry the owner found', async () => {
    const id = await stuckSend(ALICE, 5_000n);
    await resolveStuckSend(db, id, 'sent', 'entry-77');
    expect(await sendRow(id)).toMatchObject({ status: 'sent', uncertain: false });
    expect(await entryOf(id)).toBe('entry-77');
    expect(await account(db, ALICE)).toMatchObject({ free: 0n, sending: 0n });
  });

  it('works without an entry id, leaving the send unpinned', async () => {
    const id = await stuckSend(ALICE, 5_000n);
    await resolveStuckSend(db, id, 'sent');
    expect(await sendRow(id)).toMatchObject({ status: 'sent' });
    expect(await entryOf(id)).toBeNull();
  });

  it('refuses an entry id that already belongs to another send, and changes nothing', async () => {
    const first = await stuckSend(ALICE, 5_000n);
    const second = await stuckSend(BOB, 5_000n);
    await resolveStuckSend(db, first, 'sent', 'entry-77');
    await expect(resolveStuckSend(db, second, 'sent', 'entry-77')).rejects.toThrow(/already/);
    expect(await sendRow(second)).toMatchObject({ status: 'stuck' });
    expect(await account(db, BOB)).toMatchObject({ sending: 5_000n });
  });

  it('gives the balance back on not-sent, and takes no entry id with it', async () => {
    const id = await stuckSend(ALICE, 5_000n);
    await expect(resolveStuckSend(db, id, 'not-sent', 'entry-77')).rejects.toThrow(/entry id/);
    await resolveStuckSend(db, id, 'not-sent');
    expect(await sendRow(id)).toMatchObject({ status: 'refused' });
    expect(await account(db, ALICE)).toMatchObject({ free: 5_000n, sending: 0n });
  });

  it('refuses a send that is not stuck, or an outcome it does not know', async () => {
    await fund(ALICE, 5_000n);
    const id = await enqueueWithdrawal(db, ALICE, 5_000n, 'withdraw');
    await expect(resolveStuckSend(db, id, 'sent')).rejects.toThrow(/not stuck/);
    await expect(resolveStuckSend(db, id, 'maybe')).rejects.toThrow(/Outcome/);
  });
});
