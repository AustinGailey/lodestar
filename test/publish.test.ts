import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fetchBus, transact } from '../src/bus/bus.ts';
import type { Agent } from '../src/bus/agents.ts';
import { attemptTransition, decidePost, decideTransition, DuplicateRef, legalTransition, listPosts, markPublished, publishTransition, queuePost, recordLegal, type QueuedPost } from '../src/bus/posts.ts';
import { resolve, type Policy } from '../src/autonomy/policy.ts';
import { adapterFor, DEFAULT_PUBLISH, holdHoursFor, loadPublishConfig, parsePublish, type PublishConfig } from '../src/publish/config.ts';
import { approveVerdict, duePosts, isDue, legalCleared, legalGateFor, legalRecordVerdict, legalState, scheduleProblem, sendVerdict } from '../src/publish/rules.ts';
import { modulePath } from '../src/channels/adapters.ts';
import { dryRunAdapter, loadAdapter, signatureOf, webhookAdapter } from '../src/publish/adapters.ts';
import type { PostingAdapter } from '../src/channels/types.ts';
import { describeResult, runDue } from '../src/publish/run.ts';
import { makeRemote } from './helpers.ts';

const author: Agent = { id: 'herald-a', role: 'builder' };
const counsel: Agent = { id: 'legal-l', role: 'reviewer' };
const approver: Agent = { id: 'reviewer-r', role: 'reviewer' };
const human: Agent = { id: 'pat', role: 'human' };
const HUMANS = new Set(['human', 'pat']);
const NOW = Date.parse('2026-12-14T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const at = (level: Policy['level']) => resolve({ level }, 'file');
const cfg = (raw: unknown): PublishConfig => parsePublish(raw);
const post = (over: Partial<QueuedPost> = {}): QueuedPost => ({ id: 'p1', author: author.id, theater: 'social', channel: 'LinkedIn', body: 'Hello', kind: 'post', state: 'queued', queuedAt: hoursAgo(1), ...over });
const pass = (by: Agent): QueuedPost['legal'] => ({ verdict: 'pass', by: by.id, at: hoursAgo(0.5) });
/** An approved post, as the API leaves it: with its approver recorded. */
const approved = (over: Partial<QueuedPost> = {}): QueuedPost => post({ state: 'approved', decidedBy: approver.id, decidedAt: hoursAgo(0.2), ...over });

test('config: absent section keeps today\'s behaviour; a full section parses', () => {
  const { clones: [a] } = makeRemote(1);
  assert.deepEqual(loadPublishConfig(a!), DEFAULT_PUBLISH);
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: full\n');
  assert.equal(loadPublishConfig(a!).legal.gate, 'off');
  writeFileSync(
    join(a!, 'lodestar.yaml'),
    `autonomy:\n  level: full\npublish:\n  legal:\n    gate: agent\n    checklist: docs/legal-checklist.md\n    command: "node tools/lint.mjs"\n    human_kinds: [Email]\n  hold_hours:\n    default: 0\n    Email: 24\n  adapters:\n    default: dry-run\n    LinkedIn: { use: webhook, url_env: POST_WEBHOOK_URL, secret_env: POST_WEBHOOK_SECRET }\n    community: { use: ./tools/my-adapter.mjs, room: general }\n`,
  );
  const c = loadPublishConfig(a!);
  assert.deepEqual(c.legal, { gate: 'agent', checklist: 'docs/legal-checklist.md', command: 'node tools/lint.mjs', humanKinds: ['email'] });
  assert.deepEqual(c.holdHours, { default: 0, email: 24 });
  assert.deepEqual(adapterFor(c, 'linkedin'), { use: 'webhook', url_env: 'POST_WEBHOOK_URL', secret_env: 'POST_WEBHOOK_SECRET' });
  assert.deepEqual(adapterFor(c, 'Community'), { use: './tools/my-adapter.mjs', room: 'general' }, 'extra keys reach a module adapter');
  assert.deepEqual(adapterFor(c, 'x'), { use: 'dry-run' }, 'default');
  assert.deepEqual(adapterFor(DEFAULT_PUBLISH, 'x'), { use: 'dry-run' }, 'nothing configured is a dry run');
});

test('config: mistakes are refused with a message that names them', () => {
  assert.throws(() => cfg({ first_of_kind: 'human' }), /publish is invalid.*first_of_kind/s);
  assert.throws(() => cfg({ legal: { gate: 'counsel' } }), /legal\.gate/);
  assert.throws(() => cfg({ legal: { gate: 'agent', lawyers: 2 } }), /lawyers/);
  assert.throws(() => cfg({ hold_hours: { email: -1 } }), /hold_hours\.email/);
  assert.throws(() => cfg({ hold_hours: { email: 'soon' } }), /hold_hours\.email/);
  assert.throws(() => cfg({ adapters: { x: 'webhook' } }), /publish\.adapters\.x: a webhook adapter needs url_env/);
  assert.throws(() => cfg({ adapters: { x: { use: 'webhook', url_env: 'https://hooks.example.invalid/abc' } } }), /name of an environment variable/, 'a URL where a variable name belongs');
  assert.throws(() => cfg({ adapters: { x: 'carrier-pigeon' } }), /unknown adapter "carrier-pigeon"/);
  assert.equal(cfg({}).legal.gate, 'off');
  assert.equal(cfg({ legal: {} }).legal.gate, 'off', 'legal gate defaults to off');
  // Settings for a gate nobody switched on are a mistake, not a gate that is quietly off.
  assert.throws(() => cfg({ legal: { human_kinds: ['email'] } }), /legal sets human_kinds but not gate/);
  assert.throws(() => cfg({ legal: { checklist: 'docs/legal.md', command: 'true' } }), /legal sets checklist, command but not gate/);
  assert.equal(cfg({ legal: { gate: 'off', checklist: 'docs/legal.md' } }).legal.gate, 'off', 'off on purpose is fine');
  // Kinds and channels are free text from a post: names Object already has match nothing.
  const plain = cfg({ hold_hours: { email: 24 }, adapters: { linkedin: 'dry-run' } });
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(holdHoursFor(plain, { kind: name, channel: name }), undefined, name);
    assert.deepEqual(adapterFor(plain, name), { use: 'dry-run' }, name);
  }
});

