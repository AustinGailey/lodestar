import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { openEmbedded, type Db } from '../src/db/engine.ts';
import { MIGRATIONS_DIR, migrate } from '../src/db/migrate.ts';
import { docsCommand } from '../src/docs/cli.ts';
import { DEFAULT_STALE_DAYS, FLAG_KINDS, FLAG_WORDING, computeFlags, declaredFacts, jaccard, refreshFlags, shingles, type FlagDoc } from '../src/docs/flags.ts';
import { EXIT_PARTIAL, docPath, importDocs, isPartial, sha256 } from '../src/docs/import.ts';
import { NOTION_API_ORIGIN, NOTION_API_VERSION, REQUESTS, TOKEN_ENV_REFUSED, assertAllowedRequest, isEnvName, notionPageId, notionRequest, notionSource, TOKEN_NOT_RELEASED } from '../src/docs/notion.ts';
import { VAULT_KEY_REFUSAL } from '../src/vault/credential.ts';
import { DocsSourceError } from '../src/docs/types.ts';

// Everything here runs on invented responses through an injected fetch, and on Postgres inside
// this process. No network, no account, no real token: the global fetch is replaced by one that
// records the call and throws, and the last test fails if it was ever reached.

const REPO = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = join(REPO, 'test', 'fixtures', 'docs-notion');
const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;
const SEARCH = fixture<Record<string, unknown>[]>('search.json');
const PAGES = fixture<Record<string, Record<string, unknown>>>('pages.json');
const MARKDOWN = fixture<Record<string, Record<string, unknown>>>('markdown.json');

/** Stands in for private text. It is in fixture titles, bodies and URLs, and must never be printed. */
const MARKER = 'ZEBRA-MARKER-7731';
/** Not a real token: an invented value that must never be printed either. */
const TOKEN = 'ntn_invented-token-for-tests-0000';
const ENV = { NOTION_TOKEN: TOKEN };
const NOW = new Date('2026-12-15T00:00:00.000Z');
const id = (n: string) => `00000000-0000-4000-8000-0000000000${n}`;
const ROOT = id('01');

interface Call {
  method: string;
  url: string;
  init: RequestInit;
}
type Override = { status?: number; body?: unknown; headers?: Record<string, string>; throws?: Error };

/** A fetch that answers from the fixtures. `overrides` replaces the answer for a path. */
function fake(overrides: Record<string, Override> = {}) {
  const calls: Call[] = [];
  const doFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ method, url, init });
    const path = new URL(url).pathname;
    const o = overrides[path] ?? overrides['*'];
    if (o?.throws) throw o.throws;
    if (o) return new Response(typeof o.body === 'string' ? o.body : JSON.stringify(o.body ?? {}), { status: o.status ?? 200, headers: o.headers });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (method === 'POST' && path === '/v1/search') return json(SEARCH[(JSON.parse(String(init.body)) as { start_cursor?: string }).start_cursor === 'cursor-page-2' ? 1 : 0]);
    const m = /^\/v1\/pages\/([^/]+)(\/markdown)?$/.exec(path);
    if (method === 'GET' && m) return json((m[2] ? MARKDOWN : PAGES)[m[1]!]);
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { fetch: doFetch, calls };
}

let db: Db;
const realFetch = globalThis.fetch;
const globalFetchCalls: string[] = [];
const dirs: string[] = [];
before(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    globalFetchCalls.push(String(input));
    throw new Error('the global fetch was called in a test');
  }) as typeof fetch;
  db = await openEmbedded();
});
after(async () => {
  globalThis.fetch = realFetch;
  await db.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function fresh(): Promise<void> {
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
}
const tmp = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `lodestar-docs-${name}-`));
  dirs.push(d);
  return d;
};
const rowsOf = async () =>
  (await db.query<Record<string, unknown>>(`SELECT id, path, source, source_id, source_url, source_version, source_edited_at, fetched_at, content_sha256, truncated, title, body, updated_at::text AS updated_at FROM sot_docs ORDER BY id`)).rows;

/** Runs the command with output captured, on both the injected writers and the console itself. */
async function run(sub: string, flags: Parameters<typeof docsCommand>[2], f = fake(), env: Record<string, string | undefined> = ENV) {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  console.error = (...a: unknown[]) => void lines.push(a.join(' '));
  let code: number;
  let thrown = '';
  try {
    code = await docsCommand(REPO, sub, { embedded: true, ...flags }, { fetch: f.fetch, env, now: () => NOW, out: (l) => lines.push(l), err: (l) => lines.push(l) });
  } catch (e) {
    code = -1;
    thrown = `${(e as Error).message}\n${(e as Error).stack ?? ''}`;
  } finally {
    console.log = log;
    console.error = error;
  }
  return { code, text: `${lines.join('\n')}\n${thrown}`, calls: f.calls };
}

// ---- Read-only: the request allowlist

test('notion: only the three read requests are allowed; anything else throws before a request is sent', async () => {
  assert.deepEqual(REQUESTS.map((r) => `${r.method} ${r.path.source}`).filter((r) => r.startsWith('POST')), ['POST ^\\/v1\\/search$'], 'POST only for search');
  assert.equal(REQUESTS.length, 3);
  for (const [method, url] of [
    ['POST', `${NOTION_API_ORIGIN}/v1/search`],
    ['GET', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}`],
    ['GET', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}/markdown`],
  ]) assert.doesNotThrow(() => assertAllowedRequest(method!, url!));

  const refused: [string, string][] = [
    // other methods
    ['PATCH', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}`],
    ['DELETE', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}`],
    ['PUT', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}`],
    ['POST', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}`],
    ['POST', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}/markdown`],
    ['GET', `${NOTION_API_ORIGIN}/v1/search`],
    ['get', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}`],
    // other paths
    ['POST', `${NOTION_API_ORIGIN}/v1/pages`],
    ['POST', `${NOTION_API_ORIGIN}/v1/comments`],
    ['GET', `${NOTION_API_ORIGIN}/v1/users`],
    ['GET', `${NOTION_API_ORIGIN}/v1/blocks/${ROOT}/children`],
    ['GET', `${NOTION_API_ORIGIN}/v1/pages/not-a-page-id`],
    ['GET', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}/markdown/extra`],
    ['GET', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}?x=1`],
    ['GET', `${NOTION_API_ORIGIN}/v1/pages/${ROOT}#frag`],
    ['GET', `${NOTION_API_ORIGIN}/v1/pages/../pages/${ROOT}`],
    ['POST', `${NOTION_API_ORIGIN}/v1/search/`],
    ['POST', `${NOTION_API_ORIGIN}/v2/search`],
    // other origins
    ['POST', 'http://api.notion.com/v1/search'],
    ['POST', 'https://api.notion.com.example.com/v1/search'],
    ['POST', 'https://example.com/v1/search'],
    ['POST', 'https://api.notion.com:8443/v1/search'],
    ['POST', 'https://user:pass@api.notion.com/v1/search'],
    ['POST', 'https://api.notion.com@example.com/v1/search'],
    ['POST', '/v1/search'],
  ];
  for (const [method, url] of refused) {
    assert.throws(() => assertAllowedRequest(method, url), DocsSourceError, `${method} ${url}`);
    const f = fake();
    await assert.rejects(notionRequest({ fetch: f.fetch, env: ENV }, method, url, {}), (e: Error) => e instanceof DocsSourceError && /^refused/.test(e.message) && !e.message.includes(url));
    assert.equal(f.calls.length, 0, `nothing was sent for ${method} ${url}`);
  }
});

