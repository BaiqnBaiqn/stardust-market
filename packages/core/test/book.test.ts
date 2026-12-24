import { describe, expect, it } from 'vitest';
import { Book, SelfTradeError, type Order } from '../src/index';

let seq = 0n;
function order(side: 'bid' | 'ask', priceMicro: bigint, msd: bigint, owner = side === 'bid' ? 'buyer' : 'seller', id?: string): Order {
  seq += 1n;
  return { id: id ?? `o${seq}`, owner, side, priceMicro, remainingMsd: msd, seq };
}

describe('Book', () => {
  it('fills an incoming bid against the cheapest asks first, at the resting prices', () => {
    const book = new Book();
    book.add(order('ask', 30_500n, 500_000n, 'seller', 'a2'));
    book.add(order('ask', 30_000n, 500_000n, 'seller', 'a1'));
    const res = book.add(order('bid', 31_000n, 800_000n, 'buyer', 'b1'));
    expect(res.fills).toEqual([
      { bidId: 'b1', askId: 'a1', msd: 500_000n, priceMicro: 30_000n },
      { bidId: 'b1', askId: 'a2', msd: 300_000n, priceMicro: 30_500n },
    ]);
    expect(res.restedMsd).toBe(0n);
    expect(book.get('a1')).toBeUndefined();
    expect(book.get('a2')?.remainingMsd).toBe(200_000n);
  });

  it('fills an incoming ask against the highest bids first', () => {
    const book = new Book();
    book.add(order('bid', 29_000n, 500_000n, 'buyer', 'b1'));
    book.add(order('bid', 29_500n, 500_000n, 'buyer', 'b2'));
    const res = book.add(order('ask', 29_000n, 700_000n, 'seller', 'a1'));
    expect(res.fills).toEqual([
      { bidId: 'b2', askId: 'a1', msd: 500_000n, priceMicro: 29_500n },
      { bidId: 'b1', askId: 'a1', msd: 200_000n, priceMicro: 29_000n },
    ]);
  });

  it('fills orders at the same price in arrival order', () => {
    const book = new Book();
    book.add(order('ask', 30_000n, 100_000n, 's1', 'first'));
    book.add(order('ask', 30_000n, 100_000n, 's2', 'second'));
    const res = book.add(order('bid', 30_000n, 150_000n));
    expect(res.fills.map((f) => [f.askId, f.msd])).toEqual([
      ['first', 100_000n],
      ['second', 50_000n],
    ]);
  });

  it('rests an order that does not cross', () => {
    const book = new Book();
    book.add(order('ask', 31_000n, 100_000n));
    const res = book.add(order('bid', 30_000n, 100_000n, 'buyer', 'b1'));
    expect(res.fills).toEqual([]);
    expect(res.restedMsd).toBe(100_000n);
    expect(res.cancelledMsd).toBe(0n);
    expect(book.get('b1')?.remainingMsd).toBe(100_000n);
  });

  it('rests the remainder of a partially filled order', () => {
    const book = new Book();
    book.add(order('ask', 30_000n, 100_000n));
    const res = book.add(order('bid', 30_000n, 250_000n, 'buyer', 'b1'));
    expect(res.restedMsd).toBe(150_000n);
    expect(book.depth(5).bids).toEqual([[30_000n, 150_000n]]);
  });

  it('cancels the remainder of an immediate-or-cancel order instead of resting it', () => {
    const book = new Book();
    book.add(order('ask', 30_000n, 100_000n));
    const res = book.add(order('bid', 30_000n, 250_000n, 'buyer', 'b1'), { ioc: true });
    expect(res.fills).toHaveLength(1);
    expect(res.restedMsd).toBe(0n);
    expect(res.cancelledMsd).toBe(150_000n);
    expect(book.get('b1')).toBeUndefined();
    expect(book.depth(5).bids).toEqual([]);
  });

  it('removes a cancelled order and returns what was left of it', () => {
    const book = new Book();
    book.add(order('ask', 30_000n, 100_000n, 'seller', 'a1'));
    book.add(order('bid', 30_000n, 40_000n));
    const cancelled = book.cancel('a1');
    expect(cancelled?.remainingMsd).toBe(60_000n);
    expect(book.depth(5).asks).toEqual([]);
    expect(book.cancel('a1')).toBeUndefined();
  });

  it('refuses an order that would trade with its own owner, leaving the book untouched', () => {
    const book = new Book();
    book.add(order('ask', 30_000n, 100_000n, 'other', 'a0'));
    book.add(order('ask', 30_500n, 100_000n, 'alice', 'a1'));
    const before = book.depth(5);
    expect(() => book.add(order('bid', 31_000n, 150_000n, 'alice', 'b1'))).toThrow(SelfTradeError);
    expect(book.depth(5)).toEqual(before);
    expect(book.get('b1')).toBeUndefined();
    expect(book.get('a0')?.remainingMsd).toBe(100_000n);
  });

  it('allows an order that stops before reaching the same owner’s order', () => {
    const book = new Book();
    book.add(order('ask', 30_000n, 100_000n, 'other', 'a0'));
    book.add(order('ask', 30_500n, 100_000n, 'alice', 'a1'));
    const res = book.add(order('bid', 31_000n, 100_000n, 'alice', 'b1'));
    expect(res.fills).toHaveLength(1);
  });

  it('aggregates depth by price level, best first', () => {
    const book = new Book();
    book.add(order('ask', 31_000n, 100_000n));
    book.add(order('ask', 30_500n, 100_000n));
    book.add(order('ask', 30_500n, 50_000n));
    book.add(order('bid', 29_000n, 10_000n));
    book.add(order('bid', 29_500n, 20_000n));
    expect(book.depth(5)).toEqual({
      asks: [
        [30_500n, 150_000n],
        [31_000n, 100_000n],
      ],
      bids: [
        [29_500n, 20_000n],
        [29_000n, 10_000n],
      ],
    });
    expect(book.depth(1).asks).toEqual([[30_500n, 150_000n]]);
  });

  it('lists an owner’s resting orders', () => {
    const book = new Book();
    book.add(order('ask', 31_000n, 100_000n, 'alice', 'a1'));
    book.add(order('bid', 29_000n, 100_000n, 'alice', 'b1'));
    book.add(order('bid', 29_000n, 100_000n, 'bob', 'b2'));
    expect(book.ordersOf('alice').map((o) => o.id).sort()).toEqual(['a1', 'b1']);
  });

  it('restores to an identical book', () => {
    const book = new Book();
    const orders = [
      order('ask', 30_000n, 100_000n, 's1', 'first'),
      order('ask', 30_000n, 100_000n, 's2', 'second'),
      order('bid', 29_000n, 50_000n, 'b', 'bid1'),
    ];
    for (const o of orders) book.add({ ...o });
    // Restore from a shuffled snapshot: priority must come from seq, not array order.
    const restored = Book.restore([orders[1]!, orders[2]!, orders[0]!].map((o) => ({ ...o })));
    expect(restored.depth(5)).toEqual(book.depth(5));
    const next = restored.add(order('bid', 30_000n, 10_000n));
    expect(next.fills[0]?.askId).toBe('first');
  });

  it('does not mutate the order object passed in', () => {
    const book = new Book();
    const ask = order('ask', 30_000n, 100_000n);
    book.add(ask);
    book.add(order('bid', 30_000n, 40_000n));
    expect(ask.remainingMsd).toBe(100_000n);
  });
  describe('with a minimum resting size', () => {
    const MIN = 1_000n;

    it('cancels what is left of a resting order when a fill leaves it under the minimum', () => {
      const book = new Book();
      book.add(order('ask', 30_000n, 1_500n, 'seller', 'a1'), { minRestMsd: MIN });
      const res = book.add(order('bid', 30_000n, 1_000n, 'buyer', 'b1'), { minRestMsd: MIN });
      expect(res.fills).toEqual([{ bidId: 'b1', askId: 'a1', msd: 1_000n, priceMicro: 30_000n }]);
      expect(res.dropped).toEqual([{ id: 'a1', msd: 500n }]);
      expect(book.get('a1')).toBeUndefined();
      expect(book.depth(5)).toEqual({ asks: [], bids: [] });
    });

    it('keeps a resting order whose remainder is still at least the minimum', () => {
      const book = new Book();
      book.add(order('ask', 30_000n, 2_000n, 'seller', 'a1'), { minRestMsd: MIN });
      const res = book.add(order('bid', 30_000n, 1_000n, 'buyer', 'b1'), { minRestMsd: MIN });
      expect(res.dropped).toEqual([]);
      expect(book.get('a1')?.remainingMsd).toBe(1_000n);
    });

    it('cancels an incoming remainder under the minimum instead of resting it', () => {
      const book = new Book();
      book.add(order('ask', 30_000n, 1_000n, 'seller', 'a1'), { minRestMsd: MIN });
      const res = book.add(order('bid', 30_000n, 1_500n, 'buyer', 'b1'), { minRestMsd: MIN });
      expect(res).toMatchObject({ restedMsd: 0n, cancelledMsd: 500n });
      expect(book.depth(5)).toEqual({ asks: [], bids: [] });
    });

    it('never makes a fill under the minimum unless it finishes the incoming order', () => {
      const book = new Book();
      let state = 12345n;
      const rand = (n: bigint) => ((state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n) >> 16n) % n;
      for (let i = 0; i < 400; i++) {
        const side = rand(2n) === 0n ? 'bid' : 'ask';
        const size = MIN + rand(400n) * 10n;
        const incoming = order(side, 29_000n + rand(20n) * 100n, size, `${side}-${rand(5n)}`);
        let res;
        try {
          res = book.add(incoming, { minRestMsd: MIN, ioc: rand(3n) === 0n });
        } catch (err) {
          expect(err).toBeInstanceOf(SelfTradeError);
          continue;
        }
        let left = size;
        for (const fill of res.fills) {
          left -= fill.msd;
          if (fill.msd < MIN) expect(left).toBe(0n);
        }
        const { asks, bids } = book.depth(1_000);
        for (const id of [...res.fills.map((f) => f.askId), ...res.fills.map((f) => f.bidId), incoming.id]) {
          const rest = book.get(id);
          if (rest) expect(rest.remainingMsd).toBeGreaterThanOrEqual(MIN);
        }
        for (const [, msd] of [...asks, ...bids]) expect(msd).toBeGreaterThanOrEqual(MIN);
      }
    });
  });
});
