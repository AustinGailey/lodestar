import { test } from 'node:test';
import assert from 'node:assert/strict';
import { META_API_ORIGIN, META_API_VERSION, facebookAdapter, facebookConfigErrors, instagramAdapter, instagramConfigErrors } from '../src/channels/meta.ts';
import type { AdapterConfig, Channel, ChannelAdapter } from '../src/channels/types.ts';

const TOKEN = 'EAAB-not-a-real-token-0123456789';
const ENV = { META_ACCESS_TOKEN: TOKEN };
const IG_ID = '17841405822304914';
const PAGE_ID = '104567890123456';
const V = META_API_VERSION;
const igConfig = (over: Record<string, unknown> = {}): AdapterConfig => ({ use: 'instagram', account: IG_ID, token_env: 'META_ACCESS_TOKEN', ...over });
const fbConfig = (over: Record<string, unknown> = {}): AdapterConfig => ({ use: 'facebook', page: PAGE_ID, token_env: 'META_ACCESS_TOKEN', ...over });
const chan = (platform: 'instagram' | 'facebook'): Channel => ({ id: `${platform}-acme-tea`, platform, handle: 'acme-tea', purpose: 'Show the tea being made', owner: 'human', status: 'live' });
const ctx = (env: NodeJS.ProcessEnv = ENV) => ({ env, repo: '/nowhere' });

// Responses shaped like the samples in Meta's documentation (see the links at the top of src/channels/meta.ts).
const IG_NODE = { followers_count: 4210, media_count: 87, id: IG_ID };
const insight = (name: string, value: number) => ({ name, period: 'day', title: name, description: '', total_value: { value }, id: `${IG_ID}/insights/${name}/day` });
const IG_INSIGHTS = { data: [insight('views', 52000), insight('total_interactions', 1300)], paging: { previous: 'https://graph.facebook.com/x', next: 'https://graph.facebook.com/y' } };
const IG_MEDIA = { data: [{ timestamp: '2019-09-26T22:36:43+0000', id: '17918920912340654' }, { timestamp: '2019-09-20T08:00:00+0000', id: '17918920912340655' }] };
const FB_NODE = { followers_count: 9123, id: PAGE_ID };
const series = (name: string, values: [number, string][]) => ({ name, period: 'days_28', values: values.map(([value, end_time]) => ({ value, end_time })), title: name, description: '', id: `${PAGE_ID}/insights/${name}/days_28` });
const FB_INSIGHTS = {
  data: [
    series('page_media_view', [[66226, '2026-12-13T08:00:00+0000'], [78037, '2026-12-14T08:00:00+0000']]),
    series('page_post_engagements', [[1500, '2026-12-13T08:00:00+0000'], [1560, '2026-12-14T08:00:00+0000']]),
  ],
  paging: {},
};
const FB_POSTS = { data: [{ created_time: '2019-05-17T16:24:04+0000', id: `${PAGE_ID}_1` }] };
const IG_READING = { followers: 4210, posts: 87, impressions: 52000, engagementRate: 0.025, lastPostAt: '2019-09-26T22:36:43.000Z' };
const FB_READING = { followers: 9123, impressions: 78037, engagementRate: 1560 / 78037, lastPostAt: '2019-05-17T16:24:04.000Z' };

type Reply = { status?: number; body?: unknown; text?: string; throws?: Error; error?: { code?: number; type?: string; error_subcode?: number } };
type Replies = { node?: Reply; insights?: Reply; posts?: Reply };
interface Call {
  url: URL;
  method: string;
  headers: Headers;
  redirect?: string;
  signal?: AbortSignal | null;
  body?: unknown;
}

/** A fetch that contacts nothing: it records each request and answers by path. */
function fake(replies: Replies = {}) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    calls.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers), redirect: init.redirect, signal: init.signal, body: init.body });
    const ig = url.pathname.includes(IG_ID);
    const tail = url.pathname.split('/')[3];
    const r: Reply =
      tail === undefined
        ? (replies.node ?? { body: ig ? IG_NODE : FB_NODE })
        : tail === 'insights'
          ? (replies.insights ?? { body: ig ? IG_INSIGHTS : FB_INSIGHTS })
          : tail === (ig ? 'media' : 'published_posts')
            ? (replies.posts ?? { body: ig ? IG_MEDIA : FB_POSTS })
            : { status: 404 };
    if (r.throws) throw r.throws;
    const status = r.status ?? (r.error ? 400 : 200);
    // An error body that repeats the token: it must never reach an error message.
    const body = r.body ?? { error: { message: `denied for ${TOKEN}`, fbtrace_id: 'AbCdEf', ...r.error } };
    return new Response(r.text ?? JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetch: impl as typeof fetch };
}

