/**
 * What a bridge into USDC on Base needs that does not depend on who carries it out: the networks
 * it can start from, the steps its progress is shown in, and remembering the ones under way.
 * The bridging itself is Relay's; the checks on its quotes are in `relay.ts`.
 */

/** Networks a bridge can start from. `coin` is what the network's fees are paid in. */
export const SOURCES = [
  { id: 1, name: 'ethereum', label: 'Ethereum', coin: 'ETH' },
  { id: 42161, name: 'arbitrum', label: 'Arbitrum', coin: 'ETH' },
  { id: 56, name: 'bsc', label: 'BNB Chain', coin: 'BNB' },
] as const;
export type Source = (typeof SOURCES)[number];

export type BridgeOutcome = 'working' | 'done' | 'refunded' | 'stuck';

export interface Progress {
  /** How many of the four steps are complete: sent, crossed, arrived, paid. */
  stepsDone: number;
  outcome: BridgeOutcome;
  text: string;
}

export const BRIDGE_STEPS = ['Sent', 'Crossing', 'Arriving on Base', 'USDC in your wallet'] as const;

export const isFinished = (p: Progress) => p.outcome !== 'working';

/* ---------------------------------------------------------------- remembering */

export interface SavedBridge {
  hash: string;
  /** Relay's id for the request, which is what its status is looked up by. */
  id: string;
  source: Source['name'];
  symbol: string;
  amount: string;
  at: number;
}

const KEY = 'bridges';

/** Bridges started from this browser, newest first, so their status can be found again. */
export function savedBridges(storage: Pick<Storage, 'getItem'>): SavedBridge[] {
  try {
    const list = JSON.parse(storage.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((b) => typeof b?.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(b.hash) && typeof b.id === 'string' && /^0x[0-9a-fA-F]{64}$/.test(b.id) && SOURCES.some((s) => s.name === b.source)) : [];
  } catch {
    return [];
  }
}

export function saveBridge(storage: Pick<Storage, 'getItem' | 'setItem'>, bridge: SavedBridge): void {
  const rest = savedBridges(storage).filter((b) => b.hash !== bridge.hash);
  storage.setItem(KEY, JSON.stringify([bridge, ...rest].slice(0, 10)));
}

/** Forgets one bridge, for when it has finished and its status is no longer wanted. */
export function removeBridge(storage: Pick<Storage, 'getItem' | 'setItem'>, hash: string): void {
  storage.setItem(KEY, JSON.stringify(savedBridges(storage).filter((b) => b.hash !== hash)));
}
