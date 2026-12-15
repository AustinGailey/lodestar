import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { openEmbedded, openServer, type Db } from '../src/db/engine.ts';
import { MIGRATIONS_DIR, migrate, readMigrations } from '../src/db/migrate.ts';
import { ImportRejected, checkMatrix, exportMatrix, importMatrix, readOpportunities } from '../src/db/opportunities.ts';
import { MATRIX_DIR, loadMatrix } from '../src/matrix/load.ts';
import { AGENT_MODES, EFFORT_POINTS, Opportunity, PILLARS, STATUSES, THEATERS, TYPES } from '../src/matrix/schema.ts';

// The engine tests run twice from this one source (decision 0027):
// - always on Postgres inside this process (PGlite): no server, no network, nothing kept;
// - on a real server on this machine only when LODESTAR_TEST_PG_URL is set (the db-server CI job, or a
//   local container: docs/database.md). They then run in a throwaway database that is created for the
//   run and dropped after it, also when a test fails. Nothing else on that server is touched.
// One engine serves each run (PGlite takes about 1.5 s to start); `fresh()` empties it between tests.
// The tests that do not use an engine (the CLI, the dependency guard) run once.

const REPO = fileURLToPath(new URL('..', import.meta.url));
const MATRIX = join(REPO, MATRIX_DIR);
const CLI = join(REPO, 'bin', 'lodestar.mjs');
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `lodestar-db-${name}-`));

// ---- Synthetic fixtures: made-up items written by the test, so git's line-end handling cannot touch them.
const base = (id: string, extra = '') =>
  `id: ${id}\ntitle: Synthetic item ${id}\ntype: build\npillar: governance\nstatus: candidate\nsummary: A made-up item for the database tests.\nsource:\n  - test-fixture\nagent_mode: autonomous\n${extra}`;

const EDGE: Record<string, Buffer> = {
  // CRLF line ends throughout.
  'OPP-9001.yaml': Buffer.from(base('OPP-9001').replaceAll('\n', '\r\n')),
  // No newline at the end of the file.
  'OPP-9002.yaml': Buffer.from(base('OPP-9002', 'depends_on:\n  - OPP-9001').replace(/\n$/, '')),
  // Comments, blank lines, odd spacing, quoting styles, a block scalar, an anchor and its alias, trailing spaces.
  'OPP-9003.yaml': Buffer.from(
    `# A comment before anything else\n\nid:   OPP-9003   # trailing comment\ntitle: 'Quoted: with a colon'\ntype: "build"\npillar: governance\n\n\nstatus: scored\nsummary: >-\n  Folded text\n  over two lines.   \nsource: [test-fixture, &again 'another source']\nscores: {value: 3, time_criticality: 2, risk_reduction: 1, feasibility: 9, effort: 13, toil_hours_per_week: 0.5}\nrationale:\n  value: |\n    Kept\n      as written.\ndepends_on: [OPP-9002, OPP-9001]\nagent_mode: agent+review\nacceptance:\n    - *again\n# The end\n`,
  ),
  // Non-ASCII: accents, a combining mark, CJK, an emoji, right-to-left text, and a byte order mark in front.
  'OPP-9004.yaml': Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(
      base('OPP-9004', 'theater: communities\ncategory: caf-9\ndue: 2031-02-28\nowner: ops\nacceptance:\n  - "naïve café, é, 東京, 🚀, שלום"\n').replace(
        'Synthetic item OPP-9004',
        'Ünïcödé — 東京 🚀',
      ),
    ),
  ]),
  // Done, with actuals and every optional field.
  'OPP-9005.yaml': Buffer.from(
    base('OPP-9005', 'milestone: M1\nscores:\n  value: 5\n  time_criticality: 5\n  risk_reduction: 5\n  feasibility: 5\n  effort: 20\nacceptance:\n  - it works\nactuals:\n  effort: 2.5\n  completed_at: "2031-03-01"\n  pr: "#1"\n  notes: synthetic\n').replace(
      'status: candidate',
      'status: done',
    ),
  ),
};

function edgeDir(files: Record<string, Buffer> = EDGE): string {
  const dir = tmp('edge');
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);
  return dir;
}