test('notion: an import sends only allowed requests, to one origin, with the version header and redirects off', async () => {
  await fresh();
  const f = fake();
  await importDocs(db, notionSource({ fetch: f.fetch, env: ENV }), { now: NOW });
  assert.ok(f.calls.length > 0);
  for (const c of f.calls) {
    assert.doesNotThrow(() => assertAllowedRequest(c.method, c.url));
    assert.equal(new URL(c.url).origin, NOTION_API_ORIGIN);
    assert.equal(c.init.redirect, 'manual');
    const h = c.init.headers as Record<string, string>;
    assert.equal(h['Notion-Version'], NOTION_API_VERSION);
    assert.equal(h.Authorization, `Bearer ${TOKEN}`);
    if (c.method === 'POST') assert.equal(new URL(c.url).pathname, '/v1/search');
    else assert.equal(c.init.body, undefined, 'a GET carries no body');
  }
  assert.deepEqual([...new Set(f.calls.map((c) => c.method))].sort(), ['GET', 'POST']);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 2, 'two result pages of search');
});

test('notion: a redirect is refused and not followed, so the token never leaves the origin', async () => {
  for (const status of [301, 302, 307, 308]) {
    const f = fake({ '/v1/search': { status, headers: { Location: 'https://example.com/v1/search' }, body: MARKER } });
    await assert.rejects(notionSource({ fetch: f.fetch, env: ENV }).listDocs(), (e: Error) => e instanceof DocsSourceError && /redirect, which is refused/.test(e.message) && !e.message.includes('example.com') && !e.message.includes(MARKER));
    assert.equal(f.calls.length, 1, 'no second request');
  }
});

test('notion: the token is read from the environment at call time, and a missing or odd one sends nothing', async () => {
  const env: Record<string, string | undefined> = {};
  const f = fake();
  const source = notionSource({ fetch: f.fetch, env, tokenEnv: 'DOCS_TOKEN_FOR_TEST' });
  for (const value of [undefined, '', '   ']) {
    env.DOCS_TOKEN_FOR_TEST = value;
    await assert.rejects(source.listDocs(), (e: Error) => /^the environment variable that holds the token .* is not set/.test(e.message) && !e.message.includes('DOCS_TOKEN_FOR_TEST'));
  }
  env.DOCS_TOKEN_FOR_TEST = 'two words\nand a line';
  await assert.rejects(source.listDocs(), (e: Error) => /does not look like a Notion integration token/.test(e.message) && !e.message.includes('two words') && !e.message.includes('DOCS_TOKEN_FOR_TEST'));
  await assert.rejects(notionSource({ fetch: f.fetch, env: ENV, tokenEnv: TOKEN }).listDocs(), (e: Error) => e.message === TOKEN_ENV_REFUSED && !e.message.includes(TOKEN));
  assert.equal(f.calls.length, 0);
  // Set after the source was made: read when the request is sent, not kept from before.
  env.DOCS_TOKEN_FOR_TEST = TOKEN;
  assert.equal((await source.listDocs()).docs.length, 4);
  assert.equal((f.calls[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
});

test('notion: every failure is worded here, without the token, the response body or the fetch error text', async () => {
  const body = { object: 'error', status: 401, code: 'unauthorized', message: `API token is invalid. ${MARKER} ${TOKEN}` };
  const message = async (o: Override) => {
    const f = fake({ '*': o });
    try {
      await notionSource({ fetch: f.fetch, env: ENV }).getDoc(ROOT);
    } catch (e) {
      assert.ok(e instanceof DocsSourceError);
      assert.ok(!e.message.includes(TOKEN) && !e.message.includes(MARKER) && !e.message.includes('unauthorized') && !e.message.includes(ROOT));
      return e.message;
    }
    return assert.fail('expected a failure');
  };
  assert.match(await message({ status: 401, body }), /refused the token \(HTTP 401\)/);
  assert.match(await message({ status: 403, body }), /read content/);
  assert.match(await message({ status: 404, body }), /not shared with the integration/);
  assert.match(await message({ status: 429, body }), /rate limit.*later/);
  assert.equal(await message({ status: 500, body }), 'Notion read failed: HTTP 500');
  assert.equal(await message({ body: `<html>${MARKER}</html>` }), 'Notion read failed: unexpected response');
  assert.equal(await message({ body: { object: 'page', id: ROOT, properties: {} , markdown: 7 } }), 'Notion read failed: unexpected response');
  assert.equal(await message({ throws: new TypeError(`fetch failed for Bearer ${TOKEN}`) }), 'Notion read failed: network error');
  assert.equal(await message({ throws: Object.assign(new Error('aborted'), { name: 'TimeoutError' }) }), 'Notion read failed: no answer in 20s');
});

test('notion: page ids have one spelling, and anything else is not an id', () => {
  assert.equal(notionPageId('00000000000040008000000000000ABC'), '00000000-0000-4000-8000-000000000abc');
  assert.equal(notionPageId(id('0a')), id('0a'));
  for (const bad of ['', 'x', `${id('0a')}/markdown`, '../search', 7, null, undefined]) assert.equal(notionPageId(bad), null);
});

// ---- Acceptance 1: imports a space with provenance links

test('import: a space comes in with provenance on every row, and a second import changes nothing', async () => {
  await fresh();
  const source = notionSource({ fetch: fake().fetch, env: ENV });
  const first = await importDocs(db, source, { now: NOW });
  assert.deepEqual(first, { listed: 7, skippedTrashed: 1, outsideRoot: 0, added: [1, 2, 3, 4, 5, 6], changed: [], unchanged: [], truncated: [5], keptPartial: [], unreadable: 0 });

  const rows = await rowsOf();
  assert.equal(rows.length, 6);
  for (const r of rows) {
    const sid = r.source_id as string;
    assert.equal(r.source, 'notion');
    assert.equal(r.path, `notion/${sid}`, 'the path comes from the source and its id, never the title');
    assert.equal(r.path, docPath('notion', sid));
    assert.equal(r.source_url, PAGES[sid]!.url, 'a link back to the original');
    assert.equal(r.source_version, PAGES[sid]!.last_edited_time);
    assert.equal((r.source_edited_at as Date).toISOString(), PAGES[sid]!.last_edited_time);
    assert.equal((r.fetched_at as Date).toISOString(), NOW.toISOString());
    assert.equal(r.body, MARKDOWN[sid]!.markdown);
    assert.equal(r.content_sha256, sha256(MARKDOWN[sid]!.markdown as string));
    assert.equal(r.truncated, MARKDOWN[sid]!.truncated, 'a page returned in part is marked, never passed off as whole');
  }
  assert.ok(!rows.some((r) => r.source_id === id('0e')), 'the trashed page is not imported');
  assert.equal(rows.filter((r) => r.truncated).length, 1);

  const before = JSON.stringify(rows);
  const second = await importDocs(db, source, { now: new Date('2027-01-01T00:00:00.000Z') });
  assert.deepEqual(second, { listed: 7, skippedTrashed: 1, outsideRoot: 0, added: [], changed: [], unchanged: [1, 2, 3, 4, 6], truncated: [], keptPartial: [5], unreadable: 0 });
  assert.equal(JSON.stringify(await rowsOf()), before, 'no row was touched');
});

test('import: a changed page updates its own row and drops the embedding of the old text; a failed read writes nothing', async () => {
  await fresh();
  await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW });
  await db.query(`UPDATE sot_docs SET embedding = array_fill(0.5, ARRAY[1536])::vector`);
  const later = new Date('2026-12-20T00:00:00.000Z');
  const edited = fake({
    [`/v1/pages/${id('0a')}`]: { body: { ...PAGES[id('0a')], last_edited_time: '2026-12-19T08:00:00.000Z' } },
    [`/v1/pages/${id('0a')}/markdown`]: { body: { ...MARKDOWN[id('0a')], markdown: 'Release day: Wednesday\n' } },
  });
  const s = await importDocs(db, notionSource({ fetch: edited.fetch, env: ENV }), { now: later });
  assert.deepEqual([s.added, s.changed, s.unchanged], [[], [2], [1, 3, 4, 6]]);
  const rows = await db.query<{ id: number; embedded: boolean; body: string; fetched_at: Date }>('SELECT id, embedding IS NOT NULL AS embedded, body, fetched_at FROM sot_docs ORDER BY id');
  assert.deepEqual(rows.rows.map((r) => r.embedded), [true, false, true, true, true, true]);
  assert.equal(rows.rows[1]!.body, 'Release day: Wednesday\n');
  assert.equal(rows.rows[1]!.fetched_at.toISOString(), later.toISOString());

  const before = JSON.stringify(await rowsOf());
  const broken = fake({ [`/v1/pages/${id('0d')}/markdown`]: { status: 500 }, [`/v1/pages/${id('0a')}/markdown`]: { body: { ...MARKDOWN[id('0a')], markdown: 'changed again\n' } } });
  await assert.rejects(importDocs(db, notionSource({ fetch: broken.fetch, env: ENV }), { now: later }), { message: 'Notion read failed: HTTP 500' });
  assert.equal(JSON.stringify(await rowsOf()), before);
});

test('import: --root keeps one page and what sits under it', async () => {
  await fresh();
  const s = await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW, root: ROOT });
  assert.deepEqual(s, { listed: 7, skippedTrashed: 1, outsideRoot: 1, added: [1, 2, 3, 4, 5], changed: [], unchanged: [], truncated: [5], keptPartial: [], unreadable: 0 });
  const stored = (await rowsOf()).map((r) => r.source_id);
  assert.deepEqual(stored, [id('01'), id('0a'), id('0b'), id('0c'), id('0d')], 'the nested page is in, the unrelated one is out');
});

