import { costMicro, stardustFee, usdcFee } from '@sm/core';

/** What a buyer pays and ends up with for `msd` at `priceMicro`, after our Stardust fee. */
export function previewBuy(msd: bigint, priceMicro: bigint, feeBps: bigint): { payMicro: bigint; receiveMsd: bigint } {
  return { payMicro: costMicro(msd, priceMicro), receiveMsd: msd - stardustFee(msd, feeBps) };
}

/** What a seller gives and ends up with for `msd` at `priceMicro`, after our USDC fee. */
export function previewSell(msd: bigint, priceMicro: bigint, feeBps: bigint): { giveMsd: bigint; receiveMicro: bigint } {
  const cost = costMicro(msd, priceMicro);
  return { giveMsd: msd, receiveMicro: cost - usdcFee(cost, feeBps) };
}

export interface Quote {
  /** How much of the request the book can fill right now. */
  fillableMsd: bigint;
  /** Total USDC for that amount, before fees. */
  costMicro: bigint;
  /** The worst price reached; use it as the order's limit. */
  limitPriceMicro: bigint;
}

/**
 * Order sizes come in lots and prices in ticks, so each level's cost here is exact and equals
 * the sum of the fills the server will make at that level, however many orders the level holds.
 */
function walk(levels: [bigint, bigint][], msd: bigint): Quote {
  let left = msd;
  let cost = 0n;
  let limit = 0n;
  for (const [price, size] of levels) {
    if (left === 0n) break;
    const take = size < left ? size : left;
    cost += costMicro(take, price);
    limit = price;
    left -= take;
  }
  return { fillableMsd: msd - left, costMicro: cost, limitPriceMicro: limit };
}

/** Prices buying `msd` immediately against the asks (best first). */
export function quoteBuy(asks: [bigint, bigint][], msd: bigint): Quote {
  return walk(asks, msd);
}

/** Prices selling `msd` immediately against the bids (best first). */
export function quoteSell(bids: [bigint, bigint][], msd: bigint): Quote {
  return walk(bids, msd);
}

export function timeLeft(until: Date, now: Date): { over: boolean; days: number; hours: number; minutes: number; seconds: number } {
  const ms = until.getTime() - now.getTime();
  if (ms <= 0) return { over: true, days: 0, hours: 0, minutes: 0, seconds: 0 };
  const s = Math.floor(ms / 1000);
  return { over: false, days: Math.floor(s / 86_400), hours: Math.floor((s % 86_400) / 3600), minutes: Math.floor((s % 3600) / 60), seconds: s % 60 };
}

/** The stretch before the game stops sends in which there is little time to get Stardust back out. */
export const LATE_WINDOW_MS = 6 * 3_600_000;

/**
 * Whether Stardust brought in now is close enough to the end to need a warning, and how long is
 * left. Null before that stretch, once trading has stopped, or when the times are not known.
 */
export function lateDeposit(market: { tradingStopsAt: string | null; finalAt: string | null } | null, now: Date): { stop: Date; final: Date; minutesToStop: number } | null {
  if (!market?.tradingStopsAt || !market.finalAt) return null;
  const stop = new Date(market.tradingStopsAt);
  const final = new Date(market.finalAt);
  const t = now.getTime();
  if (!(stop.getTime() > t) || t < final.getTime() - LATE_WINDOW_MS) return null;
  return { stop, final, minutesToStop: Math.floor((stop.getTime() - t) / 60_000) };
}
