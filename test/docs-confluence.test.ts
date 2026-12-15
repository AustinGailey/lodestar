import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEmbedded, type Db } from '../src/db/engine.ts';
import { migrate } from '../src/db/migrate.ts';
import { docsCommand } from '../src/docs/cli.ts';
import { CONFLUENCE_TOKEN_ENV, ENV_NAME_REFUSED, PAGE_LIMIT, REQUESTS, assertAllowedRequest, confluencePageId, confluenceSite, confluenceSource, isSpaceKey } from '../src/docs/confluence.ts';
import { DROPPED_MACROS, MAX_MARKDOWN_CHARS, MAX_STORAGE_CHARS, MAX_STORAGE_DEPTH, beforeLink, escapeLineStart, escapeText, fenceProblem, safeHref, storageToMarkdown } from '../src/docs/confluence-storage.ts';
import { EXIT_PARTIAL, importDocs, isPartial } from '../src/docs/import.ts';
import { DocsSourceError } from '../src/docs/types.ts';

// Everything here runs on invented responses through an injected fetch, and on Postgres inside this
// process. No network, no account, no real token, no real site: the global fetch is replaced by one
// that records the call and throws, and the last test fails if it was ever reached.

const REPO = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = join(REPO, 'test', 'fixtures', 'docs-confluence');
const fixture = <T = Record<string, unknown>>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;

/** Stands in for private text: in fixture titles, bodies, links and the site name. Must never be printed. */
const MARKER = 'ZEBRA-MARKER-7731';
/** Invented values that must never be printed either. */
const SITE = 'zebra-marker-7731.atlassian.net';
const SPACE = 'ZEBRAMARKER7731';
const SPACE_ID = '7731001';
const EMAIL = 'zebra-marker-7731@example.invalid';
const TOKEN = 'atl-invented-token-for-tests-0000';
const ROOT = '9100001';
const PAGE_IDS = ['9100001', '9100002', '9100003', '9100004', '9100005', '9100006'];
const ENV = { CONFLUENCE_SITE: SITE, CONFLUENCE_EMAIL: EMAIL, CONFLUENCE_API_TOKEN: TOKEN };
const NOW = new Date('2026-12-15T00:00:00.000Z');
const ORIGIN = `https://${SITE}`;
const LISTING = `/wiki/api/v2/spaces/${SPACE_ID}/pages`;
const SECRETS = [MARKER, MARKER.toLowerCase(), SITE, SPACE, EMAIL, TOKEN, ...PAGE_IDS, SPACE_ID];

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
    const u = new URL(url);
    const o = overrides[u.pathname] ?? overrides['*'];
    if (o?.throws) throw o.throws;
    if (o) return new Response(typeof o.body === 'string' ? o.body : JSON.stringify(o.body ?? {}), { status: o.status ?? 200, headers: o.headers });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (u.pathname === '/wiki/api/v2/spaces') return json(fixture('spaces.json'));
    if (u.pathname === LISTING) return json(fixture(u.searchParams.get('cursor') ? 'pages-2.json' : 'pages-1.json'));
    const m = /^\/wiki\/api\/v2\/pages\/([0-9]+)$/.exec(u.pathname);
    if (m && PAGE_IDS.includes(m[1]!)) return json(fixture(`page-${m[1]}.json`));
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { fetch: doFetch, calls };
}
const page = (id: string) => fixture(`page-${id}.json`);
const source = (f = fake(), env: Record<string, string | undefined> = ENV) => confluenceSource({ space: SPACE, fetch: f.fetch, env });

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
  const d = mkdtempSync(join(tmpdir(), `lodestar-confluence-${name}-`));
  dirs.push(d);
  return d;
};
const rowsOf = async () =>
  (await db.query<Record<string, unknown>>(`SELECT id, path, source, source_id, source_url, source_version, source_edited_at, content_sha256, truncated, title, body FROM sot_docs ORDER BY id`)).rows;

/** Runs the command with output captured, on both the injected writers and the console itself. */
async function run(flags: Parameters<typeof docsCommand>[2], f = fake(), env: Record<string, string | undefined> = ENV) {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  console.error = (...a: unknown[]) => void lines.push(a.join(' '));
  let code: number;
  let thrown = '';
  try {
    code = await docsCommand(REPO, 'import', { embedded: true, source: 'confluence', space: SPACE, ...flags }, { fetch: f.fetch, env, now: () => NOW, out: (l) => lines.push(l), err: (l) => lines.push(l) });
  } catch (e) {
    code = -1;
    thrown = `${(e as Error).message}\n${(e as Error).stack ?? ''}`;
  } finally {
    console.log = log;
    console.error = error;
  }
  return { code, text: `${lines.join('\n')}\n${thrown}`, calls: f.calls };
}
const holdsNoSecret = (text: string, extra: string[] = []) => {
  for (const s of [...SECRETS, ...extra]) assert.ok(!text.includes(s), 'the text holds nothing private');
};

// ---- Read-only: the request allowlist

test('confluence: only the three GET requests, with their exact parameters, to the one site; anything else throws before a request is sent', () => {
  assert.equal(REQUESTS.length, 3);
  assert.deepEqual([...new Set(REQUESTS.map((r) => r.method))], ['GET']);
  const allowed = [
    `${ORIGIN}/wiki/api/v2/spaces?keys=${SPACE}&limit=1`,
    `${ORIGIN}/wiki/api/v2/spaces?keys=~557058%3Aabc-def&limit=1`,
    `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current`,
    `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current&cursor=c2Vjb25k%3D`,
    `${ORIGIN}${LISTING}?status=current&limit=${PAGE_LIMIT}`,
    `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage`,
  ];
  for (const url of allowed) assert.doesNotThrow(() => assertAllowedRequest(SITE, 'GET', url), url);
  const refused: [string, string, string?][] = [
    ['POST', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['PUT', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['DELETE', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['PATCH', `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current`],
    // Other paths.
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}/title?body-format=storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}/children`],
    ['GET', `${ORIGIN}/wiki/rest/api/content/${ROOT}?expand=body.storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages?body-format=storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/0123?body-format=storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/abc?body-format=storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}`],
    // Extra, missing, duplicate or wrong parameters.
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=view`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage&body-format=storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage&expand=x`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage&`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format`],
    ['GET', `${ORIGIN}/wiki/api/v2/spaces?keys=${SPACE}`],
    ['GET', `${ORIGIN}/wiki/api/v2/spaces?keys=${SPACE}&limit=250`],
    ['GET', `${ORIGIN}/wiki/api/v2/spaces?keys=${SPACE},OTHER&limit=1`],
    ['GET', `${ORIGIN}/wiki/api/v2/spaces?keys=A%20B&limit=1`],
    ['GET', `${ORIGIN}/wiki/api/v2/spaces?keys=~557058:abc&limit=1`],
    ['GET', `${ORIGIN}${LISTING}?limit=1&status=current`],
    ['GET', `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=archived`],
    ['GET', `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}`],
    ['GET', `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current&cursor=a&cursor=b`],
    ['GET', `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current&cursor=${'a'.repeat(513)}`],
    ['GET', `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current&cursor=%ZZ`],
    ['GET', `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current&depth=all`],
    // Hosts, userinfo, ports, fragments, dot segments, encoded slashes.
    ['GET', `https://${SITE}.evil.example/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `https://atlassian.net/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `https://other.atlassian.net/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `http://${SITE}/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `https://${SITE.toUpperCase()}/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `https://user:pw@${SITE}/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `https://${SITE}:443/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `https://${SITE}:8443/wiki/api/v2/pages/${ROOT}?body-format=storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages/${ROOT}?body-format=storage#x`],
    ['GET', `${ORIGIN}/wiki/api/v2/spaces/../pages/${ROOT}?body-format=storage`],
    ['GET', `${ORIGIN}/wiki/api/v2/pages%2F${ROOT}?body-format=storage`],
    ['GET', 'not a url'],
    // The site itself must be a Confluence Cloud host.
    ['GET', `https://example.com/wiki/api/v2/pages/${ROOT}?body-format=storage`, 'example.com'],
    ['GET', `https://${SITE}/wiki/api/v2/pages/${ROOT}?body-format=storage`, `https://${SITE}`],
  ];
  for (const [method, url, site] of refused) {
    assert.throws(
      () => assertAllowedRequest(site ?? SITE, method, url),
      (e: Error) => e instanceof DocsSourceError && /^refused: the confluence source may send only its three read requests/.test(e.message) && !e.message.includes(SITE) && !e.message.includes(ROOT) && !e.message.includes('evil'),
      `${method} ${url}`,
    );
  }
});

test('confluence: the site, page ids and space keys have one accepted shape', () => {
  assert.equal(confluenceSite(` ${SITE.toUpperCase()} `), SITE);
  for (const bad of [`https://${SITE}`, `${SITE}/wiki`, `${SITE}:443`, `user@${SITE}`, `${SITE}.evil.example`, 'atlassian.net', '-x.atlassian.net', 'x.y.atlassian.net', '', 7, undefined]) assert.equal(confluenceSite(bad), null, String(bad));
  assert.equal(confluencePageId(ROOT), ROOT);
  for (const bad of ['', '0', '012', '1a', ' 1', '1'.repeat(21), 12, null]) assert.equal(confluencePageId(bad), null, String(bad));
  for (const good of [SPACE, 'DOCS', '~557058:abc-def', 'a_b']) assert.equal(isSpaceKey(good), true);
  for (const bad of ['', 'A B', 'A/B', 'A&limit=2', 'A'.repeat(129), 'é', 7, undefined]) assert.equal(isSpaceKey(bad), false, String(bad));
});