test('legal gate: who may record a verdict', () => {
  const agentGate = cfg({ legal: { gate: 'agent', human_kinds: ['email'] } });
  const humanGate = cfg({ legal: { gate: 'human' } });
  assert.equal(legalRecordVerdict(agentGate, author, post(), 'pass').ok, false, 'never the author');
  assert.equal(legalRecordVerdict(agentGate, author, post(), 'fail').ok, false, 'not even a fail');
  assert.equal(legalRecordVerdict(agentGate, counsel, post(), 'pass').ok, true);
  assert.equal(legalRecordVerdict(humanGate, counsel, post(), 'pass').ok, false, 'gate: human needs a human');
  assert.equal(legalRecordVerdict(humanGate, counsel, post(), 'fail').ok, true, 'anyone but the author can fail it');
  assert.equal(legalRecordVerdict(humanGate, human, post(), 'pass').ok, true);
  assert.equal(legalGateFor(agentGate, post({ kind: 'Email' })), 'human', 'human_kinds, case-insensitive');
  assert.equal(legalRecordVerdict(agentGate, counsel, post({ kind: 'email' }), 'pass').ok, false);
  assert.equal(legalRecordVerdict(agentGate, human, post({ kind: 'email' }), 'pass').ok, true);
  assert.equal(legalRecordVerdict(agentGate, approver, post({ state: 'approved', decidedBy: approver.id }), 'pass').ok, false, 'the approver is not also legal');
  // The author picks the kind, so human_kinds also matches the channel.
  const byChannel = cfg({ legal: { gate: 'agent', human_kinds: ['Newsletter'] } });
  assert.equal(legalGateFor(byChannel, post({ kind: 'post', channel: 'newsletter' })), 'human', 'a channel listed in human_kinds');
  assert.equal(legalRecordVerdict(byChannel, counsel, post({ kind: 'post', channel: 'newsletter' }), 'pass').ok, false);
  assert.equal(legalGateFor(byChannel, post({ kind: 'post', channel: 'x' })), 'agent');
  // The human role counts only for a registered human identity.
  const pretender: Agent = { id: 'builder-x', role: 'human' };
  assert.match(legalRecordVerdict(humanGate, pretender, post(), 'pass', HUMANS).reason, /not registered as a human/);
  assert.equal(legalRecordVerdict(humanGate, human, post(), 'pass', HUMANS).ok, true);

  assert.throws(() => legalTransition(post(), author, 'pass', undefined, hoursAgo(0)), /author/);
  assert.throws(() => legalTransition(post({ state: 'published' }), counsel, 'pass', undefined, hoursAgo(0)), /already published/);
  assert.deepEqual(legalTransition(post(), counsel, 'fail', 'names a rate', hoursAgo(0)).legal, { verdict: 'fail', by: counsel.id, at: hoursAgo(0), note: 'names a rate' });
});

test('legal gate: no agent approval and no send without a pass; a fail blocks until a pass clears it', () => {
  const c = cfg({ legal: { gate: 'agent' } });
  const full = at('full');
  assert.equal(legalState(c, post()), 'pending');
  assert.match(approveVerdict(full, c, approver, post(), NOW).reason, /waiting at the legal gate/);
  assert.equal(approveVerdict(full, DEFAULT_PUBLISH, approver, post(), NOW).ok, true, 'gate off: as before');
  assert.equal(legalState(DEFAULT_PUBLISH, post()), 'off');

  const failed = post({ legal: { verdict: 'fail', by: counsel.id, at: hoursAgo(0.5), note: 'promises returns' } });
  assert.equal(legalState(c, failed), 'fail');
  assert.equal(failed.state, 'queued', 'a fail leaves it queued');
  assert.match(approveVerdict(full, c, approver, failed, NOW).reason, /legal: fail by legal-l \(promises returns\)/);

  const cleared = legalTransition(failed, counsel, 'pass', undefined, hoursAgo(0));
  assert.equal(legalState(c, cleared), 'pass');
  assert.equal(approveVerdict(full, c, approver, cleared, NOW).ok, true);

  // Sending re-checks the gate: an approved post without a pass stays put.
  assert.equal(sendVerdict(c, approved(), NOW).ok, false, 'a human approved it early; legal still has to pass');
  assert.equal(sendVerdict(c, approved({ legal: failed.legal }), NOW).ok, false);
  assert.equal(sendVerdict(c, approved({ legal: pass(counsel) }), NOW).ok, true);
  assert.equal(sendVerdict(c, post({ state: 'queued', legal: pass(counsel) }), NOW).ok, false, 'never anything not approved');
  // Records are written by agents: the approval is re-checked too.
  assert.match(sendVerdict(c, post({ state: 'approved', legal: pass(counsel) }), NOW).reason, /records no approver/);
  assert.match(sendVerdict(c, approved({ decidedBy: author.id, legal: pass(counsel) }), NOW).reason, /approved by its author/);
  assert.match(sendVerdict(c, approved({ decidedBy: counsel.id, legal: pass(counsel) }), NOW, HUMANS).reason, /both passed the legal gate and approved/);
  assert.equal(sendVerdict(c, approved({ decidedBy: human.id, legal: pass(human) }), NOW, HUMANS).ok, true, 'a human may hold both roles');
  assert.match(sendVerdict(c, approved({ legal: pass(counsel), scheduledFor: 'tomorrow-ish' }), NOW).reason, /not a readable time/);
  assert.equal(legalCleared(c, post({ legal: pass(author) })).ok, false, 'a pass written by the author around the API does not count');

  const humanGate = cfg({ legal: { gate: 'human' } });
  assert.equal(sendVerdict(humanGate, approved({ legal: pass(counsel) }), NOW, HUMANS).ok, false, 'an agent pass does not satisfy gate: human');
  assert.equal(sendVerdict(humanGate, approved({ legal: pass(human) }), NOW, HUMANS).ok, true);

  // Marking a post published asks the same question, about the record it is about to change.
  const cleared2 = (p: QueuedPost) => legalCleared(c, p, HUMANS);
  assert.throws(() => publishTransition(approved(), undefined, hoursAgo(0), cleared2), /waiting at the legal gate/);
  assert.throws(() => publishTransition(approved({ legal: failed.legal }), undefined, hoursAgo(0), cleared2), /legal: fail/);
  assert.equal(publishTransition(approved({ legal: pass(counsel) }), undefined, hoursAgo(0), cleared2).state, 'published');
});

