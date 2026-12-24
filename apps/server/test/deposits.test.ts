import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import { createIntent, pollDeposits, resolveQuarantine } from '../src/hub/deposits';
import { haltState } from '../src/halts';
import { ledgerTotal } from '../src/ledger';
import { account, memoryDb, systemBalance } from './helpers/db';
import { FakeGame } from './helpers/fake-game';

const ALICE = '0xalice';
const BOB = '0xbob';
const T0 = new Date('2026-12-20T12:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

let db: Db;
let game: FakeGame;

beforeEach(async () => {
  db = await memoryDb();
  game = new FakeGame();
});

describe('createIntent', () => {
  it('tags the deposit just below the requested amount and expires in 30 minutes', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, T0);
    expect(intent.tagMsd).toBeLessThan(250_000n);
    expect(intent.tagMsd).toBeGreaterThan(249_000n);
    expect(intent.expiresAt).toEqual(at(30));
  });

  it('quarantines a deposit of the amount the sender typed instead of their tag, even when others asked for the same', async () => {
    const alice = await createIntent(db, ALICE, 250_000n, T0);
    const bob = await createIntent(db, BOB, 250_000n, T0);
    expect(alice.tagMsd).not.toBe(250_000n);
    expect(bob.tagMsd).not.toBe(250_000n);

    // Bob sends the round amount he asked for, not his tag. Nobody may be credited with it.
    game.receive(250_000n, at(1));
    expect(await pollDeposits(db, game, at(2))).toEqual({ credited: 0, quarantined: 1 });
    expect((await account(db, ALICE)).free).toBe(0n);
    expect((await account(db, BOB)).free).toBe(0n);
  });

  it('never issues a tag equal to an amount someone else has asked to deposit', async () => {
    // Fill every tag under 250,500 except 250,000, which Alice has asked for.
    await createIntent(db, ALICE, 250_000n, T0);
    const open = await db.query<{ tag_msd: string }>('select tag_msd from deposit_intents');
    const taken = new Set(open.map((r) => r.tag_msd));
    for (let t = 249_501n; t < 250_500n; t++) {
      if (t === 250_000n || taken.has(`${t}`)) continue;
      await db.query(
        `insert into deposit_intents (id, address, requested_msd, tag_msd, expires_at, created_at) values (gen_random_uuid(), $1, $2, $2, $3, $4)`,
        [`0x${t.toString(16).padStart(40, '0')}`, t, at(30), T0],
      );
    }
    await expect(createIntent(db, BOB, 250_500n, T0)).rejects.toThrow(/different amount/i);
  });

  it('refuses a request for an amount that is someone else\'s tag', async () => {
    const alice = await createIntent(db, ALICE, 250_000n, T0);
    await expect(createIntent(db, BOB, alice.tagMsd, T0)).rejects.toThrow(/different amount/i);
  });

  it('gives two requests for the same amount different tags', async () => {
    const a = await createIntent(db, ALICE, 250_000n, T0);
    const b = await createIntent(db, BOB, 250_000n, T0);
    expect(a.tagMsd).not.toBe(b.tagMsd);
    expect(b.tagMsd).toBeLessThan(250_000n);
  });

  it('keeps an expired tag out of use for two hours, so a late deposit cannot reach someone else', async () => {
    const alice = await createIntent(db, ALICE, 250_000n, T0);
    await pollDeposits(db, game, at(31));

    const bob = await createIntent(db, BOB, 250_000n, at(31));
    expect(bob.tagMsd).not.toBe(alice.tagMsd);

    // Alice sends late. It must be quarantined, not credited to Bob.
    game.receive(alice.tagMsd, at(32));
    expect(await pollDeposits(db, game, at(33))).toEqual({ credited: 0, quarantined: 1 });
    expect((await account(db, BOB)).free).toBe(0n);
  });

  it('frees a tag again once the two-hour grace period has passed', async () => {
    const alice = await createIntent(db, ALICE, 250_000n, T0);
    await pollDeposits(db, game, at(31));
    await db.query(`update deposit_intents set tag_msd = 249_999 where id = $1`, [alice.id]);
    await expect(createIntent(db, BOB, 249_999n, at(60))).rejects.toThrow(/different amount/i);
    await expect(createIntent(db, BOB, 249_999n, at(30 + 121))).resolves.toBeTruthy();
  });

  it('rejects a deposit below 2 Stardust', async () => {
    await expect(createIntent(db, ALICE, 1_999n, T0)).rejects.toThrow(/at least 2 Stardust/i);
  });

  it('never issues an amount that outlives trading', async () => {
    // Twenty minutes of trading left: the amount is good for twenty minutes, not thirty.
    const stop = at(20);
    const intent = await createIntent(db, ALICE, 250_000n, T0, stop);
    expect(intent.expiresAt).toEqual(stop);
    // Plenty of time left: the usual thirty minutes.
    expect((await createIntent(db, BOB, 350_000n, T0, at(600))).expiresAt).toEqual(at(30));
  });

  it('issues no amount in the last two minutes of trading, or after it', async () => {
    await expect(createIntent(db, ALICE, 250_000n, T0, at(1))).rejects.toThrow(/Deposits have closed/);
    await expect(createIntent(db, ALICE, 250_000n, T0, at(-5))).rejects.toThrow(/Deposits have closed/);
    await expect(createIntent(db, ALICE, 250_000n, T0, at(3))).resolves.toBeTruthy();
  });

  it('limits how many deposits one user can have open', async () => {
    for (let i = 0; i < 5; i++) await createIntent(db, ALICE, 250_000n, T0);
    await expect(createIntent(db, ALICE, 250_000n, T0)).rejects.toThrow(/open deposits/i);
  });
});