test('confluence: an import sends only allowed GET requests to one site, with Basic auth, JSON and redirects off', async () => {
  await fresh();
  const f = fake();
  const s = await importDocs(db, source(f), { now: NOW });
  assert.equal(s.listed, 6);
  assert.ok(f.calls.length > 0);
  const basic = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`, 'utf8').toString('base64')}`;
  for (const c of f.calls) {
    assert.equal(c.method, 'GET');
    assert.doesNotThrow(() => assertAllowedRequest(SITE, c.method, c.url));
    assert.equal(new URL(c.url).origin, ORIGIN);
    assert.equal(c.init.redirect, 'manual');
    assert.equal(c.init.body, undefined);
    const h = c.init.headers as Record<string, string>;
    assert.equal(h.Authorization, basic);
    assert.equal(h.Accept, 'application/json');
  }
  const paths = f.calls.map((c) => new URL(c.url).pathname);
  assert.equal(paths.filter((p) => p === '/wiki/api/v2/spaces').length, 1, 'the space is looked up once');
  assert.equal(paths.filter((p) => p === LISTING).length, 2, 'two listing pages');
  // The second listing request was built here from the cursor alone, not taken from `_links.next`.
  assert.equal(f.calls[2]!.url, `${ORIGIN}${LISTING}?limit=${PAGE_LIMIT}&status=current&cursor=c2Vjb25kLXBhZ2U%3D`);
});

test('confluence: a redirect is refused and not followed, so the credentials never leave the site', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const f = fake({ '*': { status, headers: { Location: `https://example.com/${MARKER}` }, body: MARKER } });
    await assert.rejects(source(f).listDocs(), (e: Error) => e instanceof DocsSourceError && /redirect, which is refused/.test(e.message) && !e.message.includes('example.com') && !e.message.includes(MARKER));
    assert.equal(f.calls.length, 1, 'no second request');
  }
});

test('confluence: a `_links.next` that points anywhere but the same listing ends the run, and is never requested', async () => {
  const nexts = [
    `https://example.com${LISTING}?cursor=abc`,
    `//example.com${LISTING}?cursor=abc`,
    `https://other.atlassian.net${LISTING}?cursor=abc`,
    `/wiki/api/v2/spaces/999/pages?cursor=abc`,
    `/wiki/api/v2/pages/${ROOT}?cursor=abc`,
    `${LISTING}?limit=250`,
    `${LISTING}?cursor=a&cursor=b`,
    `${LISTING}?cursor=${encodeURIComponent('a b')}`,
    `${LISTING}?cursor=${'a'.repeat(600)}`,
    'relative/path?cursor=abc',
    7,
  ];
  for (const next of nexts) {
    await fresh();
    const f = fake({ [LISTING]: { body: { results: [], _links: { next } } } });
    await assert.rejects(importDocs(db, source(f), { now: NOW }), (e: Error) => e instanceof DocsSourceError && e.scope === 'run' && e.message === 'Confluence read failed: unexpected response');
    assert.equal(f.calls.filter((c) => !c.url.startsWith(`${ORIGIN}/`)).length, 0, 'nothing sent elsewhere');
    assert.equal(f.calls.length, 2, 'the space lookup and one listing; the next link was not followed');
    assert.equal((await rowsOf()).length, 0, 'nothing written');
  }
});

test('confluence: a two-page listing is read through the cursor, and a cursor that does not change ends the run', async () => {
  const src = source();
  const first = await src.listDocs();
  assert.deepEqual(first.docs.map((d) => d.id), ['9100001', '9100002', '9100003', '9100004']);
  assert.equal(first.next, 'c2Vjb25kLXBhZ2U=');
  const second = await src.listDocs(first.next);
  assert.deepEqual(second.docs.map((d) => d.id), ['9100005', '9100006']);
  assert.equal(second.next, undefined);

  const loop = fake({ [LISTING]: { body: { results: [], _links: { next: `${LISTING}?cursor=same` } } } });
  const looping = source(loop);
  assert.equal((await looping.listDocs()).next, 'same');
  await assert.rejects(looping.listDocs('same'), (e: Error) => e instanceof DocsSourceError && e.scope === 'run');
});

test('confluence: listing refs carry parentId only for a page under a page, so --root narrowing works', async () => {
  const src = source();
  const refs = [...(await src.listDocs()).docs, ...(await src.listDocs('c2Vjb25kLXBhZ2U=')).docs];
  assert.deepEqual(refs, [
    { id: '9100001', trashed: false },
    { id: '9100002', parentId: '9100001', trashed: false },
    { id: '9100003', parentId: '9100002', trashed: false },
    { id: '9100004', trashed: false },
    { id: '9100005', parentId: '9100001', trashed: false },
    { id: '9100006', trashed: false },
  ]);
  await fresh();
  const s = await importDocs(db, source(), { now: NOW, root: ROOT });
  assert.equal(s.outsideRoot, 2, 'the page under a folder and the top-level page are outside the root');
  assert.deepEqual((await rowsOf()).map((r) => r.source_id), ['9100001', '9100002', '9100003', '9100005']);
});

test('confluence: the site and credentials are read from the environment at call time, and a missing or odd one sends nothing', async () => {
  const f = fake();
  for (const missing of ['CONFLUENCE_SITE', 'CONFLUENCE_EMAIL', 'CONFLUENCE_API_TOKEN']) {
    for (const value of [undefined, '', '  ']) {
      await assert.rejects(source(f, { ...ENV, [missing]: value }).listDocs(), (e: Error) => /^one of the environment variables for the Confluence site, account email and API token .* is not set/.test(e.message));
    }
  }
  const odd: [Record<string, string>, RegExp][] = [
    [{ CONFLUENCE_SITE: `https://${SITE}` }, /site variable must hold only a host/],
    [{ CONFLUENCE_SITE: `${SITE}/wiki` }, /site variable must hold only a host/],
    [{ CONFLUENCE_SITE: `${SITE}:443` }, /site variable must hold only a host/],
    [{ CONFLUENCE_SITE: `${SITE}.evil.example` }, /site variable must hold only a host/],
    [{ CONFLUENCE_SITE: 'example.com' }, /site variable must hold only a host/],
    [{ CONFLUENCE_EMAIL: 'no-at-sign' }, /email variable does not look like/],
    [{ CONFLUENCE_EMAIL: `${EMAIL}:x` }, /email variable does not look like/],
    [{ CONFLUENCE_API_TOKEN: `two words ${TOKEN}` }, /API token variable does not look like/],
    [{ CONFLUENCE_API_TOKEN: `${TOKEN}\n` + 'x' }, /API token variable does not look like/],
  ];
  for (const [over, expected] of odd) {
    await assert.rejects(source(f, { ...ENV, ...over }).listDocs(), (e: Error) => {
      assert.match(e.message, expected);
      holdsNoSecret(e.message, ['evil', 'two words']);
      return true;
    });
  }
  // A value pasted where a variable NAME belongs is refused with a fixed line.
  for (const key of ['siteEnv', 'emailEnv', 'tokenEnv'] as const) {
    await assert.rejects(confluenceSource({ space: SPACE, fetch: f.fetch, env: ENV, [key]: TOKEN }).listDocs(), (e: Error) => e.message === ENV_NAME_REFUSED);
  }
  assert.equal(f.calls.length, 0, 'nothing was sent');
  // Set after the source was made: read when the request is sent, not kept from before.
  const env: Record<string, string | undefined> = {};
  const later = source(f, env);
  Object.assign(env, ENV);
  assert.equal((await later.listDocs()).docs.length, 4);
  // Other variable names work the same way.
  const named = confluenceSource({ space: SPACE, fetch: fake().fetch, env: { S_V: SITE, E_V: EMAIL, T_V: TOKEN }, siteEnv: 'S_V', emailEnv: 'E_V', tokenEnv: 'T_V' });
  assert.equal((await named.listDocs()).docs.length, 4);
  // An invalid space key sends nothing.
  const g = fake();
  await assert.rejects(confluenceSource({ space: `${SPACE}&limit=2`, fetch: g.fetch, env: ENV }).listDocs(), (e: Error) => /^refused: --space takes/.test(e.message));
  assert.equal(g.calls.length, 0);
});

test('confluence: every failure is worded here, without the token, the site, the space, the body or the fetch error text', async () => {
  const body = { statusCode: 401, message: `Unauthorized ${MARKER} ${TOKEN} ${EMAIL} ${SITE}` };
  const message = async (o: Override, scope: 'run' | 'doc') => {
    const f = fake({ '*': o });
    try {
      await source(f).getDoc(ROOT);
    } catch (e) {
      assert.ok(e instanceof DocsSourceError);
      assert.equal(e.scope, scope);
      holdsNoSecret(e.message, ['Unauthorized']);
      return e.message;
    }
    return assert.fail('expected a failure');
  };
  assert.match(await message({ status: 401, body }, 'run'), /refused the credentials \(HTTP 401\)/);
  assert.match(await message({ status: 403, body }, 'run'), /View permission on the space/);
  assert.match(await message({ status: 404, body }, 'doc'), /HTTP 404/);
  assert.match(await message({ status: 429, body }, 'run'), /rate limit.*later/);
  assert.equal(await message({ status: 500, body }, 'run'), 'Confluence read failed: HTTP 500');
  assert.equal(await message({ body: `<html>${MARKER}</html>` }, 'doc'), 'Confluence read failed: unexpected response');
  assert.equal(await message({ body: { ...page(ROOT), version: { number: 'x' } } }, 'doc'), 'Confluence read failed: unexpected response');
  assert.equal(await message({ throws: new TypeError(`fetch failed for ${TOKEN} at ${SITE}`) }, 'run'), 'Confluence read failed: network error');
  assert.equal(await message({ throws: Object.assign(new Error('aborted'), { name: 'TimeoutError' }) }, 'run'), 'Confluence read failed: no answer in 20s');
  // A 404 on the space lookup or the listing is about the run, not one document.
  await assert.rejects(source(fake({ '*': { status: 404, body } })).listDocs(), (e: Error) => e instanceof DocsSourceError && e.scope === 'run');
  // A space that is not in the answer.
  await assert.rejects(source(fake({ '/wiki/api/v2/spaces': { body: { results: [{ id: '1', key: 'OTHER' }] } } })).listDocs(), (e: Error) => /space was not found or is not visible/.test(e.message) && !e.message.includes(SPACE));
});

