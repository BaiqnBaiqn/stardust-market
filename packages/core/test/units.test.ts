import { describe, expect, it } from 'vitest';
import {
  costMicro,
  formatStardust,
  formatUsdc,
  isExactCost,
  isValidPrice,
  isValidSize,
  LOT_MSD,
  MIN_ORDER_MSD,
  MSD_PER_STARDUST,
  TICK_MICRO,
  parseStardust,
  parseUsdc,
  stardustFee,
  usdcFee,
} from '../src/index';

describe('costMicro', () => {
  it('prices 1,000 Stardust at 0.03 USDC each as 30 USDC', () => {
    expect(costMicro(1_000_000n, 30_000n)).toBe(30_000_000n);
  });
  it('rounds up an amount that has no exact cost (such an amount can never trade)', () => {
    expect(costMicro(1n, 30_001n)).toBe(31n);
    expect(costMicro(1n, 30_000n)).toBe(30n);
  });
});

describe('order sizes and exact costs', () => {
  it('accepts sizes from 1 Stardust in steps of 0.01 Stardust', () => {
    expect(isValidSize(MIN_ORDER_MSD)).toBe(true);
    expect(isValidSize(1_010n)).toBe(true);
    expect(isValidSize(1_001n)).toBe(false);
    expect(isValidSize(990n)).toBe(false);
    expect(isValidSize(0n)).toBe(false);
  });
  it('one lot at one tick costs a whole number of micro-USDC, so every valid fill does', () => {
    expect((LOT_MSD * TICK_MICRO) % MSD_PER_STARDUST).toBe(0n);
    expect(MIN_ORDER_MSD % LOT_MSD).toBe(0n);
    for (const lots of [1n, 3n, 7n, 101n, 99_999n]) {
      for (const ticks of [1n, 3n, 301n, 12_345n]) {
        const msd = lots * LOT_MSD;
        const price = ticks * TICK_MICRO;
        expect(isExactCost(msd, price)).toBe(true);
        expect(costMicro(msd, price) * MSD_PER_STARDUST).toBe(msd * price);
      }
    }
  });
  it('splitting an order into lots never changes its total cost', () => {
    const price = 30_100n;
    const pieces = [1_010n, 1_990n, 10n, 123_450n, 1_000n];
    const whole = pieces.reduce((a, b) => a + b, 0n);
    expect(pieces.reduce((sum, msd) => sum + costMicro(msd, price), 0n)).toBe(costMicro(whole, price));
  });
  it('knows a cost that is not whole', () => {
    expect(isExactCost(1n, 100n)).toBe(false);
    expect(isExactCost(1_001n, 30_100n)).toBe(false);
    expect(isExactCost(1n, 30_000n)).toBe(true);
  });
});

describe('fees', () => {
  it('takes 50 bps of the Stardust, floored', () => {
    expect(stardustFee(1_000_000n)).toBe(5_000n);
    expect(stardustFee(199n)).toBe(0n);
    expect(stardustFee(200n)).toBe(1n);
  });
  it('takes 50 bps of the cost, floored', () => {
    expect(usdcFee(30_000_000n)).toBe(150_000n);
    expect(usdcFee(199n)).toBe(0n);
  });
  it('honours a custom rate', () => {
    expect(stardustFee(1_000_000n, 100n)).toBe(10_000n);
    expect(usdcFee(30_000_000n, 0n)).toBe(0n);
  });
});

describe('Stardust parsing and formatting', () => {
  it('parses up to three decimals into msd', () => {
    expect(parseStardust('250.037')).toBe(250_037n);
    expect(parseStardust('250')).toBe(250_000n);
    expect(parseStardust('0.5')).toBe(500n);
  });
  it('rejects more precision than a msd, and junk', () => {
    expect(() => parseStardust('1.0001')).toThrow();
    expect(() => parseStardust('-1')).toThrow();
    expect(() => parseStardust('abc')).toThrow();
    expect(() => parseStardust('')).toThrow();
    expect(() => parseStardust('1e3')).toThrow();
  });
  it('formats msd without trailing zeros', () => {
    expect(formatStardust(250_037n)).toBe('250.037');
    expect(formatStardust(250_000n)).toBe('250');
    expect(formatStardust(500n)).toBe('0.5');
    expect(formatStardust(0n)).toBe('0');
  });
});

describe('USDC parsing and formatting', () => {
  it('parses up to six decimals into micro-units', () => {
    expect(parseUsdc('30.05')).toBe(30_050_000n);
    expect(parseUsdc('0.000001')).toBe(1n);
  });
  it('rejects a seventh decimal', () => {
    expect(() => parseUsdc('0.0000001')).toThrow();
  });
  it('formats with at least two decimals', () => {
    expect(formatUsdc(30_050_000n)).toBe('30.05');
    expect(formatUsdc(30_000_000n)).toBe('30.00');
    expect(formatUsdc(31n)).toBe('0.000031');
  });
});

describe('isValidPrice', () => {
  it('accepts positive multiples of the tick only', () => {
    expect(isValidPrice(30_000n)).toBe(true);
    expect(isValidPrice(30_050n)).toBe(false);
    expect(isValidPrice(0n)).toBe(false);
    expect(isValidPrice(-100n)).toBe(false);
  });
});