const all = (reply: Reply): Replies => ({ node: reply, insights: reply, posts: reply });
const KINDS = [
  { kind: 'instagram' as const, label: 'Instagram', make: instagramAdapter, config: igConfig, errors: instagramConfigErrors, field: 'account', reading: IG_READING, id: IG_ID },
  { kind: 'facebook' as const, label: 'Facebook', make: facebookAdapter, config: fbConfig, errors: facebookConfigErrors, field: 'page', reading: FB_READING, id: PAGE_ID },
];
type Kind = (typeof KINDS)[number];
const read = (k: Kind, replies: Replies = {}, env: NodeJS.ProcessEnv = ENV, cfg = k.config()) => {
  const f = fake(replies);
  return { f, result: k.make(cfg, { fetch: f.fetch }).read!(chan(k.kind), ctx(env)) };
};
async function failure(k: Kind, replies: Replies, env: NodeJS.ProcessEnv = ENV): Promise<string> {
  try {
    await read(k, replies, env).result;
  } catch (e) {
    const message = (e as Error).message;
    assert.ok(!message.includes(TOKEN), 'the token is never in an error');
    assert.ok(!/Bearer|denied for|AbCdEf/.test(message), 'no header and no response body in an error');
    assert.ok(!message.includes('\n'), 'one line');
    return message;
  }
  throw new Error('expected the read to fail');
}

test('both adapters only read: a name, a read, and no publish', () => {
  for (const k of KINDS) {
    const adapter: ChannelAdapter = k.make(k.config());
    assert.equal(adapter.name, k.kind);
    assert.equal(adapter.publish, undefined, 'it only reads');
    assert.equal(adapter.dryRun, undefined);
    assert.deepEqual(Object.keys(adapter).sort(), ['name', 'read']);
  }
  assert.equal(META_API_ORIGIN, 'https://graph.facebook.com');
  assert.match(META_API_VERSION, /^v\d+\.\d+$/);
});

test('instagram read: three GET requests to graph.facebook.com, the token in a header only', async () => {
  const before = Math.floor(Date.now() / 1000);
  const { f, result } = read(KINDS[0]!);
  await result;
  const after = Math.floor(Date.now() / 1000);
  assert.equal(f.calls.length, 3);
  const by = (path: string) => f.calls.find((c) => c.url.pathname === path)!;
  assert.equal(by(`/${V}/${IG_ID}`).url.search, '?fields=followers_count,media_count');
  assert.equal(by(`/${V}/${IG_ID}/media`).url.search, '?fields=timestamp&limit=10');
  const q = by(`/${V}/${IG_ID}/insights`).url.searchParams;
  assert.deepEqual([...q.keys()], ['metric', 'period', 'metric_type', 'since', 'until']);
  assert.equal(q.get('metric'), 'views,total_interactions');
  assert.equal(q.get('period'), 'day');
  assert.equal(q.get('metric_type'), 'total_value');
  const until = Number(q.get('until'));
  assert.ok(until >= before && until <= after);
  assert.equal(until - Number(q.get('since')), 28 * 86400);
  shape(f.calls);
});

test('facebook read: three GET requests to graph.facebook.com, the token in a header only', async () => {
  const { f, result } = read(KINDS[1]!);
  await result;
  assert.deepEqual(
    f.calls.map((c) => c.url.pathname + c.url.search).sort(),
    [`/${V}/${PAGE_ID}?fields=followers_count`, `/${V}/${PAGE_ID}/insights?metric=page_media_view,page_post_engagements&period=days_28`, `/${V}/${PAGE_ID}/published_posts?fields=created_time&limit=10`].sort(),
  );
  shape(f.calls);
});

