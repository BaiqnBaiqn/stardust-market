/**
 * Wind-down. Stardust cannot be sent after the game's `finalAt`, so trading stops a lead time
 * before it and every balance is sent back to its owner's game account.
 *
 * `finalAt` is re-read from the game on every check, never cached, because the team can move
 * it. All steps are idempotent: the check runs on a timer until nothing is left.
 */
import type { Db } from './db/client';
import type { Engine } from './engine';
import type { GameApi } from './game/client';
import { enqueueFeeSweep, enqueueWithdrawal } from './hub/sender';
import type { MarketInfo } from './market-info';
import { safeError } from './log';

export type WindDownStatus = 'open' | 'closing' | 'closed';

/**
 * How long to leave a user alone after the game refused their return. Whatever made the game
 * refuse (an unconfirmed wallet, say) rarely clears in seconds, and trying at every check would
 * put a refused send through the one-at-a-time queue, and a call to the game, every 30 seconds
 * per such user for hours. The user can still ask for a withdrawal themselves at any time.
 */
const REFUSED_RETRY_MS = 10 * 60_000;
/** This close to the deadline every check retries: there may be no later chance. */
const LAST_CHANCE_MS = 30 * 60_000;

/** Owner action: start the wind-down on the next check regardless of the clock. */
export async function forceWindDown(db: Db): Promise<void> {
  await db.query(`insert into kv (key, value) values ('winddown_now', 'true'::jsonb) on conflict (key) do nothing`);
}

export async function checkWindDown(
  db: Db,
  engine: Engine,
  game: GameApi,
  market: MarketInfo,
  cfg: { ownerGameAddress: string },
  now: Date,
): Promise<WindDownStatus> {
  // If the game cannot be read, fall back to the schedule we last saw rather than skip the
  // check: failing to wind down is worse than winding down on slightly old information.
  let snap = market.snapshot;
  try {
    snap = await market.refresh(db, game);
  } catch (err) {
    console.error(`[winddown] could not read the game state; using the last known schedule: ${safeError(err)}`);
  }
  const forced = (await db.query(`select 1 from kv where key = 'winddown_now'`)).length > 0;
  if (!forced && !engine.isClosed && (!snap || now.getTime() < snap.tradingStopsAt.getTime())) return 'open';

  if (!engine.isClosed) {
    const cancelled = await engine.close();
    console.log(`[winddown] trading closed; ${cancelled} open orders cancelled`);
  }
  // Open deposit intents are left to run out on their own (30 minutes at most; no new ones are
  // issued once trading is closed). Expiring them here would quarantine a deposit that was sent
  // in time but had not been read from the game yet. One that arrives is credited by the deposit
  // poll and goes back with the returns below.

  // After finalAt the game refuses sends, so there is nothing more we can do from here.
  if (snap && now.getTime() >= snap.finalAt.getTime()) return 'closed';

  // Return every free balance, largest first, skipping users who already have a send queued.
  // A refused return puts the balance back to free, so it is picked up again, after a pause.
  // Both times in the comparison are our own clock.
  const lastChance = snap !== null && snap.finalAt.getTime() - now.getTime() <= LAST_CHANCE_MS;
  const refusedSince = new Date(now.getTime() - (lastChance ? 0 : REFUSED_RETRY_MS));
  const owed = await db.query<{ address: string; free_msd: string }>(
    `select a.address, a.free_msd from stardust_accounts a
     where a.free_msd > 0
       and not exists (select 1 from sends s where s.address = a.address and s.status = 'queued' and s.kind <> 'fee')
       and not exists (select 1 from sends s where s.address = a.address and s.status = 'refused' and s.kind = 'return'
                         and s.last_attempt_at > $1)
     order by a.free_msd desc, a.address`,
    [refusedSince],
  );
  for (const row of owed) await enqueueWithdrawal(db, row.address, BigInt(row.free_msd), 'return');
  await enqueueFeeSweep(db, cfg.ownerGameAddress);

  const remaining = await db.query<{ total: string }>(
    `select (select coalesce(sum(free_msd + reserved_msd + pending_msd + sending_msd), 0) from stardust_accounts)
          + (select coalesce(sum(msd), 0) from system_balances where key in ('fee', 'quarantine')) as total`,
  );
  return BigInt(remaining[0]!.total) === 0n ? 'closed' : 'closing';
}

/**
 * Balances still on the venue, with the game's reason when a return was refused. Receipts that
 * matched no deposit are listed too: they are Stardust the hub holds for someone, and only the
 * owner can say for whom.
 */
export async function unreturned(db: Db): Promise<{ address: string; msd: bigint; error?: string }[]> {
  const rows = await db.query<{ address: string; total: string; error: string | null }>(
    `select a.address, (a.free_msd + a.reserved_msd + a.pending_msd + a.sending_msd) as total,
            (select s.error from sends s where s.address = a.address and s.status in ('refused', 'stuck')
             order by s.seq desc limit 1) as error
     from stardust_accounts a
     where a.free_msd + a.reserved_msd + a.pending_msd + a.sending_msd > 0
     order by total desc, a.address`,
  );
  const unclaimed = await db.query<{ entry_id: string; msd: string }>(
    `select entry_id, msd from quarantine where resolved_to is null order by msd desc, entry_id`,
  );
  return [
    ...rows.map((r) => ({ address: r.address, msd: BigInt(r.total), ...(r.error ? { error: r.error } : {}) })),
    ...unclaimed.map((q) => ({
      address: `unclaimed receipt ${q.entry_id}`,
      msd: BigInt(q.msd),
      error: `Matched no deposit. Credit it with: quarantine resolve ${q.entry_id} <address>`,
    })),
  ];
}
