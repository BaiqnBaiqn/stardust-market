/**
 * The hub's outgoing Stardust. Sends are irreversible, so they run one at a time through a
 * queue, and a send whose outcome is unknown is never repeated until hub history shows whether
 * it happened.
 */
import { formatStardust, MIN_ORDER_MSD } from '@sm/core';
import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../db/client';
import {
  GameRateLimited,
  GameRefused,
  GameSchemaError,
  GameUnavailable,
  type GameApi,
} from '../game/client';
import { halt } from '../halts';
import { completeSend, feeBalance, holdForSend, refundSend, takeFee } from '../ledger';

export type SendKind = 'withdraw' | 'fee' | 'return';

export interface SendOutcome {
  outcome: 'idle' | 'sent' | 'refused' | 'retry-later' | 'stuck';
  retryAfterMs?: number;
}

/**
 * A same-amount send completed this recently, whose own history entry we never pinned down,
 * could still surface in history late and be mistaken for the send in question. Both times
 * are read from our own clock; the game's clock is never compared with ours.
 */
const AMBIGUITY_WINDOW_MS = 120_000;
/** The anchor recorded when hub history was empty before the first attempt. */
const HISTORY_START = '';
/** The game's answer to a request id it has already carried out. */
const REQUEST_ID_USED = 'CHASM_REQUEST_ID_USED';
const DEFAULT_RETRY_MS = 5_000;
/**
 * How many attempts may end without a clear answer before the send is set aside as stuck. Each
 * one is followed by a wait for history to settle, so this is about ten minutes at the head of
 * the queue. Without a limit, one send the game keeps failing on would hold up every send
 * behind it for ever, wind-down returns included. Setting it aside never sends or refunds
 * anything: the balance stays held until the owner has looked.
 */
const MAX_UNKNOWN_OUTCOMES = 5;
/**
 * After this many rate limits in a row, a send that has only ever been rate limited goes to the
 * back of the queue, in case the limit is on its recipient and not on the hub.
 */
const RATE_LIMITS_BEFORE_REQUEUE = 5;

interface SendRow {
  id: string;
  address: string;
  msd: string;
  kind: SendKind;
  uncertain: boolean;
  attempts: number;
  last_attempt_at: Date | null;
  first_attempt_at: Date | null;
  after_entry_id: string | null;
  had_unknown_outcome: boolean;
  unknown_outcomes: number;
}

async function insertSend(tx: Tx, address: string, msd: bigint, kind: SendKind): Promise<string> {
  const id = randomUUID();
  await tx.query('insert into sends (id, address, msd, kind) values ($1, $2, $3, $4)', [id, address, msd, kind]);
  return id;
}

/** Holds `msd` of the user's free balance and queues it to be sent to their game account. */
export function enqueueWithdrawal(db: Db, address: string, msd: bigint, kind: 'withdraw' | 'return'): Promise<string> {
  return db.tx(async (tx) => {
    await holdForSend(tx, address, msd);
    return insertSend(tx, address, msd, kind);
  });
}

export class WithdrawalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WithdrawalError';
  }
}

/**
 * A withdrawal asked for by the user. The hub sends one item at a time, so the queue is a
 * shared resource: each user may have one withdrawal waiting, and it must be at least
 * 1 Stardust unless it empties their balance. Otherwise one wallet could queue thousands of
 * tiny sends and delay everyone's, including the returns at wind-down.
 */
export function requestWithdrawal(db: Db, address: string, msd: bigint): Promise<string> {
  return db.tx(async (tx) => {
    const rows = await tx.query<{ free_msd: string }>('select free_msd from stardust_accounts where address = $1 for update', [address]);
    const free = BigInt(rows[0]?.free_msd ?? 0);
    if (msd < MIN_ORDER_MSD && msd !== free) {
      throw new WithdrawalError(`Withdraw at least ${formatStardust(MIN_ORDER_MSD)} Stardust, or your whole balance`);
    }
    const queued = await tx.query(`select 1 from sends where address = $1 and status = 'queued' and kind <> 'fee'`, [address]);
    if (queued.length > 0) throw new WithdrawalError('You already have a withdrawal waiting to be sent. Try again once it has gone.');
    await holdForSend(tx, address, msd);
    return insertSend(tx, address, msd, 'withdraw');
  });
}

