/**
 * Watches that the event mirror keeps up with the chain.
 *
 * Deposits, withdrawals and cancellations reach the books only through the mirror. If it stops
 * (the node is down, refuses our log queries, or we cannot keep up), the books go stale without
 * anything else noticing: balances that have left the contract still look spendable here. So
 * when no pass has reached the chain head for a few minutes, in which time the chain has moved on
 * by a hundred blocks or more, trading halts. Withdrawals are not affected.
 *
 * Both times compared are our own clock.
 */
import type { Db } from '../db/client';
import { halt } from '../halts';

/**
 * How the mirror is doing, for the page to say so before anything is halted:
 *  - `ok`: it reached the chain head in the last little while.
 *  - `limited`: it has not, and the node's last answer was that we are over our request limit.
 *  - `behind`: it has not, for any other reason.
 */
export type ChainState = 'ok' | 'limited' | 'behind';

/** A few failed passes in a row. One slow answer from the node is not worth a notice. */
const DEFAULT_NOTICE_AFTER_MS = 45_000;

/** Whether a node refused us for asking too much: HTTP 429, or the words providers use for it. */
export function isRateLimit(err: unknown): boolean {
  for (let e: any = err, depth = 0; e && depth < 6; e = e.cause, depth++) {
    if (e.status === 429 || e.code === 429) return true;
    const text = `${e.shortMessage ?? ''} ${e.message ?? ''} ${e.details ?? ''}`;
    if (/\b429\b|rate limit|too many requests|compute units|capacity|quota|exceeded its/i.test(text)) return true;
  }
  return false;
}

/** About 150 blocks on Base. A restart, a deploy or a brief node outage is well inside it. */
const DEFAULT_MAX_BEHIND_MS = 5 * 60_000;

export class MirrorWatch {
  private lastCaughtUp: Date;
  private limited = false;

  /** `startedAt`: a server that has just started gets the full allowance to catch up. */
  constructor(
    startedAt: Date,
    private readonly maxBehindMs = DEFAULT_MAX_BEHIND_MS,
    private readonly noticeAfterMs = DEFAULT_NOTICE_AFTER_MS,
  ) {
    this.lastCaughtUp = startedAt;
  }

  /** Call when a mirror pass has finished, which means it reached the confirmed chain head. */
  caughtUp(now: Date): void {
    this.lastCaughtUp = now;
    this.limited = false;
  }

  /** Call when a mirror pass failed, so the page can say why deposits are slow to show. */
  failed(err: unknown): void {
    this.limited = isRateLimit(err);
  }

  /** What the page is told. Says nothing private: only that the mirror is slow, and whether a limit is why. */
  state(now: Date): ChainState {
    if (now.getTime() - this.lastCaughtUp.getTime() <= this.noticeAfterMs) return 'ok';
    return this.limited ? 'limited' : 'behind';
  }

  /** Halts trading if the mirror has been behind for too long. Returns whether it is keeping up. */
  async check(db: Db, now: Date): Promise<boolean> {
    if (now.getTime() - this.lastCaughtUp.getTime() <= this.maxBehindMs) return true;
    const cursor = await db.query<{ value: string }>(`select value from kv where key = 'vault_block'`);
    const where = cursor[0] ? `it stands at block ${cursor[0].value}` : 'it has not started';
    const minutes = Math.round(this.maxBehindMs / 60_000);
    await halt(db, `The chain mirror has not reached the chain head for over ${minutes} minutes (${where}); check BASE_RPC_URL and LOG_CHUNK_BLOCKS`);
    return false;
  }
}
