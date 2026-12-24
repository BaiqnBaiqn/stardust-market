/**
 * The engine: the only code that creates, fills or cancels orders. It keeps the in-memory book
 * and the database in step, reserving Stardust behind asks and holding USDC behind bids.
 *
 * Every change runs through one queue, so two orders can never interleave. (A bid's read-only
 * checks, one of which asks the chain, run before it joins the queue.) The database
 * is the source of truth: if anything fails after the in-memory book was touched, the book is
 * rebuilt from it.
 *
 * A fill here is only "matched". The buyer's Stardust stays pending until the settlement
 * worker confirms the USDC leg on-chain.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { hashTypedData, recoverAddress } from 'viem';
import {
  BID_TYPES,
  Book,
  costMicro,
  isExactCost,
  isValidPrice,
  isValidSize,
  MIN_ORDER_MSD,
  SelfTradeError,
  TRADE_DEADLINE_S,
  vaultDomain,
  type Bid,
  type Fill,
  type Order,
} from '@sm/core';
import { holdUsdc, InsufficientUsdc, releaseUsdc } from './chain/vault';
import type { Db, Tx } from './db/client';
import { haltState } from './halts';
import { InsufficientBalance, matchFill, release, reserve } from './ledger';

/**
 * Extra USDC held per bid, 0.001 USDC. Fill costs are exact (sizes come in lots, prices in ticks),
 * so a bid's fills add up to exactly its hold and this margin is never drawn on.
 */
const HOLD_SLACK_MICRO = 1_000n;
const BAD_SIZE_MESSAGE = 'Order must be at least 1 Stardust, in steps of 0.01 Stardust';
/** A bid must outlive a trade deadline by this much to be placed. */
const MIN_BID_LIFE_S = TRADE_DEADLINE_S + 300;
/** A resting bid is cancelled once it has less than this left. */
const BID_EXPIRY_MARGIN_S = TRADE_DEADLINE_S + 120;
/** The contract caps settled volume per clock hour; we cap matched volume over a longer window. */
const CAP_WINDOW_MS = 70 * 60 * 1000;

export type EngineErrorCode =
  | 'HALTED' | 'CLOSED' | 'BAD_SIZE' | 'BAD_PRICE' | 'BAD_SIGNATURE' | 'EXPIRED' | 'NOT_OWNER' | 'DUPLICATE' | 'BID_USED'
  | 'INSUFFICIENT' | 'SELF_TRADE' | 'CAP' | 'NOT_FOUND' | 'RESTING_DISABLED' | 'WITHDRAW_PENDING';

