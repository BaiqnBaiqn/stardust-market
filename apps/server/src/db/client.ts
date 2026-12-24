import { SCHEMA_SQL } from './schema';

export interface Queryable {
  /** Runs one statement and returns its rows. Pass bigint and Date params directly. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** A handle inside a transaction. */
export type Tx = Queryable;

export interface Db extends Queryable {
  /** Runs `fn` in one transaction; rolls back if it throws. */
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Claims the right to be the one running server for this database, and holds it for the life
   * of the process. False when another process holds it. `onLost` is called if the claim is
   * lost later, which must end the process.
   */
  exclusive(onLost: (reason: string) => void): Promise<boolean>;
  close(): Promise<void>;
}

/** The advisory lock every server takes. Any fixed number, unique to this application. */
const INSTANCE_LOCK = 7_203_517_001;

function normalise(params: unknown[] = []): unknown[] {
  return params.map((p) => (typeof p === 'bigint' ? p.toString() : p));
}

/** `'memory'` gives an in-process PGlite database for tests; anything else is a Postgres URL. */
export async function createDb(url: string): Promise<Db> {
  return url === 'memory' ? createPglite() : createPostgres(url);
}

async function createPglite(): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  await pg.exec(SCHEMA_SQL);
  return {
    async query<T>(sql: string, params?: unknown[]) {
      return (await pg.query<T>(sql, normalise(params))).rows;
    },
    tx<T>(fn: (tx: Tx) => Promise<T>) {
      return pg.transaction((t) =>
        fn({
          async query<R>(sql: string, params?: unknown[]) {
            return (await t.query<R>(sql, normalise(params))).rows;
          },
        }),
      ) as Promise<T>;
    },
    // An in-process database has no other process to share with.
    exclusive: async () => true,
    close: () => pg.close(),
  };
}

async function createPostgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  await pool.query(SCHEMA_SQL);
  let lockClient: { release(destroy?: boolean): void } | undefined;
  let closing = false;
  return {
    async query<T>(sql: string, params?: unknown[]) {
      return (await pool.query(sql, normalise(params))).rows as T[];
    },
    async tx<T>(fn: (tx: Tx) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await fn({
          async query<R>(sql: string, params?: unknown[]) {
            return (await client.query(sql, normalise(params))).rows as R[];
          },
        });
        await client.query('commit');
        return result;
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async exclusive(onLost) {
      // Advisory locks belong to a connection, so this one is taken out of the pool and kept.
      // If it drops, the lock is gone and another server may start: this one must stop.
      const client = await pool.connect();
      const rows = (await client.query('select pg_try_advisory_lock($1) as held', [INSTANCE_LOCK])).rows as { held: boolean }[];
      if (!rows[0]?.held) {
        client.release();
        return false;
      }
      lockClient = client;
      client.on('error', (err) => !closing && onLost(err.message));
      client.on('end', () => !closing && onLost('the connection holding the lock closed'));
      return true;
    },
    async close() {
      // The pool waits for every connection to come back before it ends, so the one holding
      // the lock is destroyed first. That also frees the lock for the next server at once.
      closing = true;
      lockClient?.release(true);
      lockClient = undefined;
      await pool.end();
    },
  };
}
