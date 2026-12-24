/**
 * Price-time priority limit order book. Pure and in-memory: it knows nothing about balances.
 * The market is thin (hundreds of orders at most), so sorted arrays are plenty.
 */

export type Side = 'bid' | 'ask';

export interface Order {
  id: string;
  owner: string;
  side: Side;
  /** USDC micro-units per 1 Stardust. */
  priceMicro: bigint;
  remainingMsd: bigint;
  /** Arrival sequence; lower fills first at the same price. */
  seq: bigint;
}

export interface Fill {
  bidId: string;
  askId: string;
  msd: bigint;
  /** Always the resting order's price. */
  priceMicro: bigint;
}

export interface AddResult {
  fills: Fill[];
  restedMsd: bigint;
  cancelledMsd: bigint;
  /** Resting orders taken off the book because a fill left them less than `minRestMsd`. */
  dropped: { id: string; msd: bigint }[];
}

export interface AddOptions {
  ioc?: boolean;
  /**
   * The least an order may have left and stay on the book. A smaller remainder, of a resting
   * order or of the incoming one, is cancelled. With it, every fill is at least this size unless
   * it finishes the incoming order. Default 0: any remainder rests.
   */
  minRestMsd?: bigint;
}

export class SelfTradeError extends Error {
  constructor() {
    super('Order would trade against your own resting order');
    this.name = 'SelfTradeError';
  }
}

function cmp(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Best first: lowest ask or highest bid, then earliest arrival. */
function priority(side: Side) {
  return (a: Order, b: Order) =>
    (side === 'ask' ? cmp(a.priceMicro, b.priceMicro) : cmp(b.priceMicro, a.priceMicro)) || cmp(a.seq, b.seq);
}

export class Book {
  private readonly asks: Order[] = [];
  private readonly bids: Order[] = [];
  private readonly byId = new Map<string, Order>();

  static restore(orders: Order[]): Book {
    const book = new Book();
    for (const o of orders) book.rest({ ...o });
    return book;
  }

  /**
   * Matches `incoming` against the opposite side, then rests any remainder (or cancels it when
   * `ioc`, or when it is smaller than `minRestMsd`). Throws SelfTradeError, changing nothing, if
   * it would reach the owner's own order.
   */
  add(incoming: Order, opts: AddOptions = {}): AddResult {
    const minRest = opts.minRestMsd ?? 0n;
    if (incoming.remainingMsd <= 0n) throw new Error('Order size must be positive');
    if (this.byId.has(incoming.id)) throw new Error(`Duplicate order id ${incoming.id}`);

    const opposite = incoming.side === 'bid' ? this.asks : this.bids;
    const crosses = (resting: Order) =>
      incoming.side === 'bid' ? resting.priceMicro <= incoming.priceMicro : resting.priceMicro >= incoming.priceMicro;

    // Dry run first so a self-trade leaves the book untouched.
    let left = incoming.remainingMsd;
    for (const resting of opposite) {
      if (left === 0n || !crosses(resting)) break;
      if (resting.owner === incoming.owner) throw new SelfTradeError();
      left -= resting.remainingMsd < left ? resting.remainingMsd : left;
    }

    const fills: Fill[] = [];
    const dropped: { id: string; msd: bigint }[] = [];
    let remaining = incoming.remainingMsd;
    while (remaining > 0n) {
      const resting = opposite[0];
      if (!resting || !crosses(resting)) break;
      const msd = resting.remainingMsd < remaining ? resting.remainingMsd : remaining;
      fills.push({
        bidId: incoming.side === 'bid' ? incoming.id : resting.id,
        askId: incoming.side === 'ask' ? incoming.id : resting.id,
        msd,
        priceMicro: resting.priceMicro,
      });
      remaining -= msd;
      resting.remainingMsd -= msd;
      if (resting.remainingMsd === 0n || resting.remainingMsd < minRest) {
        opposite.shift();
        this.byId.delete(resting.id);
        if (resting.remainingMsd > 0n) dropped.push({ id: resting.id, msd: resting.remainingMsd });
      }
    }

    if (remaining === 0n) return { fills, restedMsd: 0n, cancelledMsd: 0n, dropped };
    if (opts.ioc || remaining < minRest) return { fills, restedMsd: 0n, cancelledMsd: remaining, dropped };
    this.rest({ ...incoming, remainingMsd: remaining });
    return { fills, restedMsd: remaining, cancelledMsd: 0n, dropped };
  }

  cancel(id: string): Order | undefined {
    const order = this.byId.get(id);
    if (!order) return undefined;
    const side = order.side === 'ask' ? this.asks : this.bids;
    side.splice(side.indexOf(order), 1);
    this.byId.delete(id);
    return { ...order };
  }

  get(id: string): Order | undefined {
    const order = this.byId.get(id);
    return order ? { ...order } : undefined;
  }

  ordersOf(owner: string): Order[] {
    return [...this.byId.values()].filter((o) => o.owner === owner).map((o) => ({ ...o }));
  }

  /** [price, total msd] per level, best first. */
  depth(levels: number): { asks: [bigint, bigint][]; bids: [bigint, bigint][] } {
    const aggregate = (orders: Order[]) => {
      const out: [bigint, bigint][] = [];
      for (const o of orders) {
        const last = out[out.length - 1];
        if (last && last[0] === o.priceMicro) last[1] += o.remainingMsd;
        else if (out.length === levels) break;
        else out.push([o.priceMicro, o.remainingMsd]);
      }
      return out;
    };
    return { asks: aggregate(this.asks), bids: aggregate(this.bids) };
  }

  private rest(order: Order): void {
    const side = order.side === 'ask' ? this.asks : this.bids;
    side.push(order);
    side.sort(priority(order.side));
    this.byId.set(order.id, order);
  }
}