/** Queues the user's whole free balance, unless they opted out or already have a send queued. */
export function enqueueAutoWithdraw(db: Db, address: string): Promise<string | null> {
  return db.tx(async (tx) => {
    const user = await tx.query<{ auto_withdraw: boolean }>('select auto_withdraw from users where address = $1', [address]);
    if (user[0] && !user[0].auto_withdraw) return null;
    const queued = await tx.query(`select 1 from sends where address = $1 and status = 'queued' and kind <> 'fee'`, [address]);
    if (queued.length > 0) return null;
    const rows = await tx.query<{ free_msd: string }>('select free_msd from stardust_accounts where address = $1 for update', [
      address,
    ]);
    const free = BigInt(rows[0]?.free_msd ?? 0);
    if (free <= 0n) return null;
    await holdForSend(tx, address, free);
    return insertSend(tx, address, free, 'withdraw');
  });
}

/** Queues the current fee balance to the owner's game account. One sweep at a time. */
export function enqueueFeeSweep(db: Db, ownerGameAddress: string): Promise<string | null> {
  return db.tx(async (tx) => {
    const queued = await tx.query(`select 1 from sends where kind = 'fee' and status in ('queued', 'stuck')`);
    if (queued.length > 0) return null;
    const fee = await feeBalance(tx);
    if (fee <= 0n) return null;
    return insertSend(tx, ownerGameAddress, fee, 'fee');
  });
}

async function markSent(db: Db, send: SendRow, now: Date, entryId: string | null): Promise<void> {
  const msd = BigInt(send.msd);
  await db.tx(async (tx) => {
    await tx.query(`update sends set status = 'sent', uncertain = false, sent_at = $2, error = null, history_entry_id = $3 where id = $1`, [
      send.id,
      now,
      entryId,
    ]);
    if (send.kind === 'fee') await takeFee(tx, msd);
    else await completeSend(tx, send.address, msd);
  });
}

/** How long to wait before trusting that an attempt is absent from history. */
const SETTLE_WAIT_MS = 120_000;
const MAX_HISTORY_PAGES = 50;

type Verdict = { is: 'happened'; entryId: string } | { is: 'did-not-happen' | 'ambiguous' | 'too-soon' };

/**
 * Looks in hub history for the entry this send produced: a send of exactly its amount, newer
 * than the anchor recorded before its first attempt, that no other send has been matched to.
 * Sends go out one at a time, and a send with an unknown outcome keeps its place at the head of
 * the queue, so nothing else of ours can appear after the anchor while its outcome is open. (A
 * send that was only ever rate limited may let others pass; their entries are told apart by
 * being matched to those sends, and an unmatched one stops any conclusion: see hasUnmatchedTwin.)
 * Nothing here depends on what time the game thinks it is.
 *
 * 'unreadable' means history could not be followed back to the anchor, or showed more than one
 * candidate, so no conclusion is safe.
 */
async function findOwnEntry(db: Db, game: GameApi, send: SendRow, anchor: string): Promise<{ found: string } | 'absent' | 'unreadable'> {
  const msd = BigInt(send.msd);
  const candidates: string[] = [];
  let cursor: string | undefined;
  let reachedAnchor = false;
  for (let page = 0; page < MAX_HISTORY_PAGES && !reachedAnchor; page++) {
    const result = await game.history(cursor);
    for (const entry of result.entries) {
      if (entry.id === anchor) {
        reachedAnchor = true;
        break;
      }
      if (entry.kind === 'send' && entry.normalDelta === -msd) candidates.push(entry.id);
    }
    if (reachedAnchor) break;
    if (!result.nextCursor) {
      // The very start of history. That is the anchor only if history was empty back then;
      // otherwise the anchor entry has vanished and nothing can be concluded.
      if (anchor !== HISTORY_START) return 'unreadable';
      reachedAnchor = true;
    } else if (result.entries.length === 0) {
      return 'unreadable'; // more pages promised, nothing returned
    } else {
      cursor = result.nextCursor;
    }
  }
  if (!reachedAnchor) return 'unreadable';
  if (candidates.length === 0) return 'absent';
  const taken = await db.query<{ history_entry_id: string }>('select history_entry_id from sends where history_entry_id = any($1) and id <> $2', [
    candidates,
    send.id,
  ]);
  const takenIds = new Set(taken.map((r) => r.history_entry_id));
  const free = candidates.filter((id) => !takenIds.has(id));
  if (free.length === 0) return 'absent';
  return free.length === 1 ? { found: free[0]! } : 'unreadable';
}

