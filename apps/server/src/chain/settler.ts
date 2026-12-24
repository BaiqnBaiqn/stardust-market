/**
 * Turns matched fills into on-chain settlements, and reverses any that miss their deadline.
 *
 * A fill's Stardust is released to the buyer only here, after the USDC leg is confirmed. A
 * fill that cannot settle by its deadline is provably dead on-chain (the contract rejects it)
 * and is reversed: the Stardust goes back to the seller and the buyer's USDC hold is released.
 */
import { stardustFee, type Bid } from '@sm/core';
import type { Hex } from 'viem';
import type { Db } from '../db/client';
import { halt } from '../halts';
import { enqueueAutoWithdraw } from '../hub/sender';
import { finalizeFill, reverseFill } from '../ledger';
import { applySettlement, releaseUsdc, SettlementDoesNotFit, SettleReverted, type SettledTrade, type TradeArgs, type Vault } from './vault';
import { safeError } from '../log';

const MAX_BATCH = 20;
/**
 * Contract errors that fail one fill without halting the market:
 *   Overfill             the buyer cancelled their bid on-chain after it matched
 *   Expired              the trade outran its bid or its deadline
 *   InsufficientBalance  the buyer's on-chain balance is below what we mirrored; that one
 *                        account is frozen until the owner resyncs it
 * Such a fill is reversed at once. The buyer is reported so their other bids are cancelled. Everything else halts trading,
 * including BadSignature: signatures are checked in canonical form at placement, so one
 * failing on-chain means our own state is wrong.
 */
const USER_CAUSED = new Set(['Overfill', 'Expired', 'InsufficientBalance']);
/**
 * The contract's answer when the trade is already recorded: a transaction of ours landed after
 * this pass looked (one that was slow to be included, say). Nothing is wrong and nothing is
 * undone; the next pass finds it recorded and finalises it from its event.
 */
const ALREADY_RECORDED = 'TradeUsed';
/** Of those, the ones that say something is wrong with the buyer's account, not just timing. */
const FREEZES_BUYER = new Set(['Overfill', 'InsufficientBalance']);
const ORPHAN_GRACE_MS = 60 * 60 * 1000;
/** How far our clock may run ahead of the chain's when bounding the search for a settlement. */
const CLOCK_MARGIN_S = 3_600n;

interface FillRow {
  id: string;
  trade_id: string;
  buyer: string;
  seller: string;
  msd: string;
  price_micro: string;
  cost_micro: string;
  deadline: Date;
  created_at: Date;
  settle_error: string | null;
  bid_json: Record<string, string>;
  bid_sig: string;
}

const FILL_COLUMNS = `f.id, f.trade_id, f.buyer, f.seller, f.msd, f.price_micro, f.cost_micro, f.deadline, f.created_at, f.settle_error, o.bid_json, o.bid_sig`;

function toTrade(row: FillRow): TradeArgs {
  const b = row.bid_json;
  const bid: Bid = {
    buyer: b.buyer as Hex,
    maxMsd: BigInt(b.maxMsd!),
    priceMicro: BigInt(b.priceMicro!),
    expiry: BigInt(b.expiry!),
    nonce: BigInt(b.nonce!),
  };
  return {
    id: row.trade_id as Hex,
    bid,
    sig: row.bid_sig as Hex,
    seller: row.seller as Hex,
    msd: BigInt(row.msd),
    priceMicro: BigInt(row.price_micro),
    deadline: BigInt(Math.floor(row.deadline.getTime() / 1000)),
  };
}

/** Builds the contract arguments for the given fills. */
export async function loadTrades(db: Db, fillIds: string[]): Promise<TradeArgs[]> {
  const rows = await db.query<FillRow>(
    `select ${FILL_COLUMNS} from fills f join orders o on o.id = f.bid_order_id where f.id = any($1) order by f.created_at, f.id`,
    [fillIds],
  );
  return rows.map(toTrade);
}

async function finalize(db: Db, fill: FillRow, result: SettledTrade, feeBps?: bigint): Promise<boolean> {
  const msd = BigInt(fill.msd);
  const cost = BigInt(fill.cost_micro);
  if (result.cost !== cost) {
    await halt(db, `Fill ${fill.id} settled for ${result.cost} on-chain but ${cost} was expected`);
    return false;
  }
  let done: boolean;
  try {
    done = await db.tx(async (tx) => {
      const updated = await tx.query(
        `update fills set status = 'settled', tx_hash = $2 where id = $1 and status = 'matched' returning id`,
        [fill.id, result.txHash],
      );
      if (updated.length !== 1) return false;
      await finalizeFill(tx, fill.buyer, msd, stardustFee(msd, feeBps));
      await applySettlement(tx, fill.buyer, fill.seller, cost, result.paidDirect ? 0n : cost - result.fee);
      return true;
    });
  } catch (err) {
    if (!(err instanceof SettlementDoesNotFit)) throw err;
    // The contract has moved the USDC but the buyer's books cannot take it, so the books are
    // wrong. Nothing is guessed: the fill stays matched (the transaction above rolled back), the
    // buyer's account is frozen and trading halts for the owner. The fills behind this one are
    // not held up by it.
    await db.query(`update usdc_accounts set frozen = true where address = $1`, [fill.buyer]);
    await halt(db, `Fill ${fill.id} is settled on-chain (${result.txHash}) but the ${err.message}; account frozen, fill left as matched`);
    return false;
  }
  if (done) await enqueueAutoWithdraw(db, fill.buyer);
  return done;
}