test('approval: author, legal and approver are three separate parties, unless a human decides', () => {
  const c = cfg({ legal: { gate: 'agent' } });
  const full = at('full');
  const p = post({ legal: pass(counsel) });
  assert.equal(approveVerdict(full, c, author, p, NOW).ok, false, 'never the author');
  assert.match(approveVerdict(full, c, counsel, p, NOW).reason, /passed the legal gate cannot also approve/);
  assert.equal(approveVerdict(full, c, approver, p, NOW).ok, true);
  assert.equal(approveVerdict(at('guided'), c, approver, p, NOW).ok, false, 'publish check is human at guided');
  assert.equal(approveVerdict(at('guided'), c, human, post(), NOW).ok, true, 'a human decides anything');
  assert.equal(approveVerdict(full, c, human, post({ state: 'approved' }), NOW).ok, false, 'only queued posts');

  // The human role under an agent's own id: never on its own post, and only for a registered human.
  const authorAsHuman: Agent = { id: author.id, role: 'human' };
  const pretender: Agent = { id: 'builder-x', role: 'human' };
  assert.match(approveVerdict(full, c, authorAsHuman, p, NOW).reason, /author of a post never approves/);
  assert.match(approveVerdict(full, c, authorAsHuman, p, NOW, new Set([author.id])).reason, /author of a post never approves/, 'even registered as a human');
  assert.throws(() => decideTransition(p, authorAsHuman, 'approve', undefined, hoursAgo(0)), /author of a post never approves/);
  assert.equal(decideTransition(p, authorAsHuman, 'reject', 'withdrawn', hoursAgo(0)).state, 'rejected', 'pulling your own post is fine');
  assert.match(approveVerdict(at('guided'), c, pretender, p, NOW, HUMANS).reason, /not registered as a human/);
  const held = cfg({ hold_hours: { default: 24 } });
  assert.equal(approveVerdict(full, held, pretender, post(), NOW, HUMANS).ok, false, 'no skipping the hold by declaring the role');
  assert.equal(approveVerdict(full, held, human, post(), NOW, HUMANS).ok, true);
  assert.throws(() => decideTransition(post(), pretender, 'approve', undefined, hoursAgo(0), (x) => approveVerdict(full, held, pretender, x, NOW, HUMANS)), /not registered as a human/, 'a human approval is put to `allow` too');

  // The transition itself refuses the legal reviewer too, even if a caller's `allow` says yes.
  const yes = () => ({ ok: true, reason: 'auto' });
  assert.throws(() => decideTransition(p, counsel, 'approve', undefined, hoursAgo(0), yes), /legal gate cannot also approve/);
  assert.equal(decideTransition(p, approver, 'approve', undefined, hoursAgo(0), yes).state, 'approved');
  assert.equal(decideTransition(post({ legal: pass(human) }), human, 'approve', undefined, hoursAgo(0)).state, 'approved', 'a human may do both');
  assert.equal(decideTransition(p, human, 'reject', 'no', hoursAgo(0)).state, 'rejected', 'a human rejects at once');
  const done = decideTransition(p, approver, 'approve', undefined, hoursAgo(0), yes);
  assert.equal(decideTransition(done, human, 'reject', 'pull it', hoursAgo(0)).state, 'rejected', 'a human can pull an approved, unsent post');
  assert.throws(() => decideTransition(done, approver, 'approve', undefined, hoursAgo(0), yes), /already approved/);
  assert.throws(() => decideTransition({ ...done, state: 'published' }, human, 'reject', 'late', hoursAgo(0)), /already published/);
});

