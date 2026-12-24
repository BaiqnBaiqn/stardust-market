/** The trading halt flag. Matching stops while it is set; withdrawals do not. */
import type { Db } from './db/client';

export interface HaltState {
  halted: boolean;
  reason?: string;
  since?: Date;
}

const haltListeners = new Set<(reason: string) => void>();

/**
 * Calls `listener` with the reason each time this process halts trading (not when a halt was
 * already in place). The reason is for the operator only: it must never reach a public response.
 * Returns an unsubscribe function.
 */
export function onHalt(listener: (reason: string) => void): () => void {
  haltListeners.add(listener);
  return () => void haltListeners.delete(listener);
}

/** Sets the halt. The first reason wins so the original cause is not overwritten. */
export async function halt(db: Db, reason: string): Promise<void> {
  const rows = await db.query(
    `insert into kv (key, value) values ('halt', $1::jsonb) on conflict (key) do nothing returning key`,
    [JSON.stringify({ reason, since: new Date().toISOString() })],
  );
  if (rows.length !== 1) return;
  console.error(`[halt] trading halted: ${reason}`);
  for (const listener of haltListeners) {
    try {
      listener(reason);
    } catch (err) {
      console.error('[halt] listener failed', err);
    }
  }
}

export async function clearHalt(db: Db): Promise<void> {
  await db.query(`delete from kv where key = 'halt'`);
}

export async function haltState(db: Db): Promise<HaltState> {
  const rows = await db.query<{ value: { reason: string; since: string } }>(`select value from kv where key = 'halt'`);
  const value = rows[0]?.value;
  return value ? { halted: true, reason: value.reason, since: new Date(value.since) } : { halted: false };
}