test('migration: rows that existed before it survive, and the new columns hold the documented rules', async () => {
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const dir = tmp('mig');
  const all = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const mine = all.find((f) => f.endsWith('_sot_docs_provenance.sql'))!;
  for (const f of all.filter((f) => f < mine)) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
  await migrate(db, dir);
  await db.query(`INSERT INTO sot_docs (path, title, body) VALUES ('docs/old-a.md', 'Old A', 'kept'), ('docs/old-b.md', 'Old B', 'kept too')`);
  for (const f of all.filter((f) => f >= mine)) cpSync(join(MIGRATIONS_DIR, f), join(dir, f));
  assert.ok((await migrate(db, dir)).includes(mine));
  const old = await db.query('SELECT path, title, body, source, source_id, source_url, fetched_at, content_sha256, truncated FROM sot_docs ORDER BY path');
  assert.deepEqual(old.rows, [
    { path: 'docs/old-a.md', title: 'Old A', body: 'kept', source: null, source_id: null, source_url: null, fetched_at: null, content_sha256: null, truncated: false },
    { path: 'docs/old-b.md', title: 'Old B', body: 'kept too', source: null, source_id: null, source_url: null, fetched_at: null, content_sha256: null, truncated: false },
  ]);
  // Imported rows live beside them.
  await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW });
  assert.equal((await db.query('SELECT 1 FROM sot_docs')).rows.length, 8);
  await assert.rejects(db.query(`INSERT INTO sot_docs (path, title, body, source, source_id) VALUES ('x', 't', 'b', 'notion', $1)`, [id('0a')]), /sot_docs_source_key/);
  await assert.rejects(db.query(`INSERT INTO sot_docs (path, title, body, source) VALUES ('y', 't', 'b', 'notion')`), /sot_docs_source_pair/);
  await assert.rejects(db.query(`INSERT INTO doc_flags (doc_id, kind, rule) VALUES (1, 'contradiction', 'x')`), /doc_flags_kind_check/);
  assert.match(readFileSync(join(MIGRATIONS_DIR, mine), 'utf8'), /never derived from the title/);
});

// ---- Acceptance 2: flags stale or contradictory docs

const doc = (n: number, over: Partial<FlagDoc> = {}): FlagDoc => ({ id: n, title: `Doc ${n}`, body: `body ${n}`, contentSha256: `h${n}`, truncated: false, ...over });

