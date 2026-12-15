import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { openServer, parseServerUrl, serverOptions } from '../src/db/engine.ts';

// The guard in front of the real-server driver (decision 0027). No server is needed: every case is
// refused or accepted before a connection is tried, and none of them opens a socket.

test('db server url: accepts exactly 127.0.0.1, [::1] and localhost (as 127.0.0.1), with every field explicit', () => {
  assert.deepEqual(parseServerUrl('postgres://postgres:throwaway@127.0.0.1:5432/postgres'), {
    host: '127.0.0.1',
    port: 5432,
    user: 'postgres',
    password: 'throwaway',
    database: 'postgres',
  });
  assert.deepEqual(parseServerUrl('postgresql://u@[::1]/d'), { host: '::1', port: 5432, user: 'u', password: '', database: 'd' });
  assert.deepEqual(parseServerUrl('postgres://u:p@localhost:6543/d'), { host: '127.0.0.1', port: 6543, user: 'u', password: 'p', database: 'd' }, 'localhost is connected as 127.0.0.1, with no name lookup');
  assert.deepEqual(parseServerUrl('postgres://us%40er:p%40ss%3Aw%2Frd@127.0.0.1/d%20b'), { host: '127.0.0.1', port: 5432, user: 'us@er', password: 'p@ss:w/rd', database: 'd b' }, 'percent-encoding is decoded');
  assert.deepEqual(parseServerUrl('postgres://u@%2Fvar%2Frun%2Fpostgresql:5433/d'), { socketDir: '/var/run/postgresql', port: 5433, user: 'u', password: '', database: 'd' });
});

test('db server url: every host that is not exactly this machine is refused', () => {
  const hosts = [
    'db.example.invalid',
    '10.0.0.5',
    '127.0.0.2', // other 127/8 addresses
    '127.1',
    '127.000.000.001',
    '2130706433', // numeric forms
    '0x7f000001',
    '0177.0.0.1',
    '0.0.0.0',
    '[::ffff:127.0.0.1]', // IPv4-mapped
    '[::ffff:7f00:1]',
    '[0:0:0:0:0:0:0:1]', // ::1, but not written exactly
    '[::1%25lo]', // zone id
    '[::2]',
    'localhost.', // trailing dot
    '127.0.0.1.',
    'LOCALHOST',
    'localhost.localdomain',
    'evil.localhost',
    'localhost,db.example.invalid', // host lists
    '127.0.0.1,127.0.0.1',
    '127.0.0.1:5432,db.example.invalid',
    '', // empty host
    '%2E%2E%2Fsocket', // a relative socket path
    'relative%2Fsocket',
    '%2Fvar%2F..%2Fetc', // not a plain absolute path
    '%2Fvar%2F%2Frun',
    '%2Fvar%2F.%2Frun',
    '%2Fvar%00run',
  ];
  for (const host of hosts) {
    assert.throws(() => parseServerUrl(`postgres://u:p@${host}/d`), /Postgres URL/, host);
    assert.throws(() => parseServerUrl(`postgres://u:p@${host}:5432/d`), /Postgres URL/, `${host} with a port`);
  }
});

test('db server url: query strings, fragments, missing parts and other shapes are refused', () => {
  const urls = [
    // libpq parameters that change where or how the connection goes: no query string at all is allowed.
    'postgres://u:p@127.0.0.1/d?host=db.example.invalid',
    'postgres://u:p@127.0.0.1/d?hostaddr=10.0.0.5',
    'postgres://u:p@127.0.0.1/d?port=6432',
    'postgres://u:p@127.0.0.1/d?service=prod',
    'postgres://u:p@127.0.0.1/d?sslmode=disable',
    'postgres://u:p@127.0.0.1/d?options=-c%20search_path%3Devil',
    'postgres://u:p@127.0.0.1/d?target_session_attrs=any',
    'postgres://u:p@127.0.0.1/d?',
    'postgres://u:p@127.0.0.1/d#x',
    'postgres://u:p@127.0.0.1/?dbname=d',
    // Missing or empty parts: nothing falls back to the environment.
    'postgres://127.0.0.1/d',
    'postgres://@127.0.0.1/d',
    'postgres://:p@127.0.0.1/d',
    'postgres://u:p@127.0.0.1',
    'postgres://u:p@127.0.0.1/',
    'postgres://u:p@/d',
    'postgres:///d',
    'postgres://u:p@127.0.0.1:0/d',
    'postgres://u:p@127.0.0.1:65536/d',
    'postgres://u:p@127.0.0.1:/d',
    'postgres://u:p@127.0.0.1:5432:5433/d',
    'postgres://u:p@127.0.0.1/d/extra',
    'postgres://u:p@x@127.0.0.1/d', // an unencoded @ in the password
    'postgres://u:%ZZ@127.0.0.1/d',
    'postgres://u%00:p@127.0.0.1/d',
    // Other schemes and shapes.
    'mysql://u:p@127.0.0.1/d',
    'http://u:p@127.0.0.1/d',
    'POSTGRES://u:p@127.0.0.1/d',
    ' postgres://u:p@127.0.0.1/d',
    'postgres://u:p@127.0.0.1/d ',
    'host=127.0.0.1 user=u dbname=d',
    '',
  ];
  for (const url of urls) assert.throws(() => parseServerUrl(url), /Postgres URL/, url);
});