describe('pollDeposits', () => {
  it('credits a receipt that matches an open tag, exactly once', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, T0);
    game.receive(intent.tagMsd, at(1));

    expect(await pollDeposits(db, game, at(2))).toEqual({ credited: 1, quarantined: 0 });
    expect((await account(db, ALICE)).free).toBe(intent.tagMsd);

    expect(await pollDeposits(db, game, at(3))).toEqual({ credited: 0, quarantined: 0 });
    expect((await account(db, ALICE)).free).toBe(intent.tagMsd);
  });

  it('credits each of two users their own deposit when both asked for the same amount', async () => {
    const a = await createIntent(db, ALICE, 250_000n, T0);
    const b = await createIntent(db, BOB, 250_000n, T0);
    // Bob's arrives first.
    game.receive(b.tagMsd, at(1));
    game.receive(a.tagMsd, at(2));

    expect(await pollDeposits(db, game, at(3))).toEqual({ credited: 2, quarantined: 0 });
    expect((await account(db, ALICE)).free).toBe(a.tagMsd);
    expect((await account(db, BOB)).free).toBe(b.tagMsd);
  });

  it('does not credit a second receipt of the same tagged amount', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, T0);
    game.receive(intent.tagMsd, at(1));
    game.receive(intent.tagMsd, at(2));

    expect(await pollDeposits(db, game, at(3))).toEqual({ credited: 1, quarantined: 1 });
    expect((await account(db, ALICE)).free).toBe(intent.tagMsd);
    expect(await systemBalance(db, 'quarantine')).toBe(intent.tagMsd);
  });

  it('quarantines a receipt of an amount nobody was told to send', async () => {
    await createIntent(db, ALICE, 250_000n, T0);
    const entryId = game.receive(123_456n, at(1));

    expect(await pollDeposits(db, game, at(2))).toEqual({ credited: 0, quarantined: 1 });
    expect((await account(db, ALICE)).free).toBe(0n);
    expect(await systemBalance(db, 'quarantine')).toBe(123_456n);
    expect(await db.tx((tx) => ledgerTotal(tx))).toBe(123_456n);
    const rows = await db.query<{ entry_id: string }>('select entry_id from quarantine');
    expect(rows.map((r) => r.entry_id)).toEqual([entryId]);
  });

  it('quarantines a receipt that arrived after its intent expired', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, T0);
    game.receive(intent.tagMsd, at(31));
    expect(await pollDeposits(db, game, at(32))).toEqual({ credited: 0, quarantined: 1 });
    expect((await account(db, ALICE)).free).toBe(0n);
  });

  it('still credits an in-time receipt when the poller only runs after the expiry', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, T0);
    game.receive(intent.tagMsd, at(29));
    expect(await pollDeposits(db, game, at(45))).toEqual({ credited: 1, quarantined: 0 });
  });

  describe('when the game\'s clock and ours disagree', () => {
    it('credits a deposit the game stamps earlier than the intent, when the intent was already there at the last poll', async () => {
      const intent = await createIntent(db, ALICE, 250_000n, T0);
      await pollDeposits(db, game, at(1)); // nothing had arrived yet
      game.receive(intent.tagMsd, at(-5)); // the game's clock runs minutes behind ours
      expect(await pollDeposits(db, game, at(2))).toEqual({ credited: 1, quarantined: 0 });
      expect((await account(db, ALICE)).free).toBe(intent.tagMsd);
    });

    it('credits a deposit the game stamps after the expiry, when the intent has not expired on our clock', async () => {
      const intent = await createIntent(db, ALICE, 250_000n, T0);
      await pollDeposits(db, game, at(1));
      game.receive(intent.tagMsd, at(600)); // the game's clock runs hours ahead of ours
      expect(await pollDeposits(db, game, at(2))).toEqual({ credited: 1, quarantined: 0 });
    });

    it('does not credit a receipt to an intent made after the last poll when the game stamps it before the intent', async () => {
      await pollDeposits(db, game, at(1));
      // Someone's stray receipt lands; before the next poll another user gets an intent whose tag equals it.
      game.receive(249_500n, at(2));
      const late = await createIntent(db, BOB, 250_000n, at(3));
      await db.query(`update deposit_intents set tag_msd = 249500 where id = $1`, [late.id]);
      expect(await pollDeposits(db, game, at(4))).toEqual({ credited: 0, quarantined: 1 });
      expect((await account(db, BOB)).free).toBe(0n);
    });

    it('does not take a first poll, or a poll that failed part-way, as proof that a receipt is new', async () => {
      game.receive(249_500n, at(2));
      const first = await createIntent(db, BOB, 250_000n, at(3));
      await db.query(`update deposit_intents set tag_msd = 249500 where id = $1`, [first.id]);
      expect(await pollDeposits(db, game, at(4))).toEqual({ credited: 0, quarantined: 1 });

      // A stray receipt lands and an intent with a matching tag is made after it. The next poll
      // sees the receipt but fails before recording it: that poll must not count as one the
      // intent was already there for.
      game.receive(249_400n, at(5));
      const second = await createIntent(db, BOB, 250_000n, at(6));
      await db.query(`update deposit_intents set tag_msd = 249400 where id = $1`, [second.id]);
      const tx = db.tx;
      db.tx = () => Promise.reject(new Error('database hiccup'));
      await expect(pollDeposits(db, game, at(7))).rejects.toThrow('database hiccup');
      db.tx = tx;
      expect(await pollDeposits(db, game, at(8))).toEqual({ credited: 0, quarantined: 1 });
      expect((await account(db, BOB)).free).toBe(0n);
    });

    it('still quarantines a late receipt when the poll runs after the expiry, however long the intent has existed', async () => {
      const intent = await createIntent(db, ALICE, 250_000n, T0);
      await pollDeposits(db, game, at(1));
      game.receive(intent.tagMsd, at(31));
      expect(await pollDeposits(db, game, at(32))).toEqual({ credited: 0, quarantined: 1 });
    });
  });

  it('walks back through pages only as far as the first entry it has already seen', async () => {
    game.pageSize = 2;
    const first = await createIntent(db, ALICE, 100_000n, T0);
    game.receive(first.tagMsd, at(1));
    await pollDeposits(db, game, at(2));

    const intents = [];
    for (let i = 0; i < 5; i++) intents.push(await createIntent(db, BOB, 200_000n, at(2)));
    intents.forEach((intent, i) => game.receive(intent.tagMsd, at(3 + i)));

    expect(await pollDeposits(db, game, at(10))).toEqual({ credited: 5, quarantined: 0 });
    expect((await account(db, ALICE)).free).toBe(first.tagMsd);
    expect((await account(db, BOB)).free).toBe(intents.reduce((sum, i) => sum + i.tagMsd, 0n));
  });

  it('records the hub’s own sends without treating them as deposits', async () => {
    const intent = await createIntent(db, ALICE, 250_000n, T0);
    game.receive(intent.tagMsd, at(1));
    await game.send('0xsomeone', 50_000n, 'req');
    expect(await pollDeposits(db, game, at(2))).toEqual({ credited: 1, quarantined: 0 });
    const rows = await db.query<{ disposition: string }>(`select disposition from hub_entries where kind = 'send'`);
    expect(rows).toEqual([{ disposition: 'own-send' }]);
  });

  it('halts trading when the game says its own ledger does not reconcile', async () => {
    game.reconciled = false;
    await pollDeposits(db, game, at(1));
    expect((await haltState(db)).halted).toBe(true);
  });
});

describe('resolveQuarantine', () => {
  it('moves a quarantined receipt to the named user, once', async () => {
    const entryId = game.receive(123_456n, at(1));
    await pollDeposits(db, game, at(2));

    await resolveQuarantine(db, entryId, ALICE);
    expect((await account(db, ALICE)).free).toBe(123_456n);
    expect(await systemBalance(db, 'quarantine')).toBe(0n);
    expect(await db.tx((tx) => ledgerTotal(tx))).toBe(123_456n);

    await expect(resolveQuarantine(db, entryId, BOB)).rejects.toThrow(/already resolved/i);
    await expect(resolveQuarantine(db, 'missing', BOB)).rejects.toThrow(/not found/i);
  });
});