test('hold: the longest of kind and channel, else default; else the publish check decides', () => {
  const c = cfg({ hold_hours: { default: 0, email: 24, linkedin: 2 } });
  assert.equal(holdHoursFor(c, post({ kind: 'Email', channel: 'linkedin' })), 24, 'the longer of kind and channel');
  const dodge = cfg({ hold_hours: { default: 1, note: 0, newsletter: 24, email: 48 } });
  assert.equal(holdHoursFor(dodge, post({ kind: 'note', channel: 'Newsletter' })), 24, 'the author picks the kind: it cannot shorten the channel\'s window');
  assert.equal(holdHoursFor(dodge, post({ kind: 'email', channel: 'newsletter' })), 48, 'a kind can lengthen it');
  assert.equal(holdHoursFor(dodge, post({ kind: 'note', channel: 'x' })), 0, 'a match beats default, even at 0');
  assert.equal(holdHoursFor(dodge, post({ kind: 'carousel', channel: 'x' })), 1, 'default only when neither matches');
  assert.equal(holdHoursFor(c, post({ kind: 'carousel', channel: 'LinkedIn' })), 2, 'channel, case-insensitive');
  assert.equal(holdHoursFor(c, post({ kind: 'carousel', channel: 'x' })), 0, 'default');
  assert.equal(holdHoursFor(DEFAULT_PUBLISH, post()), undefined);
  assert.equal(holdHoursFor(c, { channel: 'x' }), 0, 'a record from before kinds is a "post"');

  const email = post({ kind: 'email', channel: 'newsletter', queuedAt: hoursAgo(5) });
  assert.equal(approveVerdict(at('full'), c, approver, email, NOW).ok, false, 'a window above 0 holds even when the check is auto');
  assert.match(approveVerdict(at('full'), c, approver, email, NOW).reason, /19\.0h left in the 24h window/);
  assert.equal(approveVerdict(at('full'), c, approver, { ...email, queuedAt: hoursAgo(25) }, NOW).ok, true);
  assert.equal(approveVerdict(at('full'), c, human, email, NOW).ok, true, 'a human approves at once');

  const quick = post({ channel: 'x', queuedAt: hoursAgo(0.1) });
  assert.equal(approveVerdict(at('autopilot'), c, approver, quick, NOW).ok, true, '0 means no hold even when the check is hold');
  assert.equal(approveVerdict(at('autopilot'), DEFAULT_PUBLISH, approver, quick, NOW).ok, false, 'nothing configured: the check\'s own 4h window');
  assert.equal(approveVerdict(at('autopilot'), DEFAULT_PUBLISH, approver, { ...quick, queuedAt: hoursAgo(5) }, NOW).ok, true);
  assert.equal(approveVerdict(at('guided'), c, approver, { ...quick, queuedAt: hoursAgo(99) }, NOW).ok, false, 'a per-post window never opens a check that is human');
});

test('due: approved, and unscheduled or past its time', () => {
  assert.equal(isDue(post({ state: 'approved' }), NOW), true);
  assert.equal(isDue(post({ state: 'approved', scheduledFor: hoursAgo(1) }), NOW), true);
  assert.equal(isDue(post({ state: 'approved', scheduledFor: hoursAgo(-1) }), NOW), false);
  assert.equal(isDue(post({ state: 'approved', scheduledFor: 'tomorrow-ish' }), NOW), false, 'an unreadable time is never due');
  assert.match(scheduleProblem(post({ state: 'approved', scheduledFor: 'tomorrow-ish' }))!, /"tomorrow-ish" is not a readable time/, 'and it is reported, not hidden');
  assert.equal(scheduleProblem(post({ state: 'approved', scheduledFor: hoursAgo(-1) })), undefined);
  assert.equal(scheduleProblem(post({ state: 'queued', scheduledFor: 'tomorrow-ish' })), undefined, 'only approved posts');
  assert.equal(isDue(post({ state: 'queued' }), NOW), false);
  assert.equal(isDue(post({ state: 'published' }), NOW), false);
  const due = duePosts([post({ id: 'b', state: 'approved', scheduledFor: hoursAgo(1) }), post({ id: 'a', state: 'approved', scheduledFor: hoursAgo(3) }), post({ id: 'c', state: 'approved', scheduledFor: hoursAgo(-2) })], NOW);
  assert.deepEqual(due.map((p) => p.id), ['a', 'b'], 'oldest schedule first');
});

test('bus: kind, schedule and ref are stored; a ref queues once; old records still list', () => {
  const { clones: [a, b] } = makeRemote(2);
  const p = queuePost(a!, author, { channel: 'linkedin', body: 'Launch', kind: 'carousel', ref: 'cal-2030-01-07', scheduledFor: '2030-01-07T09:00:00-05:00' });
  assert.equal(p.kind, 'carousel');
  assert.equal(p.scheduledFor, '2030-01-07T14:00:00.000Z');
  assert.equal(queuePost(a!, author, { channel: 'x', body: 'plain' }).kind, 'post');
  assert.throws(() => queuePost(a!, author, { channel: 'x', body: 'hi', scheduledFor: 'next tuesday' }), /ISO time/);

  let dup: unknown;
  try {
    queuePost(b!, approver, { channel: 'linkedin', body: 'Launch again', ref: 'cal-2030-01-07' });
  } catch (e) {
    dup = e;
  }
  assert.ok(dup instanceof DuplicateRef);
  assert.equal(dup.existing.id, p.id);
  assert.match(dup.message, new RegExp(`already queued ${p.id}`));
  decidePost(b!, human, p.id, 'reject', 'off brand');
  assert.notEqual(queuePost(b!, author, { channel: 'linkedin', body: 'Launch, take two', ref: 'cal-2030-01-07' }).id, p.id, 'a rejected post frees its ref');

  // A record from before this change, and one with a malformed legal verdict.
  const old = { id: 'old-1', author: 'herald-a', theater: 'social', channel: 'x', body: 'hi', state: 'queued', queuedAt: hoursAgo(9) };
  transact(a!, 'old record', { name: 't', email: 't@example.invalid' }, () => [
    { path: 'posts/old-1.json', content: JSON.stringify(old) },
    { path: 'posts/bad-1.json', content: JSON.stringify({ ...old, id: 'bad-1', legal: { verdict: 'sure' } }) },
  ]);
  const ids = listPosts(fetchBus(a!)).map((x) => x.id);
  assert.ok(ids.includes('old-1'));
  assert.ok(!ids.includes('bad-1'), 'a malformed legal verdict is dropped, never read as a pass');
});