/**
 * Whether another send of the same amount exists that was never matched to its own history
 * entry: one that is stuck, or one completed shortly before this send's first attempt. Its
 * entry could surface late and pass for this send's, so while one exists nothing is matched.
 */
async function hasUnmatchedTwin(db: Db, send: SendRow, firstAttempt: Date): Promise<boolean> {
  const twins = await db.query(
    `select 1 from sends where id <> $1 and msd = $2 and history_entry_id is null
       and (status = 'stuck' or (status = 'sent' and sent_at >= $3))`,
    [send.id, BigInt(send.msd), new Date(firstAttempt.getTime() - AMBIGUITY_WINDOW_MS)],
  );
  return twins.length > 0;
}

/**
 * Decides, from hub history, whether an attempt with an unknown outcome went through.
 *
 * This fails closed, because a wrong "did not happen" sends someone's Stardust twice and a
 * wrong "happened" leaves someone unpaid:
 *  - 'happened' needs exactly one unmatched entry of this amount after the send's anchor.
 *  - 'did-not-happen' needs history read all the way back to the anchor with no such entry, AND
 *    enough time, on our own clock, for a request the game was still processing to have landed.
 *  - anything else is 'ambiguous'.
 */
async function resolveUncertain(db: Db, game: GameApi, send: SendRow, now: Date): Promise<Verdict> {
  const attemptedAt = send.last_attempt_at!.getTime();
  if (send.after_entry_id === null) return { is: 'ambiguous' }; // attempted before anchors were recorded

  if (await hasUnmatchedTwin(db, send, send.first_attempt_at ?? send.last_attempt_at!)) return { is: 'ambiguous' };

  const own = await findOwnEntry(db, game, send, send.after_entry_id);
  if (own === 'unreadable') return { is: 'ambiguous' };
  if (own !== 'absent') return { is: 'happened', entryId: own.found };
  return { is: now.getTime() - attemptedAt >= SETTLE_WAIT_MS ? 'did-not-happen' : 'too-soon' };
}

async function markStuck(db: Db, send: SendRow, error: string, reason: string): Promise<SendOutcome> {
  await db.query(`update sends set status = 'stuck', error = $2 where id = $1`, [send.id, error]);
  await halt(db, reason);
  return { outcome: 'stuck' };
}