test('confluence: a page answer that is missing a field or holds the wrong type is unknown, not empty', async () => {
  const base = page('9100002') as Record<string, unknown>;
  const broken: Record<string, unknown>[] = [
    { ...base, id: '9100003' },
    { ...base, id: 9100002 },
    { ...base, status: 'draft' },
    { ...base, status: undefined },
    { ...base, title: undefined },
    { ...base, title: 7 },
    { ...base, version: undefined },
    { ...base, version: { number: 1 } },
    { ...base, version: { number: 1, createdAt: 'yesterday' } },
    { ...base, version: { number: -1, createdAt: '2026-01-01T00:00:00Z' } },
    { ...base, body: undefined },
    { ...base, body: { storage: { representation: 'storage' } } },
    { ...base, body: { storage: { representation: 'storage', value: '<p>unclosed' } } },
    { ...base, _links: undefined },
    { ...base, _links: { base: `https://other.atlassian.net/wiki`, webui: '/x' } },
    { ...base, _links: { base: `${ORIGIN}/wiki`, webui: 'javascript:alert(1)' } },
    { ...base, _links: { base: `${ORIGIN}/wiki`, webui: '//example.com/x' } },
    { ...base, _links: { base: `${ORIGIN}/wiki`, webui: '/a b' } },
  ];
  for (const b of broken) {
    await assert.rejects(source(fake({ '*': { body: b } })).getDoc('9100002'), (e: Error) => e instanceof DocsSourceError && e.scope === 'doc', JSON.stringify(b).slice(0, 80));
  }
  // A body that is not in storage representation is kept, but never as whole.
  const other = await source(fake({ '*': { body: { ...base, body: { storage: { representation: 'view', value: '<p>x</p>' } } } } })).getDoc('9100002');
  assert.equal(other.truncated, true);
  const whole = await source().getDoc('9100002');
  assert.deepEqual({ ...whole, body: undefined }, {
    id: '9100002', parentId: '9100001', trashed: false, url: `${ORIGIN}/wiki/spaces/${SPACE}/pages/9100002/${MARKER}`, title: `Deploy ${MARKER}`, version: '3', editedAt: '2026-11-02T10:00:00.000Z', body: undefined, truncated: false,
  });
  assert.match(whole.body, /^Release day: Tuesday$/m);
  await assert.rejects(source().getDoc('../spaces'), (e: Error) => e instanceof DocsSourceError && e.scope === 'doc');
});

// ---- The storage-format converter

test('storage: every supported element converts, and the page counts as whole', () => {
  const x = [
    '<ac:structured-macro ac:name="toc" /><h1>Title &amp; more</h1><h3>Small</h3>',
    '<p>Hello <strong>bold</strong>, <b>b</b>, <em>it</em>, <i>i</i>, <s>gone</s>, <del>d</del>, <u>under</u>, <span>span</span>, <code>a_b</code> and <a href="https://e.example/a(b)">a link</a><br />next line &lt;tag&gt; &#169; &#x263A; &nbsp;x</p>',
    '<ul><li>one<ul><li>nested</li></ul></li><li><p>two</p></li></ul><ol><li>first</li><li>second</li></ol>',
    '<table><colgroup><col /></colgroup><tbody><tr><th>K</th><th>V</th></tr><tr><td>a|b</td><td><p>x</p><p>y</p></td></tr></tbody></table>',
    '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[echo "<hi>" && ```x```]]></ac:plain-text-body></ac:structured-macro>',
    '<ac:structured-macro ac:name="noformat"><ac:plain-text-body><![CDATA[plain  text]]></ac:plain-text-body></ac:structured-macro>',
    '<ac:structured-macro ac:name="warning"><ac:parameter ac:name="title">Heads up</ac:parameter><ac:rich-text-body><p>Owner: Team</p><p>two</p></ac:rich-text-body></ac:structured-macro>',
    '<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>done it</ac:task-body></ac:task><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>todo</ac:task-body></ac:task></ac:task-list>',
    '<p><ac:link><ri:page ri:content-title="Other page" /></ac:link>, <ac:link><ri:page ri:content-title="X" /><ac:plain-text-link-body><![CDATA[shown]]></ac:plain-text-link-body></ac:link> and <ac:image><ri:attachment ri:filename="x.png" /></ac:image></p>',
    '<blockquote><p>quoted</p></blockquote><hr /><pre>raw  text</pre><!-- a comment --><div><p>in a div</p></div>',
    '<ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">here</ac:parameter></ac:structured-macro><ac:structured-macro ac:name="children" /><ac:structured-macro ac:name="pagetree" />',
  ].join('\n');
  const { markdown, partial } = storageToMarkdown(x);
  assert.equal(partial, false, markdown);
  assert.equal(
    markdown,
    [
      '# Title & more',
      '',
      '### Small',
      '',
      'Hello **bold**, **b**, _it_, _i_, ~~gone~~, ~~d~~, under, span, `a_b` and [a link](https://e.example/a%28b%29)',
      'next line &lt;tag&gt; © ☺  x',
      '',
      '- one\n\n  - nested\n- two',
      '',
      '1. first\n2. second',
      '',
      '| K | V |\n| --- | --- |\n| a&#124;b | x y |',
      '',
      '````bash\necho "<hi>" && ```x```\n````',
      '',
      '```\nplain  text\n```',
      '',
      '> **Warning: Heads up**\n>\n> Owner: Team\n>\n> two',
      '',
      '- [x] done it\n- [ ] todo',
      '',
      'Other page, shown and &#91;image&#93;',
      '',
      '> quoted',
      '',
      '---',
      '',
      '```\nraw  text\n```',
      '',
      'in a div',
    ].join('\n'),
  );
  assert.deepEqual([...DROPPED_MACROS].sort(), ['anchor', 'children', 'pagetree', 'toc'], 'the dropped list is closed');
});

test('storage: anything outside the list keeps its text and marks the page partial', () => {
  const cases = [
    '<p>a <ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">ZM-1</ac:parameter></ac:structured-macro> b</p>',
    '<ac:structured-macro ac:name="excerpt-include"><ac:rich-text-body><p>kept text</p></ac:rich-text-body></ac:structured-macro>',
    '<ac:structured-macro ac:name="include" />',
    '<ac:adf-extension><p>kept text</p></ac:adf-extension>',
    '<p><sup>kept text</sup></p>',
    '<p><time datetime="2026-01-01" /></p>',
    '<p><ac:emoticon ac:name="smile" /></p>',
    '<p><ac:link><ri:user ri:account-id="abc" /></ac:link></p>',
    '<ac:layout><ac:layout-section><ac:layout-cell><p>kept text</p></ac:layout-cell></ac:layout-section></ac:layout>',
    '<p>&eacute;</p>',
    '<ac:task-list><ac:task><ac:task-status>odd</ac:task-status><ac:task-body>kept text</ac:task-body></ac:task></ac:task-list>',
    '<ul><li>x</li><p>kept text</p></ul>',
    '<table><tr><td>a</td><foo>kept text</foo></tr></table>',
  ];
  for (const x of cases) {
    const r = storageToMarkdown(x);
    assert.equal(r.partial, true, x);
    if (x.includes('kept text')) assert.match(r.markdown, /kept text/, x);
  }
  assert.doesNotMatch(storageToMarkdown(cases[0]!).markdown, /ZM-1/, 'macro parameters are settings, not text');
});

test('storage: links are kept only for http, https and mailto; any other href keeps only its text', () => {
  for (const href of ['https://e.example/x', 'http://e.example', 'mailto:a@e.example', 'HTTPS://E.EXAMPLE']) assert.ok(safeHref(href), href);
  const unsafe = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:x', 'data:text/html,<b>x</b>', 'vbscript:x', 'file:///etc/passwd', '/wiki/spaces/X', '#top', 'https://e.example/a b', '', 'https\u0000://x'];
  for (const href of unsafe) {
    assert.equal(safeHref(href), undefined, JSON.stringify(href));
    const attr = href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('\t', '&#9;').replaceAll('\n', '&#10;');
    if (href.includes('\u0000')) continue;
    const r = storageToMarkdown(`<p><a href="${attr}">click</a></p>`);
    assert.equal(r.markdown, 'click', href);
  }
  assert.equal(storageToMarkdown('<p><a href="&#106;avascript:alert(1)">click</a></p>').markdown, 'click', 'an encoded scheme is decoded before the check');
});