test('bus: legal verdicts and failed sends are recorded on the post', () => {
  const { clones: [a, b] } = makeRemote(2);
  const c = cfg({ legal: { gate: 'human' } });
  const p = queuePost(a!, author, { channel: 'newsletter', body: 'Rates from 5%', kind: 'email' });
  assert.throws(() => recordLegal(a!, author, p.id, 'pass'), /author/);
  assert.throws(() => recordLegal(b!, counsel, p.id, 'pass', undefined, (x) => legalRecordVerdict(c, counsel, x, 'pass')), /only a human/);
  assert.equal(recordLegal(b!, counsel, p.id, 'fail', 'names a rate').legal?.verdict, 'fail');
  assert.equal(listPosts(fetchBus(a!))[0]!.state, 'queued');
  assert.equal(recordLegal(b!, human, p.id, 'pass', undefined, (x) => legalRecordVerdict(c, human, x, 'pass')).legal?.by, 'pat');

  let q = post();
  for (let i = 0; i < 7; i++) q = attemptTransition(q, `boom ${i}\n  at somewhere`, hoursAgo(0));
  assert.deepEqual(q.attempts!.map((x) => x.error), ['boom 2 at somewhere', 'boom 3 at somewhere', 'boom 4 at somewhere', 'boom 5 at somewhere', 'boom 6 at somewhere'], 'the last 5');
});