test('flags: stale is exact on both sides of the threshold, with the time passed in', () => {
  const day = 86_400_000;
  const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
  const docs = [doc(1, { editedAt: at(DEFAULT_STALE_DAYS * day) }), doc(2, { editedAt: at(DEFAULT_STALE_DAYS * day + 1) }), doc(3, { editedAt: at(0) }), doc(4), doc(5, { editedAt: at(400 * day), truncated: true })];
  const r = computeFlags(docs, { now: NOW });
  assert.deepEqual(r.flags.map((f) => [f.kind, f.docId, f.partial]), [['stale', 2, false], ['stale', 5, true]]);
  assert.deepEqual(computeFlags(docs, { now: NOW, staleDays: 399 }).flags.map((f) => f.docId), [5]);
  assert.deepEqual(computeFlags(docs, { now: NOW, staleDays: 400 }).flags, []);
});

test('flags: a possible conflict needs the same declared key with different values; agreeing documents are not flagged', () => {
  const r = computeFlags(
    [
      doc(1, { title: 'Deploy checklist', body: 'Release day: Tuesday\nFreeze: none' }),
      doc(2, { title: 'deploy  CHECKLIST', body: '- **Release day**: Thursday.\nFreeze: None' }),
      doc(3, { title: 'Hours', body: 'Support hours: 9 to 5' }),
      doc(4, { title: 'Hours, again', body: 'Support hours:   9 TO 5.', truncated: true }),
      doc(5, { title: 'Hours elsewhere', body: 'Support hours: 8 to 4', truncated: true }),
    ],
    { now: NOW },
  );
  // Documents 3 and 4 say the same thing in the same words: no conflict (they are a possible duplicate instead).
  assert.deepEqual(
    r.flags.filter((f) => f.kind === 'possible-conflict').map((f) => [f.kind, f.docId, f.otherDocId, f.rule, f.partial]),
    [
      ['possible-conflict', 1, 2, 'same-title-different-value', false],
      ['possible-conflict', 3, 5, 'same-key-different-value', true],
      ['possible-conflict', 4, 5, 'same-key-different-value', true],
    ],
  );
  assert.deepEqual(r.flags[0]!.detail, { keys: ['release day'] });

  // A key that many documents declare is a per-document field, not a shared fact, unless the titles match.
  const owners = Array.from({ length: 6 }, (_, i) => doc(i + 1, { body: `Owner: person ${i}` }));
  assert.deepEqual(computeFlags(owners, { now: NOW }).flags, []);
  owners[5] = doc(6, { title: 'Doc 1', body: 'Owner: someone else' });
  assert.deepEqual(computeFlags(owners, { now: NOW }).flags.map((f) => [f.docId, f.otherDocId, f.rule]), [[1, 6, 'same-title-different-value']]);

  assert.deepEqual([...declaredFacts('See https://example.com/x\n```\nKey: in code\n```\n1. Port: 8080\nPort: 9090\nnot a fact\n: no key').entries()].map(([k, v]) => [k, [...v]]), [['port', ['8080', '9090']]]);
});

test('flags: a near copy is a possible duplicate, a candidate only; identical or unrelated text is not', () => {
  const text = 'the quick brown fox jumps over the lazy dog and then walks home along the river before it gets dark in the evening';
  const r = computeFlags([doc(1, { body: text }), doc(2, { body: `${text} again`, truncated: true }), doc(3, { body: 'something else entirely about lunch on friday' }), doc(4, { body: text, contentSha256: 'h1' })], { now: NOW });
  assert.deepEqual(r.flags.map((f) => [f.kind, f.docId, f.otherDocId, f.rule, f.partial]), [
    ['possible-duplicate', 1, 2, 'word-overlap', true],
    ['possible-duplicate', 2, 4, 'word-overlap', true],
  ]);
  assert.equal(jaccard(shingles('a b c d'), shingles('a b c d')), 1);
  assert.equal(jaccard(shingles('a b'), shingles('a b')), 0, 'too short to compare');
  assert.deepEqual(computeFlags([doc(1, { body: text }), doc(2, { body: `${text} again` })], { now: NOW, overlap: 1 }).flags, []);
});

test('flags: the same input gives the same flags in the same order, and pairs beyond the limit are counted', () => {
  const docs = [doc(3, { body: 'Port: 1' }), doc(1, { body: 'Port: 2' }), doc(2, { body: 'Port: 3', editedAt: '2020-01-01T00:00:00.000Z' })];
  const a = computeFlags(docs, { now: NOW });
  const b = computeFlags([...docs].reverse(), { now: NOW });
  assert.deepEqual(a, b);
  assert.deepEqual(a.flags.map((f) => [f.kind, f.docId, f.otherDocId]), [['stale', 2, undefined], ['possible-conflict', 1, 2], ['possible-conflict', 1, 3], ['possible-conflict', 2, 3]]);
  const capped = computeFlags(docs, { now: NOW, maxPairDocs: 2 });
  assert.deepEqual(capped.flags.map((f) => [f.kind, f.docId, f.otherDocId]), [['stale', 2, undefined], ['possible-conflict', 1, 2]]);
  assert.equal(capped.skippedPairs, 2);
  for (const kind of FLAG_KINDS) assert.match(FLAG_WORDING[kind], /^possibl/, 'worded as a candidate');
});

test('flags: on the imported space, one stale page, one conflicting pair and one near copy, stored locally', async () => {
  await fresh();
  await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW });
  const r = await refreshFlags(db, { now: NOW });
  assert.equal(r.docs, 6);
  assert.deepEqual(r.flags.map((f) => [f.kind, f.docId, f.otherDocId, f.partial]), [
    ['stale', 3, undefined, false],
    ['possible-conflict', 2, 3, false],
    ['possible-duplicate', 4, 5, true],
  ]);
  const stored = async () => (await db.query('SELECT doc_id, kind, other_doc_id, rule, partial, detail FROM doc_flags ORDER BY id')).rows;
  const first = await stored();
  assert.equal(first.length, 3);
  assert.deepEqual((first[1] as { detail: unknown }).detail, { keys: ['release day'] });
  await refreshFlags(db, { now: NOW });
  assert.deepEqual(await stored(), first, 'a second run replaces the flags with the same ones');
});

// ---- Privacy: the command prints counts and local ids only