/** Markdown with its fenced blocks and code spans taken out, and its character references and backslash escapes turned into a placeholder. */
const activeMarkdown = (md: string) =>
  md
    // CommonMark ends a line at CR and CRLF as well as LF.
    .replace(/\r\n?/g, '\n')
    .replace(/^(`{3,})[^\n]*\n[\s\S]*?\n\1$/gm, '')
    .replace(/&(?:#[0-9]+|[a-z]+);/g, '·')
    .replace(/\\[\\`*_{}[\]()#+\-.!<>&|~:=]/g, '·')
    .replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '');

/**
 * What in converted paragraph text could still act as markdown, outside the converter's own fences and
 * code spans: the openers of a link, an image, a reference definition, raw HTML, a fence, a bare-URL or
 * email autolink, and the line-start markers of a heading, a setext underline, a list, a quote, a table,
 * a thematic break or indented code. An empty list means the text reads as plain text. It looks at the
 * markdown only, so the test needs no renderer.
 */
function liveMarkup(md: string): string[] {
  const problems: string[] = [];
  const active = activeMarkdown(md);
  for (const [name, re] of [
    ['bracket', /[[\]]/],
    ['angle bracket', /</],
    ['tilde run', /~~~/],
    ['backtick', /`/],
    ['bare URL', /:\/\/|www\./i],
    ['email', /@/],
  ] as const) {
    if (re.test(active)) problems.push(`${name} in ${JSON.stringify(md)}`);
  }
  for (const line of active.split('\n')) {
    if (/^ {4}/.test(line) || /^\t/.test(line)) problems.push(`indented code: ${line}`);
    const l = line.replace(/^ {0,3}/, '');
    if (/^(#|=|>|\||:|[-+*]([ \t]|$)|\d{1,9}[.)]([ \t]|$)|([-*_])[ \t]*\4[ \t]*\4)/.test(l)) problems.push(`line start: ${line}`);
  }
  return problems;
}

test('storage: page text never becomes a link or HTML, whatever it decodes to', () => {
  const inputs: [string, string][] = [
    // The first review's three inputs.
    ['<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>', '&lt;script&gt;alert(1)&lt;/script&gt;'],
    ['<p>[x](javascript:alert(1))</p>', '&#91;x&#93;(javascript:alert(1))'],
    ['<p>&lt;img src=x onerror=alert(1)&gt;</p>', '&lt;img src=x onerror=alert(1)&gt;'],
    // Numeric and nested entities.
    ['<p>&#60;script&#x3E;x&#60;/script&#62;</p>', '&lt;script&gt;x&lt;/script&gt;'],
    ['<p>&amp;lt;script&amp;gt;</p>', '&amp;lt;script&amp;gt;'],
    ['<p>&amp;#60;b&amp;#62;</p>', '&amp;#60;b&amp;#62;'],
    // CDATA outside a code macro, alone and mixed with text.
    ['<p><![CDATA[<script>alert(1)</script>]]></p>', '&lt;script&gt;alert(1)&lt;/script&gt;'],
    ['<p>a <![CDATA[[x](javascript:alert(1))]]> &lt;b&gt;</p>', 'a &#91;x&#93;(javascript:alert(1)) &lt;b&gt;'],
    // Autolinks and reference-style links.
    ['<p>&lt;javascript:alert(1)&gt;</p>', '&lt;javascript:alert(1)&gt;'],
    ['<p>[x][1]</p><p>[1]: javascript:alert(1)</p>', '&#91;x&#93;&#91;1&#93;\n\n&#91;1&#93;: javascript:alert(1)'],
    ['<p>![i](javascript:alert(1))</p>', '&#33;&#91;i&#93;(javascript:alert(1))'],
    // Text split across elements, a backslash that would escape the escape, a stray backtick.
    ['<p>[<strong>x</strong>](javascript:alert(1))</p>', '&#91;**x**&#93;(javascript:alert(1))'],
    ['<p>\\[x](javascript:alert(1))</p>', '&#92;&#91;x&#93;(javascript:alert(1))'],
    ['<p>` &lt;b&gt; <code>c</code></p>', '&#96; &lt;b&gt; `c`'],
    // A code span whose own text holds a double backtick cannot be closed early.
    ['<p><code>a``b</code></p>', '``` a``b ```'],
    // Code holding `<`, `>`, `&` or `|` is escaped plain text, never a code span (sixth review).
    ['<p><code>a``&lt;script&gt;</code></p>', 'a&#96;&#96;&lt;script&gt;'],
    // Text in link bodies, page titles, link bodies in CDATA and panel titles.
    ['<p><a href="https://e.example">[y](javascript:alert(1))</a></p>', '[&#91;y&#93;(javascript:alert(1))](https://e.example)'],
    ['<p><ac:link><ri:page ri:content-title="&lt;b&gt;[t](javascript:x)" /></ac:link></p>', '&lt;b&gt;&#91;t&#93;(javascript:x)'],
    ['<p><ac:link><ri:page ri:content-title="P" /><ac:plain-text-link-body><![CDATA[<i>p</i>]]></ac:plain-text-link-body></ac:link></p>', '&lt;i&gt;p&lt;/i&gt;'],
    ['<ac:structured-macro ac:name="info"><ac:parameter ac:name="title">&lt;b&gt;</ac:parameter></ac:structured-macro>', '> **Info: &lt;b&gt;**'],
  ];
  for (const [x, want] of inputs) {
    const r = storageToMarkdown(x);
    assert.equal(r.markdown, want, x);
    assert.equal(r.partial, false, x);
    // With the one kept link taken out (it came from safeHref), nothing left can open a link or a tag.
    assert.doesNotMatch(activeMarkdown(r.markdown).replace(/\]\(https:\/\/e\.example\)$/, '').replace(/^\[/, x.includes('<a ') ? '' : '['), /[<[\]]/, `no live markup: ${x}`);
  }
  // Text inside a code block is kept verbatim; inline, only code with none of `|<>&` stays a code span.
  assert.equal(storageToMarkdown('<p><code>[x](y)</code></p>').markdown, '`[x](y)`');
  assert.equal(storageToMarkdown('<p><code>&lt;b&gt;[x](y)</code></p>').markdown, '&lt;b&gt;&#91;x&#93;(y)');
  assert.equal(storageToMarkdown('<pre>&lt;b&gt;</pre>').markdown, '```\n<b>\n```');
  // Ordinary prose keeps its look.
  assert.equal(escapeText('Tom & Jerry (2 * 3) snake_case'), 'Tom & Jerry (2 * 3) snake_case');
  assert.equal(storageToMarkdown('<p><b>bold</b> and *stars* 2. x</p>').markdown, '**bold** and *stars* 2. x');
  // The only links in the output are the ones safeHref kept.
  const mixed = storageToMarkdown('<p><a href="https://e.example">ok</a> [x](javascript:1) <a href="javascript:2">no</a> &lt;https://e.example&gt;</p>').markdown;
  assert.equal(mixed, '[ok](https://e.example) &#91;x&#93;(javascript:1) no &lt;https&#58;//e.example&gt;');
});

test('storage: page text cannot open a fence, so a code block cannot be turned inside out (second review)', () => {
  // `~~~` in page text would open a tilde fence that swallows the converter's backtick fence; a `~~~` line in
  // the code would then close it and leave the rest of the code as raw HTML.
  const code = '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[~~~\n<script>alert(1)</script>\n```` <img src=x onerror=alert(2)> ````]]></ac:plain-text-body></ac:structured-macro>';
  const r = storageToMarkdown(`<p>~~~</p>${code}`);
  assert.equal(r.markdown, '&#126;&#126;&#126;\n\n`````\n~~~\n<script>alert(1)</script>\n```` <img src=x onerror=alert(2)> ````\n`````');
  assert.equal(r.partial, false);
  // The same from text after a line break, and from nested strike marks building a run of tildes.
  assert.equal(storageToMarkdown(`<p>a<br/>~~~</p>${code}`).markdown.split('\n\n')[0], 'a\n&#126;&#126;&#126;');
  assert.equal(storageToMarkdown('<p><s><s>~</s></s></p>').markdown, '~~&#126;~~');
  assert.equal(storageToMarkdown('<p><s><s><s>x</s></s></s></p>').markdown, '~~x~~');
  assert.equal(storageToMarkdown('<p><del><s>a</s></del> <s>b</s></p>').markdown, '~~a~~ ~~b~~');
  // Outside the converter's own fences no line can open one.
  for (const x of [`<p>~~~</p>${code}`, `<p>a<br/>~~~</p>${code}`, `<p><s><s>~</s></s></p>${code}`, '<p>```</p><p>&lt;script&gt;</p>', '<p>~~~~~~~~~~</p><pre>~~~~~~~~~~~~\n&lt;script&gt;</pre>']) {
    assert.deepEqual(liveMarkup(storageToMarkdown(x).markdown), [], x);
  }
});

test('storage: a carriage return in code is a line break like any other, so nested code keeps its prefix (third review)', () => {
  const S = '&lt;script&gt;alert(1)&lt;/script&gt;';
  const cdata = (macro: string, text: string) =>
    `<ac:structured-macro ac:name="${macro}"><ac:plain-text-body><![CDATA[${text}]]></ac:plain-text-body></ac:structured-macro>`;
  const cases: [string, string][] = [
    [`<ul><li><pre>a&#13;${S}</pre></li></ul>`, '- ```\n  a\n  <script>alert(1)</script>\n  ```'],
    [`<blockquote><pre>a&#13;${S}</pre></blockquote>`, '> ```\n> a\n> <script>alert(1)</script>\n> ```'],
    [
      `<ac:structured-macro ac:name="info"><ac:rich-text-body>${cdata('code', 'a\r<script>alert(1)</script>')}</ac:rich-text-body></ac:structured-macro>`,
      '> **Info**\n>\n> ```\n> a\n> <script>alert(1)</script>\n> ```',
    ],
    [
      `<ol><li><ul><li>${cdata('noformat', 'a\r```` <img src=x onerror=alert(1)> ````')}</li></ul></li></ol>`,
      '1. - `````\n     a\n     ```` <img src=x onerror=alert(1)> ````\n     `````',
    ],
    // Flattened to one line: the CR goes with the other line breaks.
    [`<h1><pre>a&#13;${S}</pre></h1>`, '# a &lt;script&gt;alert(1)&lt;/script&gt;'],
    [`<table><tbody><tr><td><pre>a&#13;${S}</pre></td></tr></tbody></table>`, '| a &lt;script&gt;alert(1)&lt;/script&gt; |\n| --- |'],
    [
      `<ac:task-list><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body><pre>a&#13;${S}</pre></ac:task-body></ac:task></ac:task-list>`,
      '- [ ] a &lt;script&gt;alert(1)&lt;/script&gt;',
    ],
    // Every spelling of a line break, raw or as a reference: CRLF, CR, U+2028, U+2029.
    ['<ul><li><pre>a&#13;&#10;b\r\nc\rd&#x2028;e&#x2029;f\u2028g</pre></li></ul>', '- ```\n  a\n  b\n  c\n  d\n  e\n  f\n  g\n  ```'],
    // In text a line break is a space, whichever spelling it has.
    ['<blockquote><p>a&#13;# b\rc&#x2028;d</p></blockquote>', '> a # b c d'],
  ];
  for (const [x, want] of cases) {
    const r = storageToMarkdown(x);
    assert.equal(r.markdown, want, x);
    assert.equal(r.partial, false, x);
    assert.doesNotMatch(r.markdown, /[\r\u2028\u2029]/, x);
  }
});

test('storage: a table cell that starts with a pipe stays one cell (third review)', () => {
  const r = storageToMarkdown('<table><tbody><tr><td>|x</td><td>a|b</td></tr></tbody></table>');
  assert.equal(r.markdown, '| &#124;x | a&#124;b |\n| --- | --- |');
  assert.equal(storageToMarkdown('<p>|x</p>').markdown, '&#124;x');
  assert.deepEqual(liveMarkup(storageToMarkdown('<p>|x</p>').markdown), []);
});

test('storage: code in a table cell is escaped plain text, and a pipe after a backslash stays in its cell (fourth review)', () => {
  const cdata = (macro: string, text: string) =>
    `<ac:structured-macro ac:name="${macro}"><ac:plain-text-body><![CDATA[${text}]]></ac:plain-text-body></ac:structured-macro>`;
  const table = (cells: string[]) =>
    `<table><tr>${cells.map((_, k) => `<th>h${k}</th>`).join('')}</tr><tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr></table>`;
  const head = (n: number) => `| ${Array.from({ length: n }, (_, k) => `h${k}`).join(' | ')} |\n|${' --- |'.repeat(n)}`;
  const cases: [string[], string[]][] = [
    // The fourth review's two inputs.
    [['<code>a\\|&lt;img src=x onerror=alert(1)&gt;</code>', 'b'], ['a&#92;&#124;&lt;img src=x onerror=alert(1)&gt;', 'b']],
    [[cdata('code', 'grep a\\|<script>alert(1)</script>'), 'b'], ['grep a&#92;&#124;&lt;script&gt;alert(1)&lt;/script&gt;', 'b']],
    // Backslash runs before a pipe, and pipes at either end.
    [['<code>a\\\\|b</code>', '<code>|x|</code>'], ['a&#92;&#92;&#124;b', '&#124;x&#124;']],
    [['<code>\\|</code>', '<pre>|\\</pre>', '<code>\\</code>|'], ['&#92;&#124;', '&#124;&#92;', '&#92;&#124;']],
    // Backtick runs and markup characters stay literal.
    [['<code>``` x `` y ` *a* _b_</code>', '<code>~~~</code>'], ['&#96;&#96;&#96; x &#96;&#96; y &#96; &#42;a&#42; &#95;b&#95;', '&#126;&#126;&#126;']],
    // A pre and a noformat macro with line breaks: one line, every line kept.
    [['<pre>a|\n&lt;b&gt;\n\n```c</pre>', cdata('noformat', 'x\\\n|y')], ['a&#124; &lt;b&gt; &#96;&#96;&#96;c', 'x&#92; &#124;y']],
  ];
  for (const [cells, want] of cases) {
    const x = table(cells);
    const r = storageToMarkdown(x);
    assert.equal(r.markdown, `${head(cells.length)}\n| ${want.join(' | ')} |`, x);
    assert.equal(r.partial, false, x);
    // No raw pipe or backslash inside a cell: every cell separator is one this converter wrote.
    const body = r.markdown.split('\n')[2]!;
    assert.equal(body.split('|').length, cells.length + 2, x);
    assert.doesNotMatch(body, /\\/, x);
    for (const cell of body.slice(2, -2).split(' | ')) assert.deepEqual(liveMarkup(cell), [], x);
  }
  // Outside a table, code with a `|` is escaped plain text too (sixth review); code without one is a span.
  assert.equal(storageToMarkdown('<p><code>a\\|b</code></p>').markdown, 'a&#92;|b');
  assert.equal(storageToMarkdown('<p><code>a\\b</code></p>').markdown, '`a\\b`');
});

test('storage: a `!` before a link never makes it an image, wherever the link is written (fifth review)', () => {
  const E = 'https://evil.example/p.png';
  const cases: [string, string][] = [
    // The fifth review's inputs: plain, empty link text, heading, table cell, `ac:link-body`, mailto.
    [`<p>!<a href="${E}">t</a></p>`, `&#33;[t](${E})`],
    [`<p>see!<a href="${E}"></a></p>`, `see&#33;[https&#58;//evil.example/p.png](${E})`],
    [`<h2>!<a href="${E}">t</a></h2>`, `## &#33;[t](${E})`],
    [`<table><tr><th>!<a href="${E}">t</a></th></tr></table>`, `| &#33;[t](${E}) |\n| --- |`],
    [`<p><ac:link><ri:page ri:content-title="P" /><ac:link-body>x!<a href="${E}">t</a></ac:link-body></ac:link></p>`, `x&#33;[t](${E})`],
    [`<p>hi!<a href="mailto:a@b.example">m</a></p>`, 'hi&#33;[m](mailto:a@b.example)'],
    // The `!` in a piece of its own, or at the end of a mark.
    [`<p><span>!</span><a href="${E}">t</a></p>`, `&#33;[t](${E})`],
    [`<p><strong>x!</strong><a href="${E}">t</a></p>`, `**x&#33;**[t](${E})`],
    [`<p>!!<a href="${E}">t</a>!</p>`, `&#33;&#33;[t](${E})&#33;`],
  ];
  for (const [x, want] of cases) {
    const r = storageToMarkdown(x);
    assert.equal(r.markdown, want, x);
    assert.equal(r.partial, false, x);
    assert.doesNotMatch(r.markdown, /!\[/, x);
  }
  // The link writer guards itself too, whatever wrote the text before it: a trailing `!` or `\` becomes a reference.
  assert.equal(beforeLink('see!'), 'see&#33;');
  assert.equal(beforeLink('a\\'), 'a&#92;');
  assert.equal(beforeLink('**x**'), '**x**');
  assert.equal(beforeLink(''), '');
  assert.equal(escapeText('wow!'), 'wow&#33;');
});

test('storage: a quote flattened inline, a trailing `&` and a rule in a list item stay literal (fifth review)', () => {
  // `>` at the start of a line is escaped, so a quote flattened into inline text is not a quote.
  assert.equal(storageToMarkdown('<p>x<br/><span><blockquote><p>q</p></blockquote></span></p>').markdown, 'x\n\\> q');
  assert.equal(escapeLineStart('> q'), '\\> q');
  // An `&` that ends one text piece cannot join the next piece into a reference.
  assert.equal(storageToMarkdown('<p>&amp;<span>#60;script&gt;</span></p>').markdown, '&amp;#60;script&gt;');
  assert.equal(storageToMarkdown('<p>&amp;<span>lt;b&gt;</span></p>').markdown, '&amp;lt;b&gt;');
  assert.equal(escapeText('a & b'), 'a & b');
  assert.equal(escapeText('a &'), 'a &amp;');
  // A rule under text in a list item is a blank line away from it, so it is never a setext heading underline.
  assert.equal(storageToMarkdown('<ul><li>text<hr/></li></ul>').markdown, '- text\n\n  ---');
  // Between paragraphs it is still `---`.
  assert.equal(storageToMarkdown('<p>a</p><hr/><p>b</p>').markdown, 'a\n\n---\n\nb');
});

/**
 * Lines that follow a table row and are neither another row nor blank, with container prefixes
 * (indentation, quote markers, list and task markers) set aside and fenced code skipped. GFM runs a
 * table on until a blank line, so any such line would be read as one more row.
 */
function linesAfterTableRows(md: string): string[] {
  const strip = (l: string) => l.replace(/^(?:[ >]+|(?:[-+*]|\d{1,9}[.)])(?: +|$)(?:\[[ x]\] +)?)*/, '');
  const lines = md.split('\n');
  const problems: string[] = [];
  let fence = '';
  for (let k = 0; k < lines.length; k++) {
    const s = strip(lines[k]!);
    const f = /^`{3,}/.exec(s)?.[0];
    if (fence) {
      if (f && f.length >= fence.length && s.trim() === f) fence = '';
      continue;
    }
    if (f && !s.slice(f.length).includes('`')) {
      fence = f;
      continue;
    }
    const next = lines[k + 1];
    if (s.startsWith('|') && next !== undefined && strip(next) !== '' && !strip(next).startsWith('|')) problems.push(next);
  }
  return problems;
}

test('storage: a table is always followed and preceded by a blank line, in every container (sixth review)', () => {
  const T = '<table><tr><th>a</th><th>b</th></tr></table>';
  const S = '&lt;script&gt;alert(1)&lt;/script&gt;';
  // The sixth review's three inputs: the line after the table is a paragraph, and its code is escaped text.
  const exact: [string, string][] = [
    [`<ul><li>${T}<p><code>x|${S}</code></p></li></ul>`, `- | a | b |\n  | --- | --- |\n\n  x|${S}`],
    [`<ul><li>${T}<span><pre>x|&lt;img src=x onerror=alert(1)&gt;</pre></span></li></ul>`, '- | a | b |\n  | --- | --- |\n\n  x|&lt;img src=x onerror=alert(1)&gt;'],
    [`<ol><li>${T}<p>Example: <code>grep -E "a|b" &lt;file&gt;</code></p></li></ol>`, '1. | a | b |\n   | --- | --- |\n\n   Example: grep -E "a|b" &lt;file&gt;'],
    // A table at the end of an item, then the next item; in a quote in an item, then text.
    [`<ul><li>${T}</li><li>next</li></ul>`, '- | a | b |\n  | --- | --- |\n\n- next'],
    [`<ul><li><blockquote>${T}</blockquote>tail</li></ul>`, '- > | a | b |\n  > | --- | --- |\n\n  tail'],
    // Text, then a table, in an item: a blank line before the table too.
    [`<ul><li>intro${T}</li></ul>`, '- intro\n\n  | a | b |\n  | --- | --- |'],
    // A nested list is a blank line away from the item's text too (seventh review).
    ['<ul><li><p>x</p><ul><li>y</li></ul></li></ul>', '- x\n\n  - y'],
  ];
  for (const [x, want] of exact) {
    const r = storageToMarkdown(x);
    assert.equal(r.markdown, want, x);
    assert.equal(r.partial, false, x);
    assert.deepEqual(linesAfterTableRows(r.markdown), [], x);
  }
  const containers: Record<string, (x: string) => string> = {
    ul: (x) => `<ul><li>${x}</li></ul>`,
    ol: (x) => `<ol><li>${x}</li></ol>`,
    quote: (x) => `<blockquote>${x}</blockquote>`,
    panel: (x) => `<ac:structured-macro ac:name="info"><ac:rich-text-body>${x}</ac:rich-text-body></ac:structured-macro>`,
    task: (x) => `<ac:task-list><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>${x}</ac:task-body></ac:task></ac:task-list>`,
    'quote in ul': (x) => `<ul><li><blockquote>${x}</blockquote></li></ul>`,
    'ul in panel': (x) => `<ac:structured-macro ac:name="note"><ac:rich-text-body><ul><li>${x}</li></ul></ac:rich-text-body></ac:structured-macro>`,
  };
  const after: Record<string, string> = {
    code: `<p><code>x|${S}</code></p>`,
    'inline code': `<code>a|&lt;b&gt;</code>`,
    pre: `<pre>x|${S}</pre>`,
    'code macro': `<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[x|<script>alert(1)</script>]]></ac:plain-text-body></ac:structured-macro>`,
    text: 'a | b',
    table: T,
    list: '<ul><li>u</li></ul>',
    quote: '<blockquote><p>q</p></blockquote>',
    heading: '<h2>h</h2>',
    rule: '<hr/>',
  };
  for (const [cname, wrap] of Object.entries(containers)) {
    for (const [aname, a] of Object.entries(after)) {
      for (const x of [wrap(`${T}${a}`), wrap(`${a}${T}`), `${wrap(T)}${a}`]) {
        const md = storageToMarkdown(x).markdown;
        assert.deepEqual(linesAfterTableRows(md), [], `${cname} / ${aname}: ${x}`);
        // Outside a fence, no `<` is left raw: code is a fence on its own lines or escaped text.
        assert.doesNotMatch(activeMarkdown(md), /</, `${cname} / ${aname}: ${md}`);
      }
    }
  }
});

test('storage: inline code is a code span only when it holds none of `|`, `<`, `>`, `&` (sixth review)', () => {
  const cases: [string, string][] = [
    ['<p><code>a_b()</code></p>', '`a_b()`'],
    ['<p><code>a`b</code></p>', '`` a`b ``'],
    ['<p><code>a|b</code></p>', 'a|b'],
    ['<p><code>a &amp;&amp; b</code></p>', 'a && b'],
    ['<p><code>&amp;lt;</code></p>', '&amp;lt;'],
    ['<p><code>x&gt;y *z*</code></p>', 'x&gt;y &#42;z&#42;'],
    // A pre or code macro flattened inline (in a span, a heading, link text, a task) follows the same rule.
    ['<p>s <span><pre>a|b</pre></span></p>', 's  a|b'],
    ['<p>s <span><pre>ab</pre></span></p>', 's  `ab`'],
    ['<h2><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[<b>]]></ac:plain-text-body></ac:structured-macro></h2>', '## &lt;b&gt;'],
    ['<p><a href="https://ok.example/"><pre>a|&lt;b&gt;</pre></a></p>', '[a|&lt;b&gt;](https://ok.example/)'],
    ['<ac:task-list><ac:task><ac:task-status>complete</ac:task-status><ac:task-body><pre>ok</pre><pre>a|b</pre></ac:task-body></ac:task></ac:task-list>', '- [x] `ok` a|b'],
  ];
  for (const [x, want] of cases) {
    const r = storageToMarkdown(x);
    assert.equal(r.markdown, want, x);
    assert.equal(r.partial, false, x);
  }
  // A fence is still a fence where it stands on its own lines.
  assert.equal(storageToMarkdown('<pre>a|&lt;b&gt;</pre>').markdown, '```\na|<b>\n```');
});

test('storage: NUL and other C0 controls are dropped from text, attributes and CDATA; line breaks stay', () => {
  const r = storageToMarkdown(
    '<p>a&#1;b\u0000c\u0007d\te</p><pre>x&#x1f;y\u000bz\tw</pre><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[p\u0000q\r\nr]]></ac:plain-text-body></ac:structured-macro><p><a href="https://e.example/&#2;">l</a></p>',
  );
  assert.equal(r.markdown, 'abcd e\n\n```\nxyz\tw\n```\n\n```\npq\nr\n```\n\n[l](https://e.example/)');
  assert.doesNotMatch(r.markdown, /[\u0000-\u0008\u000b-\u001f]/);
});

test('storage: an image placeholder cannot become a link reference definition (second review)', () => {
  const r = storageToMarkdown('<p><ac:image/>: javascript:alert(1)</p><p>click <ac:image/></p>');
  assert.equal(r.markdown, '&#91;image&#93;: javascript:alert(1)\n\nclick &#91;image&#93;');
  assert.equal(r.partial, false);
  assert.deepEqual(liveMarkup(storageToMarkdown('<p><ac:image/>: https://evil.example/</p><p>click <ac:image/></p>').markdown), []);
});

test('storage: page text is literal at the start of a line too', () => {
  const exact: [string, string][] = [
    ['<p># x</p>', '\\# x'],
    ['<p>a<br/>===</p>', 'a\n\\==='],
    ['<p>a<br/>- b</p>', 'a\n\\- b'],
    ['<p>+ b</p>', '\\+ b'],
    ['<p>* b</p>', '\\* b'],
    ['<p>1. b</p>', '1\\. b'],
    ['<p>a<br/>12) b</p>', 'a\n12\\) b'],
    ['<p>* * *</p>', '\\* * *'],
    ['<p>_ _ _</p>', '\\_ _ _'],
    ['<p>a | b<br/>--|--</p>', 'a | b\n\\--|--'],
    ['<p>a | b<br/>:--|--</p>', 'a | b\n\\:--|--'],
    ['<p>a<br/>&#160;&#160;&#160;&#160;code</p>', 'a\ncode'],
    ['<ul><li>- x<br/># y</li></ul>', '- \\- x\n  \\# y'],
  ];
  for (const [x, want] of exact) {
    assert.equal(storageToMarkdown(x).markdown, want, x);
  }
  const literal = [
    ...exact.map(([x]) => x).filter((x) => x.startsWith('<p>')),
    '<p>&gt; b</p>', '<p>a<br/>---</p>', '<p><b>*</b></p>', '<p><i>_</i></p>', '<p>&#9;&#9;code</p>', '<p>| a |<br/>| :-- |</p>',
    '<p>a<br/>&lt;div&gt;<br/>&lt;script&gt;alert(1)&lt;/script&gt;</p>', '<p>[x]: javascript:alert(1)</p><p>[x]</p>', '<p>[^1]: x</p>',
    '<p>123456789. x<br/>1234567890. y</p>',
  ];
  for (const x of literal) assert.deepEqual(liveMarkup(storageToMarkdown(x).markdown), [], x);
  // The marks this converter writes keep their meaning at the start of a line.
  assert.equal(storageToMarkdown('<p><b>bold</b><br/><i>it</i><br/><s>gone</s></p>').markdown, '**bold**\n_it_\n~~gone~~');
});

test('storage: page text never becomes a bare-URL or email autolink, even split across elements', () => {
  const cases: [string, string][] = [
    ['<p>see https://evil.example/ now</p>', 'see https&#58;//evil.example/ now'],
    ['<p>www.evil.example</p>', 'www&#46;evil.example'],
    ['<p>a@evil.example</p>', 'a&#64;evil.example'],
    ['<p><span>https:</span>//evil.example/</p>', 'https&#58;//evil.example/'],
    ['<p><span>ww</span>w.evil.example</p>', 'www&#46;evil.example'],
    // A GFM autolink runs to the next space or `<`: it would swallow a code span's opening backtick.
    ['<p>https://evil.example/<code>x.y</code></p>', 'https&#58;//evil.example/`x.y`'],
    ['<p>https://evil.example/<code>&lt;script&gt;</code></p>', 'https&#58;//evil.example/&lt;script&gt;'],
  ];
  for (const [x, want] of cases) {
    assert.equal(storageToMarkdown(x).markdown, want, x);
    assert.deepEqual(liveMarkup(storageToMarkdown(x).markdown), [], x);
  }
});

test('storage: code spans stay closed next to each other and next to links', () => {
  // Side by side, two code spans would share one backtick run.
  assert.equal(storageToMarkdown('<p><code>``</code><code>x()</code></p>').markdown, '``` `` ``` `x()`');
  // Code inside link text is plain text: a code span there can stop a renderer from reading the link.
  assert.equal(storageToMarkdown('<p><a href="https://ok.example/">a<code>``</code></a><code>x()</code></p>').markdown, '[a&#96;&#96;](https://ok.example/)`x()`');
  // A link inside a link keeps only its text.
  assert.equal(storageToMarkdown('<p><a href="https://a.example/">x <a href="https://b.example/">t</a></a></p>').markdown, '[x t](https://a.example/)');
});

test('storage: safeHref percent-encodes quotes, backticks and backslashes; an href shown as text is escaped', () => {
  assert.equal(safeHref(`http://a/"x'y\`z`), 'http://a/%22x%27y%60z');
  assert.equal(safeHref('http://a\\'), 'http://a%5C');
  // A backslash can no longer escape the closing parenthesis and pull page text into the destination.
  assert.equal(storageToMarkdown('<p><a href="http://a\\">t</a>more) text</p>').markdown, '[t](http://a%5C)more) text');
  assert.equal(storageToMarkdown('<p><a href="https://e.example/[x]"></a></p>').markdown, '[https&#58;//e.example/&#91;x&#93;](https://e.example/[x])');
});

test('storage: a navigation macro that carries text of its own marks the page partial', () => {
  for (const name of DROPPED_MACROS) {
    assert.equal(storageToMarkdown(`<ac:structured-macro ac:name="${name}"><ac:parameter ac:name="x">1</ac:parameter></ac:structured-macro>`).partial, false, name);
    assert.equal(storageToMarkdown(`<ac:structured-macro ac:name="${name}"><ac:rich-text-body><p>hidden</p></ac:rich-text-body></ac:structured-macro>`).partial, true, name);
    assert.equal(storageToMarkdown(`<ac:structured-macro ac:name="${name}">hidden</ac:structured-macro>`).partial, true, name);
  }
});

test('storage: the output bound is checked while rendering, not only at the end', () => {
  // Nested quotes around many line breaks grow the text at every level; the bound stops it at the level that crosses it.
  const depth = 39;
  const lines = Math.floor((MAX_STORAGE_CHARS - depth * 30) / 6);
  const x = `${'<blockquote>'.repeat(depth)}${'a<br/>'.repeat(lines)}${'</blockquote>'.repeat(depth)}`;
  const started = Date.now();
  assert.throws(() => storageToMarkdown(x), (e: Error) => e instanceof DocsSourceError && e.scope === 'doc');
  assert.ok(Date.now() - started < 10_000, 'stops early');
  // Below the bound the same shape converts.
  assert.ok(storageToMarkdown(`${'<blockquote>'.repeat(3)}${'a<br/>'.repeat(10)}${'</blockquote>'.repeat(3)}`).markdown.startsWith('> > > a'));
  assert.ok(MAX_MARKDOWN_CHARS > 0);
});

/**
 * The lines of converted markdown that are outside every converter fence, container prefixes (quote
 * markers, list and task markers, indentation) set aside. Raw code text is allowed only inside a fence.
 */
function outsideFences(md: string): string[] {
  const strip = (l: string) => l.replace(/^(?:[ >]+|(?:-|\d{1,9}\.)(?: +|$)(?:\[[ x]\] +)?)*/, '');
  const out: string[] = [];
  let fence = '';
  for (const line of md.split('\n')) {
    const s = strip(line);
    const f = /^`{3,}/.exec(s)?.[0];
    if (fence) {
      if (f && f.length >= fence.length && s.trim() === f) fence = '';
      continue;
    }
    if (f && !s.slice(f.length).includes('`')) {
      fence = f;
      continue;
    }
    out.push(s);
  }
  return out;
}