async function reverse(db: Db, fill: FillRow): Promise<boolean> {
  return db.tx(async (tx) => {
    const updated = await tx.query(`update fills set status = 'reversed' where id = $1 and status = 'matched' returning id`, [fill.id]);
    if (updated.length !== 1) return false;
    await reverseFill(tx, fill.seller, fill.buyer, BigInt(fill.msd));
    await releaseUsdc(tx, fill.buyer, BigInt(fill.cost_micro));
    return true;
  });
}

export interface SettleResult {
  settled: number;
  reversed: number;
  /** Buyers whose own trade became unsettleable this pass; the caller should cancel their bids. */
  failedBuyers: string[];
}

/**
 * One settlement pass. Safe to call repeatedly and after a crash: a fill the contract already
 * recorded is finalised from its event instead of being submitted again.
 */
export async function settlePending(
  db: Db,
  vault: Vault,
  now: Date,
  opts: { stardustFeeBps?: bigint } = {},
): Promise<SettleResult> {
  const matched = await db.query<FillRow>(
    `select ${FILL_COLUMNS} from fills f join orders o on o.id = f.bid_order_id
     where f.status = 'matched' order by f.created_at, f.id limit 100`,
  );
  const out: SettleResult = { settled: 0, reversed: 0, failedBuyers: [] };
  if (matched.length === 0) return out;

  // Deadlines are enforced by the contract against block time, so judge them by that clock:
  // once a block is later than the deadline, no settlement of the trade can ever be included.
  // "Is it settled?" and "has the deadline passed?" are both answered as of this one block.
  // Read separately, a node lagging on the first could have a settled fill reversed.
  const head = await vault.head();
  const toSubmit: FillRow[] = [];

  for (const fill of matched) {
    // Already on-chain (we crashed after broadcasting, or the deadline passed unnoticed)?
    if (await vault.tradeUsed(fill.trade_id as Hex, head.number)) {
      // A lookup that fails must not stop the fills behind it from settling. This one is
      // left as it is and tried again next pass.
      let result: SettledTrade | null = null;
      try {
        result = await vault.findSettled(fill.trade_id as Hex, BigInt(Math.floor(fill.created_at.getTime() / 1000)) - CLOCK_MARGIN_S);
      } catch (err) {
        console.error(`[settle] could not look up the settlement of fill ${fill.id}:`, safeError(err));
      }
      if (result) {
        if (await finalize(db, fill, result, opts.stardustFeeBps)) out.settled++;
      } else if (fill.deadline.getTime() + ORPHAN_GRACE_MS < now.getTime()) {
        await halt(db, `Fill ${fill.id} is used on-chain but its Settled event was not found`);
      }
      continue; // not yet confirmed deeply enough; look again next pass
    }
    if (head.timestamp > BigInt(Math.floor(fill.deadline.getTime() / 1000))) {
      if (await reverse(db, fill)) out.reversed++;
      continue;
    }
    if (!fill.settle_error) toSubmit.push(fill);
  }

  const batch = toSubmit.slice(0, MAX_BATCH);
  if (batch.length === 0) return out;

  const submit = async (fills: FillRow[]) => {
    const results = await vault.settle(fills.map(toTrade));
    for (const fill of fills) {
      const result = results.get(fill.trade_id as Hex);
      if (!result) {
        await halt(db, `Fill ${fill.id} was submitted but produced no Settled event`);
        continue;
      }
      if (await finalize(db, fill, result, opts.stardustFeeBps)) out.settled++;
    }
  };

  const failed = async (fill: FillRow, reason: string) => {
    if (reason === ALREADY_RECORDED) {
      console.warn(`[settle] fill ${fill.id} is already recorded on-chain; finalising it on the next pass`);
      return;
    }
    if (!USER_CAUSED.has(reason)) {
      await halt(db, `Settlement of fill ${fill.id} reverted: ${reason}`);
      return;
    }
    // The contract refused it, in the simulation or in its block, so it is not recorded, and
    // only we can submit it: it is safe to undo now. The seller gets their Stardust back at once
    // instead of at the deadline.
    await db.query(`update fills set settle_error = $2 where id = $1`, [fill.id, reason]);
    if (FREEZES_BUYER.has(reason)) {
      // Either our mirror of this buyer's balance is ahead of the chain, or they cancelled a
      // matched bid on-chain. Freeze just this account until the owner has looked ('admin usdc
      // resync'), so it cannot be repeated; do not overwrite the mirror here, mid-stream.
      await db.query(`update usdc_accounts set frozen = true where address = $1`, [fill.buyer]);
      console.error(`[settle] ${fill.buyer} frozen after ${reason}; needs 'admin usdc resync'`);
    }
    if (!out.failedBuyers.includes(fill.buyer)) out.failedBuyers.push(fill.buyer);
    if (await reverse(db, fill)) out.reversed++;
    console.warn(`[settle] fill ${fill.id} cannot settle (${reason}); reversed`);
  };

  try {
    await submit(batch);
  } catch (err) {
    if (!(err instanceof SettleReverted)) throw err;
    if (batch.length === 1) {
      await failed(batch[0]!, err.reason);
      return out;
    }
    // One bad trade reverts the whole batch; isolate it by submitting singly.
    for (const fill of batch) {
      try {
        await submit([fill]);
      } catch (single) {
        if (!(single instanceof SettleReverted)) throw single;
        await failed(fill, single.reason);
      }
    }
  }
  return out;
}
