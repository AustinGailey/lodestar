import { mkdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';

/**
 * The few calls the migration runner and the importer need from a Postgres connection. Two
 * implementations: the embedded engine (decision 0015), which the `db` commands use, and a driver
 * for a real server on this machine (decision 0027), which only the db tests use.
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

/** Where a real server is: a loopback address or a Unix socket folder. Always explicit, never from the environment. */
export interface ServerTarget {
  /** `127.0.0.1` or `::1`; `localhost` in the URL becomes `127.0.0.1`, so no name is looked up. Absent for a socket. */
  host?: '127.0.0.1' | '::1';
  /** Absolute path of the folder that holds the server's Unix socket. Absent for a TCP address. */
  socketDir?: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

const URL_SHAPE = /^postgres(?:ql)?:\/\/([^@/?#]*)@(\[[^\]]*\]|[^:/?#[\]]*)(?::(\d{1,5}))?\/([^/?#]+)$/;
const LOOPBACK: Record<string, '127.0.0.1' | '::1'> = { '127.0.0.1': '127.0.0.1', localhost: '127.0.0.1', '[::1]': '::1' };

function decoded(part: string, what: string): string {
  let value: string;
  try {
    value = decodeURIComponent(part);
  } catch {
    throw new Error(`the ${what} in the Postgres URL is not valid percent-encoding`);
  }
  if (value.includes('\0')) throw new Error(`the ${what} in the Postgres URL contains a NUL byte`);
  return value;
}

/**
 * Reads `postgres://user[:password]@host[:port]/database` and refuses anything that is not a server
 * on this machine. The host must be exactly `127.0.0.1`, `[::1]` or `localhost` (connected as
 * 127.0.0.1), or a percent-encoded absolute path of a socket folder (`%2Fvar%2Frun%2Fpostgresql`).
 * Refused: every other host, including other 127/8 addresses, IPv4-mapped and numeric forms, a
 * trailing dot, a host list and an empty host; a missing user or database; and any query string or
 * fragment, since libpq-style parameters (`host`, `hostaddr`, `service`, `sslmode` and the rest)
 * can change where or how the connection goes. The URL text never appears in an error, because it
 * may hold a password.
 */
export function parseServerUrl(url: string): ServerTarget {
  const m = /[\s\x00-\x1f\x7f]/.test(url) ? null : URL_SHAPE.exec(url);
  if (!m) {
    throw new Error(
      'the Postgres URL must look like postgres://user[:password]@127.0.0.1[:port]/database, with no query string, fragment, host list or spaces (percent-encode @, :, / and spaces in the password)',
    );
  }
  const [, userinfo, rawHost, rawPort, rawDb] = m as unknown as [string, string, string, string | undefined, string];
  const colon = userinfo.indexOf(':');
  const user = decoded(colon === -1 ? userinfo : userinfo.slice(0, colon), 'user');
  const password = colon === -1 ? '' : decoded(userinfo.slice(colon + 1), 'password');
  const database = decoded(rawDb, 'database');
  if (!user) throw new Error('the Postgres URL must name a user');
  if (!database) throw new Error('the Postgres URL must name a database');
  const port = rawPort === undefined ? 5432 : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('the port in the Postgres URL must be 1 to 65535');

  if (!rawHost) throw new Error('the Postgres URL has no host: give 127.0.0.1, [::1], localhost or a socket folder');
  const host = LOOPBACK[rawHost];
  if (host) return { host, port, user, password, database };
  if (/^%2f/i.test(rawHost)) {
    const dir = decoded(rawHost, 'socket folder');
    const normal = posix.normalize(dir);
    if (dir !== normal && dir !== `${normal}/`) throw new Error('the socket folder in the Postgres URL must be a plain absolute path, without . or .. or doubled slashes');
    return { socketDir: normal.length > 1 ? normal.replace(/\/$/, '') : normal, port, user, password, database };
  }
  throw new Error('the Postgres URL may only reach this machine: the host must be exactly 127.0.0.1, [::1], localhost or an absolute socket folder');
}

/**
 * Where the two clients convert values differently, the server driver does what PGlite does, so
 * the same code and the same tests see the same values: a string given for a json or jsonb
 * parameter is sent as it is (already JSON) instead of being encoded a second time, and an int8
 * comes back as a number when it fits in one (else as a bigint) instead of as a string.
 */
const SAME_AS_EMBEDDED = {
  json: { to: 114, from: [114, 3802], serialize: (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v)), parse: (v: string) => JSON.parse(v) as unknown },
  int8: {
    to: 20,
    from: [20],
    serialize: (v: unknown) => String(v),
    parse: (v: string) => {
      const n = BigInt(v);
      return n < BigInt(Number.MIN_SAFE_INTEGER) || n > BigInt(Number.MAX_SAFE_INTEGER) ? n : Number(n);
    },
  },
};

/**
 * The options for the `postgres` client, every one given explicitly. Host, port, user, password
 * and database come from the target only, never from the client's PG-prefixed environment
 * variables, and so do the other settings the client would default from them (ssl mode,
 * application name, pool size, timeouts). One connection, never recycled, because the tests rely
 * on session settings (`SET enable_seqscan`).
 */
export function serverOptions(target: ServerTarget): Record<string, unknown> {
  const tcp = target.socketDir === undefined;
  return {
    host: [tcp ? target.host : target.socketDir],
    port: [target.port],
    path: tcp ? false : `${target.socketDir}/.s.PGSQL.${target.port}`,
    user: target.user,
    // A function, not a string: an empty string would make the client fall back to PGPASSWORD and
    // then to the pgpass file, so a credential from the environment would be sent.
    pass: () => target.password,
    database: target.database,
    max: 1,
    min: 0,
    ssl: false,
    sslnegotiation: null,
    channel_binding: 'prefer',
    idle_timeout: null,
    connect_timeout: 10,
    queue_timeout: 0,
    query_timeout: 0,
    cancel_timeout: 5,
    max_lifetime: null,
    max_pipeline: 100,
    scheduler: false,
    backoff: () => 0.5,
    keep_alive: 60,
    prepare: false,
    debug: false,
    fetch_types: true,
    infer: false,
    publications: 'alltables',
    slot: null,
    no_subscribe: true,
    connection: { application_name: 'lodestar-db-test' },
    onnotice: () => {},
    types: SAME_AS_EMBEDDED,
  };
}

/**
 * Connects to a real Postgres server on this machine (see `parseServerUrl`). Only the db tests use
 * it: `lodestar db` stays on the embedded engine. The client (`postgres`, an exact-pinned
 * devDependency) is loaded by dynamic import. `database` replaces the URL's database, so a caller can
 * open a second connection to a database it created.
 */
export async function openServer(url: string, opts: { database?: string } = {}): Promise<Db> {
  const target = parseServerUrl(url);
  if (opts.database !== undefined) target.database = opts.database;
  let postgres: typeof import('postgres').default;
  try {
    ({ default: postgres } = await import('postgres'));
  } catch {
    throw new Error('the Postgres client is not installed: run `npm ci` in the Lodestar checkout (it is a devDependency)');
  }
  const sql = postgres(serverOptions(target) as never);
  try {
    await sql.unsafe('SELECT 1');
  } catch (e) {
    await sql.end({ timeout: 1 }).catch(() => {});
    throw e;
  }

  type Session = Pick<typeof sql, 'unsafe'>;
  const wrap = (s: Session, root: boolean): Db => ({
    query: async <T>(text: string, params: unknown[] = []) => ({
      rows: Array.from(await s.unsafe(text, params as never[], { prepare: false })) as T[],
    }),
    exec: async (text) => {
      // The simple query protocol: no parameters, and several statements in one call, like a migration file.
      await s.unsafe(text, [], { simple: true });
    },
    transaction: <T>(fn: (tx: Db) => Promise<T>) => {
      if (!root) throw new Error('transactions do not nest');
      return sql.begin((tx) => fn(wrap(tx, false))) as Promise<T>;
    },
    close: () => (root ? sql.end({ timeout: 5 }) : Promise.reject(new Error('close the database, not a transaction'))),
  });
  return wrap(sql, true);
}
