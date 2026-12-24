/**
 * Stardust deposits. The game's history shows that the hub received an amount, but not from
 * whom, so each deposit is issued a unique "tagged" amount and matched on it exactly.
 */
import { randomUUID } from 'node:crypto';
import { allocateTag, formatStardust, INTENT_TTL_S, MIN_DEPOSIT_MSD } from '@sm/core';
import type { Db, Tx } from '../db/client';
import type { GameApi, HistoryEntry } from '../game/client';
import { halt } from '../halts';
import { addQuarantine, credit, releaseQuarantine } from '../ledger';

const MAX_OPEN_INTENTS_PER_USER = 5;
/** Advisory-lock key that serialises tag allocation across connections. */
const INTENT_LOCK = 7_316_001;
/**
 * A tag stays out of use this long after its intent ends. Without it, a tag freed at expiry
 * could be issued to someone else, and a late (or repeated) send from the first depositor
 * would be credited to the second. Within the grace period such a receipt matches no open
 * intent and is quarantined instead.
 */
const TAG_GRACE_MS = 2 * 60 * 60 * 1000;

export class DepositError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DepositError';
  }
}

export interface DepositIntent {
  id: string;
  tagMsd: bigint;
  expiresAt: Date;
}

/** With less than this left before trading stops, a new deposit could not arrive and be sold in time. */
export const DEPOSIT_CUTOFF_MS = 2 * 60_000;

/**
 * Reserves a tagged amount for `address` to send to the hub within the next 30 minutes, or until
 * `tradingStopsAt` if that is sooner. Trading can stop only a short while before the game stops
 * sends, so an amount still valid after the stop could bring in Stardust there is no time left
 * to send back.
 */
