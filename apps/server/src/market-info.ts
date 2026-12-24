/**
 * The game's public event state, cached for the API, plus the one check made on every refresh:
 * if the game's config version changes, the rules we built against may have changed, so trading
 * halts until the owner has looked.
 */
import type { Db } from './db/client';
import type { GameApi, GameState } from './game/client';
import { halt } from './halts';

/** When trading must stop so every balance can be returned before sends close at `finalAt`. */
export function tradingStopsAt(finalAt: Date, leadMs: number): Date {
  return new Date(finalAt.getTime() - leadMs);
}

export interface MarketSnapshot {
  phase: string;
  finalAt: Date;
  closesAt: Date;
  tradingStopsAt: Date;
  converterMsdPerCapsule: bigint;
  configVersion: string;
}

export class MarketInfo {
  private state: GameState | null = null;

  constructor(public leadMs: number) {}

  get snapshot(): MarketSnapshot | null {
    if (!this.state) return null;
    return { ...this.state, tradingStopsAt: tradingStopsAt(this.state.finalAt, this.leadMs) };
  }

  /** Re-reads the game state. Never trusts a stored `finalAt`: the team can move it. */
  async refresh(db: Db, game: GameApi): Promise<MarketSnapshot> {
    const state = await game.state();
    this.state = state;

    const stored = await db.query<{ value: string }>(`select value from kv where key = 'game_config_version'`);
    if (!stored[0]) {
      await db.query(`insert into kv (key, value) values ('game_config_version', $1::jsonb) on conflict (key) do nothing`, [
        JSON.stringify(state.configVersion),
      ]);
    } else if (stored[0].value !== state.configVersion) {
      await halt(db, `Game config changed from ${stored[0].value} to ${state.configVersion}; check the event rules before resuming`);
    }
    return this.snapshot!;
  }

  /** Owner action after reviewing a config change: accept the version the game now reports. */
  async acceptConfigVersion(db: Db): Promise<void> {
    if (!this.state) return;
    await db.query(
      `insert into kv (key, value) values ('game_config_version', $1::jsonb) on conflict (key) do update set value = $1::jsonb`,
      [JSON.stringify(this.state.configVersion)],
    );
  }
}