/** Handles the oldest queued send. Call it on a timer; it does at most one send per call. */
export async function processNextSend(db: Db, game: GameApi, now: Date): Promise<SendOutcome> {
  const rows = await db.query<SendRow>(
    `select id, address, msd, kind, uncertain, attempts, last_attempt_at, first_attempt_at, after_entry_id, had_unknown_outcome,
            unknown_outcomes
     from sends where status = 'queued' order by seq limit 1`,
  );
  const send = rows[0];
  if (!send) return { outcome: 'idle' };
  const msd = BigInt(send.msd);

  if (send.uncertain) {
    const verdict = await resolveUncertain(db, game, send, now);
    if (verdict.is === 'happened') {
      await markSent(db, send, now, verdict.entryId);
      return { outcome: 'sent' };
    }
    if (verdict.is === 'too-soon') return { outcome: 'retry-later', retryAfterMs: DEFAULT_RETRY_MS };
    if (verdict.is === 'ambiguous') {
      return markStuck(db, send, 'Outcome unknown and hub history cannot settle it; needs manual resolution', `Send ${send.id} has an unknown outcome and needs manual resolution`);
    }
    // History says the last attempt did not go through. That is the only verdict that leads to
    // another attempt, so it is the one place a send could go round for ever. After enough
    // rounds it is set aside instead, exactly like any other stuck send: nothing more is sent,
    // nothing is refunded, trading halts, and the next send in the queue gets its turn.
    if (send.unknown_outcomes + 1 >= MAX_UNKNOWN_OUTCOMES) {
      await db.query('update sends set unknown_outcomes = unknown_outcomes + 1 where id = $1', [send.id]);
      return markStuck(
        db,
        send,
        `No clear answer from the game after ${send.unknown_outcomes + 1} attempts, and hub history shows none of them; needs manual resolution`,
        `Send ${send.id} got no clear answer from the game ${send.unknown_outcomes + 1} times and was set aside`,
      );
    }
  }

  // Before the first attempt, note where hub history stands. If that cannot be read, nothing is
  // sent: without it a lost reply could never be told from a send that did not happen.
  let anchor = send.after_entry_id;
  if (anchor === null) {
    try {
      anchor = (await game.history()).entries[0]?.id ?? HISTORY_START;
    } catch (err) {
      if (err instanceof GameRateLimited) return { outcome: 'retry-later', retryAfterMs: err.retryAfterMs };
      if (err instanceof GameUnavailable) return { outcome: 'retry-later', retryAfterMs: DEFAULT_RETRY_MS };
      throw err;
    }
  }

  // Record the attempt before making it, so a crash mid-request is treated as unknown. The
  // update only succeeds for whoever saw the row as it still is: if another copy of the server
  // took this send in the meantime, this one leaves it alone.
  const claimed = await db.query(
    `update sends set uncertain = true, attempts = attempts + 1, last_attempt_at = $2, after_entry_id = $3,
            first_attempt_at = coalesce(first_attempt_at, $2), had_unknown_outcome = $5,
            unknown_outcomes = unknown_outcomes + $6
     where id = $1 and status = 'queued' and attempts = $4 returning id`,
    [send.id, now, anchor, send.attempts, send.had_unknown_outcome || send.uncertain, send.uncertain ? 1 : 0],
  );
  if (claimed.length === 0) return { outcome: 'retry-later', retryAfterMs: DEFAULT_RETRY_MS };
  // Arriving here with the row still marked uncertain means an earlier attempt had no clear
  // answer and was judged, from history, not to have happened. That judgement can be wrong if
  // the game is slow to show a send, so from now on no refusal is taken as proof.
  const earlierUnknown = send.had_unknown_outcome || send.uncertain;
  const firstAttempt = send.first_attempt_at ?? now;

  try {
    await game.send(send.address, msd, send.id);
  } catch (err) {
    if (err instanceof GameRefused && (err.code === REQUEST_ID_USED || earlierUnknown)) {
      // Either the game says it already carried out this request id, or it refused a retry of a
      // send whose first try may have gone through. Neither is a reason to give the Stardust
      // back. If history shows the send, it is done; if not, a person must look before anything
      // else moves.
      const own = (await hasUnmatchedTwin(db, send, firstAttempt)) ? 'unreadable' : await findOwnEntry(db, game, send, anchor).catch(() => 'unreadable' as const);
      if (own !== 'absent' && own !== 'unreadable') {
        await markSent(db, send, now, own.found);
        return { outcome: 'sent' };
      }
      return markStuck(
        db,
        send,
        `The game refused a retry (${err.code}), but an earlier attempt may have gone through; needs manual resolution`,
        `Send ${send.id}: a retry was refused (${err.code}) after an attempt that may have been sent`,
      );
    }
    if (err instanceof GameRefused) {
      await db.tx(async (tx) => {
        await tx.query(`update sends set status = 'refused', uncertain = false, error = $2 where id = $1`, [send.id, err.message]);
        if (send.kind !== 'fee') await refundSend(tx, send.address, msd);
      });
      return { outcome: 'refused' };
    }
    if (err instanceof GameRateLimited) {
      // A send that has only ever been rate limited has, by the game's own account, never been
      // carried out, so letting others go first cannot confuse it with them. One that ever had
      // an unknown outcome keeps its place: nothing else of ours may enter history until it is
      // settled.
      const requeue = !earlierUnknown && (send.attempts + 1) % RATE_LIMITS_BEFORE_REQUEUE === 0;
      await db.query(
        `update sends set uncertain = false${requeue ? `, seq = nextval(pg_get_serial_sequence('sends', 'seq'))` : ''} where id = $1`,
        [send.id],
      );
      return { outcome: 'retry-later', retryAfterMs: err.retryAfterMs };
    }
    if (err instanceof GameSchemaError) {
      // The game answered 2xx in a shape we do not know: the send probably happened.
      await halt(db, `Game API changed shape during a send: ${err.message}`);
      return { outcome: 'retry-later', retryAfterMs: DEFAULT_RETRY_MS };
    }
    if (err instanceof GameUnavailable) {
      await db.query(`update sends set error = $2 where id = $1`, [send.id, err.message]);
      return { outcome: 'retry-later', retryAfterMs: DEFAULT_RETRY_MS };
    }
    throw err;
  }

  // Pin the send to its own history entry while it is fresh, so a later send of the same amount
  // can never be confused with it. Best effort: the send itself has succeeded either way.
  // If an unmatched send of the same amount is around, the entry cannot be told from that one's
  // and is left unpinned.
  const own = (await hasUnmatchedTwin(db, send, firstAttempt)) ? 'unreadable' : await findOwnEntry(db, game, send, anchor).catch(() => 'unreadable' as const);
  await markSent(db, send, now, own !== 'absent' && own !== 'unreadable' ? own.found : null);
  return { outcome: 'sent' };
}