function shape(calls: Call[]) {
  for (const c of calls) {
    assert.equal(c.url.origin, 'https://graph.facebook.com');
    assert.equal(c.method, 'GET');
    assert.equal(c.body, undefined);
    assert.equal(c.headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(c.redirect, 'manual');
    assert.ok(c.signal instanceof AbortSignal, 'every request has a timeout');
    assert.ok(!c.url.href.includes(TOKEN), 'the token is never in a URL');
    assert.ok(!c.url.searchParams.has('access_token'));
  }
}

test('read: the id may be a number or digits, and the version can be set', async () => {
  const fb = KINDS[1]!;
  for (const page of [104567890123456, ' 104567890123456 ']) {
    const { f, result } = read(fb, {}, ENV, fbConfig({ page, version: 'v24.0' }));
    assert.deepEqual(await result, FB_READING);
    assert.ok(f.calls.every((c) => c.url.pathname.startsWith(`/v24.0/${PAGE_ID}`)));
  }
  const { f, result } = read(KINDS[0]!, {}, ENV, igConfig({ version: 'v25.0' }));
  await result;
  assert.ok(f.calls.every((c) => c.url.pathname.startsWith(`/v25.0/${IG_ID}`)));
});

test('read: the documented response shapes become a reading', async () => {
  for (const k of KINDS) assert.deepEqual(await read(k).result, k.reading, k.kind);
});

test('read: a number Meta did not give is left out, never guessed', async () => {
  const [ig, fb] = KINDS as [Kind, Kind];
  assert.deepEqual(await read(ig, { node: { body: { followers_count: '4210', media_count: -1 } }, insights: { body: { data: [] } }, posts: { body: { data: [] } } }).result, {});
  assert.deepEqual(await read(fb, { node: { body: { fan_count: 5 } }, insights: { body: {} }, posts: { body: {} } }).result, {});

  // Views without interactions give impressions and no rate; zero views give no rate; a rate above 1 is not believed.
  const rate = async (k: Kind, body: unknown) => {
    const r = await read(k, { insights: { body } }).result;
    return { impressions: r.impressions, engagementRate: r.engagementRate };
  };
  assert.deepEqual(await rate(ig, { data: [insight('views', 900)] }), { impressions: 900, engagementRate: undefined });
  assert.deepEqual(await rate(ig, { data: [insight('total_interactions', 40)] }), { impressions: undefined, engagementRate: undefined });
  assert.deepEqual(await rate(ig, { data: [insight('views', 0), insight('total_interactions', 0)] }), { impressions: 0, engagementRate: undefined });
  assert.deepEqual(await rate(ig, { data: [insight('views', 10), insight('total_interactions', 40)] }), { impressions: 10, engagementRate: undefined });
  assert.deepEqual(await rate(ig, { data: [insight('reach', 700), { name: 'views', total_value: { value: '900' } }] }), { impressions: undefined, engagementRate: undefined });

  // Facebook: the latest value of each series, and a rate only when both end on the same day.
  const day = (n: number) => `2026-12-${n}T08:00:00+0000`;
  assert.deepEqual(await rate(fb, { data: [series('page_media_view', [[300, day(14)], [100, day(12)]]), series('page_post_engagements', [[3, day(12)], [30, day(14)]])] }), { impressions: 300, engagementRate: 0.1 });
  assert.deepEqual(await rate(fb, { data: [series('page_media_view', [[300, day(14)]]), series('page_post_engagements', [[30, day(13)]])] }), { impressions: 300, engagementRate: undefined });
  assert.deepEqual(await rate(fb, { data: [{ ...series('page_media_view', [[300, day(14)]]), period: 'day' }] }), { impressions: undefined, engagementRate: undefined });
});

test('read: the last post is the newest one, and a timestamp far in the future is ignored', async () => {
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const far = new Date(Date.now() + 3 * 86_400_000).toISOString();
  for (const k of KINDS) {
    const key = k.kind === 'instagram' ? 'timestamp' : 'created_time';
    const items = (...times: unknown[]) => ({ posts: { body: { data: times.map((t) => (t === null ? null : { [key]: t })) } } });
    assert.equal((await read(k, items('2026-11-02T10:00:00+0000', '2026-12-01T09:30:00+0000', far, 'yesterday', 1700000000, null)).result).lastPostAt, '2026-12-01T09:30:00.000Z', k.kind);
    // A clock that is a little off is tolerated.
    assert.equal((await read(k, items('2026-11-02T10:00:00+0000', soon)).result).lastPostAt, soon);
    assert.equal((await read(k, items(far, '2999-01-01T00:00:00+0000')).result).lastPostAt, undefined);
  }
});

test('read: one failed metric keeps the others and leaves a note', async () => {
  for (const k of KINDS) {
    const { followers: _f, posts: _p, ...noNode } = k.reading as typeof IG_READING;
    const a = await read(k, { node: { status: 403 } }).result;
    assert.deepEqual(a, { ...noNode, note: 'followers not read: HTTP 403' }, k.kind);

    const { followers, posts } = k.reading as typeof IG_READING;
    const b = await read(k, { insights: { error: { code: 100, type: 'OAuthException' } }, posts: { throws: new TypeError(`fetch failed for Bearer ${TOKEN}`) } }).result;
    assert.deepEqual(b, { followers, ...(posts === undefined ? {} : { posts }), note: 'engagement not read: HTTP 400, Meta error code 100; last post not read: network error' });

    // A redirect is not followed, a body that is not JSON is not read as numbers, and an error inside a 200 is an error.
    const c = await read(k, { node: { status: 302, text: '' }, insights: { text: '<html>maintenance</html>' } }).result;
    assert.deepEqual(c, { lastPostAt: k.reading.lastPostAt, note: 'followers not read: HTTP 302; engagement not read: unexpected response' });
    const d = await read(k, { posts: { status: 200, body: { error: { message: `denied for ${TOKEN}`, code: 2 } } } }).result;
    assert.equal(d.note, 'last post not read: error in the response, Meta error code 2');
    assert.equal(d.lastPostAt, undefined);
    for (const r of [a, b, c, d]) assert.ok(!JSON.stringify(r).includes(TOKEN));
  }
});

test('read: a missing token names the variable and sends nothing', async () => {
  for (const k of KINDS) {
    for (const env of [{}, { META_ACCESS_TOKEN: '' }, { META_ACCESS_TOKEN: '   ' }]) {
      const { f, result } = read(k, {}, env);
      await assert.rejects(result, { message: 'environment variable META_ACCESS_TOKEN is not set; a human sets it where `lodestar channels check` runs' });
      assert.equal(f.calls.length, 0);
    }
    const odd = 'two words\nand a line';
    const { f, result } = read(k, {}, { META_ACCESS_TOKEN: odd });
    await assert.rejects(result, (e: Error) => /META_ACCESS_TOKEN does not look like/.test(e.message) && !e.message.includes('two words'));
    assert.equal(f.calls.length, 0);
  }
});

test('read: a token_env that names something inherited reads as not set', async () => {
  for (const k of KINDS) {
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const { f, result } = read(k, {}, ENV, k.config({ token_env: name }));
      await assert.rejects(result, { message: `environment variable ${name} is not set; a human sets it where \`lodestar channels check\` runs` });
      assert.equal(f.calls.length, 0);
    }
  }
});

