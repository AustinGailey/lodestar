import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadChannelAdapter } from '../src/channels/adapters.ts';
import { LINKEDIN_API_VERSION, linkedinAdapter, linkedinConfigErrors, organizationUrn } from '../src/channels/linkedin.ts';
import { readChannel } from '../src/channels/monitor.ts';
import { CHANNELS_FILE, addChannel, loadChannels } from '../src/channels/registry.ts';
import type { AdapterConfig, Channel } from '../src/channels/types.ts';

const TOKEN = 'AQX-not-a-real-token-0123456789';
const ENV = { LINKEDIN_ACCESS_TOKEN: TOKEN };
const URN = 'urn%3Ali%3Aorganization%3A2414183';
const config = (over: Record<string, unknown> = {}): AdapterConfig => ({ use: 'linkedin', organization: '2414183', token_env: 'LINKEDIN_ACCESS_TOKEN', ...over });
const chan = (over: Partial<Channel> = {}): Channel => ({ id: 'linkedin-acme-tea', platform: 'linkedin', handle: 'acme-tea', purpose: 'Talk tea with wholesale buyers', owner: 'human', status: 'live', adapter: config(), ...over });
const ctx = (env: NodeJS.ProcessEnv = ENV) => ({ env, repo: '/nowhere' });

// The sample responses in LinkedIn's documentation (see the links at the top of src/channels/linkedin.ts).
const NETWORK = { firstDegreeSize: 219145 };
const SHARES = {
  paging: { count: 10, start: 0 },
  elements: [
    {
      totalShareStatistics: { uniqueImpressionsCount: 9327, clickCount: 109276, engagement: 0.007549471334119487, likeCount: 52, commentCount: 70, shareCount: 0, impressionCount: 14490816 },
      organizationalEntity: 'urn:li:organization:2414183',
    },
  ],
};
const POSTS = {
  paging: { start: 0, count: 10, links: [] },
  elements: [
    {
      lifecycleState: 'PUBLISHED',
      lastModifiedAt: 1634817395768,
      visibility: 'PUBLIC',
      publishedAt: 1634817394721,
      author: 'urn:li:organization:2414183',
      distribution: { feedDistribution: 'MAIN_FEED', thirdPartyDistributionChannels: [] },
      content: {},
      lifecycleStateInfo: { isEditedByAuthor: false },
      isReshareDisabledByAuthor: false,
      createdAt: 1634817394721,
      id: 'urn:li:share:6856921137721544704',
      commentary: '',
    },
  ],
};

type Reply = { status?: number; body?: unknown; text?: string; throws?: Error };
interface Call {
  url: URL;
  method: string;
  headers: Headers;
  redirect?: string;
  signal?: AbortSignal | null;
}

/** A fetch that contacts nothing: it records each request and answers by path. */
function fake(replies: { network?: Reply; shares?: Reply; posts?: Reply } = {}) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    calls.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers), redirect: init.redirect, signal: init.signal });
    const r = url.pathname.startsWith('/rest/networkSizes/') ? (replies.network ?? { body: NETWORK }) : url.pathname === '/rest/organizationalEntityShareStatistics' ? (replies.shares ?? { body: SHARES }) : url.pathname === '/rest/posts' ? (replies.posts ?? { body: POSTS }) : { status: 404 };
    if (r.throws) throw r.throws;
    const status = r.status ?? 200;
    // An error body that repeats the token: it must never reach an error message.
    return new Response(r.text ?? JSON.stringify(r.body ?? { message: `denied for ${TOKEN}`, status }), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetch: impl as typeof fetch };
}