/**
 * Owner action: settles a stuck send after the hub's history has been checked by hand.
 *
 * `sent` completes it; `not-sent` gives the balance back to the user. With `sent`, pass the id of
 * the history entry that is this send when it is known: an unpinned send of the same amount as
 * a later one makes that later one's outcome impossible to settle from history (see
 * hasUnmatchedTwin), so pinning it keeps the queue from sticking again. An entry can be one
 * send only, so an id already given to another send is refused.
 */
export async function resolveStuckSend(db: Db, id: string, outcome: string, entryId?: string): Promise<void> {
  if (outcome !== 'sent' && outcome !== 'not-sent') throw new Error('Outcome must be "sent" or "not-sent"');
  if (entryId !== undefined && outcome !== 'sent') throw new Error('A history entry id only goes with "sent"');
  if (entryId !== undefined && !entryId.trim()) throw new Error('The history entry id is empty');
  await db.tx(async (tx) => {
    const rows = await tx.query<{ address: string; msd: string; kind: string; status: string }>(
      `select address, msd, kind, status from sends where id = $1 for update`,
      [id],
    );
    const send = rows[0];
    if (!send) throw new Error(`Send ${id} not found`);
    if (send.status !== 'stuck') throw new Error(`Send ${id} is ${send.status}, not stuck`);
    const msd = BigInt(send.msd);
    if (outcome === 'sent') {
      if (entryId !== undefined) {
        const taken = await tx.query<{ id: string }>(`select id from sends where history_entry_id = $1 and id <> $2`, [entryId, id]);
        if (taken[0]) throw new Error(`History entry ${entryId} already belongs to send ${taken[0].id}`);
      }
      await tx.query(
        `update sends set status = 'sent', uncertain = false, sent_at = now(), error = 'resolved by owner: sent', history_entry_id = $2 where id = $1`,
        [id, entryId ?? null],
      );
      if (send.kind === 'fee') await takeFee(tx, msd);
      else await completeSend(tx, send.address, msd);
    } else {
      await tx.query(`update sends set status = 'refused', uncertain = false, error = 'resolved by owner: not sent' where id = $1`, [id]);
      if (send.kind !== 'fee') await refundSend(tx, send.address, msd);
    }
  });
}