const SCRIPT_PRE = '<pre>&lt;script&gt;alert(1)&lt;/script&gt;</pre>';
const IMG_CODE = '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[<img src=x onerror=alert(1)>]]></ac:plain-text-body></ac:structured-macro>';
const TOC = '<ac:structured-macro ac:name="toc" />';
const INFO = (x: string) => `<ac:structured-macro ac:name="info"><ac:rich-text-body>${x}</ac:rich-text-body></ac:structured-macro>`;

test('storage: an empty list item is dropped, so a nested list after text cannot leave a fence as paragraph text (seventh review)', () => {
  const exact: [string, string][] = [
    // The seventh review's input and its three variants: the empty first item is gone, the list is a blank line below the text.
    [`<ul><li>Steps<ol><li></li><li>${SCRIPT_PRE}</li></ol></li></ul>`, '- Steps\n\n  1. ```\n     <script>alert(1)</script>\n     ```'],
    [`<ul><li>Steps<ol><li><br/></li><li>${IMG_CODE}</li></ol></li></ul>`, '- Steps\n\n  1. ```\n     <img src=x onerror=alert(1)>\n     ```'],
    [`<ol><li>See<ol><li>${TOC}</li><li>${SCRIPT_PRE}</li></ol></li></ol>`, '1. See\n\n   1. ```\n      <script>alert(1)</script>\n      ```'],
    [INFO(`<ul><li>x<ol><li></li><li>${SCRIPT_PRE}</li></ol></li></ul>`), '> **Info**\n>\n> - x\n>\n>   1. ```\n>      <script>alert(1)</script>\n>      ```'],
    // The unordered variant (an empty `- ` under text was a setext underline): the same.
    [`<ul><li>x|y<ul><li></li><li>${SCRIPT_PRE}</li></ul></li></ul>`, '- x|y\n\n  - ```\n    <script>alert(1)</script>\n    ```'],
    // Whitespace, an empty paragraph, a lone `&nbsp;`: nothing to show, so no item. Numbering counts what is written.
    ['<ol><li> </li><li><p></p></li><li>&nbsp;</li><li>a</li><li></li><li>b</li></ol>', '1. a\n2. b'],
    // A list of nothing but empty items is no block at all; neither is a task list of empty tasks.
    ['<p>a</p><ul><li></li><li><br/></li></ul><p>b</p>', 'a\n\nb'],
    ['<p>a</p><ac:task-list><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body> </ac:task-body></ac:task><ac:task><ac:task-status>complete</ac:task-status><ac:task-body>t</ac:task-body></ac:task></ac:task-list>', 'a\n\n- [x] t'],
    // An empty panel keeps its label, an empty quote is dropped.
    [`${INFO('')}<blockquote><p></p></blockquote><p>z</p>`, '> **Info**\n\nz'],
  ];
  for (const [x, want] of exact) {
    const r = storageToMarkdown(x);
    assert.equal(r.markdown, want, x);
    assert.equal(r.partial, false, x);
    assert.equal(fenceProblem(r.markdown), undefined, x);
    for (const line of outsideFences(r.markdown)) assert.doesNotMatch(line, /</, `${x}\n${r.markdown}`);
  }
});