export async function createIntent(db: Db, address: string, requestedMsd: bigint, now: Date, tradingStopsAt?: Date): Promise<DepositIntent> {
  if (requestedMsd < MIN_DEPOSIT_MSD) {
    throw new DepositError(`Deposit must be at least ${formatStardust(MIN_DEPOSIT_MSD)} Stardust`);
  }
  if (tradingStopsAt && tradingStopsAt.getTime() - now.getTime() < DEPOSIT_CUTOFF_MS) {
    throw new DepositError('Deposits have closed: trading is about to stop.');
  }
  const ttlEnd = now.getTime() + INTENT_TTL_S * 1000;
  const expiresAt = new Date(tradingStopsAt ? Math.min(ttlEnd, tradingStopsAt.getTime()) : ttlEnd);
  // Choosing a tag reads every live intent and then inserts one. Two requests doing that at
  // once could each pick an amount the other has just claimed, so they take turns.
  return db.tx(async (tx) => {
    await tx.query('select pg_advisory_xact_lock($1)', [INTENT_LOCK]);
    const mine = await tx.query(
      `select 1 from deposit_intents where address = $1 and status = 'open' and expires_at >= $2`,
      [address, now],
    );
    if (mine.length >= MAX_OPEN_INTENTS_PER_USER) {
      throw new DepositError('You have too many open deposits. Complete one or wait for it to expire.');
    }
    const live = await tx.query<{ tag_msd: string; requested_msd: string }>(
      `select tag_msd, requested_msd from deposit_intents where status = 'open' or expires_at >= $1`,
      [new Date(now.getTime() - TAG_GRACE_MS)],
    );
    // A depositor may send the amount they typed instead of their tag. So no tag may equal an
    // amount someone has asked for, and nobody may ask for an amount that is already a tag.
    const tags = new Set(live.map((r) => BigInt(r.tag_msd)));
    if (tags.has(requestedMsd)) throw new DepositError('That exact amount is in use by another deposit. Try a slightly different amount.');
    const avoid = new Set([...tags, ...live.map((r) => BigInt(r.requested_msd))]);
    const tagMsd = allocateTag(requestedMsd, avoid);
    if (tagMsd === null) throw new DepositError('Too many deposits of this amount are open. Try a slightly different amount.');
    const id = randomUUID();
    await tx.query(
      `insert into deposit_intents (id, address, requested_msd, tag_msd, expires_at, created_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [id, address, requestedMsd, tagMsd, expiresAt, now],
    );
    return { id, tagMsd, expiresAt };
  });
}

/** Fetches hub history back to the newest entry already recorded; returns the new ones oldest first. */
async function unseenEntries(db: Db, game: GameApi): Promise<{ entries: HistoryEntry[]; reconciled: boolean }> {
  const unseen: HistoryEntry[] = [];
  let cursor: string | undefined;
  let reconciled = true;
  for (;;) {
    const page = await game.history(cursor);
    reconciled &&= page.reconciled;
    if (page.entries.length === 0) break;
    const known = await db.query<{ entry_id: string }>('select entry_id from hub_entries where entry_id = any($1)', [
      page.entries.map((e) => e.id),
    ]);
    const knownIds = new Set(known.map((r) => r.entry_id));
    let reachedKnown = false;
    for (const entry of page.entries) {
      if (knownIds.has(entry.id)) {
        reachedKnown = true;
        break;
      }
      unseen.push(entry);
    }
    if (reachedKnown || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { entries: unseen.reverse(), reconciled };
}

async function recordEntry(tx: Tx, entry: HistoryEntry, disposition: string): Promise<boolean> {
  const rows = await tx.query(
    `insert into hub_entries (entry_id, kind, normal_delta, at, disposition) values ($1, $2, $3, $4, $5)
     on conflict (entry_id) do nothing returning entry_id`,
    [entry.id, entry.kind, entry.normalDelta, entry.at, disposition],
  );
  return rows.length === 1;
}

/** Where the time of the last complete poll is kept: our clock, read before that poll fetched history. */
const POLLED_AT_KEY = 'deposits_polled_at';

/**
 * Reads new hub history and credits matching deposits. A receipt is credited only if its amount
 * equals an open intent's tag and it arrived while that intent was live; anything else that
 * arrives is quarantined for the owner to resolve. Safe to call repeatedly.
 *
 * The game stamps receipts with its own clock, which need not agree with ours, so wherever our
 * own records settle the question the game's stamp is not consulted:
 *  - Arrived after the intent was made: every receipt handled here is one the last complete
 *    poll did not see, so it arrived after that poll began. An intent that already existed then
 *    (both times ours) is older than the receipt.
 *  - Arrived before the intent expired: the receipt is in history now, so if the intent has not
 *    expired by `now` (ours) it was in time.
 * Only when neither holds (the intent was made since the last complete poll, or this poll is
 * running after the expiry) is the game's stamp compared with the intent's times. A clock
 * mismatch there can only quarantine a good deposit or credit a late one to the tag's one
 * holder. No tolerance is added: a tolerance on the lower bound would let an intent made just
 * after a stray receipt claim it.
 *
 * `now` must be read before this is called, since it is stored as the time this poll began.
 */
export async function pollDeposits(db: Db, game: GameApi, now: Date): Promise<{ credited: number; quarantined: number }> {
  const mark = await db.query<{ value: string }>('select value from kv where key = $1', [POLLED_AT_KEY]);
  const lastPollAt = mark[0] ? new Date(mark[0].value) : null;
  const { entries, reconciled } = await unseenEntries(db, game);
  if (!reconciled) await halt(db, 'The game reports that the hub account ledger does not reconcile');

  let credited = 0;
  let quarantined = 0;
  for (const entry of entries) {
    await db.tx(async (tx) => {
      if (entry.kind !== 'SEND_RECEIVE' || entry.normalDelta <= 0n) {
        await recordEntry(tx, entry, entry.kind === 'send' ? 'own-send' : 'ignored');
        return;
      }
      const matched = await tx.query<{ id: string; address: string }>(
        `update deposit_intents set status = 'credited', entry_id = $1
         where id = (
           select id from deposit_intents
           where status = 'open' and tag_msd = $2
             and (created_at <= $4::timestamptz or created_at <= $3)
             and (expires_at >= $5 or expires_at >= $3)
           limit 1 for update
         )
         returning id, address`,
        [entry.id, entry.normalDelta, entry.at, lastPollAt, now],
      );
      const intent = matched[0];
      if (!(await recordEntry(tx, entry, intent ? 'credited' : 'quarantined'))) {
        throw new Error(`Hub entry ${entry.id} was processed concurrently`);
      }
      if (intent) {
        await credit(tx, intent.address, entry.normalDelta);
        credited++;
      } else {
        await tx.query('insert into quarantine (entry_id, msd, at) values ($1, $2, $3)', [entry.id, entry.normalDelta, entry.at]);
        await addQuarantine(tx, entry.normalDelta);
        quarantined++;
      }
    });
  }

  // Expire only after history is processed up to now, so an in-time deposit is never missed
  // because the poller ran late.
  await db.query(`update deposit_intents set status = 'expired' where status = 'open' and expires_at < $1`, [now]);
  // Recorded only now, after every receipt this poll saw has been dealt with: a poll that failed
  // part-way leaves receipts to be handled again, and they must not then pass for new arrivals.
  await db.query(
    `insert into kv (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`,
    [POLLED_AT_KEY, JSON.stringify(now.toISOString())],
  );
  return { credited, quarantined };
}

/** Owner action: credit a quarantined receipt to the user it belongs to. */
export async function resolveQuarantine(db: Db, entryId: string, address: string): Promise<void> {
  await db.tx(async (tx) => {
    const rows = await tx.query<{ msd: string; resolved_to: string | null }>(
      'select msd, resolved_to from quarantine where entry_id = $1 for update',
      [entryId],
    );
    const row = rows[0];
    if (!row) throw new DepositError(`Quarantined entry ${entryId} not found`);
    if (row.resolved_to) throw new DepositError(`Entry ${entryId} was already resolved to ${row.resolved_to}`);
    await tx.query('update quarantine set resolved_to = $2, resolved_at = now() where entry_id = $1', [entryId, address]);
    await releaseQuarantine(tx, address.toLowerCase(), BigInt(row.msd));
  });
}