function assertSameFolder(actualDir: string, expectedDir: string): number {
  const expected = readdirSync(expectedDir).filter((f) => f.endsWith('.yaml')).sort();
  assert.deepEqual(readdirSync(actualDir).sort(), expected, 'the export recreates exactly the file names');
  for (const name of expected) {
    assert.ok(readFileSync(join(actualDir, name)).equals(readFileSync(join(expectedDir, name))), `${name} is byte-identical`);
  }
  return expected.length;
}


/** The engine tests, run once per engine. `open` gives a connection and a function that closes everything it made. */
function engineTests(engine: string, open: () => Promise<{ db: Db; done: () => Promise<void> }>, skip: string | false): void {
  describe(engine, { skip }, () => {
    let db: Db;
    let done: (() => Promise<void>) | undefined;
    before(async () => {
      ({ db, done } = await open());
    });
    after(async () => {
      await done?.();
    });

  async function fresh(migrated = true): Promise<void> {
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    if (migrated) await migrate(db);
  }

  const tables = async () => (await db.query<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => r.t);
  const appliedNames = async () => (await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);

  /** Both tables, every column, as comparable text. */
  async function dump(): Promise<string> {
    const opps = await db.query(`SELECT to_jsonb(o) - 'raw' AS row, encode(o.raw, 'hex') AS raw FROM opportunities o ORDER BY o.id`);
    const deps = await db.query('SELECT to_jsonb(d) AS row FROM opportunity_deps d ORDER BY d.opp_id, d.position');
    return JSON.stringify([opps.rows, deps.rows]);
  }

  // ---- Migrations

  test('db migrate: a fresh apply creates the schema, and applying again is a no-op', async () => {
    await fresh(false);
    const files = readMigrations().map((m) => m.name);
    assert.ok(files.length >= 2);
    assert.deepEqual(await migrate(db), files);
    assert.deepEqual(await appliedNames(), files);
    const expected = ['automations', 'connections', 'opportunities', 'opportunity_deps', 'runs', 'schema_migrations', 'skills', 'sot_docs', 'systems'];
    assert.deepEqual((await tables()).filter((t) => expected.includes(t)), expected);

    const before = JSON.stringify((await db.query('SELECT * FROM schema_migrations ORDER BY name')).rows);
    assert.deepEqual(await migrate(db), [], 'nothing left to apply');
    assert.equal(JSON.stringify((await db.query('SELECT * FROM schema_migrations ORDER BY name')).rows), before);
  });

  test('db migrate: an applied migration that was edited, removed or overtaken is refused', async () => {
    await fresh(false);
    const dir = tmp('mig');
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    await migrate(db, dir);
    const first = readMigrations(dir)[0]!.name;
    const original = readFileSync(join(dir, first));

    writeFileSync(join(dir, first), Buffer.concat([original, Buffer.from('\n-- a harmless looking edit\n')]));
    await assert.rejects(migrate(db, dir), /was edited after it was applied/);

    writeFileSync(join(dir, first), original);
    writeFileSync(join(dir, '0000_too_late.sql'), 'CREATE TABLE too_late (i int);');
    await assert.rejects(migrate(db, dir), /sorts before/);
    rmSync(join(dir, '0000_too_late.sql'));

    rmSync(join(dir, first));
    await assert.rejects(migrate(db, dir), /its file is gone/);
    assert.ok(!(await tables()).includes('too_late'));

    const bad = tmp('mig-name');
    writeFileSync(join(bad, 'add-things.sql'), 'SELECT 1;');
    await assert.rejects(migrate(db, bad), /must look like/);
  });

  test('db migrate: a migration that fails is rolled back whole, and the ones before it stay', async () => {
    await fresh(false);
    const dir = tmp('mig-fail');
    writeFileSync(join(dir, '0001_good.sql'), 'CREATE TABLE good (i int);');
    writeFileSync(join(dir, '0002_half.sql'), 'CREATE TABLE half_done (i int);\nINSERT INTO half_done VALUES (1);\nINSERT INTO no_such_table VALUES (1);\nCREATE TABLE never (i int);');
    await assert.rejects(migrate(db, dir), /0002_half\.sql failed and was rolled back/);
    const t = await tables();
    assert.ok(t.includes('good'));
    assert.ok(!t.includes('half_done') && !t.includes('never'), 'no part of the failed migration is left');
    assert.deepEqual(await appliedNames(), ['0001_good.sql']);

    // Fixing the file (it was never applied, so that is allowed) lets the run continue from there.
    writeFileSync(join(dir, '0002_half.sql'), 'CREATE TABLE half_done (i int);');
    assert.deepEqual(await migrate(db, dir), ['0002_half.sql']);
  });

  test('db schema: the hand-written CHECK lists equal the arrays in src/matrix/schema.ts', async () => {
    await fresh();
    const { rows } = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'opportunities'::regclass AND contype = 'c'`,
    );
    const listOf = (name: string): (string | number)[] => {
      const def = rows.find((r) => r.conname === name)?.def;
      assert.ok(def, `constraint ${name} exists`);
      const list = /ARRAY\[(.*)\]/.exec(def)?.[1];
      assert.ok(list, `${name} is a list: ${def}`);
      return list.split(', ').map((item) => {
        const text = /^'(.*)'::text$/.exec(item);
        return text ? text[1]!.replaceAll("''", "'") : Number(item);
      });
    };
    // If one of these fails, an array in schema.ts changed: add a NEW migration that replaces the
    // constraint (never edit an applied migration), and the lists agree again.
    const hint = 'schema.ts and the database disagree: add a new migration that replaces this CHECK constraint';
    assert.deepEqual(listOf('opportunities_type_check'), [...TYPES], hint);
    assert.deepEqual(listOf('opportunities_pillar_check'), [...PILLARS], hint);
    assert.deepEqual(listOf('opportunities_theater_check'), [...THEATERS], hint);
    assert.deepEqual(listOf('opportunities_status_check'), [...STATUSES], hint);
    assert.deepEqual(listOf('opportunities_agent_mode_check'), [...AGENT_MODES], hint);
    assert.deepEqual(listOf('opportunities_effort_check'), [...EFFORT_POINTS], hint);

    // And the constraints bite.
    const insert = (type: string, effort: number) =>
      db.query(
        `INSERT INTO opportunities (id, file_name, title, type, pillar, status, summary, agent_mode, source, scores, doc, raw, raw_sha256)
         VALUES ('OPP-9100', 'OPP-9100.yaml', 'Synthetic', $1, 'governance', 'candidate', 's', 'autonomous', '{x}', $2, '{}', ''::bytea, repeat('0', 64))`,
        [type, JSON.stringify({ effort })],
      );
    await assert.rejects(insert('not-a-type', 5), /opportunities_type_check/);
    await assert.rejects(insert('build', 4), /opportunities_effort_check/);
  });

  // ---- pgvector

  test('db pgvector: sot_docs returns the right nearest neighbours through the HNSW index', async () => {
    await fresh();
    const DIM = 1536;
    const dims = await db.query<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'sot_docs'::regclass AND attname = 'embedding'`);
    assert.equal(dims.rows[0]!.type, `vector(${DIM})`);

    // Deterministic synthetic vectors: document i points mostly along axis i, with a little noise everywhere.
    let seed = 42;
    const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * 0.02;
    const vec = (axis: number, tilt?: number) => {
      const v = Array.from({ length: DIM }, noise);
      v[axis]! += 1;
      if (tilt !== undefined) v[tilt]! += 0.4;
      return `[${v.join(',')}]`;
    };
    const N = 40;
    for (let i = 0; i < N; i++) {
      await db.query('INSERT INTO sot_docs (path, title, body, embedding) VALUES ($1, $2, $3, $4::vector)', [`docs/synthetic-${i}.md`, `Synthetic ${i}`, `body ${i}`, vec(i)]);
    }
    await db.query(`INSERT INTO sot_docs (path, title, body) VALUES ('docs/no-embedding.md', 'No embedding yet', 'body')`);

    await db.exec('SET enable_seqscan = off');
    try {
      const nearest = 'SELECT path FROM sot_docs ORDER BY embedding <=> $1::vector LIMIT 3';
      const plan = (await db.query<Record<string, string>>(`EXPLAIN ${nearest}`, [vec(7, 21)])).rows.map((r) => Object.values(r)[0]).join('\n');
      assert.match(plan, /Index Scan using sot_docs_embedding_hnsw/, `the query goes through the HNSW index:\n${plan}`);

      // A query along axis 7, tilted towards axis 21: 7 is nearest, 21 second.
      const hits = (await db.query<{ path: string }>(nearest, [vec(7, 21)])).rows.map((r) => r.path);
      assert.deepEqual(hits.slice(0, 2), ['docs/synthetic-7.md', 'docs/synthetic-21.md']);
      for (const axis of [0, 13, N - 1]) {
        const top = (await db.query<{ path: string }>(nearest, [vec(axis)])).rows[0]!.path;
        assert.equal(top, `docs/synthetic-${axis}.md`);
      }
      // The index answer equals the exact answer computed without it.
      await db.exec('SET enable_indexscan = off; SET enable_seqscan = on');
      const exact = (await db.query<{ path: string }>(`${nearest.replace('FROM sot_docs', 'FROM sot_docs WHERE embedding IS NOT NULL')}`, [vec(7, 21)])).rows.map((r) => r.path);
      assert.deepEqual(exact.slice(0, 2), hits.slice(0, 2));
    } finally {
      await db.exec('RESET enable_seqscan; RESET enable_indexscan');
    }
    await assert.rejects(db.query(`INSERT INTO sot_docs (path, title, body, embedding) VALUES ('docs/short.md', 't', 'b', '[1,2,3]')`), /expected 1536 dimensions/);
  });

  // ---- Lossless import and export

  test('db import/export: every file in matrix/opportunities comes back byte-identical under its own name', async () => {
    await fresh();
    const onDisk = readdirSync(MATRIX).filter((f) => f.endsWith('.yaml'));
    const summary = await importMatrix(db, MATRIX);
    assert.equal(summary.files, onDisk.length, 'every file, not a sample');
    assert.equal(summary.added.length, onDisk.length);
    const out = join(tmp('out'), 'nested', 'export');
    assert.equal((await exportMatrix(db, out)).length, onDisk.length);
    assert.equal(assertSameFolder(out, MATRIX), onDisk.length);
    assert.deepEqual(await checkMatrix(db, MATRIX), []);
  });

  test('db import: the stored document and the typed columns both equal what loadMatrix reads', async () => {
    await fresh();
    await importMatrix(db, MATRIX);
    const { opportunities, errors } = loadMatrix(REPO);
    assert.deepEqual(errors, []);
    const rows = await readOpportunities(db);
    assert.equal(rows.length, opportunities.length);
    const sorted = [...opportunities].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(rows.map((r) => Opportunity.parse(r.doc)), sorted, 'doc, parsed by the schema');
    assert.deepEqual(rows.map((r) => r.fromColumns), sorted, 'typed columns, without the schema');
    const deps = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM opportunity_deps');
    assert.equal(deps.rows[0]!.n, opportunities.reduce((n, o) => n + o.depends_on.length, 0));
  });

  test('db import/export: CRLF, no final newline, comments, non-ASCII and a byte order mark survive', async () => {
    await fresh();
    const dir = edgeDir();
    // The fixtures really have the properties they are named for.
    assert.ok(EDGE['OPP-9001.yaml']!.includes('\r\n'));
    assert.notEqual(EDGE['OPP-9002.yaml']!.at(-1), 0x0a);
    assert.ok(EDGE['OPP-9003.yaml']!.includes('# A comment'));
    assert.ok(EDGE['OPP-9004.yaml']!.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
    assert.ok(EDGE['OPP-9004.yaml']!.some((b) => b > 0x7f));

    await importMatrix(db, dir);
    const out = tmp('edge-out');
    await exportMatrix(db, out);
    assert.equal(assertSameFolder(out, dir), Object.keys(EDGE).length);
    assert.deepEqual(await checkMatrix(db, dir), []);

    const rows = await readOpportunities(db);
    const expected = Object.values(EDGE).map((bytes) => Opportunity.parse(YAML.parse(bytes.toString('utf8'))));
    assert.deepEqual(rows.map((r) => r.fromColumns), expected);
    const nine3 = rows.find((r) => r.fromColumns.id === 'OPP-9003')!.fromColumns;
    assert.deepEqual(nine3.depends_on, ['OPP-9002', 'OPP-9001'], 'the written order of depends_on is kept');
    assert.equal((rows.find((r) => r.fromColumns.id === 'OPP-9004')!.fromColumns.acceptance as string[])[0], 'naïve café, é, 東京, 🚀, שלום');
  });

  test('db import: importing twice changes nothing; a changed or removed file is mirrored', async () => {
    await fresh();
    const dir = edgeDir();
    await importMatrix(db, dir);
    const first = await dump();
    const again = await importMatrix(db, dir);
    assert.deepEqual([again.added, again.changed, again.removed], [[], [], []]);
    assert.equal(await dump(), first, 'both tables are identical, timestamps included');

    writeFileSync(join(dir, 'OPP-9005.yaml'), Buffer.concat([EDGE['OPP-9005.yaml']!, Buffer.from('# touched\n')]));
    rmSync(join(dir, 'OPP-9004.yaml'));
    const third = await importMatrix(db, dir);
    assert.deepEqual([third.added, third.changed, third.removed], [[], ['OPP-9005'], ['OPP-9004']]);
    const out = tmp('mirror-out');
    await exportMatrix(db, out);
    assertSameFolder(out, dir);
  });

  test('db import: a rejected import writes nothing, whether a file is invalid or the transaction fails midway', async () => {
    await fresh();
    const good = edgeDir();
    await importMatrix(db, good);
    const before = await dump();

    const cases: Record<string, [string, Buffer, RegExp]> = {
      'not valid YAML': ['OPP-9006.yaml', Buffer.from('id: [unclosed\n'), /invalid YAML/],
      'fails the schema': ['OPP-9006.yaml', Buffer.from(base('OPP-9006').replace('type: build', 'type: wish')), /OPP-9006\.yaml: type/],
      'unknown key': ['OPP-9006.yaml', Buffer.from(base('OPP-9006', 'colour: blue\n')), /OPP-9006\.yaml/],
      'wrong file name': ['OPP-9007.yaml', Buffer.from(base('OPP-9006')), /filename must be OPP-9006\.yaml/],
      'unknown dependency': ['OPP-9006.yaml', Buffer.from(base('OPP-9006', 'depends_on:\n  - OPP-9998\n')), /depends_on unknown OPP-9998/],
    };
    for (const [what, [name, bytes, message]] of Object.entries(cases)) {
      // Each bad folder also changes a good file and drops another, so a partial write would show.
      const dir = edgeDir({ ...EDGE, 'OPP-9001.yaml': Buffer.from(base('OPP-9001', '# changed\n')), [name]: bytes });
      rmSync(join(dir, 'OPP-9005.yaml'));
      await assert.rejects(importMatrix(db, dir), (e) => e instanceof ImportRejected && message.test(e.message), what);
      assert.equal(await dump(), before, `${what}: both tables are unchanged`);
    }

    // Valid for the schema, refused by Postgres (text cannot hold U+0000). It sorts last, so the
    // changed OPP-9001 and the removal of OPP-9005 were already written in the transaction when it failed.
    const dir = edgeDir({ ...EDGE, 'OPP-9001.yaml': Buffer.from(base('OPP-9001', '# changed\n')), 'OPP-9999.yaml': Buffer.from(base('OPP-9999').replace('summary: A made-up', 'summary: "nul \\0 inside" # A made-up')) });
    rmSync(join(dir, 'OPP-9005.yaml'));
    await assert.rejects(importMatrix(db, dir), (e) => !(e instanceof ImportRejected));
    assert.equal(await dump(), before, 'a failure inside the transaction rolls every write back');
    assert.deepEqual(await checkMatrix(db, good), []);
  });

  test('db check: reports a file that differs, is missing or is extra', async () => {
    await fresh();
    const dir = edgeDir();
    await importMatrix(db, dir);
    writeFileSync(join(dir, 'OPP-9001.yaml'), base('OPP-9001'));
    rmSync(join(dir, 'OPP-9004.yaml'));
    writeFileSync(join(dir, 'OPP-9008.yaml'), base('OPP-9008'));
    assert.deepEqual(await checkMatrix(db, dir), [
      'OPP-9001.yaml: the database copy differs from the file',
      'OPP-9004.yaml: in the database but not in the folder',
      'OPP-9008.yaml: in the folder but not in the database',
    ]);
  });

  test('db: a dependency may name an item in another project; the foreign key is gone, the format CHECK and no-self stay (migration 0004)', async () => {
    await fresh();
    const { rows } = await db.query<{ conname: string; contype: string; def: string }>(
      `SELECT conname, contype, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'opportunity_deps'::regclass`,
    );
    const names = rows.map((r) => r.conname).sort();
    assert.ok(names.includes('opportunity_deps_depends_on_check'), 'the format CHECK exists');
    assert.ok(names.includes('opportunity_deps_no_self'), 'no-self is kept');
    assert.ok(!names.includes('opportunity_deps_depends_on_fkey'), 'the foreign key on depends_on is dropped');
    assert.deepEqual(rows.filter((r) => r.contype === 'f').map((r) => r.conname), ['opportunity_deps_opp_id_fkey'], 'opp_id still points at a row');

    // Round trip: both forms survive, in the order written.
    const dir = edgeDir({
      'OPP-9001.yaml': Buffer.from(base('OPP-9001')),
      'OPP-9002.yaml': Buffer.from(base('OPP-9002', 'depends_on:\n  - beta/OPP-0003\n  - OPP-9001\n  - alpha/OPP-9002\n')),
    });
    await importMatrix(db, dir);
    const stored = await readOpportunities(db);
    assert.deepEqual(stored.find((r) => r.fromColumns.id === 'OPP-9002')!.fromColumns.depends_on, ['beta/OPP-0003', 'OPP-9001', 'alpha/OPP-9002']);
    assert.deepEqual(await checkMatrix(db, dir), []);
    const out = tmp('qualified-out');
    await exportMatrix(db, out);
    assert.deepEqual(readFileSync(join(out, 'OPP-9002.yaml')), readFileSync(join(dir, 'OPP-9002.yaml')));

    // Import still refuses an unknown item of this repo, in code, before anything is written.
    const before = await dump();
    const bad = edgeDir({ 'OPP-9001.yaml': Buffer.from(base('OPP-9001')), 'OPP-9002.yaml': Buffer.from(base('OPP-9002', 'depends_on:\n  - beta/OPP-0003\n  - OPP-9998\n')) });
    await assert.rejects(importMatrix(db, bad), (e) => e instanceof ImportRejected && /OPP-9002: depends_on unknown OPP-9998/.test(e.message));
    assert.equal(await dump(), before);

    // The CHECKs bite on a row written past the importer.
    const insert = (dep: string) => db.query('INSERT INTO opportunity_deps (opp_id, depends_on, position) VALUES ($1, $2, 9)', ['OPP-9001', dep]);
    for (const dep of ['Beta/OPP-0003', 'beta/OPP-3', 'a/b/OPP-0003', 'nonsense', 'beta/']) await assert.rejects(insert(dep), /opportunity_deps_depends_on_check/, dep);
    await assert.rejects(insert('OPP-9001'), /opportunity_deps_no_self/);
  });
  });
}

