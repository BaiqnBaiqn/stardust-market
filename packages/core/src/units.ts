/** Money math shared by the server, the web app and (by mirror) the vault contract. */

export const MSD_PER_STARDUST = 1000n;
/** Price tick: 0.0001 USDC per Stardust. */
export const TICK_MICRO = 100n;
/** Smallest order: 1 Stardust. Also the least that may stay on the book: a smaller remainder is cancelled. */
export const MIN_ORDER_MSD = 1000n;
/**
 * Order sizes come in steps of 0.01 Stardust. With the price tick this makes every fill's cost a
 * whole number of micro-USDC (LOT_MSD * TICK_MICRO is a multiple of MSD_PER_STARDUST), so nothing
 * is ever rounded. The vault contract refuses a fill whose cost is not whole.
 */
export const LOT_MSD = 10n;
export const FEE_BPS = 50n;
export const TRADE_DEADLINE_S = 600;
export const WITHDRAW_DELAY_S = 1800;
export const INTENT_TTL_S = 1800;

const BPS = 10_000n;

/**
 * USDC micro-units owed for `msd` at `priceMicro` per Stardust. Exact for any valid order size at
 * any valid price. For other inputs (a preview of something half-typed) it rounds up; such an
 * amount can never trade.
 */
export function costMicro(msd: bigint, priceMicro: bigint): bigint {
  return (msd * priceMicro + (MSD_PER_STARDUST - 1n)) / MSD_PER_STARDUST;
}

/** True when `msd` at `priceMicro` costs a whole number of micro-USDC, as the contract requires. */
export function isExactCost(msd: bigint, priceMicro: bigint): boolean {
  return (msd * priceMicro) % MSD_PER_STARDUST === 0n;
}

/** An order size the market accepts: at least 1 Stardust, in steps of 0.01 Stardust. */
export function isValidSize(msd: bigint): boolean {
  return msd >= MIN_ORDER_MSD && msd % LOT_MSD === 0n;
}

/** Stardust kept from the buyer's receipt. Floored. */
export function stardustFee(msd: bigint, bps: bigint = FEE_BPS): bigint {
  return (msd * bps) / BPS;
}

/** USDC kept from the seller's proceeds. Floored, as the contract does. */
export function usdcFee(cost: bigint, bps: bigint = FEE_BPS): bigint {
  return (cost * bps) / BPS;
}

export function isValidPrice(priceMicro: bigint): boolean {
  return priceMicro > 0n && priceMicro % TICK_MICRO === 0n;
}

function parseDecimal(input: string, decimals: number, what: string): bigint {
  const s = input.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid ${what} amount: "${input}"`);
  const [whole = '0', frac = ''] = s.split('.');
  if (frac.length > decimals) throw new Error(`Too many decimals in ${what} amount: "${input}"`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

function formatDecimal(value: bigint, decimals: number, minDecimals: number): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  if (frac.length < minDecimals) frac = frac.padEnd(minDecimals, '0');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** "250.037" -> 250037n msd. */
export function parseStardust(s: string): bigint {
  return parseDecimal(s, 3, 'Stardust');
}

export function formatStardust(msd: bigint): string {
  return formatDecimal(msd, 3, 0);
}

/** "30.05" -> 30050000n micro-units. */
export function parseUsdc(s: string): bigint {
  return parseDecimal(s, 6, 'USDC');
}

export function formatUsdc(micro: bigint): string {
  return formatDecimal(micro, 6, 2);
}