test('storage: the fence invariant fails closed on hand-built bad output, and accepts the converter\'s shapes (seventh review)', () => {
  const bad: [string, string][] = [
    // The seventh review's output at the old head: an empty first item, so the "fence" is paragraph text.
    ['- Steps\n  1. \n  2. ```\n     <script>alert(1)</script>\n     ```', 'empty list item'],
    // A fence right under paragraph text, at the top and in every container.
    ['text\n```\n<b>\n```', 'fence that does not follow'],
    ['- text\n  ```\n  <b>\n  ```', 'fence that does not follow'],
    ['> text\n> ```\n> <b>\n> ```', 'fence that does not follow'],
    // A nested list right under text (no blank line), even with a first item that has content.
    ['- Steps\n  1. a\n  2. ```\n     x\n     ```', 'list that does not follow'],
    // A fence whose code leaves its container, or that never closes, or whose closer has the wrong prefix.
    ['- ```\n  a\nb\n  ```', 'leaves its container'],
    ['> ```\n> a\n\n> ```', 'leaves its container'],
    ['```\na', 'never closes'],
    ['- ```\n  a\n```', 'leaves its container'],
    ['````\na\n```', 'never closes'],
    // A lazy continuation line, an indented content line, an empty bullet item.
    ['> a\nb', 'lazy continuation'],
    ['- a\n\n     ```\n     x\n     ```', 'indented past'],
    ['a\n\n- \n- b', 'empty list item'],
  ];
  for (const [md, reason] of bad) assert.match(fenceProblem(md) ?? 'none', new RegExp(reason), md);
  const good = [
    '```\n<b>\n```',
    'a\n\n```\nx\n```\n\nb',
    '- ```\n  x\n\n  y\n  ```\n- b',
    '- a\n\n  1. ```\n     x\n     ```\n  2. b\n- c',
    '> **Info**\n>\n> - x\n>\n>   1. ```\n>      x\n>      ```',
    '- > ```\n  > x\n  > ```\n\n  tail',
    '````\n```\n````',
    '1. a\n2. b\n3. c\n4. d\n5. e\n6. f\n7. g\n8. h\n9. i\n10. ```\n    x\n    ```',
    '- [ ] a\n- [x] b',
    '| a | b |\n| --- | --- |\n\n```\nx\n```',
  ];
  for (const md of good) assert.equal(fenceProblem(md), undefined, md);
  // Wired in: storageToMarkdown runs the check on every page and throws a `doc`-scope error when it fails.
  const src = readFileSync(join(REPO, 'src', 'docs', 'confluence-storage.ts'), 'utf8');
  assert.match(src, /if \(fenceProblem\(markdown\) !== undefined\) \{\n\s*throw new DocsSourceError\([^)]*'doc'\);/);
});

