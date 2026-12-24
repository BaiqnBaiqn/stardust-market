/**
 * Stardust balance movements. Every function is one guarded UPDATE inside the caller's
 * transaction: it either moves the full amount or throws InsufficientBalance, so a balance can
 * never go negative and a failed step rolls back the whole transaction.
 *
 * Columns: free (spendable), reserved (behind an open ask), pending (bought, awaiting USDC
 * settlement), sending (held for an in-game send).
 */
import type { Tx } from './db/client';

export class InsufficientBalance extends Error {
  constructor(what: string) {
    super(`Insufficient balance: ${what}`);
    this.name = 'InsufficientBalance';
  }
}

type Column = 'free_msd' | 'reserved_msd' | 'pending_msd' | 'sending_msd';

function requirePositive(msd: bigint): void {
  if (msd <= 0n) throw new Error('Amount must be positive');
}

async function add(tx: Tx, address: string, column: Column, msd: bigint): Promise<void> {
  await tx.query(
    `insert into stardust_accounts (address, ${column}) values ($1, $2)
     on conflict (address) do update set ${column} = stardust_accounts.${column} + $2`,
    [address, msd],
  );
}

async function take(tx: Tx, address: string, column: Column, msd: bigint): Promise<void> {
  const rows = await tx.query(
    `update stardust_accounts set ${column} = ${column} - $2
     where address = $1 and ${column} >= $2 returning address`,
    [address, msd],
  );
  if (rows.length !== 1) throw new InsufficientBalance(`${column} of ${address} is below ${msd}`);
}

async function move(tx: Tx, address: string, from: Column, to: Column, msd: bigint): Promise<void> {
  requirePositive(msd);
  const rows = await tx.query(
    `update stardust_accounts set ${from} = ${from} - $2, ${to} = ${to} + $2
     where address = $1 and ${from} >= $2 returning address`,
    [address, msd],
  );
  if (rows.length !== 1) throw new InsufficientBalance(`${from} of ${address} is below ${msd}`);
}

async function addSystem(tx: Tx, key: 'fee' | 'quarantine', msd: bigint): Promise<void> {
  await tx.query('update system_balances set msd = msd + $2 where key = $1', [key, msd]);
}

async function takeSystem(tx: Tx, key: 'fee' | 'quarantine', msd: bigint): Promise<void> {
  const rows = await tx.query(
    'update system_balances set msd = msd - $2 where key = $1 and msd >= $2 returning key',
    [key, msd],
  );
  if (rows.length !== 1) throw new InsufficientBalance(`${key} balance is below ${msd}`);
}

/** A deposit arrived in the hub for this user. */
export async function credit(tx: Tx, address: string, msd: bigint): Promise<void> {
  requirePositive(msd);
  await add(tx, address, 'free_msd', msd);
}

/** free -> reserved: an ask was placed. */
export function reserve(tx: Tx, address: string, msd: bigint): Promise<void> {
  return move(tx, address, 'free_msd', 'reserved_msd', msd);
}

/** reserved -> free: an ask was cancelled. */
export function release(tx: Tx, address: string, msd: bigint): Promise<void> {
  return move(tx, address, 'reserved_msd', 'free_msd', msd);
}

/** seller.reserved -> buyer.pending: matched, awaiting USDC settlement. */
export async function matchFill(tx: Tx, seller: string, buyer: string, msd: bigint): Promise<void> {
  requirePositive(msd);
  await take(tx, seller, 'reserved_msd', msd);
  await add(tx, buyer, 'pending_msd', msd);
}

/** buyer.pending -> buyer.free net of our Stardust fee: the USDC leg is final. */
export async function finalizeFill(tx: Tx, buyer: string, msd: bigint, feeMsd: bigint): Promise<void> {
  requirePositive(msd);
  if (feeMsd < 0n || feeMsd > msd) throw new Error('Fee out of range');
  await take(tx, buyer, 'pending_msd', msd);
  if (msd > feeMsd) await add(tx, buyer, 'free_msd', msd - feeMsd);
  if (feeMsd > 0n) await addSystem(tx, 'fee', feeMsd);
}

/** buyer.pending -> seller.free: the USDC leg died; no fee. */
export async function reverseFill(tx: Tx, seller: string, buyer: string, msd: bigint): Promise<void> {
  requirePositive(msd);
  await take(tx, buyer, 'pending_msd', msd);
  await add(tx, seller, 'free_msd', msd);
}

/** free -> sending: a withdrawal was queued. */
export function holdForSend(tx: Tx, address: string, msd: bigint): Promise<void> {
  return move(tx, address, 'free_msd', 'sending_msd', msd);
}

/** sending -> gone: the hub sent it in-game. */
export async function completeSend(tx: Tx, address: string, msd: bigint): Promise<void> {
  requirePositive(msd);
  await take(tx, address, 'sending_msd', msd);
}

/** sending -> free: the game refused the send. */
export function refundSend(tx: Tx, address: string, msd: bigint): Promise<void> {
  return move(tx, address, 'sending_msd', 'free_msd', msd);
}

/** fee -> gone: fee Stardust was swept out of the hub. */
export async function takeFee(tx: Tx, msd: bigint): Promise<void> {
  requirePositive(msd);
  await takeSystem(tx, 'fee', msd);
}

/** A receipt nobody claimed. */
export async function addQuarantine(tx: Tx, msd: bigint): Promise<void> {
  requirePositive(msd);
  await addSystem(tx, 'quarantine', msd);
}

/** quarantine -> a user's free balance, by owner decision. */
export async function releaseQuarantine(tx: Tx, address: string, msd: bigint): Promise<void> {
  requirePositive(msd);
  await takeSystem(tx, 'quarantine', msd);
  await add(tx, address, 'free_msd', msd);
}

export async function feeBalance(tx: Tx): Promise<bigint> {
  const rows = await tx.query<{ msd: string }>(`select msd from system_balances where key = 'fee'`);
  return BigInt(rows[0]?.msd ?? 0);
}

/** Everything the hub account should be holding: all user columns, fees and quarantine. */
export async function ledgerTotal(tx: Tx): Promise<bigint> {
  const rows = await tx.query<{ total: string }>(
    `select (select coalesce(sum(free_msd + reserved_msd + pending_msd + sending_msd), 0) from stardust_accounts)
          + (select coalesce(sum(msd), 0) from system_balances) as total`,
  );
  return BigInt(rows[0]?.total ?? 0);
}