test('read: a refused token, a missing permission and a rate limit each say what to do', async () => {
  for (const k of KINDS) {
    for (const reply of [{ error: { code: 190, type: 'OAuthException', error_subcode: 463 } }, { error: { code: 190, type: 'OAuthException' }, status: 401 }, { error: { code: 102 } }, { status: 401, text: '' }]) {
      const refused = await failure(k, all(reply));
      assert.match(refused, /^Meta refused the token in META_ACCESS_TOKEN/);
      assert.match(refused, /expired/);
      assert.match(refused, /60 days/);
      assert.match(refused, /Create a new one/);
    }
    for (const reply of [{ error: { code: 4 } }, { error: { code: 17 } }, { error: { code: 32 } }, { error: { code: 613, error_subcode: 1996 } }, { error: { code: 80001 } }, { error: { code: 80002 } }, { status: 429, text: '' }, { status: 429, error: { code: 4 } }]) {
      const limited = await failure(k, all(reply));
      assert.match(limited, /^Meta rate limit reached for the token in META_ACCESS_TOKEN/);
      assert.match(limited, /later/);
    }
    for (const reply of [{ error: { code: 10, type: 'OAuthException' } }, { error: { code: 200 } }, { error: { code: 283 } }, { error: { code: 299 }, status: 403 }, { status: 403, text: '' }]) {
      const denied = await failure(k, all(reply));
      assert.match(denied, /^Meta denied access: the token in META_ACCESS_TOKEN lacks a permission/);
      assert.match(denied, /pages_read_engagement/);
      assert.match(denied, k.kind === 'instagram' ? /instagram_basic, instagram_manage_insights/ : /read_insights/);
    }
    // Meta's code decides, not the HTTP status it came with.
    assert.match(await failure(k, all({ status: 403, error: { code: 190 } })), /^Meta refused the token/);
    assert.match(await failure(k, all({ status: 401, error: { code: 300 } })), new RegExp(`^${k.label} read failed: HTTP 401, Meta error code 300$`));
    // The worst news wins when the requests disagree.
    assert.match(await failure(k, { node: { error: { code: 10 } }, insights: { error: { code: 190 } }, posts: { status: 500 } }), /^Meta refused the token/);

    const missing = await failure(k, all({ error: { code: 100, type: 'GraphMethodException', error_subcode: 33 } }));
    assert.match(missing, new RegExp(`^Meta did not find the .* named in adapter\\.${k.field}, or the token in META_ACCESS_TOKEN cannot see it`));
    assert.ok(!missing.includes(k.id));
  }
});

