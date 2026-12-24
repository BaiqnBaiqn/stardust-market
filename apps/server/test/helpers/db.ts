import { createDb, type Db } from '../../src/db/client';

let shared: Db | undefined;

const TABLES = [
  'users', 'stardust_accounts', 'system_balances', 'deposit_intents', 'hub_entries', 'quarantine',
  'fills', 'orders', 'sends', 'usdc_accounts', 'usdc_withdrawals', 'kv', 'used_nonces',
];

/**
 * An empty in-memory database with the schema applied. PGlite takes about a second to boot, so
 * one instance is shared per test file and wiped between tests.
 */
export async function memoryDb(): Promise<Db> {
  if (!shared) {
    shared = await createDb('memory');
    return shared;
  }
  await shared.query(`truncate ${TABLES.join(', ')} restart identity cascade`);
  await shared.query(`insert into system_balances (key, msd) values ('fee', 0), ('quarantine', 0)`);
  return shared;
}

export async function account(db: Db, address: string) {
  const rows = await db.query<{ free_msd: string; reserved_msd: string; pending_msd: string; sending_msd: string }>(
    'select free_msd, reserved_msd, pending_msd, sending_msd from stardust_accounts where address = $1',
    [address],
  );
  const r = rows[0];
  return {
    free: BigInt(r?.free_msd ?? 0),
    reserved: BigInt(r?.reserved_msd ?? 0),
    pending: BigInt(r?.pending_msd ?? 0),
    sending: BigInt(r?.sending_msd ?? 0),
  };
}

export async function systemBalance(db: Db, key: 'fee' | 'quarantine'): Promise<bigint> {
  const rows = await db.query<{ msd: string }>('select msd from system_balances where key = $1', [key]);
  return BigInt(rows[0]?.msd ?? 0);
}