test('cli: import and flags print counts and local ids only, never the marker, a title, a link, a source id or the token', async () => {
  const dataDir = join(tmp('cli'), 'db');
  const imp = await run('import', { 'data-dir': dataDir });
  assert.equal(imp.code, EXIT_PARTIAL, imp.text);
  assert.match(imp.text, /^docs import \(notion\): 7 listed, 6 added, 0 changed, 0 unchanged, 1 in trash skipped$/m);
  assert.match(imp.text, /added \(local ids\): 1, 2, 3, 4, 5, 6$/m);
  assert.match(imp.text, /marked truncated \(local ids\): 5$/m);
  const again = await run('import', { 'data-dir': dataDir, root: ROOT });
  assert.match(again.text, /7 listed, 0 added, 0 changed, 4 unchanged, 1 in trash skipped, 1 outside the root$/m);
  assert.match(again.text, /kept as stored, the new read was partial \(local ids\): 5$/m);

  const flags = await run('flags', { 'data-dir': dataDir });
  assert.equal(flags.code, 0, flags.text);
  assert.match(flags.text, /candidates for a human to look at, not findings/);
  assert.match(flags.text, /^  possibly stale: 1 document\(s\), last edited more than 180 days ago: 3$/m);
  assert.match(flags.text, /^  possible conflict: 1 pair\(s\): 2~3$/m);
  assert.match(flags.text, /^  possible duplicate: 1 pair\(s\): 4~5 \(partial\)$/m);
  const json = await run('flags', { 'data-dir': dataDir, json: true, 'stale-days': '10000' });
  assert.deepEqual(JSON.parse(json.text.trim()), {
    docs: 6,
    stale_days: 10000,
    overlap: 0.8,
    skipped_pairs: 0,
    flags: [
      { kind: 'possible-conflict', doc: 2, other: 3, rule: 'same-title-different-value', partial: false },
      { kind: 'possible-duplicate', doc: 4, other: 5, rule: 'word-overlap', partial: true },
    ],
  });

  const private_ = [MARKER, TOKEN, 'notion.so', 'Deploy', 'Onboarding', 'handbook', 'Release day', 'release day', 'Tuesday', ...Object.keys(PAGES), ...Object.keys(PAGES).map((k) => k.replaceAll('-', ''))];
  for (const r of [imp, again, flags, json]) {
    for (const s of private_) assert.ok(!r.text.includes(s), `output holds none of the imported text or ids`);
    assert.doesNotMatch(r.text, /contradict/i);
  }
  assert.deepEqual(globalFetchCalls, []);
});

test('cli: a refused token (401) and other failures print neither the token nor the response body, and write nothing', async () => {
  const dataDir = join(tmp('cli-fail'), 'db');
  const body = { object: 'error', status: 401, code: 'unauthorized', message: `API token is invalid: ${TOKEN} ${MARKER}` };
  const cases: Record<string, Override>[] = [
    { '*': { status: 401, body } },
    { [`/v1/pages/${id('0c')}/markdown`]: { status: 429, body } },
    { [`/v1/pages/${id('0c')}`]: { throws: new TypeError(`fetch failed ${TOKEN} ${MARKER}`) } },
    { '/v1/search': { body: `<html>${MARKER}</html>` } },
    { '/v1/search': { status: 302, headers: { Location: `https://example.com/${MARKER}` } } },
  ];
  for (const overrides of cases) {
    const r = await run('import', { 'data-dir': dataDir }, fake(overrides));
    assert.equal(r.code, 1);
    assert.match(r.text, /^error: Notion /m);
    for (const s of [TOKEN, MARKER, 'unauthorized', 'API token is invalid', 'example.com', id('0c')]) assert.ok(!r.text.includes(s), 'the error holds nothing private');
  }
  assert.match((await run('import', { 'data-dir': dataDir }, fake({ '*': { status: 401, body } }))).text, /refused the token \(HTTP 401\)/);
  const none = await run('import', { 'data-dir': dataDir }, fake(), {});
  assert.match(none.text, /NOTION_TOKEN, or the one named by --token-env\) is not set/);
  assert.equal(none.calls.length, 0);
  const flags = await run('flags', { 'data-dir': dataDir, json: true });
  assert.equal((JSON.parse(flags.text.trim()) as { docs: number }).docs, 0, 'nothing was written by a failed import');
});

test('cli: bad arguments are refused without echoing them, and a data folder git would track is refused', async () => {
  const dataDir = join(tmp('cli-args'), 'db');
  const secret = 'pasted-secret-value';
  const cases: [string, Parameters<typeof docsCommand>[2], RegExp][] = [
    ['import', { 'data-dir': dataDir, root: secret }, /--root takes a Notion page id/],
    ['import', { 'data-dir': dataDir, source: secret }, /--source takes notion or confluence/],
    ['import', { 'data-dir': dataDir, 'token-env': `${secret} x` }, /NAME of an environment variable/],
    ['import', { 'data-dir': dataDir, 'token-env': 'pasted_secret_value' }, /NAME of an environment variable/],
    ['import', { 'data-dir': dataDir, 'token-env': '' }, /NAME of an environment variable/],
    ['flags', { 'data-dir': dataDir, 'stale-days': secret }, /--stale-days/],
    ['flags', { 'data-dir': dataDir, overlap: '2' }, /--overlap/],
    ['import', {}, /--embedded --data-dir/],
    ['import', { 'data-dir': dataDir, embedded: false }, /--embedded --data-dir/],
    [secret, { 'data-dir': dataDir }, /usage: lodestar docs import\|flags/],
    ['import', { 'data-dir': join(REPO, 'docs', 'imported-db') }, /inside this repo and not ignored by git/],
    ['import', { 'data-dir': REPO }, /inside this repo and not ignored by git/],
  ];
  for (const [sub, flags, expected] of cases) {
    const r = await run(sub, flags);
    assert.equal(r.code, 1);
    assert.match(r.text, expected);
    assert.ok(!r.text.includes(secret) && !r.text.includes('pasted_secret_value'));
    assert.equal(r.calls.length, 0);
  }
  // A data folder that cannot be opened: the engine's message would quote the path that was typed.
  const file = join(tmp('cli-args-file'), secret);
  writeFileSync(file, 'not a folder');
  const unopened = await run('import', { 'data-dir': file });
  assert.equal(unopened.code, 1);
  assert.match(unopened.text, /^error: the local database folder given with --data-dir could not be opened$/m);
  assert.ok(!unopened.text.includes(secret));
  assert.equal(unopened.calls.length, 0);
  // The folder the guide suggests is ignored by git, so what is imported cannot be committed by accident.
  assert.equal(spawnSync('git', ['-C', REPO, 'check-ignore', '-q', '.lodestar/docs-db'], { stdio: 'ignore' }).status, 0);
});