engineTests('embedded engine (PGlite)', async () => {
  const db = await openEmbedded();
  return { db, done: () => db.close() };
}, false);

// Read here, in test/, and nowhere in src/ or bin/: the CLI has no way to reach a server.
const SERVER_URL = process.env.LODESTAR_TEST_PG_URL;
// The db-server CI job sets this, so that a missing URL fails the job instead of skipping.
const SERVER_REQUIRED = process.env.LODESTAR_TEST_PG_REQUIRED === '1';

test('db server suite: the db-server job never skips it', () => {
  if (SERVER_REQUIRED) assert.ok(SERVER_URL, 'LODESTAR_TEST_PG_REQUIRED=1 but LODESTAR_TEST_PG_URL is not set');
});

engineTests(
  'real server',
  async () => {
    const url = SERVER_URL!;
    // A throwaway database with C collation (PGlite sorts that way), made on its own admin connection.
    const name = `lodestar_test_${process.pid}_${randomBytes(6).toString('hex')}`;
    const admin = await openServer(url);
    let db: Db | undefined;
    const done = async () => {
      try {
        await db?.close();
      } finally {
        try {
          await admin.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        } finally {
          await admin.close();
        }
      }
    };
    try {
      await admin.exec(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'`);
      db = await openServer(url, { database: name });
    } catch (e) {
      await done();
      throw e;
    }
    return { db, done };
  },
  SERVER_URL ? false : 'LODESTAR_TEST_PG_URL not set: the real-server db tests run in the db-server CI job (docs/database.md shows how to run them locally)',
);

// ---- The CLI and the boundaries the decision record sets

test('db cli: runs only with --embedded, keeps a local data dir between runs, and round-trips the matrix', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, 'db', ...args], { cwd: REPO, encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'postgres://user:secret@db.example.invalid:5432/prod' } });

  const refused = run('check');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /pass --embedded/, 'a DATABASE_URL in the environment is not a way in');
  assert.equal(run('migrate', '--embedded', '--data-dir', 'postgres://db.example.invalid/prod').status, 1);
  assert.equal(run('export', '--embedded').status, 1, 'export needs --out');
  assert.equal(run('nonsense', '--embedded').status, 1);

  const data = join(tmp('data'), 'pg');
  const imported = run('import', '--embedded', '--data-dir', data);
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, new RegExp(`applied ${readMigrations().length} migration\\(s\\)`));
  const out = tmp('cli-out');
  const exported = run('export', '--embedded', '--data-dir', data, '--out', out);
  assert.equal(exported.status, 0, exported.stderr);
  assert.match(exported.stdout, /migrations: up to date/);
  assertSameFolder(out, MATRIX);
  const checked = run('check', '--embedded', '--data-dir', data);
  assert.equal(checked.status, 0, checked.stderr);
});