test('read: a network error, a timeout and a server error say so, and nothing more', async () => {
  for (const k of KINDS) {
    assert.equal(await failure(k, all({ status: 500 })), `${k.label} read failed: HTTP 500`);
    assert.equal(await failure(k, all({ throws: new TypeError(`fetch failed: Bearer ${TOKEN}`) })), `${k.label} read failed: network error`);
    assert.equal(await failure(k, all({ throws: Object.assign(new Error('aborted'), { name: 'TimeoutError' }) })), `${k.label} read failed: no answer in 20s`);
    assert.equal(await failure(k, all({ throws: Object.assign(new Error('aborted'), { name: 'AbortError' }) })), `${k.label} read failed: no answer in 20s`);
    assert.equal(await failure(k, { node: { status: 500 }, insights: { error: { code: 1 } }, posts: { text: 'not json' } }), `${k.label} read failed: HTTP 500, HTTP 400, Meta error code 1, unexpected response`);
  }
});

test('read: a broken entry fails before anything is sent, without echoing a value', async () => {
  const secret = 'EAAB-pasted-secret-value';
  for (const k of KINDS) {
    const f = fake();
    await assert.rejects(k.make({ use: k.kind, [k.field]: secret, token_env: secret, version: secret }, { fetch: f.fetch }).read!(chan(k.kind), ctx()), (e: Error) => e.message.startsWith(`${k.kind} adapter.${k.field}`) && /adapter\.token_env/.test(e.message) && /adapter\.version/.test(e.message) && !e.message.includes(secret));
    assert.equal(f.calls.length, 0);
  }
});

test('instagramConfigErrors and facebookConfigErrors: what an entry must have', () => {
  for (const k of KINDS) {
    const { errors, config, field } = k;
    assert.deepEqual(errors(config()), []);
    assert.deepEqual(errors(config({ [field]: 104567890123456, version: 'v24.0' })), []);
    assert.deepEqual(errors(config({ version: 'v2.12' })), []);
    assert.equal(errors({ use: k.kind }).length, 2);
    assert.match(errors(config({ [field]: undefined }))[0]!, new RegExp(`^adapter\\.${field} is required: the numeric id`));
    assert.match(errors(config({ [field]: '' }))[0]!, new RegExp(`^adapter\\.${field} is required`));
    // 17841405822304914 without quotes is not exact as a number: it is refused, not rounded.
    for (const bad of ['acme-tea', '12 34', '123/../x', '0', '-5', '1.5', -5, 1.5, 0, 17841405822304914, true, {}, ['1']]) {
      const got = errors(config({ [field]: bad }));
      assert.equal(got.length, 1, String(bad));
      assert.match(got[0]!, new RegExp(`^adapter\\.${field} must be the numeric id`), String(bad));
    }
    assert.match(errors(config({ token_env: undefined }))[0]!, /^adapter\.token_env is required/);
    for (const token_env of ['1ABC', 'has space', 'EAAB-secret', 42, 'a.b']) assert.match(errors(config({ token_env }))[0]!, /^adapter\.token_env must be the name of an environment variable, not a value$/, String(token_env));
    assert.deepEqual(errors(config({ token_env: '__proto__' })), [], 'a legal name; it reads as unset');
    for (const version of ['26.0', 'v26', 'v26.0.1', 'latest', 'v26.0/../x', 26, true, '']) assert.match(errors(config({ version }))[0]!, /^adapter\.version must be/, String(version));
    // The other adapter's id field does not count.
    assert.match(errors({ use: k.kind, [field === 'page' ? 'account' : 'page']: '123', token_env: 'META_ACCESS_TOKEN' })[0]!, new RegExp(`^adapter\\.${field} is required`));
    const secret = 'EAAB-pasted-secret-value';
    for (const e of errors({ use: k.kind, [field]: secret, token_env: secret, version: secret })) assert.ok(!e.includes(secret));
  }
});