test('db server url: an error never repeats the URL, which may hold a password', () => {
  for (const url of ['postgres://u:s3cret-pw@db.example.invalid/d', 'postgres://u:s3cret-pw@127.0.0.1/d?host=x', 'postgres://u:s3cret-pw@127.0.0.1:99999/d']) {
    assert.throws(() => parseServerUrl(url), (e: Error) => !e.message.includes('s3cret-pw') && !e.message.includes('example'));
  }
});

test('db server url: openServer refuses before it loads the client or opens a socket', async () => {
  await assert.rejects(openServer('postgres://u:p@db.example.invalid:5432/d'), /may only reach this machine/);
  await assert.rejects(openServer('postgres://u:p@127.0.0.1/d?host=db.example.invalid'), /no query string/);
});

test('db server options: every connection setting is explicit, so PG* environment variables change nothing', async () => {
  const hostile: Record<string, string> = {
    PGHOST: 'db.example.invalid',
    PGHOSTADDR: '10.0.0.5',
    PGPORT: '6432',
    PGUSER: 'intruder',
    PGUSERNAME: 'intruder',
    PGPASSWORD: 'leaked',
    PGDATABASE: 'prod',
    PGSSLMODE: 'require',
    PGSSL: 'true',
    PGAPPNAME: 'other',
    PGMAX: '50',
    PGPREPARE: 'true',
    PGCONNECT_TIMEOUT: '999',
    PGIDLE_TIMEOUT: '1',
    PGMAX_LIFETIME: '1',
    PGCHANNELBINDING: 'require',
  };
  const saved = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
  Object.assign(process.env, hostile);
  try {
    for (const [url, host, path] of [
      ['postgres://postgres:throwaway@localhost:5432/lodestar_test', '127.0.0.1', false],
      ['postgres://postgres:throwaway@%2Fvar%2Frun%2Fpostgresql:5432/lodestar_test', '/var/run/postgresql', '/var/run/postgresql/.s.PGSQL.5432'],
    ] as const) {
      // Building the client does not connect (no connection is kept open, min is 0).
      const sql = postgres(serverOptions(parseServerUrl(url)) as never);
      const o = sql.options as unknown as Record<string, unknown> & { connection: Record<string, unknown> };
      assert.deepEqual(o.host, [host]);
      assert.deepEqual(o.port, [5432]);
      assert.equal(o.path, path);
      assert.equal(o.user, 'postgres');
      assert.equal(typeof o.pass, 'function');
      assert.equal((o.pass as () => string)(), 'throwaway');
      assert.equal(o.database, 'lodestar_test');
      assert.equal(o.ssl, false);
      assert.equal(o.max, 1, 'one connection');
      assert.equal(o.max_lifetime, null, 'never recycled, so session settings hold');
      assert.equal(o.idle_timeout, null);
      assert.equal(o.connect_timeout, 10);
      assert.equal(o.prepare, false);
      assert.equal(o.channel_binding, 'prefer');
      assert.equal(o.connection.application_name, 'lodestar-db-test');
      await sql.end({ timeout: 0 });
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('db server options: a URL with no password sends an empty one, never PGPASSWORD or the pgpass file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-pgpass-'));
  const passfile = join(dir, 'pgpass');
  writeFileSync(passfile, '*:*:*:*:from-pgpass\n', { mode: 0o600 });
  const keys = ['PGPASSWORD', 'PGPASSFILE'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.PGPASSWORD = 'leaked';
  process.env.PGPASSFILE = passfile;
  try {
    for (const url of ['postgres://postgres@127.0.0.1:5432/lodestar_test', 'postgres://postgres:@127.0.0.1:5432/lodestar_test']) {
      const sql = postgres(serverOptions(parseServerUrl(url)) as never);
      const o = sql.options as unknown as { pass: unknown };
      assert.equal(typeof o.pass, 'function', 'a function stops the client falling back to PGPASSWORD and pgpass');
      assert.equal(await (o.pass as () => string | Promise<string>)(), '');
      await sql.end({ timeout: 0 });
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