test('storage: every nesting of list, ordered list, quote, panel and task up to depth 4, with empty items and code in every position, keeps code in a fence (seventh review)', () => {
  const leads = ['', ' ', '<br/>', '<p></p>', TOC, 'text', '<p>text</p>'];
  const codes = [SCRIPT_PRE, IMG_CODE];
  type Wrap = (x: string, lead: string) => string;
  const containers: Record<string, Wrap> = {
    ul: (x, lead) => `<ul><li>${lead}</li><li>${lead}${x}</li></ul>`,
    ol: (x, lead) => `<ol><li>${lead}</li><li>${lead}${x}</li></ol>`,
    quote: (x, lead) => `<blockquote>${lead}${x}</blockquote>`,
    panel: (x, lead) => INFO(`${lead}${x}`),
    task: (x, lead) => `<ac:task-list><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>${lead}</ac:task-body></ac:task><ac:task><ac:task-status>complete</ac:task-status><ac:task-body>${lead}${x}</ac:task-body></ac:task></ac:task-list>`,
  };
  const names = Object.keys(containers);
  const positions = (c: string) => [c, `text${c}`, `${c}text`, `${c}${c}`];
  let count = 0;
  const visit = (path: string[]) => {
    if (path.length) {
      for (let p = 0; p < 4; p++) {
        // Leads and code rotate with the shape, so every lead meets every depth and container.
        let x = positions(codes[(count + p) % codes.length]!)[p]!;
        for (let d = path.length - 1; d >= 0; d--) x = containers[path[d]!]!(x, leads[(count + d + p) % leads.length]!);
        const r = storageToMarkdown(x);
        assert.equal(r.partial, false, x);
        assert.equal(fenceProblem(r.markdown), undefined, x);
        for (const line of outsideFences(r.markdown)) assert.doesNotMatch(line, /</, `${x}\n${r.markdown}`);
        count++;
      }
    }
    if (path.length < 4) for (const n of names) visit([...path, n]);
  };
  visit([]);
  assert.equal(count, 4 * (5 + 25 + 125 + 625));
});

