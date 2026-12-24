import { randomBytes, randomUUID } from 'node:crypto';
import { costMicro, type Bid } from '@sm/core';
import type { Db } from '../../src/db/client';
import { credit, matchFill, reserve } from '../../src/ledger';
import { holdUsdc } from '../../src/chain/vault';
import type { Chain } from './anvil';

export interface SeedFill {
  msd?: bigint;
  priceMicro?: bigint;
  /** Database deadline for the fill. */
  deadline: Date;
  /** Bid expiry in unix seconds. */
  bidExpiry: bigint;
}

/**
 * Puts the database in the state the engine leaves after a match: an ask and a signed bid,
 * the seller's Stardust moved to the buyer as pending, the buyer's USDC held, and a 'matched'
 * fill. The buyer must already have vault funds mirrored into usdc_accounts.
 */
export async function seedMatchedFill(db: Db, chain: Chain, opts: SeedFill): Promise<{ fillId: string; tradeId: string; cost: bigint }> {
  const msd = opts.msd ?? 1_000_000n;
  const priceMicro = opts.priceMicro ?? 30_000n;
  const cost = costMicro(msd, priceMicro);
  const buyer = chain.buyer.address.toLowerCase();
  const seller = chain.seller.address.toLowerCase();
  const bid: Bid = { buyer: chain.buyer.address, maxMsd: msd, priceMicro, expiry: opts.bidExpiry, nonce: BigInt(`0x${randomBytes(8).toString('hex')}`) };
  const sig = await chain.signBid(chain.buyer, bid);
  const bidJson = JSON.stringify({ ...bid, maxMsd: bid.maxMsd.toString(), priceMicro: bid.priceMicro.toString(), expiry: bid.expiry.toString(), nonce: bid.nonce.toString() });

  const fillId = randomUUID();
  const tradeId = `0x${randomBytes(32).toString('hex')}`;
  const bidOrder = randomUUID();
  const askOrder = randomUUID();

  await db.tx(async (tx) => {
    await credit(tx, seller, msd);
    await reserve(tx, seller, msd);
    await holdUsdc(tx, buyer, cost);
    await tx.query(
      `insert into orders (id, address, side, price_micro, msd, filled_msd, status) values ($1, $2, 'ask', $3, $4, $4, 'filled')`,
      [askOrder, seller, priceMicro, msd],
    );
    await tx.query(
      `insert into orders (id, address, side, price_micro, msd, filled_msd, status, bid_json, bid_sig)
       values ($1, $2, 'bid', $3, $4, $4, 'filled', $5::jsonb, $6)`,
      [bidOrder, buyer, priceMicro, msd, bidJson, sig],
    );
    await matchFill(tx, seller, buyer, msd);
    await tx.query(
      `insert into fills (id, trade_id, bid_order_id, ask_order_id, buyer, seller, msd, price_micro, cost_micro, deadline)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [fillId, tradeId, bidOrder, askOrder, buyer, seller, msd, priceMicro, cost, opts.deadline],
    );
  });
  return { fillId, tradeId, cost };
}

export async function fillStatus(db: Db, fillId: string): Promise<{ status: string; tx_hash: string | null }> {
  const rows = await db.query<{ status: string; tx_hash: string | null }>('select status, tx_hash from fills where id = $1', [fillId]);
  return rows[0]!;
}

export async function usdcAccount(db: Db, address: string): Promise<{ vault: bigint; hold: bigint }> {
  const rows = await db.query<{ vault_micro: string; hold_micro: string }>(
    'select vault_micro, hold_micro from usdc_accounts where address = $1',
    [address.toLowerCase()],
  );
  return { vault: BigInt(rows[0]?.vault_micro ?? 0), hold: BigInt(rows[0]?.hold_micro ?? 0) };
}

export async function isFrozen(db: Db, address: string): Promise<boolean> {
  const rows = await db.query<{ frozen: boolean }>('select frozen from usdc_accounts where address = $1', [address.toLowerCase()]);
  return rows[0]?.frozen ?? false;
}
