import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { QueuedPost } from '../src/bus/posts.ts';
import { LINKEDIN_API_VERSION } from '../src/channels/linkedin.ts';
import type { AdapterConfig } from '../src/channels/types.ts';
import { escapeLittleText, linkedinPostBody, linkedinPostingAdapter, linkedinPostingConfigErrors } from '../src/publish/linkedin.ts';

const TOKEN = 'AQX-not-a-real-token-0123456789';
const ENV = { LINKEDIN_ACCESS_TOKEN: TOKEN };
const SHARE = 'urn:li:share:6844785523593134080';
const config = (over: Record<string, unknown> = {}): AdapterConfig => ({ use: 'linkedin', organization: '2414183', token_env: 'LINKEDIN_ACCESS_TOKEN', ...over });
const post = (over: Partial<QueuedPost> = {}): QueuedPost => ({ id: 'p1', author: 'herald-a', theater: 'social', channel: 'linkedin', body: 'Acme Tea opens its spring list on Monday.', state: 'approved', queuedAt: '2026-12-14T12:00:00Z', ...over });
const ctx = (env: NodeJS.ProcessEnv = ENV) => ({ env, repo: '/nowhere' });

type Reply = { status?: number; id?: string | null; throws?: Error };
interface Call {
  url: string;
  method?: string;
  headers: Headers;
  body: string;
  redirect?: string;
  signal?: AbortSignal | null;
}

/** A fetch that contacts nothing: it records the request and gives the one answer it was told to. */
function fake(reply: Reply = {}) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    calls.push({ url: String(input), method: init.method, headers: new Headers(init.headers), body: String(init.body), redirect: init.redirect, signal: init.signal });
    if (reply.throws) throw reply.throws;
    const status = reply.status ?? 201;
    const headers = new Headers({ 'content-type': 'application/json' });
    const id = reply.id === undefined ? SHARE : reply.id;
    if (id !== null && status < 300) headers.set('x-restli-id', id);
    // An error body that repeats the token: it must never reach an error message.
    return new Response(status < 300 ? null : JSON.stringify({ message: `denied for ${TOKEN}`, status }), { status, headers });
  };
  return { calls, fetch: impl as typeof fetch };
}

async function failure(reply: Reply, env: NodeJS.ProcessEnv = ENV, cfg = config(), p = post()): Promise<{ message: string; calls: number }> {
  const f = fake(reply);
  try {
    await linkedinPostingAdapter(cfg, { fetch: f.fetch }).publish(p, ctx(env));
  } catch (e) {
    const message = (e as Error).message;
    assert.ok(!message.includes(TOKEN), 'the token is never in an error');
    assert.ok(!/Bearer|denied for|secret detail/.test(message), 'no header, no response body and no thrown text in an error');
    assert.ok(!message.includes('\n'), 'one line');
    assert.ok(message.length <= 300, 'fits the 300 characters the bus keeps');
    assert.ok(f.calls.length <= 1, 'never more than one request');
    return { message, calls: f.calls.length };
  }
  throw new Error('expected the publish to fail');
}

test('escapeLittleText: every reserved character gets a backslash, nothing else changes', () => {
  const reserved = ['|', '{', '}', '@', '[', ']', '(', ')', '<', '>', '#', '\\', '*', '_', '~'];
  assert.equal(reserved.length, 15);
  for (const c of reserved) assert.equal(escapeLittleText(`a${c}b`), `a\\${c}b`, c);
  assert.equal(escapeLittleText(reserved.join('')), reserved.map((c) => `\\${c}`).join(''));
  const plain = 'Tea at 9: 20% off, "first flush" & more! It\'s here.\n\nSee you; bring a cup + a friend/two = fun?';
  assert.equal(escapeLittleText(plain), plain);
  assert.equal(escapeLittleText('* Point 1\n* Point 2'), '\\* Point 1\n\\* Point 2');
  assert.equal(escapeLittleText('#tea by @[Acme Tea](urn:li:organization:1)'), '\\#tea by \\@\\[Acme Tea\\]\\(urn:li:organization:1\\)');
  assert.equal(escapeLittleText('{hashtag|#|Tea}'), '\\{hashtag\\|\\#\\|Tea\\}');
  assert.equal(escapeLittleText('a\\*b'), 'a\\\\\\*b', 'a backslash already there is escaped too');
  assert.equal(escapeLittleText(''), '');
});