test('storage: malformed markup, too much input or too deep nesting makes that page unreadable, not empty', () => {
  const unreadable = (x: string) => assert.throws(() => storageToMarkdown(x), (e: Error) => e instanceof DocsSourceError && e.scope === 'doc', x.slice(0, 60));
  for (const x of ['<p>unclosed', '<p></div>', '</p>', '<p a=b>x</p>', '<p a="1" a="2">x</p>', '<p a="<">x</p>', 'a & b', '&#0;', '&#xD800;', '&#99999999;', '&;', '&1x;', '< p>x</p>', '<!-- open', '<![CDATA[ open', '<!DOCTYPE html>', '<?xml version="1.0"?>', '<p']) unreadable(x);
  unreadable('x'.repeat(MAX_STORAGE_CHARS + 1));
  assert.doesNotThrow(() => storageToMarkdown(`${'<div>'.repeat(MAX_STORAGE_DEPTH)}x${'</div>'.repeat(MAX_STORAGE_DEPTH)}`));
  unreadable(`${'<div>'.repeat(MAX_STORAGE_DEPTH + 1)}x${'</div>'.repeat(MAX_STORAGE_DEPTH + 1)}`);
  // Inputs near the size limit that would make a backtracking parser crawl finish quickly.
  const near = MAX_STORAGE_CHARS - 100;
  const started = Date.now();
  for (const x of ['<'.repeat(near), '&'.repeat(near), `<p a="${'x'.repeat(near)}`, `<p${' a="1"'.repeat(near / 8)}>`, `${'<br/>'.repeat(near / 5)}`, `<p>${' \n'.repeat(near / 2)}</p>`, `<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[${'`'.repeat(near - 200)}]]></ac:plain-text-body></ac:structured-macro>`]) {
    try {
      storageToMarkdown(x);
    } catch (e) {
      assert.ok(e instanceof DocsSourceError);
    }
  }
  assert.ok(Date.now() - started < 10_000, 'bounded work on large input');
});

// ---- Acceptance: import through the command, with provenance, counts and local ids only

test('cli: --source confluence --space imports a space with provenance; a second run changes nothing; output is counts and local ids only', async () => {
  const dataDir = join(tmp('cli'), 'db');
  const imp = await run({ 'data-dir': dataDir });
  assert.equal(imp.code, EXIT_PARTIAL, imp.text);
  assert.match(imp.text, /^docs import \(confluence\): 6 listed, 5 added, 0 changed, 0 unchanged, 1 in trash skipped$/m);
  assert.match(imp.text, /added \(local ids\): 1, 2, 3, 4, 5$/m);
  assert.match(imp.text, /new, imported in part and marked truncated \(local ids\): 5$/m);
  const again = await run({ 'data-dir': dataDir });
  assert.match(again.text, /6 listed, 0 added, 0 changed, 4 unchanged, 1 in trash skipped$/m);
  assert.match(again.text, /kept as stored, the new read was partial \(local ids\): 5$/m);
  const rooted = await run({ 'data-dir': dataDir, root: ROOT });
  assert.match(rooted.text, /6 listed, 0 added, 0 changed, 3 unchanged, 0 in trash skipped, 2 outside the root$/m);
  for (const r of [imp, again, rooted]) holdsNoSecret(r.text, ['Handbook', 'Deploy', 'Release day', 'Tuesday', 'example.invalid', 'c2Vjb25k']);

  const db2 = await openEmbedded(dataDir);
  try {
    const rows = (await db2.query<Record<string, unknown>>(`SELECT id, path, source, source_id, source_url, source_version, source_edited_at::text AS edited, truncated, title, body FROM sot_docs ORDER BY id`)).rows;
    assert.deepEqual(rows.map((r) => [r.source, r.source_id, r.path, r.truncated]), [
      ['confluence', '9100001', 'confluence/9100001', false],
      ['confluence', '9100002', 'confluence/9100002', false],
      ['confluence', '9100003', 'confluence/9100003', false],
      ['confluence', '9100004', 'confluence/9100004', false],
      ['confluence', '9100005', 'confluence/9100005', true],
    ]);
    for (const r of rows) {
      assert.equal(r.source_url, `${ORIGIN}/wiki/spaces/${SPACE}/pages/${r.source_id as string}/${MARKER}`);
      assert.match(String(r.source_version), /^[0-9]+$/);
      assert.ok(r.edited);
    }
    assert.match(String(rows[1]!.body), /^Release day: Tuesday$/m);
    assert.match(String(rows[2]!.body), /^- \[x\] Run the tests$/m);
    assert.doesNotMatch(String(rows[0]!.body), /toc/);
  } finally {
    await db2.close();
  }
  assert.deepEqual(globalFetchCalls, []);
});

test('import: a changed version updates its row in place; an archived page is skipped and never blanks a stored row', async () => {
  await fresh();
  await importDocs(db, source(), { now: NOW });
  const before = await rowsOf();
  const edited = { ...page('9100002'), version: { number: 9, createdAt: '2026-12-01T00:00:00.000Z' }, body: { storage: { representation: 'storage', value: '<p>Release day: Thursday</p>' } } };
  const s = await importDocs(db, source(fake({ '/wiki/api/v2/pages/9100002': { body: edited } })), { now: NOW });
  assert.deepEqual([s.changed, s.added], [[2], []]);
  const after = await rowsOf();
  assert.equal(after[1]!.body, 'Release day: Thursday');
  assert.equal(after[1]!.source_version, '9');
  assert.deepEqual(after.filter((r) => r.id !== 2), before.filter((r) => r.id !== 2));
  // A stored page archived later is skipped on read, and its row is kept as it was.
  const archived = { ...page('9100003'), status: 'archived' };
  const t = await importDocs(db, source(fake({ '/wiki/api/v2/pages/9100003': { body: archived } })), { now: NOW });
  assert.equal(t.skippedTrashed, 2);
  assert.deepEqual((await rowsOf())[2], after[2]);
  // A listing entry with a status that is not known ends the run with nothing written.
  await assert.rejects(importDocs(db, source(fake({ [LISTING]: { body: { results: [{ id: '9100001', status: 'historical' }] } } })), { now: NOW }), (e: Error) => e instanceof DocsSourceError && e.scope === 'run');
  assert.equal(isPartial(t), true, 'the jira page is still partial');
});

test('cli: failures and bad arguments print nothing private and write nothing', async () => {
  const dataDir = join(tmp('cli-fail'), 'db');
  const body = { message: `Unauthorized ${TOKEN} ${MARKER} ${EMAIL}` };
  const cases: Record<string, Override>[] = [
    { '*': { status: 401, body } },
    { '*': { status: 403, body } },
    { '/wiki/api/v2/spaces': { status: 404, body } },
    { [LISTING]: { status: 429, body } },
    { [LISTING]: { status: 500, body } },
    { [LISTING]: { throws: new TypeError(`fetch failed ${TOKEN} ${SITE}`) } },
    { [LISTING]: { throws: Object.assign(new Error(`aborted ${SITE}`), { name: 'TimeoutError' }) } },
    { [LISTING]: { body: `<html>${MARKER}</html>` } },
    { '/wiki/api/v2/spaces': { status: 302, headers: { Location: `https://example.com/${MARKER}` } } },
  ];
  for (const overrides of cases) {
    const r = await run({ 'data-dir': dataDir }, fake(overrides));
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /^error: Confluence /m);
    holdsNoSecret(r.text, ['Unauthorized', 'example.com']);
  }
  const none = await run({ 'data-dir': dataDir }, fake(), {});
  assert.match(none.text, /is not set/);
  assert.equal(none.calls.length, 0);

  const secret = 'pasted-secret-value';
  const args: [Parameters<typeof docsCommand>[2], RegExp][] = [
    [{ 'data-dir': dataDir, space: undefined }, /needs --space KEY/],
    [{ 'data-dir': dataDir, space: `${secret} x` }, /needs --space KEY/],
    [{ 'data-dir': dataDir, root: secret }, /--root takes a Confluence page id/],
    [{ 'data-dir': dataDir, 'site-env': secret }, /NAME of an environment variable/],
    [{ 'data-dir': dataDir, 'email-env': `${secret}@x` }, /NAME of an environment variable/],
    [{ 'data-dir': dataDir, 'token-env': TOKEN }, /NAME of an environment variable/],
    [{ 'data-dir': dataDir, source: secret }, /--source takes notion or confluence/],
    [{ 'data-dir': dataDir, source: 'notion' }, /are for --source confluence/],
  ];
  for (const [flags, expected] of args) {
    const r = await run(flags);
    assert.equal(r.code, 1);
    assert.match(r.text, expected);
    holdsNoSecret(r.text, [secret]);
    assert.equal(r.calls.length, 0);
  }
  const db2 = await openEmbedded(dataDir);
  try {
    assert.equal((await db2.query(`SELECT 1 FROM sot_docs`)).rows.length, 0, 'nothing was written by a failed import');
  } finally {
    await db2.close();
  }
});

// ---- The guide, the source file and the decision record say what was assumed

test('docs: the guide, the source file and the decision record say "community package only, not verified live" and list every assumption', () => {
  const guide = readFileSync(join(REPO, 'docs', 'docs-connector.md'), 'utf8');
  const src = readFileSync(join(REPO, 'src', 'docs', 'confluence.ts'), 'utf8');
  const decisions = readdirSync(join(REPO, 'docs', 'decisions')).filter((f) => /confluence/.test(f));
  assert.equal(decisions.length, 1);
  const decision = readFileSync(join(REPO, 'docs', 'decisions', decisions[0]!), 'utf8');
  for (const text of [guide, src, decision]) assert.match(text, /community package only, not verified live/i);
  for (const text of [guide, src]) {
    for (const topic of [/endpoints/i, /site/i, /authentication/i, /space lookup/i, /paging/i, /page object/i, /storage format/i, /root-page narrowing/i, /archived/i, /rate limits/i, /error codes/i, /scopes/i]) assert.match(text, topic);
  }
  assert.ok(guide.includes(CONFLUENCE_TOKEN_ENV));
  assert.match(guide, /## Confluence/);
  // No message in the source is built from a variable's name or a value the caller passed.
  assert.doesNotMatch(src, /DocsSourceError\(`[^`]*\$\{(?!TIMEOUT_MS|s\}|VARS|timedOut)/);
  // Every fixture id is invented.
  for (const f of readdirSync(FIXTURES).filter((n) => n.startsWith('page-'))) assert.match(f, /^page-91000[0-9]{2}\.json$/);
});

test('no test in this file reached the network', () => {
  assert.deepEqual(globalFetchCalls, []);
});