test('db: the engines are loaded lazily, pinned exactly, and the only network driver is the test-only server client', () => {
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const name of ['@electric-sql/pglite', '@electric-sql/pglite-pgvector']) assert.match(all[name] ?? '', /^\d+\.\d+\.\d+$/, `${name} is pinned to one exact version`);
  // `postgres` (decision 0027) is allowed only as an exact-pinned devDependency: normal installs never get it.
  assert.equal(pkg.dependencies.postgres, undefined, 'postgres is not a runtime dependency');
  assert.match(pkg.devDependencies.postgres ?? '', /^\d+\.\d+\.\d+$/, 'postgres is a devDependency pinned to one exact version');
  const lock = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string; dev?: boolean; dependencies?: object; integrity?: string }> };
  const entry = lock.packages['node_modules/postgres'];
  assert.equal(entry?.version, pkg.devDependencies.postgres, 'the lockfile holds the pinned version');
  assert.equal(entry?.dev, true, 'the lockfile marks it dev-only');
  assert.equal(entry?.dependencies, undefined, 'it brings no dependencies of its own');
  assert.match(entry?.integrity ?? '', /^sha512-/);
  for (const driver of ['pg', 'pg-promise', '@neondatabase/serverless', '@vercel/postgres']) assert.equal(all[driver], undefined, `${driver} is not a dependency`);

  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : /\.(ts|js|mjs)$/.test(e.name) ? [join(dir, e.name)] : []));
  for (const file of [...sources(join(REPO, 'src')), ...sources(join(REPO, 'bin'))]) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /^\s*import\s[^;]*?from\s+['"]@electric-sql\//m, `${file} must load the engine with a dynamic import()`);
    assert.doesNotMatch(text, /^\s*(?:import|export)\s[^;]*?from\s+['"]postgres['"]|^\s*import\s+['"]postgres['"]|require\(\s*['"]postgres['"]\s*\)/m, `${file} must load the server client with a dynamic import()`);
    assert.doesNotMatch(text, /DATABASE_URL|PGHOST|process\.env\.PG|LODESTAR_TEST_PG_URL/, `${file} must not read a database address from the environment`);
    // `lodestar db` stays on the embedded engine: only engine.ts knows the server driver.
    if (!file.endsWith(join('src', 'db', 'engine.ts'))) assert.doesNotMatch(text, /openServer|import\(\s*['"]postgres['"]\s*\)/, `${file} must not open a server connection`);
  }
});