test('publish: one POST to /rest/posts with the versioned headers and the documented body', async () => {
  const f = fake();
  const adapter = linkedinPostingAdapter(config(), { fetch: f.fetch });
  assert.equal(adapter.name, 'linkedin');
  assert.ok(!adapter.dryRun, 'it really sends');
  const out = await adapter.publish(post({ body: 'New: oolong (2 kinds) #tea\nOrder by Friday.' }), ctx());
  assert.deepEqual(out, { url: `https://www.linkedin.com/feed/update/${SHARE}/` });
  assert.equal(f.calls.length, 1, 'exactly one request');
  const c = f.calls[0]!;
  assert.equal(c.url, 'https://api.linkedin.com/rest/posts');
  assert.equal(c.method, 'POST');
  assert.equal(c.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(c.headers.get('linkedin-version'), LINKEDIN_API_VERSION);
  assert.equal(c.headers.get('x-restli-protocol-version'), '2.0.0');
  assert.equal(c.headers.get('content-type'), 'application/json');
  assert.equal(c.redirect, 'manual');
  assert.ok(c.signal instanceof AbortSignal, 'the request has a timeout');
  assert.ok(!c.url.includes(TOKEN) && !c.body.includes(TOKEN), 'the token is only in the header');
  assert.deepEqual(JSON.parse(c.body), {
    author: 'urn:li:organization:2414183',
    commentary: 'New: oolong \\(2 kinds\\) \\#tea\nOrder by Friday.',
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  });
  assert.deepEqual(JSON.parse(c.body), linkedinPostBody('urn:li:organization:2414183', 'New: oolong (2 kinds) #tea\nOrder by Friday.'));
  assert.deepEqual(Object.keys(JSON.parse(c.body)), ['author', 'commentary', 'visibility', 'distribution', 'lifecycleState', 'isReshareDisabledByAuthor'], 'nothing of the bus record is sent: no id, author agent, ref or schedule');
});

test('publish: the organization may be a number or a URN, and the version can be set', async () => {
  for (const organization of [2414183, 'urn:li:organization:2414183']) {
    const f = fake();
    await linkedinPostingAdapter(config({ organization, version: 202610 }), { fetch: f.fetch }).publish(post(), ctx());
    assert.equal(JSON.parse(f.calls[0]!.body).author, 'urn:li:organization:2414183');
    assert.equal(f.calls[0]!.headers.get('linkedin-version'), '202610');
  }
});

test('publish: the link comes from x-restli-id, and only when it is a share or ugcPost urn', async () => {
  const urlFor = async (reply: Reply) => {
    const f = fake(reply);
    const out = await linkedinPostingAdapter(config(), { fetch: f.fetch }).publish(post(), ctx());
    assert.equal(f.calls.length, 1);
    return out;
  };
  assert.deepEqual(await urlFor({ id: 'urn:li:ugcPost:68447855235931240' }), { url: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:68447855235931240/' });
  assert.deepEqual(await urlFor({ id: ` ${SHARE} ` }), { url: `https://www.linkedin.com/feed/update/${SHARE}/` });
  // Sent, but no link we can trust: the post is still recorded as published, without a url.
  for (const id of [null, '', '6844785523593134080', 'urn:li:share:', 'urn:li:share:abc', 'urn:li:activity:123', 'urn:li:share:123/../../login', 'urn:li:share:123?x=https://example.com', 'https://example.com/x', 'urn:li:share:123 urn:li:share:456']) {
    assert.deepEqual(await urlFor({ id }), {}, String(id));
  }
  assert.deepEqual(await urlFor({ status: 200 }), { url: `https://www.linkedin.com/feed/update/${SHARE}/` }, 'any 2xx counts as sent');
});

test('publish: a missing token is reported by name and nothing is sent', async () => {
  const want = 'environment variable LINKEDIN_ACCESS_TOKEN is not set; a human connects the account by setting it where `lodestar posts run` runs';
  for (const env of [{}, { LINKEDIN_ACCESS_TOKEN: '' }, { LINKEDIN_ACCESS_TOKEN: '   ' }]) {
    assert.deepEqual(await failure({}, env), { message: want, calls: 0 });
  }
  // A name the environment only inherits from Object is not a variable that was set.
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const r = await failure({}, { ...ENV }, config({ token_env: name }));
    assert.equal(r.calls, 0, name);
    assert.equal(r.message, `environment variable ${name} is not set; a human connects the account by setting it where \`lodestar posts run\` runs`);
  }
  const odd = await failure({}, { LINKEDIN_ACCESS_TOKEN: 'two words\r\nX-Injected: 1' });
  assert.equal(odd.calls, 0);
  assert.match(odd.message, /does not look like a LinkedIn access token/);
  assert.ok(!odd.message.includes('two words'));
});

test('publish: each refusal is a plain line that names the variable, never its value or the answer', async () => {
  const r401 = await failure({ status: 401 });
  assert.match(r401.message, /refused the token in LINKEDIN_ACCESS_TOKEN.*expired.*60 days/);
  const r403 = await failure({ status: 403 });
  assert.match(r403.message, /LINKEDIN_ACCESS_TOKEN.*w_organization_social.*administrator/);
  const r429 = await failure({ status: 429 });
  assert.match(r429.message, /rate limit.*LINKEDIN_ACCESS_TOKEN/);
  for (const status of [400, 422]) {
    const r = await failure({ status });
    assert.match(r.message, new RegExp(`LinkedIn refused the post \\(HTTP ${status}\\)`));
  }
  for (const r of [r401, r403, r429]) {
    assert.equal(r.calls, 1, 'one request, no retry');
    assert.match(r.message, /Nothing was posted/);
    assert.doesNotMatch(r.message, /may or may not/);
  }
  // A redirect is not followed, and other answers are reported by status only.
  // LinkedIn says to retry a 409 and does not say whether the post exists: treated as uncertain.
  const conflict = await failure({ status: 409 });
  assert.match(conflict.message, /may or may not have gone out/);
  assert.equal(conflict.calls, 1);
  for (const status of [302, 404]) {
    const r = await failure({ status });
    assert.equal(r.message, `LinkedIn answered HTTP ${status}; the post was not accepted`);
    assert.equal(r.calls, 1);
  }
});

test('publish: a timeout, a network error or a 5xx says the post may have gone out, and is never retried', async () => {
  const named = (name: string) => Object.assign(new Error(`secret detail ${TOKEN}`), { name });
  const timeout = await failure({ throws: named('TimeoutError') });
  assert.match(timeout.message, /^LinkedIn gave no answer in 30s: the post may or may not have gone out/);
  const aborted = await failure({ throws: named('AbortError') });
  assert.match(aborted.message, /gave no answer in 30s/);
  const network = await failure({ throws: Object.assign(new TypeError(`fetch failed for Bearer ${TOKEN}`), { cause: { code: 'ECONNRESET' } }) });
  assert.match(network.message, /^LinkedIn could not be reached \(network error\): the post may or may not have gone out/);
  const down = await failure({ status: 503 });
  assert.match(down.message, /^LinkedIn answered HTTP 503: the post may or may not have gone out/);
  for (const r of [timeout, aborted, network, down]) {
    assert.equal(r.calls, 1, 'exactly one request: a second could post twice');
    assert.match(r.message, /It is held and will not be sent again\. A human checks the page/);
  }
});

test('publish: text only; a kind it cannot send, or no text, sends nothing', async () => {
  for (const kind of ['carousel', 'Video', ' image ', 'poll', 'document', 'article', 'email']) {
    const r = await failure({}, ENV, config(), post({ kind }));
    assert.equal(r.calls, 0, kind);
    assert.match(r.message, /text posts only/);
  }
  for (const body of ['', '  \n ']) {
    const r = await failure({}, ENV, config(), post({ body }));
    assert.deepEqual(r, { message: 'the post has no text; nothing was sent', calls: 0 });
  }
  // Free-text kinds that are still text go out.
  for (const kind of [undefined, 'post', 'announcement']) {
    const f = fake();
    await linkedinPostingAdapter(config(), { fetch: f.fetch }).publish(post({ kind }), ctx());
    assert.equal(f.calls.length, 1);
  }
});

test('config errors: plain field messages, values never echoed', async () => {
  assert.deepEqual(linkedinPostingConfigErrors(config()), []);
  assert.deepEqual(linkedinPostingConfigErrors(config({ organization: 2414183, version: 202611 })), []);
  assert.deepEqual(linkedinPostingConfigErrors(config({ organization: 'urn:li:organization:2414183', version: '202606' })), []);
  assert.deepEqual(linkedinPostingConfigErrors({ use: 'linkedin' }), [
    'organization is required: the numeric id of the LinkedIn page',
    'token_env is required: the name of the environment variable that holds the access token',
  ]);
  assert.deepEqual(linkedinPostingConfigErrors(config({ organization: 'acme-tea', token_env: TOKEN + ' x', version: '2026-11' })), [
    'organization must be the numeric id of the LinkedIn page, or urn:li:organization:<id>',
    'token_env must be the name of an environment variable, not a value',
    'version must be a LinkedIn API version written YYYYMM',
  ]);
  for (const bad of [config({ organization: 'acme-tea' }), config({ token_env: `${TOKEN}!` }), config({ token_env: 42 }), config({ version: 202613 }), config({ version: 'latest' })]) {
    const errors = linkedinPostingConfigErrors(bad);
    assert.equal(errors.length, 1);
    assert.ok(!errors[0]!.includes(TOKEN) && !errors[0]!.includes('acme-tea') && !errors[0]!.includes('latest'));
  }
  // A broken entry stops publish before the token is read or anything is sent.
  const r = await failure({}, ENV, config({ organization: 'acme-tea' }));
  assert.equal(r.calls, 0);
  assert.equal(r.message, 'linkedin adapter: organization must be the numeric id of the LinkedIn page, or urn:li:organization:<id>');
});
