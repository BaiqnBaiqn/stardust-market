import { describe, expect, it } from 'vitest';
import { lateDeposit, previewBuy, previewSell, quoteBuy, quoteSell, timeLeft } from './preview';

describe('previewBuy', () => {
  it('shows what a buyer pays and receives after the Stardust fee', () => {
    expect(previewBuy(1_000_000n, 30_000n, 50n)).toEqual({ payMicro: 30_000_000n, receiveMsd: 995_000n });
  });
  it('rounds up a payment for an amount too fine to trade', () => {
    expect(previewBuy(1n, 30_001n, 50n)).toEqual({ payMicro: 31n, receiveMsd: 1n });
  });
});

describe('previewSell', () => {
  it('shows what a seller gives and receives after the USDC fee', () => {
    expect(previewSell(1_000_000n, 30_000n, 50n)).toEqual({ giveMsd: 1_000_000n, receiveMicro: 29_850_000n });
  });
});

describe('quoteBuy', () => {
  const asks: [bigint, bigint][] = [
    [30_000n, 500_000n],
    [30_500n, 500_000n],
    [32_000n, 1_000_000n],
  ];
  it('walks the asks from the cheapest and reports the worst price reached', () => {
    expect(quoteBuy(asks, 800_000n)).toEqual({ fillableMsd: 800_000n, costMicro: 15_000_000n + 9_150_000n, limitPriceMicro: 30_500n });
  });
  it('reports a partial quote when the book is too thin', () => {
    expect(quoteBuy(asks, 5_000_000n)).toMatchObject({ fillableMsd: 2_000_000n, limitPriceMicro: 32_000n });
  });
  it('quotes a level exactly what its separate orders will cost, at awkward sizes and the lowest price', () => {
    // 300 orders of 1.01 Stardust at 0.0001 USDC show as one level; the server fills each on its own.
    const perOrder = previewBuy(1_010n, 100n, 50n).payMicro;
    expect(quoteBuy([[100n, 303_000n]], 303_000n).costMicro).toBe(300n * perOrder);
    expect(quoteBuy([[100n, 303_000n]], 303_000n).costMicro).toBe(30_300n);
    expect(quoteSell([[30_100n, 303_000n]], 2_020n).costMicro).toBe(2n * previewBuy(1_010n, 30_100n, 50n).payMicro);
  });
  it('returns nothing fillable for an empty book', () => {
    expect(quoteBuy([], 1_000n)).toEqual({ fillableMsd: 0n, costMicro: 0n, limitPriceMicro: 0n });
  });
});

describe('quoteSell', () => {
  it('walks the bids from the highest', () => {
    const bids: [bigint, bigint][] = [
      [29_000n, 400_000n],
      [28_000n, 1_000_000n],
    ];
    expect(quoteSell(bids, 600_000n)).toEqual({ fillableMsd: 600_000n, costMicro: 11_600_000n + 5_600_000n, limitPriceMicro: 28_000n });
  });
});

describe('timeLeft', () => {
  const stop = new Date('2026-12-27T10:00:00Z');
  it('breaks the remaining time into days, hours and minutes', () => {
    expect(timeLeft(stop, new Date('2026-12-20T07:30:00Z'))).toEqual({ over: false, days: 7, hours: 2, minutes: 30, seconds: 0 });
  });
  it('is over at and after the stop', () => {
    expect(timeLeft(stop, stop).over).toBe(true);
    expect(timeLeft(stop, new Date('2026-12-28T00:00:00Z'))).toEqual({ over: true, days: 0, hours: 0, minutes: 0, seconds: 0 });
  });
});

describe('lateDeposit', () => {
  const market = { tradingStopsAt: '2026-12-27T15:30:00.000Z', finalAt: '2026-12-27T16:00:00.000Z' };
  it('says nothing until six hours before the game stops sends', () => {
    expect(lateDeposit(market, new Date('2026-12-27T09:59:59.000Z'))).toBeNull();
    expect(lateDeposit(market, new Date('2026-12-24T12:00:00.000Z'))).toBeNull();
  });
  it('warns from then until trading stops, with the time left', () => {
    expect(lateDeposit(market, new Date('2026-12-27T10:00:00.000Z'))?.minutesToStop).toBe(330);
    expect(lateDeposit(market, new Date('2026-12-27T15:29:30.000Z'))).toMatchObject({ minutesToStop: 0, stop: new Date(market.tradingStopsAt), final: new Date(market.finalAt) });
  });
  it('says nothing once trading has stopped, or when the times are unknown', () => {
    expect(lateDeposit(market, new Date('2026-12-27T15:30:00.000Z'))).toBeNull();
    expect(lateDeposit({ tradingStopsAt: null, finalAt: null }, new Date())).toBeNull();
    expect(lateDeposit(null, new Date())).toBeNull();
  });
});
