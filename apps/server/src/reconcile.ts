/**
 * Two checks of the books against the outside world: Stardust against the hub game account
 * (`reconcile`), and USDC against the vault contract (`reconcileUsdc`).
 *
 * Stardust: compares what the hub game account actually holds with what our ledger says it should.
 *
 * Only a shortfall halts trading. A surplus is normal: it is a deposit that has arrived in the
 * game but has not been processed yet (and if it never matches an intent it is quarantined,
 * which the ledger counts). A send whose outcome is still unknown may or may not have left the
 * hub, so its amount is allowed for.
 */
import { formatStardust } from '@sm/core';
import type { Vault } from './chain/vault';
import type { Db } from './db/client';
import type { GameApi } from './game/client';
import { halt } from './halts';
import { ledgerTotal } from './ledger';

interface Reading {
  ok: boolean;
  hubMsd: bigint;
  ledgerMsd: bigint;
}

async function read(db: Db, game: GameApi): Promise<Reading> {
  const inDoubt = await db.query<{ total: string }>(
    `select coalesce(sum(msd), 0) as total from sends where uncertain and status in ('queued', 'stuck')`,
  );
  const ledgerMsd = await db.tx((tx) => ledgerTotal(tx));
  const { normalMsd: hubMsd } = await game.position();
  return { ok: hubMsd >= ledgerMsd - BigInt(inDoubt[0]!.total), hubMsd, ledgerMsd };
}

/**
 * The hub and the ledger cannot be read at the same instant, so a send or deposit landing
 * between the reads can look like a shortfall. A real one is still there on a second look.
 */
export async function reconcile(db: Db, game: GameApi, opts: { recheckMs?: number } = {}): Promise<Reading> {
  let reading = await read(db, game);
  if (!reading.ok) {
    await new Promise((r) => setTimeout(r, opts.recheckMs ?? 3_000));
    reading = await read(db, game);
  }
  const { ok, hubMsd, ledgerMsd } = reading;
  if (!ok) {
    await halt(
      db,
      `Hub account holds ${hubMsd} msd (${formatStardust(hubMsd)} Stardust) but the ledger owes ${ledgerMsd} msd (${formatStardust(ledgerMsd)})`,
    );
  }
  return reading;
}

export interface UsdcReading {
  ok: boolean;
  /** The block the books and the contract were compared at. */
  block: bigint;
  /** Accounts compared. */
  accounts: number;
  /** Frozen accounts, whose books are already known to be wrong and are not compared. */
  frozen: number;
  problems: string[];
}

type VaultReads = Pick<Vault, 'balanceOf' | 'totalBalances' | 'blockTime'>;

const READS_AT_ONCE = 10;

/**
 * One comparison of every mirrored USDC balance with the contract.
 *
 * Both sides are taken as of the block the event mirror has reached. Deposits and withdrawals
 * are mirrored exactly up to that block, so for an account that has not traded lately the two
 * must be equal. Settlements are the exception: they reach the books when we finalise a fill,
 * which can be a little before or after the mirror passes their block. A trade cannot settle
 * after its deadline, so a settled fill whose deadline is before that block's time is in both;
 * any other fill that is matched or settled may be in one and not the other, and its cost is
 * allowed for on the accounts of its buyer and seller.
 */
async function readUsdc(db: Db, vault: VaultReads): Promise<UsdcReading | null> {
  const snapshot = await db.tx(async (tx) => {
    // Locking the cursor keeps the event mirror from moving the balances while they are read.
    const cursor = await tx.query<{ value: string }>(`select value from kv where key = 'vault_block' for update`);
    if (!cursor[0]) return null;
    const block = BigInt(cursor[0].value);
    const time = await vault.blockTime(block);
    // One statement, so fills and balances are seen at the same instant.
    const rows = await tx.query<{ address: string | null; vault_micro: string; frozen: boolean; slack_micro: string; all_slack_micro: string }>(
      `with unsure as (
         select buyer, seller, cost_micro from fills
         where status = 'matched' or (status = 'settled' and floor(extract(epoch from deadline)) >= $1::numeric)
       ), slack as (
         select address, sum(cost_micro) as micro from (
           select buyer as address, cost_micro from unsure union all select seller, cost_micro from unsure
         ) sides group by address
       ), total as (
         select coalesce(sum(cost_micro), 0) as micro from unsure
       )
       select a.address, coalesce(a.vault_micro, 0) as vault_micro, coalesce(a.frozen, false) as frozen,
              coalesce(s.micro, 0) as slack_micro, t.micro as all_slack_micro
       from total t left join usdc_accounts a on true left join slack s on s.address = a.address`,
      [time],
    );
    return { block, rows };
  });
  if (!snapshot) return null;
  const { block } = snapshot;
  const rows = snapshot.rows.filter((r): r is typeof r & { address: string } => r.address !== null);

  const onChain: bigint[] = [];
  for (let i = 0; i < rows.length; i += READS_AT_ONCE) {
    onChain.push(...(await Promise.all(rows.slice(i, i + READS_AT_ONCE).map((r) => vault.balanceOf(r.address, block)))));
  }
  const total = await vault.totalBalances(block);

  const problems: string[] = [];
  let frozen = 0;
  let known = 0n;
  rows.forEach((row, i) => {
    const books = BigInt(row.vault_micro);
    const contract = onChain[i]!;
    const slack = BigInt(row.slack_micro);
    known += contract;
    if (row.frozen) {
      frozen++;
      return;
    }
    const gap = books > contract ? books - contract : contract - books;
    if (gap > slack) {
      problems.push(`${row.address}: books ${books}, contract ${contract}${slack > 0n ? ` (${slack} allowed for trades in flight)` : ''}`);
    }
  });
  // What the contract holds for accounts we have no record of: a deposit the mirror never saw.
  const unknown = total - known;
  const allSlack = BigInt(snapshot.rows[0]?.all_slack_micro ?? 0);
  if (unknown < 0n || unknown > allSlack) {
    problems.push(`the contract holds ${total} in all, ${unknown} of it for accounts the books do not have`);
  }
  return { ok: problems.length === 0, block, accounts: rows.length - frozen, frozen, problems };
}

/**
 * Halts trading when the USDC books and the vault contract disagree, in either direction: books
 * above the contract would let someone bid with money that is not there, and books below it
 * mean an event was missed. A difference must still be there on a second look, as for Stardust.
 * Returns null if the event mirror has not started.
 */
export async function reconcileUsdc(db: Db, vault: VaultReads, opts: { recheckMs?: number } = {}): Promise<UsdcReading | null> {
  let reading = await readUsdc(db, vault);
  if (reading && !reading.ok) {
    await new Promise((r) => setTimeout(r, opts.recheckMs ?? 5_000));
    reading = await readUsdc(db, vault);
  }
  if (reading && !reading.ok) {
    const { problems, block } = reading;
    for (const problem of problems) console.error(`[reconcile] USDC at block ${block}: ${problem}`);
    const more = problems.length > 3 ? `; and ${problems.length - 3} more` : '';
    await halt(db, `USDC books differ from the vault contract at block ${block} (micro-USDC): ${problems.slice(0, 3).join('; ')}${more}`);
  }
  if (reading && reading.frozen > 0) console.warn(`[reconcile] ${reading.frozen} frozen USDC account(s) await 'admin usdc resync'`);
  return reading;
}