test('token: the vault key is never the docs token, from the flag or from code, and nothing is sent', async () => {
  // A stand-in drawn nowhere else: letters and digits shaped like a key, not one.
  const standIn = 'FAKE-VAULT-KEY-not-real-0000';
  const env = { ...ENV, LODESTAR_VAULT_KEY: standIn };
  const f = fake();
  await assert.rejects(notionSource({ fetch: f.fetch, env, tokenEnv: 'LODESTAR_VAULT_KEY' }).listDocs(), (e: Error) => e instanceof DocsSourceError && e.message === VAULT_KEY_REFUSAL);
  const r = await run('import', { 'data-dir': join(tmp('vault-key-name'), 'db'), 'token-env': 'LODESTAR_VAULT_KEY' }, f, env);
  assert.equal(r.code, 1);
  assert.equal(r.text.trim(), `error: ${VAULT_KEY_REFUSAL}`);
  assert.ok(!r.text.includes(standIn));
  // Other letter cases are not names this connector takes at all.
  for (const name of ['lodestar_vault_key', 'Lodestar_Vault_Key', ' LODESTAR_VAULT_KEY']) {
    await assert.rejects(notionSource({ fetch: f.fetch, env: { ...env, [name]: standIn }, tokenEnv: name }).listDocs(), (e: Error) => e instanceof DocsSourceError && !e.message.includes(standIn));
  }
  assert.equal(f.calls.length, 0);
});

test('docs import with LODESTAR_VAULT_DIR set takes the audited path: no grant, no token, nothing sent, and no fallback to the environment', async () => {
  const key = randomBytes(32).toString('base64'); // drawn at run time, exists only in this process
  const vaultDir = join(tmp('vault'), 'db');
  const lines: string[] = [];
  const go = (f: ReturnType<typeof fake>, dataDir: string, env: Record<string, string | undefined>, agentId?: () => string) =>
    docsCommand(REPO, 'import', { embedded: true, 'data-dir': dataDir }, { fetch: f.fetch, env, agentId, now: () => NOW, out: (l) => lines.push(l), err: (l) => lines.push(l) });
  const f = fake();

  // The agent has no grant for notion:read: the token in the environment is not used.
  assert.equal(await go(f, join(tmp('vault-docs'), 'db'), { ...ENV, LODESTAR_VAULT_DIR: vaultDir, LODESTAR_VAULT_KEY: key }, () => 'builder-test'), 1);
  assert.equal(lines.at(-1), `error: ${TOKEN_NOT_RELEASED}`);
  // No key: the vault stays closed and the import stops.
  assert.equal(await go(f, join(tmp('vault-docs'), 'db'), { ...ENV, LODESTAR_VAULT_DIR: vaultDir }, () => 'builder-test'), 1);
  assert.match(lines.at(-1)!, /could not be opened .* does not fall back to the environment/);
  // No agent id, or one folder for both: refused before anything is opened.
  assert.equal(await go(f, join(tmp('vault-docs'), 'db'), { ...ENV, LODESTAR_VAULT_DIR: vaultDir, LODESTAR_VAULT_KEY: key }), 1);
  assert.match(lines.at(-1)!, /recorded under an agent id/);
  assert.equal(await go(f, vaultDir, { ...ENV, LODESTAR_VAULT_DIR: vaultDir, LODESTAR_VAULT_KEY: key }, () => 'builder-test'), 1);
  assert.match(lines.at(-1)!, /name the same folder/);
  assert.equal(f.calls.length, 0, 'nothing was sent');
  for (const line of lines) assert.ok(!line.includes(key) && !line.includes(TOKEN));

  // The denied use is on record with the agent id and scope.
  const vdb = await openEmbedded(vaultDir);
  try {
    const rows = (await vdb.query<{ agent_id: string; connector: string; scope: string; status: string }>('SELECT agent_id, connector, scope, status FROM audit_log ORDER BY seq')).rows;
    assert.deepEqual(rows.at(-1), { agent_id: 'builder-test', connector: 'notion', scope: 'read', status: 'denied' });
  } finally {
    await vdb.close();
  }
});

// ---- Review round 2: nothing the caller passed is printed, and an incomplete read never replaces stored text

test('token: a token pasted where the variable NAME belongs is refused with a fixed line and never printed', async () => {
  // Invented values shaped like tokens: letters, digits and underscores only, so they look like identifiers.
  const pasted = ['ntn_52764INVENTEDtokenAbCdEf', 'secret_InventedValue0000AbCd', 'ntn_alllowercase000', 'NtN_MIXEDcase'];
  for (const value of pasted) {
    assert.equal(isEnvName(value), false);
    const f = fake();
    await assert.rejects(notionSource({ fetch: f.fetch, env: { ...ENV, [value]: TOKEN }, tokenEnv: value }).listDocs(), (e: Error) => e instanceof DocsSourceError && e.message === TOKEN_ENV_REFUSED);
    const r = await run('import', { 'data-dir': join(tmp('token-name'), 'db'), 'token-env': value }, f, { ...ENV, [value]: TOKEN });
    assert.equal(r.code, 1);
    assert.equal(r.text.trim(), `error: ${TOKEN_ENV_REFUSED}`);
    assert.ok(!r.text.includes(value) && !r.text.toLowerCase().includes(value.toLowerCase().slice(0, 8)));
    assert.equal(f.calls.length, 0, 'nothing was sent');
  }
  for (const bad of ['', ' ', '9LIVES', 'A-B', 'A B', 'a', 'A'.repeat(129), 7, null, undefined]) assert.equal(isEnvName(bad), false);
  for (const good of ['NOTION_TOKEN', '_X', 'DOCS_TOKEN_2']) assert.equal(isEnvName(good), true);

  // An upper-case value passes the shape check, so no message may repeat the name either: unset, odd, refused.
  const upper = 'NTN_52764INVENTEDUPPERCASE';
  const dataDir = join(tmp('token-upper'), 'db');
  const body = { object: 'error', status: 401, message: 'no' };
  const runs = [
    await run('import', { 'data-dir': dataDir, 'token-env': upper }, fake(), {}),
    await run('import', { 'data-dir': dataDir, 'token-env': upper }, fake(), { [upper]: 'two words' }),
    await run('import', { 'data-dir': dataDir, 'token-env': upper }, fake({ '*': { status: 401, body } }), { [upper]: TOKEN }),
    await run('import', { 'data-dir': dataDir, 'token-env': upper }, fake({ '*': { status: 403, body } }), { [upper]: TOKEN }),
  ];
  for (const r of runs) {
    assert.equal(r.code, 1);
    assert.match(r.text, /^error: /m);
    assert.ok(!r.text.includes(upper) && !r.text.includes(TOKEN) && !r.text.includes('two words'));
  }
  const src = readFileSync(join(REPO, 'src', 'docs', 'notion.ts'), 'utf8');
  assert.doesNotMatch(src, /\$\{name\}/, 'no message is built from the variable name');
});

