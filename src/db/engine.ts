import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The few calls the migration runner and the importer need from a Postgres connection. Today the
 * only implementation is the embedded engine below (decision 0015). A driver for a real server is
 * a later item and would be a second implementation of this interface.
 */
export interface Db {
  /** One statement, with `$1`-style parameters. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** One or more statements without parameters, such as a migration file. */
  exec(sql: string): Promise<void>;
  /** Runs `fn` in one transaction: committed when it returns, rolled back whole when it throws. */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Starts Postgres inside this process (PGlite, WebAssembly) with pgvector available. Nothing
 * listens on a port and nothing leaves the machine. Without `dataDir` the database is in memory and
 * is gone when the process ends; with it, the database is kept in that local folder.
 *
 * The engine is loaded here by dynamic import, so only the `db` commands and the db tests pay its
 * start-up time (about 1.5 s).
 */
export async function openEmbedded(dataDir?: string): Promise<Db> {
  let PGlite: typeof import('@electric-sql/pglite').PGlite;
  let vector: typeof import('@electric-sql/pglite-pgvector').vector;
  try {
    ({ PGlite } = await import('@electric-sql/pglite'));
    ({ vector } = await import('@electric-sql/pglite-pgvector'));
  } catch {
    throw new Error('the embedded Postgres engine is not installed: run `npm ci` in the Lodestar checkout (it is a devDependency)');
  }
  let dir: string | undefined;
  if (dataDir !== undefined) {
    // A local folder only. PGlite also reads prefixes such as `idb://` and `memory://`; none of them is a network address, but a plain path is all this accepts.
    if (!dataDir || /^[a-z][a-z0-9+.-]*:\/\//i.test(dataDir)) throw new Error('--data-dir takes the path of a local folder, not a URL');
    dir = resolve(dataDir);
    mkdirSync(dir, { recursive: true });
  }
  const pg = new PGlite({ dataDir: dir, extensions: { vector } });
  await pg.waitReady;

  type Session = Pick<typeof pg, 'query' | 'exec'>;
  const wrap = (s: Session, root: boolean): Db => ({
    query: async <T>(sql: string, params?: unknown[]) => ({ rows: (await s.query<T>(sql, params)).rows }),
    exec: async (sql) => {
      await s.exec(sql);
    },
    transaction: <T>(fn: (tx: Db) => Promise<T>) => {
      if (!root) throw new Error('transactions do not nest');
      return pg.transaction((tx) => fn(wrap(tx, false)));
    },
    close: () => (root ? pg.close() : Promise.reject(new Error('close the database, not a transaction'))),
  });
  return wrap(pg, true);
}