const all = (reply: Reply) => ({ network: reply, shares: reply, posts: reply });
async function failure(replies: Parameters<typeof fake>[0], env: NodeJS.ProcessEnv = ENV, cfg = config()): Promise<string> {
  const f = fake(replies);
  try {
    await linkedinAdapter(cfg, { fetch: f.fetch }).read!(chan(), ctx(env));
  } catch (e) {
    const message = (e as Error).message;
    assert.ok(!message.includes(TOKEN), 'the token is never in an error');
    assert.ok(!/Bearer|denied for/.test(message), 'no header and no response body in an error');
    assert.ok(!message.includes('\n'), 'one line');
    return message;
  }
  throw new Error('expected the read to fail');
}

test('organizationUrn: a number, digits, or a full URN', () => {
  assert.equal(organizationUrn(12345678), 'urn:li:organization:12345678');
  assert.equal(organizationUrn('12345678'), 'urn:li:organization:12345678');
  assert.equal(organizationUrn('urn:li:organization:12345678'), 'urn:li:organization:12345678');
  for (const bad of ['', 'acme-tea', '12 34', 'urn:li:person:123', 'urn:li:organization:', '123/../x', -5, 1.5, 0, null, undefined, {}]) assert.equal(organizationUrn(bad), null, String(bad));
});