async function hook(answer: (req: IncomingMessage, body: string) => { status: number; body?: string; headers?: Record<string, string> }) {
  const seen: { headers: IncomingMessage['headers']; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ headers: req.headers, body });
      const a = answer(req, body);
      res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers }).end(a.body ?? '');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook/secret-path`;
  return { url, seen, close: () => new Promise((r) => server.close(r)) };
}

test('webhook adapter: signed JSON to the URL in the environment; errors name the variable, never the URL', async () => {
  const h = await hook(() => ({ status: 200, body: JSON.stringify({ url: 'https://social.example.invalid/p/1' }) }));
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-pub-'));
  const adapter = webhookAdapter({ use: 'webhook', url_env: 'POST_WEBHOOK_URL', secret_env: 'POST_WEBHOOK_SECRET' });
  const p = post({ ref: 'cal-1', kind: 'carousel', state: 'approved', scheduledFor: hoursAgo(1) });
  try {
    const out = await adapter.publish(p, { repo, env: { POST_WEBHOOK_URL: h.url, POST_WEBHOOK_SECRET: 's3cret' } });
    assert.equal(out.url, 'https://social.example.invalid/p/1');
    const got = h.seen[0]!;
    assert.deepEqual(JSON.parse(got.body), { id: 'p1', ref: 'cal-1', channel: 'LinkedIn', kind: 'carousel', body: 'Hello', scheduledFor: hoursAgo(1) });
    assert.equal(got.headers['x-lodestar-signature'], signatureOf('s3cret', got.body));
    assert.match(String(got.headers['x-lodestar-signature']), /^sha256=[0-9a-f]{64}$/);

    await assert.rejects(adapter.publish(p, { repo, env: {} }), /environment variable POST_WEBHOOK_URL is not set/);
    await assert.rejects(adapter.publish(p, { repo, env: { POST_WEBHOOK_URL: h.url } }), /environment variable POST_WEBHOOK_SECRET is not set/);
    await assert.rejects(adapter.publish(p, { repo, env: { POST_WEBHOOK_URL: 'http://hooks.example.invalid/x', POST_WEBHOOK_SECRET: 's' } }), /must be https/);
    await assert.rejects(adapter.publish(p, { repo, env: { POST_WEBHOOK_URL: 'not a url', POST_WEBHOOK_SECRET: 's' } }), /does not hold a valid URL/);

    const unsigned = webhookAdapter({ use: 'webhook', url_env: 'POST_WEBHOOK_URL' });
    await unsigned.publish(p, { repo, env: { POST_WEBHOOK_URL: h.url } });
    assert.equal(h.seen.at(-1)!.headers['x-lodestar-signature'], undefined);
  } finally {
    await h.close();
  }

  const down = await hook(() => ({ status: 503, body: 'try later' }));
  try {
    const err = await adapter.publish(p, { repo, env: { POST_WEBHOOK_URL: down.url, POST_WEBHOOK_SECRET: 's3cret' } }).then(() => null, (e: Error) => e);
    assert.match(err!.message, /POST_WEBHOOK_URL.*HTTP 503/);
    assert.ok(!err!.message.includes('secret-path') && !err!.message.includes('s3cret') && !err!.message.includes('127.0.0.1'), 'no URL or secret in the error');
  } finally {
    await down.close();
  }
  // A redirect is not followed: the signed body goes only to the configured address.
  const elsewhere = await hook(() => ({ status: 200, body: '{}' }));
  const moved = await hook(() => ({ status: 307, headers: { location: elsewhere.url } }));
  try {
    const err = await adapter.publish(p, { repo, env: { POST_WEBHOOK_URL: moved.url, POST_WEBHOOK_SECRET: 's3cret' } }).then(() => null, (e: Error) => e);
    assert.match(err!.message, /POST_WEBHOOK_URL.*HTTP 307/);
    assert.equal(moved.seen.length, 1);
    assert.equal(elsewhere.seen.length, 0, 'nothing reached the redirect target');
    assert.ok(!err!.message.includes('127.0.0.1'), 'the target is not named either');
  } finally {
    await moved.close();
    await elsewhere.close();
  }
  const gone = await adapter.publish(p, { repo, env: { POST_WEBHOOK_URL: down.url, POST_WEBHOOK_SECRET: 's3cret' } }).then(() => null, (e: Error) => e);
  assert.match(gone!.message, /could not be reached/);
  assert.ok(!gone!.message.includes('127.0.0.1'));
});

test('dry-run adapter writes to the outbox; module adapters load from inside the repo only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-pub-'));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'tools'), { recursive: true });
  const p = post({ state: 'approved' });
  assert.deepEqual(await dryRunAdapter.publish(p, { repo, env: {} }), {});
  assert.equal(JSON.parse(readFileSync(join(repo, '.lodestar', 'outbox', 'p1.json'), 'utf8')).body, 'Hello');
  await assert.rejects(dryRunAdapter.publish(post({ id: '../../escape' }), { repo, env: {} }), /not safe/);

  writeFileSync(join(repo, 'tools', 'object.mjs'), `export default { name: 'mine', async publish(post) { return { url: 'https://example.invalid/' + post.id }; } };\n`);
  writeFileSync(join(repo, 'tools', 'factory.mjs'), `export default (config) => ({ name: 'room-' + config.room, async publish() { return {}; } });\n`);
  writeFileSync(join(repo, 'tools', 'wrong.mjs'), `export default { hello: 1 };\n`);
  writeFileSync(join(root, 'outside.mjs'), `export default { name: 'outside', async publish() { return {}; } };\n`);
  symlinkSync(join(root, 'outside.mjs'), join(repo, 'tools', 'link.mjs'));

  const mine = await loadAdapter(repo, { use: './tools/object.mjs' });
  assert.equal(mine.name, 'mine');
  assert.deepEqual(await mine.publish(p, { repo, env: {} }), { url: 'https://example.invalid/p1' });
  assert.equal((await loadAdapter(repo, { use: './tools/factory.mjs', room: 'general' })).name, 'room-general');
  await assert.rejects(loadAdapter(repo, { use: './tools/wrong.mjs' }), /must default-export a ChannelAdapter/);
  await assert.rejects(loadAdapter(repo, { use: './tools/missing.mjs' }), /was not found in the repo/);
  assert.throws(() => modulePath(repo, '../outside.mjs'), /outside the repo/);
  assert.throws(() => modulePath(repo, join(root, 'outside.mjs')), /outside the repo/);
  assert.throws(() => modulePath(repo, './tools/link.mjs'), /points outside the repo/, 'a symlink out of the repo');
  assert.equal((await loadAdapter(repo)).name, 'dry-run');
});

test('posts run: sends what is due and legal, records failures, and a dry run publishes nothing', async () => {
  const { clones: [a, b] } = makeRemote(2);
  const c = cfg({ legal: { gate: 'agent' } });
  const yes = () => ({ ok: true, reason: 'auto' });
  const ready = (channel: string, extra: { scheduledFor?: string } = {}) => {
    const p = queuePost(a!, author, { channel, body: `to ${channel}`, ...extra });
    recordLegal(b!, counsel, p.id, 'pass');
    decidePost(b!, approver, p.id, 'approve', undefined, yes);
    return p;
  };
  const good = ready('linkedin');
  const bad = ready('x');
  const later = ready('linkedin', { scheduledFor: '2999-01-01T00:00:00Z' });
  const noLegal = queuePost(a!, author, { channel: 'linkedin', body: 'approved early by a human' });
  decidePost(b!, human, noLegal.id, 'approve');
  const waiting = queuePost(a!, author, { channel: 'linkedin', body: 'not approved' });

  // Nothing configured: a dry run. Posts stay approved and land in the outbox.
  const dry = await runDue(b!, approver, { config: c, env: {} });
  assert.deepEqual(dry.map((r) => [r.id, r.outcome]).sort(), [[bad.id, 'dry-run'], [good.id, 'dry-run'], [noLegal.id, 'blocked']].sort());
  assert.ok(existsSync(join(b!, '.lodestar', 'outbox', `${good.id}.json`)));
  assert.equal(listPosts(fetchBus(b!)).find((p) => p.id === good.id)!.state, 'approved', 'a dry run marks nothing published');

  const sent: string[] = [];
  const fake = (name: string, fails = false): PostingAdapter => ({
    name,
    async publish(p) {
      if (fails) throw new Error('HTTP 500 from the fake\nstack line');
      sent.push(p.id);
      return { url: `https://example.invalid/${p.id}` };
    },
  });
  const adapterOf = (p: QueuedPost) => fake(p.channel, p.channel === 'x');

  // --dry-run wins over real adapters.
  const forced = await runDue(b!, approver, { config: c, env: {}, dryRun: true, adapterOf });
  assert.ok(forced.every((r) => r.outcome !== 'published') && sent.length === 0);

  const results = await runDue(b!, approver, { config: c, env: {}, adapterOf });
  const by = new Map(results.map((r) => [r.id, r]));
  assert.equal(by.get(good.id)!.outcome, 'published');
  assert.equal(by.get(good.id)!.url, `https://example.invalid/${good.id}`);
  assert.equal(by.get(bad.id)!.outcome, 'failed', 'one failure does not stop the others');
  assert.equal(by.get(noLegal.id)!.outcome, 'blocked');
  assert.match(by.get(noLegal.id)!.detail!, /legal gate/);
  assert.ok(!by.has(later.id) && !by.has(waiting.id), 'not due, or not approved: never touched');
  assert.deepEqual(sent, [good.id]);

  const after = new Map(listPosts(fetchBus(a!)).map((p) => [p.id, p]));
  assert.equal(after.get(good.id)!.state, 'published');
  assert.equal(after.get(good.id)!.url, `https://example.invalid/${good.id}`);
  assert.equal(after.get(bad.id)!.state, 'approved');
  assert.deepEqual(after.get(bad.id)!.attempts!.map((x) => x.error), ['HTTP 500 from the fake']);
  assert.equal(after.get(waiting.id)!.state, 'queued');

  // A second run does not send the published post again, and --limit caps the batch.
  const again = await runDue(b!, approver, { config: c, env: {}, adapterOf, limit: 1 });
  assert.equal(again.length, 1);
  assert.deepEqual(sent, [good.id]);
});