const fullRows = async () =>
  JSON.stringify((await db.query(`SELECT id, path, source, source_id, source_url, source_version, source_edited_at, fetched_at, content_sha256, truncated, title, body, embedding::text AS embedding, updated_at::text AS updated_at FROM sot_docs ORDER BY id`)).rows);

test('import: a later partial read never replaces a document that was imported whole (the reviewer\'s scenario)', async () => {
  await fresh();
  await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW });
  await db.query(`UPDATE sot_docs SET embedding = array_fill(0.5, ARRAY[1536])::vector`);
  const before = await fullRows();
  const wholeBody = MARKDOWN[id('0a')]!.markdown as string;
  assert.ok(wholeBody.length > 50);
  const later = new Date('2026-12-20T00:00:00.000Z');
  const md = `/v1/pages/${id('0a')}/markdown`;
  const partialAnswers: Record<string, unknown>[] = [
    { markdown: '', truncated: true, unknown_block_ids: [] }, // the reviewer's exact answer
    { markdown: '', truncated: true },
    { markdown: wholeBody.slice(0, 10), truncated: true, unknown_block_ids: [] }, // shorter partial text
    { markdown: `${wholeBody} and more`, truncated: true, unknown_block_ids: [] }, // longer, still partial
    { markdown: '', truncated: false, unknown_block_ids: ['00000000-0000-4000-8000-0000000000ff'] }, // a block that was not rendered
    { markdown: '' }, // does not say whether it is whole
    { markdown: '', truncated: 'false', unknown_block_ids: [] }, // wrong type
    { markdown: '', truncated: false }, // unknown blocks not stated
    { markdown: '', truncated: false, unknown_block_ids: null },
  ];
  for (const body of partialAnswers) {
    // The page object changed too: none of it may reach the row while the text is partial.
    const f = fake({ [md]: { body }, [`/v1/pages/${id('0a')}`]: { body: { ...PAGES[id('0a')], last_edited_time: '2026-12-19T08:00:00.000Z', url: 'https://example.com/moved' } } });
    const s = await importDocs(db, notionSource({ fetch: f.fetch, env: ENV }), { now: later });
    assert.deepEqual([s.added, s.changed, s.unchanged, s.keptPartial, s.truncated, s.unreadable], [[], [], [1, 3, 4, 6], [2, 5], [], 0], JSON.stringify(body));
    assert.equal(isPartial(s), true);
    assert.equal(await fullRows(), before, 'text, hash, embedding, link, version and times are all as stored');
  }
  const row = (await db.query<{ body: string; truncated: boolean }>(`SELECT body, truncated FROM sot_docs WHERE id = 2`)).rows[0]!;
  assert.equal(row.body, wholeBody);
  assert.equal(row.truncated, false);

  // Through the command: a distinct exit code, the row named as kept, nothing private printed.
  const dataDir = join(tmp('partial'), 'db');
  assert.equal((await run('import', { 'data-dir': dataDir, root: id('0a') })).code, 0, 'one whole page: a clean run');
  const r = await run('import', { 'data-dir': dataDir, root: id('0a') }, fake({ [md]: { body: { markdown: '', truncated: true } } }));
  assert.equal(r.code, EXIT_PARTIAL);
  assert.equal(EXIT_PARTIAL, 3);
  assert.match(r.text, /0 added, 0 changed, 0 unchanged/);
  assert.match(r.text, /PARTIAL RUN \(exit 3\): 1 document\(s\) could not be read whole/);
  assert.match(r.text, /kept as stored, the new read was partial \(local ids\): 1$/m);
  for (const s of [MARKER, TOKEN, id('0a'), 'Deploy']) assert.ok(!r.text.includes(s));
  const same = await run('import', { 'data-dir': dataDir, root: id('0a') });
  assert.equal(same.code, 0);
  assert.match(same.text, /0 added, 0 changed, 1 unchanged/, 'the stored text is still the whole text');
});

test('import: a document stored in part is replaced by a complete read, and by nothing less', async () => {
  await fresh();
  await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW });
  const partialRow = async () => (await db.query<{ body: string; truncated: boolean }>(`SELECT body, truncated FROM sot_docs WHERE id = 5`)).rows[0]!;
  const stored = await partialRow();
  assert.equal(stored.truncated, true);
  const md = `/v1/pages/${id('0d')}/markdown`;
  const other = fake({ [md]: { body: { markdown: 'another part\n', truncated: true, unknown_block_ids: [] } } });
  const kept = await importDocs(db, notionSource({ fetch: other.fetch, env: ENV }), { now: NOW });
  assert.deepEqual(kept.keptPartial, [5]);
  assert.deepEqual(await partialRow(), stored, 'one part does not replace another');
  const whole = fake({ [md]: { body: { markdown: 'the whole text at last\n', truncated: false, unknown_block_ids: [] } } });
  const s = await importDocs(db, notionSource({ fetch: whole.fetch, env: ENV }), { now: NOW });
  assert.deepEqual([s.changed, s.keptPartial, s.truncated, isPartial(s)], [[5], [], [], false]);
  assert.deepEqual(await partialRow(), { body: 'the whole text at last\n', truncated: false });
});