test('read: three GET requests to api.linkedin.com with the versioned headers', async () => {
  const f = fake();
  const adapter = linkedinAdapter(config(), { fetch: f.fetch });
  assert.equal(adapter.name, 'linkedin');
  assert.equal(adapter.publish, undefined, 'it only reads');
  assert.deepEqual(Object.keys(adapter).sort(), ['name', 'read']);
  await adapter.read!(chan(), ctx());
  assert.deepEqual(
    f.calls.map((c) => c.url.pathname + c.url.search).sort(),
    [`/rest/networkSizes/${URN}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`, `/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${URN}`, `/rest/posts?q=author&author=${URN}&count=10&sortBy=CREATED`].sort(),
  );
  for (const c of f.calls) {
    assert.equal(c.url.origin, 'https://api.linkedin.com');
    assert.equal(c.method, 'GET');
    assert.equal(c.headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(c.headers.get('linkedin-version'), LINKEDIN_API_VERSION);
    assert.equal(c.headers.get('x-restli-protocol-version'), '2.0.0');
    assert.equal(c.redirect, 'manual');
    assert.ok(c.signal instanceof AbortSignal, 'every request has a timeout');
    assert.ok(!c.url.href.includes(TOKEN), 'the token is never in a URL');
  }
  assert.match(LINKEDIN_API_VERSION, /^20\d{4}$/);
});

test('read: the organization may be a number or a URN, and the version can be set', async () => {
  for (const organization of [2414183, 'urn:li:organization:2414183']) {
    const f = fake();
    await linkedinAdapter(config({ organization, version: 202610 }), { fetch: f.fetch }).read!(chan(), ctx());
    assert.ok(f.calls.some((c) => c.url.pathname === `/rest/networkSizes/${URN}`));
    assert.ok(f.calls.every((c) => c.headers.get('linkedin-version') === '202610'));
  }
});

test('read: the documented sample responses become a reading', async () => {
  const f = fake();
  const reading = await linkedinAdapter(config(), { fetch: f.fetch }).read!(chan(), ctx());
  assert.deepEqual(reading, { followers: 219145, engagementRate: 0.007549471334119487, impressions: 14490816, lastPostAt: '2021-10-21T11:56:34.721Z' });
});

test('read: a number LinkedIn did not give is left out, never guessed', async () => {
  const f = fake({
    network: { body: { firstDegreeSize: '219145' } },
    shares: { body: { elements: [{ totalShareStatistics: { engagement: -1, likeCount: 5 } }] } },
    posts: { body: { elements: [] } },
  });
  assert.deepEqual(await linkedinAdapter(config(), { fetch: f.fetch }).read!(chan(), ctx()), {});
  const empty = fake({ network: { body: {} }, shares: { body: { elements: [] } }, posts: { body: {} } });
  assert.deepEqual(await linkedinAdapter(config(), { fetch: empty.fetch }).read!(chan(), ctx()), {});
});

test('read: the last post is the newest published one; drafts and failed posts do not count', async () => {
  const f = fake({
    posts: {
      body: {
        elements: [
          { lifecycleState: 'DRAFT', createdAt: 1700000900000 },
          { lifecycleState: 'PUBLISH_FAILED', createdAt: 1700000800000, publishedAt: 1700000800000 },
          { lifecycleState: 'PUBLISHED', createdAt: 1700000000000 },
          { lifecycleState: 'PUBLISHED', createdAt: 1600000000000, publishedAt: 1700000500000 },
          { lifecycleState: 'PUBLISHED', publishedAt: 'yesterday' },
          null,
        ],
      },
    },
  });
  const reading = await linkedinAdapter(config(), { fetch: f.fetch }).read!(chan(), ctx());
  assert.equal(reading.lastPostAt, new Date(1700000500000).toISOString());
});

test('read: one failed metric keeps the others and leaves a note', async () => {
  const denied = fake({ network: { status: 403 } });
  const a = await linkedinAdapter(config(), { fetch: denied.fetch }).read!(chan(), ctx());
  assert.deepEqual(a, { engagementRate: 0.007549471334119487, impressions: 14490816, lastPostAt: '2021-10-21T11:56:34.721Z', note: 'followers not read: HTTP 403' });

  const two = fake({ shares: { status: 500 }, posts: { throws: new TypeError(`fetch failed for Bearer ${TOKEN}`) } });
  const b = await linkedinAdapter(config(), { fetch: two.fetch }).read!(chan(), ctx());
  assert.deepEqual(b, { followers: 219145, note: 'engagement not read: HTTP 500; last post not read: network error' });

  // A redirect is not followed, and a body that is not JSON is not read as numbers.
  const odd = fake({ network: { status: 302 }, shares: { text: '<html>maintenance</html>' } });
  const c = await linkedinAdapter(config(), { fetch: odd.fetch }).read!(chan(), ctx());
  assert.deepEqual(c, { lastPostAt: '2021-10-21T11:56:34.721Z', note: 'followers not read: HTTP 302; engagement not read: unexpected response' });
  for (const r of [a, b, c]) assert.ok(!JSON.stringify(r).includes(TOKEN));
});

test('read: a missing token names the variable and sends nothing', async () => {
  for (const env of [{}, { LINKEDIN_ACCESS_TOKEN: '' }, { LINKEDIN_ACCESS_TOKEN: '   ' }]) {
    const f = fake();
    await assert.rejects(linkedinAdapter(config(), { fetch: f.fetch }).read!(chan(), ctx(env)), { message: 'environment variable LINKEDIN_ACCESS_TOKEN is not set; a human sets it where `lodestar channels check` runs' });
    assert.equal(f.calls.length, 0);
  }
  const f = fake();
  const odd = 'two words\nand a line';
  await assert.rejects(linkedinAdapter(config(), { fetch: f.fetch }).read!(chan(), ctx({ LINKEDIN_ACCESS_TOKEN: odd })), (e: Error) => /LINKEDIN_ACCESS_TOKEN does not look like/.test(e.message) && !e.message.includes('two words'));
  assert.equal(f.calls.length, 0);
});

test('read: a refused token, a missing scope and a rate limit each say what to do', async () => {
  const refused = await failure(all({ status: 401 }));
  assert.match(refused, /LINKEDIN_ACCESS_TOKEN/);
  assert.match(refused, /expired/);
  assert.match(refused, /60 days/);
  assert.match(refused, /[Cc]reate a new one/);

  const denied = await failure(all({ status: 403 }));
  assert.match(denied, /LINKEDIN_ACCESS_TOKEN/);
  assert.match(denied, /rw_organization_admin/);
  assert.match(denied, /r_organization_social/);

  const limited = await failure(all({ status: 429 }));
  assert.match(limited, /LINKEDIN_ACCESS_TOKEN/);
  assert.match(limited, /rate limit/);
  assert.match(limited, /later/);

  assert.equal(await failure(all({ status: 500 })), 'LinkedIn read failed: HTTP 500');
  assert.equal(await failure(all({ throws: new TypeError(`fetch failed: Bearer ${TOKEN}`) })), 'LinkedIn read failed: network error');
  assert.equal(await failure(all({ throws: Object.assign(new Error('aborted'), { name: 'TimeoutError' }) })), 'LinkedIn read failed: no answer in 20s');
  assert.equal(await failure({ network: { status: 500 }, shares: { status: 404 }, posts: { text: 'not json' } }), 'LinkedIn read failed: HTTP 500, HTTP 404, unexpected response');
});

test('read: a broken entry fails before anything is sent, without echoing a value', async () => {
  const f = fake();
  const secret = 'AQX-pasted-secret-value';
  await assert.rejects(linkedinAdapter({ use: 'linkedin', organization: secret, token_env: secret }, { fetch: f.fetch }).read!(chan(), ctx()), (e: Error) => /adapter\.organization/.test(e.message) && /adapter\.token_env/.test(e.message) && !e.message.includes(secret));
  assert.equal(f.calls.length, 0);
});

test('linkedinConfigErrors: what an entry must have', () => {
  assert.deepEqual(linkedinConfigErrors(config()), []);
  assert.deepEqual(linkedinConfigErrors(config({ organization: 12345678, version: '202610' })), []);
  assert.deepEqual(linkedinConfigErrors(config({ version: 202611 })), []);
  assert.equal(linkedinConfigErrors({ use: 'linkedin' }).length, 2);
  assert.match(linkedinConfigErrors(config({ organization: undefined }))[0]!, /^adapter\.organization is required/);
  assert.match(linkedinConfigErrors(config({ organization: 'acme-tea' }))[0]!, /^adapter\.organization must be the numeric id/);
  assert.match(linkedinConfigErrors(config({ token_env: undefined }))[0]!, /^adapter\.token_env is required/);
  for (const version of ['2026-10', '202613', '20261', 'latest', 2026, true]) assert.match(linkedinConfigErrors(config({ version }))[0]!, /^adapter\.version must be/, String(version));
});

test('registry: lodestar validate accepts a good linkedin entry and rejects a bad one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-linkedin-'));
  const entry = (id: string, adapter: string) => `  - { id: ${id}, platform: linkedin, handle: acme-tea, purpose: Talk tea with wholesale buyers, owner: human, status: planned, adapter: ${adapter} }\n`;
  const write = (...entries: string[]) => writeFileSync(join(dir, CHANNELS_FILE), `channels:\n${entries.join('')}`);

  write(entry('li-a', '{ use: linkedin, organization: "12345678", token_env: LINKEDIN_ACCESS_TOKEN, version: "202610" }'), entry('li-b', '{ use: linkedin, organization: 12345678, token_env: LINKEDIN_ACCESS_TOKEN, version: 202610 }'));
  // Two entries for one page share a handle; only that cross-check speaks.
  assert.deepEqual(loadChannels(dir).errors, [`${CHANNELS_FILE}: channel li-b: same linkedin handle as li-a (acme-tea)`]);
  write(entry('li-a', '{ use: linkedin, organization: "urn:li:organization:12345678", token_env: LINKEDIN_ACCESS_TOKEN }'));
  assert.deepEqual(loadChannels(dir).errors, []);

  const errorsOf = (adapter: string) => {
    write(entry('li-a', adapter));
    return loadChannels(dir).errors;
  };
  assert.deepEqual(errorsOf('linkedin'), [
    `${CHANNELS_FILE}: channel li-a: adapter.organization is required: the numeric id of the LinkedIn page`,
    `${CHANNELS_FILE}: channel li-a: adapter.token_env is required: the name of the environment variable that holds the access token`,
  ]);
  assert.match(errorsOf('{ use: linkedin, token_env: LINKEDIN_ACCESS_TOKEN }').join('\n'), /li-a: adapter\.organization is required/);
  assert.match(errorsOf('{ use: linkedin, organization: 12345678 }').join('\n'), /li-a: adapter\.token_env is required/);
  assert.match(errorsOf('{ use: linkedin, organization: 12345678, token_env: LINKEDIN_ACCESS_TOKEN, version: "2026-10" }').join('\n'), /li-a: adapter\.version must be/);
  // A secret pasted in the wrong place is refused and never repeated.
  const secret = 'AQX-pasted-secret-value';
  for (const adapter of [`{ use: linkedin, organization: "${secret}", token_env: LINKEDIN_ACCESS_TOKEN }`, `{ use: linkedin, organization: 12345678, token_env: "${secret}" }`, `{ use: linkedin, organization: 12345678, token_env: LINKEDIN_ACCESS_TOKEN, version: "${secret}" }`]) {
    const errors = errorsOf(adapter);
    assert.equal(errors.length, 1, adapter);
    assert.ok(!errors[0]!.includes(secret));
  }
  // Other adapters are not held to linkedin's rules.
  assert.deepEqual(errorsOf('mock'), []);

  writeFileSync(join(dir, CHANNELS_FILE), 'channels: []\n');
  assert.throws(() => addChannel(dir, { platform: 'linkedin', purpose: 'Talk tea', owner: 'human', id: 'li-new', adapter: { use: 'linkedin', organization: 12345678 } }), /adapter\.token_env is required/);
  assert.equal(addChannel(dir, { platform: 'linkedin', purpose: 'Talk tea', owner: 'human', id: 'li-new', adapter: config() }).id, 'li-new');
});