test('posts run: a post a human pulled or legal failed while the run was under way is not sent', async () => {
  const { clones: [a, b] } = makeRemote(2);
  const c = cfg({ legal: { gate: 'agent' } });
  const yes = () => ({ ok: true, reason: 'auto' });
  const ready = (body: string, at: string) => {
    const p = queuePost(a!, author, { channel: 'linkedin', body, scheduledFor: at });
    recordLegal(b!, counsel, p.id, 'pass');
    decidePost(b!, approver, p.id, 'approve', undefined, yes);
    return p;
  };
  const first = ready('goes out', '2026-12-01T09:00:00Z');
  const pulled = ready('a human pulls this one mid-run', '2026-12-02T09:00:00Z');
  const failedLegal = ready('legal fails this one mid-run', '2026-12-03T09:00:00Z');
  const fine = ready('untouched, still goes out', '2026-12-04T09:00:00Z');

  const sent: string[] = [];
  // Sending the first post takes a while; meanwhile, from another clone, a human and legal act.
  const slow: PostingAdapter = {
    name: 'slow',
    async publish(p) {
      sent.push(p.id);
      if (p.id === first.id) {
        decidePost(a!, human, pulled.id, 'reject', 'not this week');
        recordLegal(a!, counsel, failedLegal.id, 'fail', 'names a rate');
      }
      return {};
    },
  };
  const results = await runDue(b!, approver, { config: c, env: {}, humans: HUMANS, adapterOf: () => slow });
  const by = new Map(results.map((r) => [r.id, r]));
  assert.deepEqual(sent, [first.id, fine.id], 'the stale snapshot is not trusted');
  assert.equal(by.get(pulled.id)!.outcome, 'blocked');
  assert.match(by.get(pulled.id)!.detail!, /is rejected/);
  assert.equal(by.get(failedLegal.id)!.outcome, 'blocked');
  assert.match(by.get(failedLegal.id)!.detail!, /legal: fail by legal-l \(names a rate\)/);
  assert.equal(by.get(fine.id)!.outcome, 'published');
  const after = new Map(listPosts(fetchBus(a!)).map((p) => [p.id, p.state]));
  assert.deepEqual([first, pulled, failedLegal, fine].map((p) => after.get(p.id)), ['published', 'rejected', 'approved', 'published']);

  // Legal fails it during its own send: it went out, but the bus refuses to call it published.
  const late = ready('legal fails it while it is being sent', '2026-12-05T09:00:00Z');
  const racing: PostingAdapter = { name: 'racing', async publish(p) { sent.push(p.id); recordLegal(a!, counsel, p.id, 'fail', 'too late'); return {}; } };
  const raced = (await runDue(b!, approver, { config: c, env: {}, humans: HUMANS, adapterOf: () => racing })).find((r) => r.id === late.id);
  assert.equal(raced!.outcome, 'failed');
  assert.match(raced!.detail!, /sent, but not recorded \(legal: fail/);
  assert.equal(listPosts(fetchBus(a!)).find((p) => p.id === late.id)!.state, 'approved');
  // The same check guards marking it by hand, inside the transaction.
  assert.throws(() => markPublished(b!, approver, late.id, undefined, (p) => legalCleared(c, p, HUMANS)), /legal: fail/);
});

test('posts run: the sent marker stops a second send when the bus record failed; unsafe ids and unreadable schedules are blocked', async () => {
  const { clones: [a, b] } = makeRemote(2);
  const c = cfg({});
  const p = queuePost(a!, author, { channel: 'linkedin', body: 'once only' });
  decidePost(b!, human, p.id, 'approve');
  let calls = 0;
  // The platform took the post, but answers with a link the bus will not store.
  const adapter: PostingAdapter = { name: 'odd-link', async publish() { calls++; return { url: 'javascript:alert(1)' }; } };
  const [first] = await runDue(b!, approver, { config: c, env: {}, adapterOf: () => adapter });
  assert.equal(first!.outcome, 'failed');
  assert.match(first!.detail!, /sent, but not recorded/);
  assert.equal(calls, 1);
  assert.deepEqual(readdirSync(join(b!, '.lodestar', 'sent')), [`${p.id}.json`]);
  assert.equal(listPosts(fetchBus(a!))[0]!.state, 'approved');

  const [second] = await runDue(b!, approver, { config: c, env: {}, adapterOf: () => adapter });
  assert.equal(calls, 1, 'the marker stops a second send');
  assert.equal(second!.outcome, 'published', 'and the next run records it');
  assert.equal(listPosts(fetchBus(a!))[0]!.state, 'published');

  // Records written around the API: an id that would escape the marker folder, and a schedule that is not a time.
  const record = { author: author.id, theater: 'social', channel: 'x', body: 'hi', state: 'approved', queuedAt: hoursAgo(2), decidedBy: human.id, decidedAt: hoursAgo(1) };
  transact(a!, 'hand-written records', { name: 't', email: 't@example.invalid' }, () => [
    { path: 'posts/evil.json', content: JSON.stringify({ ...record, id: '../../escape' }) },
    { path: 'posts/stuck.json', content: JSON.stringify({ ...record, id: 'stuck', scheduledFor: 'tomorrow-ish' }) },
  ]);
  const results = await runDue(b!, approver, { config: c, env: {}, adapterOf: () => adapter });
  assert.equal(calls, 1, 'neither is sent');
  const by = new Map(results.map((r) => [r.id, r]));
  assert.equal(by.get('../../escape')!.outcome, 'blocked');
  assert.match(by.get('../../escape')!.detail!, /not safe to use as a file name/);
  assert.equal(by.get('stuck')!.outcome, 'blocked');
  assert.match(describeResult(by.get('stuck')!), /^blocked   stuck to x: its schedule "tomorrow-ish" is not a readable time/);
  assert.deepEqual(readdirSync(join(b!, '.lodestar', 'sent')), [`${p.id}.json`]);
});

test('cli: queue --ref twice exits 0; posts legal runs the configured command; run exits 1 on a failed send', () => {
  const { clones: [a, b] } = makeRemote(2);
  const cli = join(import.meta.dirname, '..', 'bin', 'lodestar.mjs');
  const yaml = `autonomy:\n  level: full\npublish:\n  legal:\n    gate: agent\n    checklist: docs/legal-checklist.md\n    command: "node check.mjs"\n  adapters:\n    default: { use: webhook, url_env: LODESTAR_TEST_NO_SUCH_URL }\n`;
  const check = `import { readFileSync } from 'node:fs';\nconst body = readFileSync(process.env.LODESTAR_POST_FILE, 'utf8');\nif (!process.env.LODESTAR_POST_KIND || !process.env.LODESTAR_POST_CHANNEL) process.exit(2);\nprocess.exit(/guaranteed/i.test(body) ? 1 : 0);\n`;
  for (const dir of [a!, b!]) {
    writeFileSync(join(dir, 'lodestar.yaml'), yaml);
    writeFileSync(join(dir, 'check.mjs'), check);
  }
  const run = (dir: string, who: Agent, ...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, LODESTAR_AGENT: who.id, LODESTAR_ROLE: who.role };
    delete env.LODESTAR_TEST_NO_SUCH_URL;
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', env });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  const first = run(a!, author, 'posts', 'queue', '--channel', 'linkedin', '--kind', 'carousel', '--ref', 'cal-1', 'Five', 'tips');
  assert.equal(first.code, 0, first.out);
  const id = /queued (\S+) at the publish gate/.exec(first.out)![1]!;
  assert.match(first.out, /needs a legal pass first/);
  const second = run(a!, author, 'posts', 'queue', '--channel', 'linkedin', '--ref', 'cal-1', 'Five', 'tips');
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, new RegExp(`already queued ${id} \\(ref cal-1, queued, by herald-a\\)`), 'says whose post holds the ref');

  const own = run(a!, author, 'posts', 'legal', id, '--pass');
  assert.equal(own.code, 1);
  assert.match(own.out, /author of a post cannot record its legal verdict/);
  const early = run(b!, approver, 'posts', 'approve', id);
  assert.equal(early.code, 1);
  assert.match(early.out, /waiting at the legal gate/);
  const check1 = run(b!, approver, 'autonomy', 'check', 'publish', '--post', id);
  assert.match(check1.out, /^WAIT .*legal gate/m);

  const ok = run(b!, counsel, 'posts', 'legal', id, '--pass');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /legal checklist: docs\/legal-checklist\.md/);
  assert.match(ok.out, /legal: pass/);
  assert.equal(run(b!, counsel, 'posts', 'approve', id).code, 1, 'the legal reviewer does not also approve');
  assert.equal(run(b!, approver, 'posts', 'approve', id).code, 0);

  const risky = run(a!, author, 'posts', 'queue', '--channel', 'linkedin', 'Guaranteed', 'returns');
  const riskyId = /queued (\S+) at the publish gate/.exec(risky.out)![1]!;
  const refused = run(b!, counsel, 'posts', 'legal', riskyId, '--pass');
  assert.equal(refused.code, 1, 'a failing command fails the gate whatever flag was given');
  assert.match(refused.out, /legal\.command failed \(exit 1\): recording a fail/);
  const listed = JSON.parse(run(b!, counsel, 'posts', 'list', '--json').out) as (QueuedPost & { legalState: string })[];
  assert.equal(listed.find((p) => p.id === riskyId)!.legalState, 'fail');
  assert.equal(listed.find((p) => p.id === riskyId)!.state, 'queued');

  // Marking a post published by hand goes through the legal gate too: approved by a human, never passed.
  const unpassed = queuePost(a!, author, { channel: 'linkedin', body: 'sent by hand' });
  decidePost(b!, human, unpassed.id, 'approve');
  const byHand = run(b!, approver, 'posts', 'published', unpassed.id, '--link', 'https://example.invalid/p/9');
  assert.equal(byHand.code, 1, byHand.out);
  assert.match(byHand.out, /waiting at the legal gate/);
  assert.equal(listPosts(fetchBus(a!)).find((p) => p.id === unpassed.id)!.state, 'approved');
  decidePost(b!, human, unpassed.id, 'reject', 'test done');

  // An agent that declares the human role under its own id gets no further than an agent would.
  const mine = queuePost(a!, author, { channel: 'linkedin', body: 'my own post' });
  const selfApprove = run(a!, { id: author.id, role: 'human' }, 'posts', 'approve', mine.id);
  assert.equal(selfApprove.code, 1);
  assert.match(selfApprove.out, /author of a post never approves/);
  const pretend = run(b!, { id: 'builder-x', role: 'human' }, 'posts', 'approve', mine.id);
  assert.equal(pretend.code, 1);
  assert.match(pretend.out, /not registered as a human/);
  assert.match(run(b!, { id: 'builder-x', role: 'human' }, 'posts', 'reject', mine.id).out, /not registered as a human/);
  assert.equal(listPosts(fetchBus(a!)).find((p) => p.id === mine.id)!.state, 'queued');
  decidePost(b!, human, mine.id, 'reject', 'test done');

  const due = JSON.parse(run(b!, approver, 'posts', 'due', '--json').out) as { id: string; adapter: string }[];
  assert.deepEqual(due.map((p) => [p.id, p.adapter]), [[id, 'webhook']]);
  const dry = run(b!, approver, 'posts', 'run', '--dry-run');
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /dry run .*nothing sent/);
  const failed = run(b!, approver, 'posts', 'run');
  assert.equal(failed.code, 1);
  assert.match(failed.out, /failed .*LODESTAR_TEST_NO_SUCH_URL is not set/);
  assert.equal(listPosts(fetchBus(b!)).find((p) => p.id === id)!.attempts?.length, 1);
});