export class EngineError extends Error {
  constructor(
    public readonly code: EngineErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

export interface PlaceAsk {
  address: string;
  msd: bigint;
  priceMicro: bigint;
  ioc?: boolean;
}

export interface PlaceBid {
  address: string;
  bid: Bid;
  sig: `0x${string}`;
  ioc?: boolean;
}

export interface EngineConfig {
  chainId: number;
  vault: `0x${string}`;
  hourlyCapMicro: bigint;
  /** When false, only immediate-or-cancel bids are accepted. */
  restingBidsEnabled?: boolean;
  /** Reads the contract's filled amount for a bid digest. A cancelled bid reads as fully filled. */
  bidFilledMsd?: (digest: `0x${string}`) => Promise<bigint>;
}

interface OrderRow {
  id: string;
  address: string;
  side: 'bid' | 'ask';
  price_micro: string;
  msd: string;
  filled_msd: string;
  hold_micro: string;
  ioc: boolean;
  seq: string;
}

interface NewOrder {
  address: string;
  side: 'bid' | 'ask';
  priceMicro: bigint;
  msd: bigint;
  ioc: boolean;
  bid?: Bid;
  sig?: string;
  digest?: string;
}

const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * The contract verifies bids with OpenZeppelin's ECDSA, which accepts exactly one encoding of a
 * signature: 65 bytes, s in the lower half of the curve order, v of 27 or 28. A looser check
 * here would let a bid be accepted that can never settle.
 */
function isCanonicalSignature(sig: string): boolean {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return false;
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = parseInt(sig.slice(130), 16);
  return s > 0n && s <= SECP256K1_HALF_N && (v === 27 || v === 28);
}

const serialiseBid = (bid: Bid) =>
  JSON.stringify({
    buyer: bid.buyer,
    maxMsd: bid.maxMsd.toString(),
    priceMicro: bid.priceMicro.toString(),
    expiry: bid.expiry.toString(),
    nonce: bid.nonce.toString(),
  });

export class Engine {
  private book = new Book();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private closed = false;

  private constructor(
    private readonly db: Db,
    private readonly cfg: EngineConfig,
  ) {}

  /** Rebuilds the book from the open orders in the database. */
  static async start(db: Db, cfg: EngineConfig): Promise<Engine> {
    const engine = new Engine(db, cfg);
    await engine.reload();
    const closed = await db.query(`select 1 from kv where key = 'market_closed'`);
    engine.closed = closed.length > 0;
    return engine;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  depth(levels: number) {
    return this.book.depth(levels);
  }

  /** Calls `listener` after every change to the book. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  placeAsk(req: PlaceAsk, now: Date): Promise<{ orderId: string; fills: Fill[] }> {
    return this.run(async () => {
      await this.assertOpen();
      if (!isValidSize(req.msd)) throw new EngineError('BAD_SIZE', BAD_SIZE_MESSAGE);
      if (!isValidPrice(req.priceMicro)) throw new EngineError('BAD_PRICE', 'Price must be a positive multiple of 0.0001 USDC');
      return this.place({ address: req.address, side: 'ask', priceMicro: req.priceMicro, msd: req.msd, ioc: !!req.ioc }, now);
    });
  }

  /**
   * Checks a bid, then places it. The checks read but change nothing, and one of them asks the
   * chain, which can take seconds when the node is slow. So they run before the bid takes its
   * turn in the queue: a slow answer holds up this bid only, not every order, cancellation and
   * the wind-down behind it. Whatever could have changed in the meantime (a halt, the same bid
   * arriving twice, the buyer's funds) is checked again inside the queue, where it is decided.
   */
  async placeBid(req: PlaceBid, now: Date): Promise<{ orderId: string; fills: Fill[] }> {
    await this.assertOpen();
    const { bid } = req;
    if (bid.buyer.toLowerCase() !== req.address) throw new EngineError('NOT_OWNER', 'A bid can only be placed by its buyer');
    if (!isValidSize(bid.maxMsd)) throw new EngineError('BAD_SIZE', BAD_SIZE_MESSAGE);
    if (!isValidPrice(bid.priceMicro)) throw new EngineError('BAD_PRICE', 'Price must be a positive multiple of 0.0001 USDC');
    if (!req.ioc && this.cfg.restingBidsEnabled === false) {
      throw new EngineError('RESTING_DISABLED', 'Resting bids are not enabled yet; use buy now');
    }
    const nowS = BigInt(Math.floor(now.getTime() / 1000));
    if (bid.expiry < nowS + BigInt(MIN_BID_LIFE_S)) throw new EngineError('EXPIRED', 'Bid expires too soon to be settled');

    // The contract will only honour a bid signed by its buyer for this vault on this chain.
    if (!isCanonicalSignature(req.sig)) throw new EngineError('BAD_SIGNATURE', 'Bid signature is not in canonical form');
    const sig = req.sig.toLowerCase() as `0x${string}`;
    let digest: `0x${string}`;
    try {
      digest = hashTypedData({
        domain: vaultDomain(this.cfg.chainId, this.cfg.vault),
        types: BID_TYPES,
        primaryType: 'Bid',
        message: bid,
      });
    } catch {
      throw new EngineError('BAD_SIGNATURE', 'Bid cannot be encoded: a field is out of range');
    }
    let signer: string;
    try {
      signer = await recoverAddress({ hash: digest, signature: sig });
    } catch {
      throw new EngineError('BAD_SIGNATURE', 'Bid signature is not valid');
    }
    if (signer.toLowerCase() !== req.address) throw new EngineError('BAD_SIGNATURE', 'Bid was not signed by its buyer');

    // The contract tracks fills per bid digest, so the same bid under a second signature
    // would share one on-chain allowance. One order per digest, enforced by a unique column.
    const duplicate = async () => {
      const dup = await this.db.query('select 1 from orders where bid_digest = $1', [digest]);
      if (dup.length > 0) throw new EngineError('DUPLICATE', 'This bid was already submitted');
    };
    await duplicate();

    // A buyer can cancel a bid on-chain before ever submitting it. Matching it would lock
    // sellers' Stardust in fills that can never settle, so check the contract first.
    // Only bids that could be backed earn a call to the chain, so unfunded spam stays cheap.
    // This is a first look only: the hold taken when the bid is placed is what counts.
    const funds = await this.db.query<{ available: string }>(
      'select vault_micro - hold_micro as available from usdc_accounts where address = $1 and not frozen',
      [req.address],
    );
    if (BigInt(funds[0]?.available ?? 0) < costMicro(bid.maxMsd, bid.priceMicro) + HOLD_SLACK_MICRO) {
      throw new EngineError('INSUFFICIENT', 'Not enough USDC in the vault');
    }
    if (this.cfg.bidFilledMsd && (await this.cfg.bidFilledMsd(digest)) > 0n) {
      throw new EngineError('BID_USED', 'This bid has already been cancelled or used on-chain');
    }

    return this.run(async () => {
      await this.assertOpen();
      await duplicate();
      return this.place(
        { address: req.address, side: 'bid', priceMicro: bid.priceMicro, msd: bid.maxMsd, ioc: !!req.ioc, bid, sig, digest },
        now,
      );
    });
  }

  /** Cancels the caller's own open order. Allowed while halted or closed. */
  cancel(orderId: string, address: string): Promise<void> {
    return this.run(async () => {
      const rows = await this.db.query<OrderRow>(
        `select id from orders where id = $1 and address = $2 and status = 'open'`,
        [orderId, address],
      );
      if (rows.length !== 1) throw new EngineError('NOT_FOUND', 'Order not found');
      await this.cancelMany([orderId]);
    });
  }

  /** Cancels every open bid of one user, e.g. when they start a slow withdrawal. */
  cancelAllBids(address: string): Promise<number> {
    return this.run(async () => {
      const rows = await this.db.query<{ id: string }>(
        `select id from orders where address = $1 and side = 'bid' and status = 'open'`,
        [address],
      );
      return this.cancelMany(rows.map((r) => r.id));
    });
  }

  /**
   * Cancels the open bids of every buyer whose funds can no longer back them: a slow withdrawal
   * is pending, or the account is frozen. Those are cancelled when it happens, but that step
   * runs after the flag is saved and is lost if the process stops in between. Run on a timer, this
   * picks up whatever was missed, a restart included.
   */
  cancelUnbackedBids(): Promise<number> {
    return this.run(async () => {
      const rows = await this.db.query<{ id: string }>(
        `select o.id from orders o join usdc_accounts a on a.address = o.address
         where o.side = 'bid' and o.status = 'open' and (a.withdraw_pending or a.frozen)`,
      );
      return this.cancelMany(rows.map((r) => r.id));
    });
  }

  /** Cancels the open bid with this digest, if there is one: its buyer cancelled it in the contract. */
  cancelBidByDigest(digest: string): Promise<number> {
    return this.run(async () => {
      const rows = await this.db.query<{ id: string }>(
        `select id from orders where bid_digest = $1 and side = 'bid' and status = 'open'`,
        [digest.toLowerCase()],
      );
      return this.cancelMany(rows.map((r) => r.id));
    });
  }

  /** Cancels resting bids too close to expiry for a trade against them to settle in time. */
  cancelExpiringBids(now: Date): Promise<number> {
    return this.run(async () => {
      const cutoff = Math.floor(now.getTime() / 1000) + BID_EXPIRY_MARGIN_S;
      const rows = await this.db.query<{ id: string }>(
        `select id from orders where side = 'bid' and status = 'open' and (bid_json->>'expiry')::numeric < $1`,
        [cutoff],
      );
      return this.cancelMany(rows.map((r) => r.id));
    });
  }

  /** Cancels every open order without closing the market. */
  cancelAll(): Promise<number> {
    return this.run(() => this.cancelEverything());
  }

  /** Permanently stops trading (wind-down) and cancels every open order. */
  close(): Promise<number> {
    return this.run(async () => {
      this.closed = true;
      await this.db.query(`insert into kv (key, value) values ('market_closed', 'true'::jsonb) on conflict (key) do nothing`);
      return this.cancelEverything();
    });
  }

  // ------------------------------------------------------------------ internals

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => {});
    return result;
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.error('[engine] listener failed', err);
      }
    }
  }

  private async assertOpen(): Promise<void> {
    if (this.closed) throw new EngineError('CLOSED', 'Trading has closed');
    const state = await haltState(this.db);
    if (state.halted) throw new EngineError('HALTED', 'Trading is paused');
  }

  private async reload(): Promise<void> {
    const rows = await this.db.query<OrderRow>(
      `select id, address, side, price_micro, msd, filled_msd, hold_micro, ioc, seq from orders where status = 'open'`,
    );
    this.book = Book.restore(
      rows.map((r): Order => ({
        id: r.id,
        owner: r.address,
        side: r.side,
        priceMicro: BigInt(r.price_micro),
        remainingMsd: BigInt(r.msd) - BigInt(r.filled_msd),
        seq: BigInt(r.seq),
      })),
    );
  }

  private async cancelEverything(): Promise<number> {
    const rows = await this.db.query<{ id: string }>(`select id from orders where status = 'open'`);
    return this.cancelMany(rows.map((r) => r.id));
  }

  private async cancelMany(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    try {
      await this.db.tx(async (tx) => {
        for (const id of ids) {
          this.book.cancel(id);
          await this.closeOrder(tx, id, 'cancelled');
        }
      });
    } catch (err) {
      await this.reload();
      throw err;
    }
    this.notify();
    return ids.length;
  }

  /** Ends an order: releases whatever it still reserves or holds. */
  private async closeOrder(tx: Tx, id: string, status: 'cancelled' | 'filled'): Promise<void> {
    const rows = await tx.query<OrderRow>(
      `update orders set status = $2 where id = $1 and status = 'open'
       returning id, address, side, price_micro, msd, filled_msd, hold_micro, ioc, seq`,
      [id, status],
    );
    const row = rows[0];
    if (!row) return;
    if (row.side === 'ask') {
      const remaining = BigInt(row.msd) - BigInt(row.filled_msd);
      if (remaining > 0n) await release(tx, row.address, remaining);
    } else {
      const hold = BigInt(row.hold_micro);
      if (hold > 0n) await releaseUsdc(tx, row.address, hold);
      await tx.query('update orders set hold_micro = 0 where id = $1', [id]);
    }
  }

  private async place(order: NewOrder, now: Date): Promise<{ orderId: string; fills: Fill[] }> {
    const id = randomUUID();
    let bookTouched = false;
    try {
      const fills = await this.db.tx(async (tx) => {
        // Reserve first: an order that cannot be backed never reaches the book.
        let hold = 0n;
        if (order.side === 'ask') {
          await reserve(tx, order.address, order.msd);
        } else {
          const pending = await tx.query<{ withdraw_pending: boolean }>(
            'select withdraw_pending from usdc_accounts where address = $1',
            [order.address],
          );
          if (pending[0]?.withdraw_pending) {
            throw new EngineError('WITHDRAW_PENDING', 'You have a withdrawal pending; execute it before bidding');
          }
          hold = costMicro(order.msd, order.priceMicro) + HOLD_SLACK_MICRO;
          await holdUsdc(tx, order.address, hold);
        }
        const inserted = await tx.query<{ seq: string }>(
          `insert into orders (id, address, side, price_micro, msd, ioc, bid_json, bid_sig, bid_digest, hold_micro, created_at)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11) returning seq`,
          [
            id, order.address, order.side, order.priceMicro, order.msd, order.ioc,
            order.bid ? serialiseBid(order.bid) : null, order.sig ?? null, order.digest ?? null, hold, now,
          ],
        );

        bookTouched = true;
        const result = this.book.add(
          { id, owner: order.address, side: order.side, priceMicro: order.priceMicro, remainingMsd: order.msd, seq: BigInt(inserted[0]!.seq) },
          // No order is left on the book with less than the minimum, so no fill is smaller than
          // that unless it finishes the incoming order.
          { ioc: order.ioc, minRestMsd: MIN_ORDER_MSD },
        );

        if (result.fills.length > 0) {
          const matchedCost = result.fills.reduce((sum, f) => sum + costMicro(f.msd, f.priceMicro), 0n);
          const recent = await tx.query<{ total: string }>(
            `select coalesce(sum(cost_micro), 0) as total from fills where created_at >= $1 and status <> 'reversed'`,
            [new Date(now.getTime() - CAP_WINDOW_MS)],
          );
          if (BigInt(recent[0]!.total) + matchedCost > this.cfg.hourlyCapMicro) {
            throw new EngineError('CAP', 'The market has reached its hourly volume limit; try again shortly');
          }
        }

        const touchedBids = new Set<string>();
        for (const fill of result.fills) {
          await this.applyFill(tx, fill, now);
          touchedBids.add(fill.bidId);
        }
        if (order.side === 'bid') touchedBids.add(id);

        // Close orders that are done, then trim what each surviving bid still holds.
        const touched = new Set([id, ...result.fills.flatMap((f) => [f.bidId, f.askId])]);
        for (const orderId of touched) {
          const row = (await tx.query<OrderRow>('select msd, filled_msd, ioc from orders where id = $1', [orderId]))[0]!;
          const remaining = BigInt(row.msd) - BigInt(row.filled_msd);
          if (remaining === 0n) await this.closeOrder(tx, orderId, 'filled');
          else if (orderId === id && order.ioc) await this.closeOrder(tx, orderId, 'cancelled');
          // The book dropped what was left of this order: too small to rest. Hand it back.
          else if (remaining < MIN_ORDER_MSD) await this.closeOrder(tx, orderId, 'cancelled');
        }
        for (const bidId of touchedBids) await this.trimBidHold(tx, bidId);

        return result.fills;
      });
      this.notify();
      return { orderId: id, fills };
    } catch (err) {
      if (bookTouched) await this.reload();
      if (err instanceof SelfTradeError) throw new EngineError('SELF_TRADE', err.message);
      if (err instanceof InsufficientBalance) throw new EngineError('INSUFFICIENT', 'Not enough Stardust on the venue');
      if (err instanceof InsufficientUsdc) throw new EngineError('INSUFFICIENT', 'Not enough USDC in the vault');
      throw err;
    }
  }

  /** Records one fill: Stardust moves to the buyer as pending, and its cost leaves the bid's hold. */
  private async applyFill(tx: Tx, fill: Fill, now: Date): Promise<void> {
    const rows = await tx.query<OrderRow>(
      `select id, address, side, price_micro, msd, filled_msd, hold_micro, ioc, seq from orders where id = any($1) for update`,
      [[fill.bidId, fill.askId]],
    );
    const bid = rows.find((r) => r.id === fill.bidId)!;
    const ask = rows.find((r) => r.id === fill.askId)!;
    // The contract refuses a fill whose cost is not a whole micro-USDC. Order sizes and prices are
    // validated so this cannot happen; if it ever does, fail here rather than match a fill that
    // can never settle.
    if (!isExactCost(fill.msd, fill.priceMicro)) {
      throw new Error(`Fill of ${fill.msd} msd at ${fill.priceMicro} has no exact cost`);
    }
    const cost = costMicro(fill.msd, fill.priceMicro);

    await matchFill(tx, ask.address, bid.address, fill.msd);

    // The fill's cost stays held on the buyer's account until settlement; it just stops
    // belonging to the order. Exact costs mean the order's hold always covers it; the top-up
    // is a backstop only.
    let orderHold = BigInt(bid.hold_micro);
    if (orderHold < cost) {
      await holdUsdc(tx, bid.address, cost - orderHold, { allowPendingWithdrawal: true });
      orderHold = cost;
    }
    await tx.query('update orders set filled_msd = filled_msd + $2, hold_micro = $3 where id = $1', [bid.id, fill.msd, orderHold - cost]);
    await tx.query('update orders set filled_msd = filled_msd + $2 where id = $1', [ask.id, fill.msd]);

    await tx.query(
      `insert into fills (id, trade_id, bid_order_id, ask_order_id, buyer, seller, msd, price_micro, cost_micro, deadline, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        randomUUID(), `0x${randomBytes(32).toString('hex')}`, bid.id, ask.id, bid.address, ask.address,
        fill.msd, fill.priceMicro, cost, new Date(now.getTime() + TRADE_DEADLINE_S * 1000), now,
      ],
    );
  }

  /** Releases any of an open bid's hold beyond what its unfilled remainder could cost. */
  private async trimBidHold(tx: Tx, bidId: string): Promise<void> {
    const row = (
      await tx.query<OrderRow & { status: string }>(
        'select address, price_micro, msd, filled_msd, hold_micro, status from orders where id = $1',
        [bidId],
      )
    )[0];
    if (!row || row.status !== 'open') return;
    const needed = costMicro(BigInt(row.msd) - BigInt(row.filled_msd), BigInt(row.price_micro)) + HOLD_SLACK_MICRO;
    const hold = BigInt(row.hold_micro);
    if (hold > needed) {
      await releaseUsdc(tx, row.address, hold - needed);
      await tx.query('update orders set hold_micro = $2 where id = $1', [bidId, needed]);
    }
  }
}