test('loadChannelAdapter: `linkedin` is built in', async () => {
  const adapter = await loadChannelAdapter('/nowhere', chan());
  assert.equal(adapter?.name, 'linkedin');
  assert.equal(typeof adapter?.read, 'function');
  assert.equal(adapter?.publish, undefined);
  assert.equal(adapter?.dryRun, undefined);
});

test('readChannel: a check with no token is a failed snapshot that names the variable, and contacts nothing', async () => {
  // readChannel takes no fetch, so only the path that stops before any request runs through it.
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    throw new Error('the network is off in tests');
  }) as typeof fetch;
  try {
    const snap = await readChannel('/nowhere', chan(), 'buddy-a', { env: {}, now: Date.parse('2026-12-15T06:30:00.000Z') });
    assert.equal(snap?.ok, false);
    assert.equal(snap?.adapter, 'linkedin');
    assert.equal(snap?.platform, 'linkedin');
    assert.equal(snap?.error, 'environment variable LINKEDIN_ACCESS_TOKEN is not set; a human sets it where `lodestar channels check` runs');
    assert.equal(sent, 0);

    // With a token, the built-in adapter uses the global fetch: here a stand-in that answers as LinkedIn documents.
    const f = fake({ posts: { status: 403 } });
    globalThis.fetch = f.fetch;
    const ok = await readChannel('/nowhere', chan(), 'buddy-a', { env: ENV, now: Date.parse('2026-12-15T06:30:00.000Z') });
    assert.equal(ok?.ok, true);
    assert.deepEqual(ok?.reading, { followers: 219145, engagementRate: 0.007549471334119487, impressions: 14490816, note: 'last post not read: HTTP 403' });
    assert.ok(f.calls.length === 3 && f.calls.every((c) => c.url.origin === 'https://api.linkedin.com' && c.method === 'GET'));

    globalThis.fetch = fake(all({ status: 401 })).fetch;
    const refused = await readChannel('/nowhere', chan(), 'buddy-a', { env: ENV });
    assert.equal(refused?.ok, false);
    assert.match(refused!.error!, /LinkedIn refused the token in LINKEDIN_ACCESS_TOKEN/);
    assert.ok(!JSON.stringify(refused).includes(TOKEN));
  } finally {
    globalThis.fetch = real;
  }
});