test('import: a document whose read failed or is malformed is unknown, not empty: its row is untouched, the rest is imported, the run is partial', async () => {
  const page = PAGES[id('0a')]!;
  const without = (key: string) => Object.fromEntries(Object.entries(page).filter(([k]) => k !== key));
  const pagePath = `/v1/pages/${id('0a')}`;
  const cases: [string, Record<string, Override>][] = [
    ['page 404', { [pagePath]: { status: 404, body: { message: MARKER } } }],
    ['markdown 404', { [`${pagePath}/markdown`]: { status: 404 } }],
    ['markdown is not JSON', { [`${pagePath}/markdown`]: { body: `<html>${MARKER}</html>` } }],
    ['markdown is an empty answer', { [`${pagePath}/markdown`]: { body: {} } }],
    ['markdown is null', { [`${pagePath}/markdown`]: { body: { markdown: null, truncated: false, unknown_block_ids: [] } } }],
    ['page is an empty answer', { [pagePath]: { body: {} } }],
    ['page without properties', { [pagePath]: { body: without('properties') } }],
    ['page without a title property', { [pagePath]: { body: { ...page, properties: {} } } }],
    ['title that is not a list', { [pagePath]: { body: { ...page, properties: { Name: { type: 'title', title: 'x' } } } } }],
    ['title piece without text', { [pagePath]: { body: { ...page, properties: { Name: { type: 'title', title: [{}] } } } } }],
    ['page without a link', { [pagePath]: { body: without('url') } }],
    ['page without an edit time', { [pagePath]: { body: without('last_edited_time') } }],
    ['edit time that is not a time', { [pagePath]: { body: { ...page, last_edited_time: 'yesterday' } } }],
    ['another page answered', { [pagePath]: { body: { ...page, id: id('0b') } } }],
    ['not a page object', { [pagePath]: { body: { ...page, object: 'error' } } }],
    ['text the database cannot keep', { [`${pagePath}/markdown`]: { body: { markdown: 'a\u0000b', truncated: false, unknown_block_ids: [] } } }],
  ];
  await fresh();
  await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW });
  await db.query(`UPDATE sot_docs SET embedding = array_fill(0.5, ARRAY[1536])::vector`);
  const before = await fullRows();
  for (const [name, overrides] of cases) {
    const s = await importDocs(db, notionSource({ fetch: fake(overrides).fetch, env: ENV }), { now: new Date('2026-12-21T00:00:00.000Z') });
    assert.deepEqual([s.added, s.changed, s.unchanged, s.keptPartial, s.unreadable], [[], [], [1, 3, 4, 6], [5], 1], name);
    assert.equal(await fullRows(), before, `${name}: no row was changed, blanked or removed`);
  }

  // On an empty database the unreadable document gets no row at all (never an empty one), and the others come in.
  for (const [name, overrides] of cases) {
    await fresh();
    const s = await importDocs(db, notionSource({ fetch: fake(overrides).fetch, env: ENV }), { now: NOW });
    assert.deepEqual([s.added.length, s.unreadable], [5, 1], name);
    assert.ok(!(await rowsOf()).some((r) => r.source_id === id('0a') || r.body === '' || r.title === ''), name);
  }

  // An untitled page is a complete read: its title property is there and holds nothing.
  await fresh();
  const untitled = fake({ [pagePath]: { body: { ...page, properties: { Name: { type: 'title', title: [] } } } } });
  const u = await importDocs(db, notionSource({ fetch: untitled.fetch, env: ENV }), { now: NOW });
  assert.equal(u.unreadable, 0);
  assert.equal((await rowsOf()).find((r) => r.source_id === id('0a'))!.title, '');

  // Through the command: counts only, the distinct exit code, and the stored text is still there.
  const dataDir = join(tmp('unreadable'), 'db');
  await run('import', { 'data-dir': dataDir });
  const r = await run('import', { 'data-dir': dataDir }, fake({ [pagePath]: { status: 404, body: { message: `${MARKER} ${TOKEN}` } } }));
  assert.equal(r.code, EXIT_PARTIAL);
  assert.match(r.text, /PARTIAL RUN \(exit 3\): 2 document\(s\) could not be read whole/);
  assert.match(r.text, /^  could not be read, left as stored: 1 document\(s\)$/m);
  for (const s of [MARKER, TOKEN, id('0a'), 'Deploy']) assert.ok(!r.text.includes(s));
  const ok = await run('import', { 'data-dir': dataDir });
  assert.match(ok.text, /0 added, 0 changed, 5 unchanged/, 'the document that could not be read is unchanged');
});

test('import: a listing that is cut short or malformed, or a failure that is not about one document, ends the run with nothing written', async () => {
  await fresh();
  await importDocs(db, notionSource({ fetch: fake().fetch, env: ENV }), { now: NOW });
  const before = await fullRows();
  const edited = { [`/v1/pages/${id('0a')}/markdown`]: { body: { markdown: 'changed\n', truncated: false, unknown_block_ids: [] } } };
  const first = SEARCH[0]!;
  const cases: Record<string, Override>[] = [
    { '/v1/search': { body: { results: first.results } } }, // does not say whether there is more
    { '/v1/search': { body: { ...first, has_more: 'no' } } },
    { '/v1/search': { body: { ...first, next_cursor: null } } }, // more, but no cursor
    { '/v1/search': { body: { has_more: false } } },
    { '/v1/search': { status: 404 } },
    { '/v1/search': { body: 'not json' } },
    { [`/v1/pages/${id('0c')}`]: { status: 500 } },
    { [`/v1/pages/${id('0c')}/markdown`]: { status: 429 } },
    { [`/v1/pages/${id('0c')}`]: { status: 401 } },
    { [`/v1/pages/${id('0c')}`]: { throws: new TypeError('fetch failed') } },
  ];
  for (const c of cases) {
    await assert.rejects(importDocs(db, notionSource({ fetch: fake({ ...edited, ...c }).fetch, env: ENV }), { now: NOW }), (e: Error) => e instanceof DocsSourceError && e.scope === 'run', JSON.stringify(c));
    assert.equal(await fullRows(), before);
  }
  // A page that is no longer listed, or is now in the trash, keeps its row: the import never deletes.
  const fewer = fake({ '/v1/search': { body: { results: [], has_more: false, next_cursor: null } } });
  const s = await importDocs(db, notionSource({ fetch: fewer.fetch, env: ENV }), { now: NOW });
  assert.deepEqual([s.listed, s.added, s.changed, s.unchanged, isPartial(s)], [0, [], [], [], false]);
  const trashed = fake({ [`/v1/pages/${id('0a')}`]: { body: { ...PAGES[id('0a')], in_trash: true } } });
  assert.equal((await importDocs(db, notionSource({ fetch: trashed.fetch, env: ENV }), { now: NOW })).skippedTrashed, 2);
  assert.equal(await fullRows(), before);
});

// ---- The guide and the source file say what was assumed

test('docs: the guide and the source list every API assumption as not verified live, and what the rules miss', () => {
  const guide = readFileSync(join(REPO, 'docs', 'docs-connector.md'), 'utf8');
  const source = readFileSync(join(REPO, 'src', 'docs', 'notion.ts'), 'utf8');
  for (const text of [guide, source]) {
    assert.match(text, /SDK package only, not verified live/i);
    for (const topic of [/endpoints/i, /version header/i, /markdown response shape/i, /paging/i, /root-page narrowing/i, /rate limits/i, /error codes/i, /scopes/i]) assert.match(text, topic);
  }
  assert.match(guide, /## What the rules miss/);
  for (const kind of FLAG_KINDS) assert.ok(guide.includes(`\`${kind}\``), `the guide explains ${kind}`);
  assert.ok(guide.includes(String(DEFAULT_STALE_DAYS)));
  assert.doesNotMatch(guide, /contradiction found/i);
  // No fixture was recorded from a real workspace: every page id is the invented pattern.
  for (const k of Object.keys(PAGES)) assert.match(k, /^00000000-0000-4000-8000-0000000000[0-9a-f]{2}$/);
});

test('no test in this file reached the network', () => {
  assert.deepEqual(globalFetchCalls, []);
});
