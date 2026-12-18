/**
 * Bus text on a terminal (decision 0074). A record on the bus is someone else's bytes: the readers
 * check that a field is a string and little more. Every test here plants a record by hand (no CLI,
 * no checks), runs the real command, and asserts that nothing a terminal acts on reaches the
 * output, that the hidden characters show as tokens, and that no field starts a line of its own.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import { transact, type Change } from '../src/bus/bus.ts';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { FIELD_MAX, fieldText, visible } from '../src/bus/render.ts';
import { recordText } from '../src/bus/posts.ts';
import { resolve } from '../src/autonomy/policy.ts';
import { buildReport, renderReport, type RepoReport } from '../src/report/report.ts';
import type { WarInput } from '../src/warroom/types.ts';
import { OPP_YAML, makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');

/** Every byte a terminal acts on, or that changes how the text around it is shown (as in render.test.ts), a line feed aside. */
const UNSAFE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}\ud800-\udfff]/u;

/** Erase line, a window title ended by BEL, a C1 CSI, a bidi override, a bidi mark and a tag character, then a line break and a forged line. */
const H = '\x1b[2K\x1b]0;t\x07\u009b2K\u202e\u061c\u{E0001}\nFORGED';
/** The same as `visible` and `fieldText` show it. */
const H_TOKENS = '␛[2K␛]0;t␇<U+009B>2K<U+202E><U+061C><U+E0001>␊FORGED';
/** The same as `safeLine` shows it on an error or warning line. */
const H_ESCAPED = '\\u001b[2K\\u001b]0;t\\u0007\\u009b2K\\u202e\\u061c\\u{e0001}\\nFORGED';

const alice: Agent = { id: 'builder-a', role: 'builder' };

/** Put files on the bus as a hand edit would: no CLI, no checks. */
function plant(repo: string, files: Record<string, string>): void {
  transact(repo, 'hand edit', identityOf(alice), () => Object.entries(files).map(([path, content]): Change => ({ path, content })));
}

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}
const run = (cwd: string, args: string[], env: Record<string, string> = {}, nodeArgs: string[] = []): Ran =>
  spawnSync(process.execPath, ['--import', tsx, ...nodeArgs, cli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, LODESTAR_AGENT: 'builder-b', LODESTAR_ROLE: 'builder', GITHUB_TOKEN: '', GITHUB_REPOSITORY: '', LODESTAR_INDEX: '', ...env },
  });

/** Nothing a terminal acts on in either stream, and no line that the hostile value started. */
function assertSafe(r: Ran, what: string): void {
  assert.ok(!UNSAFE.test(r.stdout), `${what}: stdout ${JSON.stringify(r.stdout)}`);
  assert.ok(!UNSAFE.test(r.stderr), `${what}: stderr ${JSON.stringify(r.stderr)}`);
  for (const line of `${r.stdout}\n${r.stderr}`.split('\n')) assert.ok(!line.startsWith('FORGED'), `${what}: a field started a line: ${JSON.stringify(line)}`);
}

/** A remote with two clones; the second is registered as builder-b, who runs the commands. */
function bus(): { a: string; b: string; origin: string } {
  const {
    origin,
    clones: [a, b],
  } = makeRemote(2);
  hello(b!, 'builder', 'builder-b');
  return { a: a!, b: b!, origin };
}

const now = () => new Date().toISOString();
const claimRecord = (over: Record<string, unknown> = {}) => JSON.stringify({ opp: 'OPP-0001', agent: 'builder-a', branch: 'opp/OPP-0001-x', claimedAt: now(), heartbeatAt: now(), ...over });
/** What `fieldText(value, max)` must print for a value longer than `max`: the first `max - 1` shown characters and `…`. */
const cutAt = (value: string, max: number) => [...visible(value)].slice(0, max - 1).join('') + '…';
const long = (marker: string) => `${marker}${H}${'x'.repeat(400)}`;

// ── the helper ──────────────────────────────────────────────────────────────────────────────────

test('fieldText: one line, hidden characters as tokens, cut at the bound with an ellipsis', () => {
  assert.equal(fieldText(`a${H}`), `a${H_TOKENS}`);
  assert.equal(fieldText('plain-id'), 'plain-id', 'plain text is unchanged');
  assert.equal(fieldText(undefined), '', 'a missing field is empty');
  assert.equal(fieldText(null), '');
  assert.equal(fieldText(42), '42', 'a value that is not a string is shown as text');
  assert.equal(FIELD_MAX, 80);
  assert.equal(fieldText('x'.repeat(80)), 'x'.repeat(80), 'exactly at the bound: whole');
  assert.equal(fieldText('x'.repeat(81)), 'x'.repeat(79) + '…', 'the default bound is FIELD_MAX');
  assert.equal(fieldText('y'.repeat(300), 200), 'y'.repeat(199) + '…');
  assert.equal([...fieldText('🙂'.repeat(100), 10)].length, 10, 'counted in characters, not UTF-16 units');
  // The bound counts what is shown: a token is several characters, and a cut never leaves a raw byte behind.
  assert.equal(fieldText('\u202e'.repeat(40), 20), '<U+202E><U+202E><U+…');
  assert.ok(!UNSAFE.test(fieldText(H.repeat(50), 200)));
});

// ── status ──────────────────────────────────────────────────────────────────────────────────────

test('status: every column that holds bus text is one bounded field with tokens, and the table stays a table', () => {
  const { a, b } = bus();
  const v = { id: long('AID'), anote: long('ANOTE'), opp: long('COPP'), agent: long('CAGENT'), branch: long('CBRANCH'), decision: long('CDECISION'), cnote: long('CNOTE') };
  plant(a, {
    'agents/evil.json': JSON.stringify({ id: v.id, role: 'builder', startedAt: now(), lastSeenAt: now(), readCursor: null, note: v.anote }),
    'claims/OPP-0001.json': claimRecord({ opp: v.opp, agent: v.agent, branch: v.branch, humanDecision: v.decision, note: v.cnote }),
  });
  const r = run(b, ['status']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'status');
  const lines = r.stdout.split('\n');
  const agentRow = lines.find((l) => l.startsWith('AID'))!;
  const claimRow = lines.find((l) => l.startsWith('COPP'))!;
  assert.ok(agentRow && claimRow, r.stdout);
  // One cell each, in order, cut at its own bound: id 80, note 200; opp 80, agent 80, branch 120, for-human text 200, note 200.
  assert.match(agentRow, /^AID␛\[2K␛\]0;t␇<U\+009B>2K<U\+202E><U\+061C><U\+E0001>␊FORGEDx+…  builder +0m ago +ANOTE␛\[2K/);
  assert.deepEqual(agentRow.split(/ {2,}/), [cutAt(v.id, 80), 'builder', '0m ago', cutAt(v.anote, 200)]);
  assert.deepEqual(claimRow.split(/ {2,}/), [cutAt(v.opp, 80), cutAt(v.agent, 80), '0m ago', cutAt(v.branch, 120), `[for human: ${cutAt(v.decision, 200)}] ${cutAt(v.cnote, 200)}`]);
  // The marker for "this is you" still compares the id as written, and a plain row is unchanged.
  assert.ok(lines.some((l) => /^builder-b \* +builder +0m ago$/.test(l)), r.stdout);
  assert.equal(lines.filter((l) => l.startsWith('builder-b')).length, 1);
});

test('status: short plain fields print as they did, and a note without a for-human decision has no prefix', () => {
  const { a, b } = bus();
  plant(a, { 'claims/OPP-0001.json': claimRecord({ note: 'half done' }) });
  const r = run(b, ['status']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OPP-0001 {2}builder-a {2}0m ago {5}opp\/OPP-0001-x {2}half done$/m);
});

// ── rank, and table() ───────────────────────────────────────────────────────────────────────────

test('rank: a claim holder is a bounded field with tokens', () => {
  const { a, b } = bus();
  const agent = long('HOLDER');
  plant(a, { 'claims/OPP-0001.json': claimRecord({ agent }) });
  const r = run(b, ['rank']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'rank');
  const row = r.stdout.split('\n').find((l) => l.startsWith('OPP-0001'))!;
  assert.equal(row.split(/ {2,}/)[5], cutAt(agent, 80), 'the CLAIM cell is cut at 80');
  assert.equal(row.split(/ {2,}/)[6], 'Example opportunity');
});

test('table: column widths are those of the cells as shown, so a cell with hidden characters keeps the next column in line', () => {
  const { a, b } = bus();
  // Four characters as written, 25 as shown: wider than the CLAIM header only once it is shown.
  plant(a, { 'claims/OPP-0001.json': claimRecord({ agent: 'z\u202e\u202e\u202e' }) });
  const r = run(b, ['rank']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'rank');
  const [header, row] = r.stdout.split('\n');
  assert.ok(row!.includes('z<U+202E><U+202E><U+202E>  Example opportunity'), r.stdout);
  assert.equal(header!.indexOf('TITLE'), row!.indexOf('Example opportunity'), 'TITLE sits over the title');
});

test('incident list: every cell is shown with tokens (table cleans cells no field helper touched)', () => {
  const { a, b } = bus();
  const item = { id: 'OPP-0002' };
  plant(a, {
    'incidents/INC-open.json': JSON.stringify({ id: `IID${H}`, check: `ICHECK${H}`, url: `IURL${H}`, urls: [], opp: `IOPP${H}`, item, state: 'open', openedAt: now(), openedBy: 'ci' }),
    'incidents/INC-closed.json': JSON.stringify({ id: 'INC-closed', check: 'uptime', url: 'https://example.invalid/run', urls: [], opp: 'OPP-0002', item, state: 'closed', openedAt: now(), openedBy: 'ci', writeup: `IWRITEUP${H}`, owner: `IOWNER${H}`, due: `IDUE${H}` }),
  });
  const r = run(b, ['incident', 'list', '--all']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'incident list');
  for (const marker of ['IID', 'ICHECK', 'IURL', 'IOPP', 'IWRITEUP', 'IOWNER', 'IDUE']) assert.ok(r.stdout.includes(`${marker}${H_TOKENS}`), `${marker}: ${r.stdout}`);
  assert.equal(r.stdout.trimEnd().split('\n').length, 3, 'a header and one line per incident');
  // Widths are measured on the cells as shown, so the columns line up under the header.
  const [header, ...rows] = r.stdout.trimEnd().split('\n');
  const open = rows.find((l) => l.startsWith('IID'))!;
  assert.equal(open.indexOf('  open  ') + 2, header!.indexOf('STATE'), r.stdout);
  assert.equal(open.indexOf('ICHECK'), header!.indexOf('CHECK'), r.stdout);
  const json = run(b, ['incident', 'list', '--all', '--json']);
  assert.ok(JSON.parse(json.stdout).some((i: { id: string }) => i.id === `IID${H}`), '--json carries the record as written');
});

// ── the review gate ─────────────────────────────────────────────────────────────────────────────

/** A PR 7 on the remote with a review request, and the head it points at. */
function pr7(a: string): string {
  git(a, ['push', '-q', 'origin', 'HEAD:refs/pull/7/head']);
  const head = git(a, ['rev-parse', 'HEAD']);
  plant(a, { 'reviews/pr-7/request.json': JSON.stringify({ pr: 7, author: 'builder-a', branch: 'opp/OPP-0001-x', opp: 'OPP-0001', at: now() }) });
  return head;
}
const reviewRecord = (over: Record<string, unknown>) => JSON.stringify({ pr: 7, sha: 'c'.repeat(40), reviewer: 'reviewer-r', verdict: 'comment', blocking: 0, at: now(), body: 'ok', ...over });

test('review status: a review\'s time, reviewer and commit are fields with tokens, each on the review\'s own line', () => {
  const { a, b } = bus();
  pr7(a);
  plant(a, {
    'reviews/pr-7/r-at.json': reviewRecord({ at: `RAT${H}` }),
    'reviews/pr-7/r-who.json': reviewRecord({ reviewer: `RWHO${H}` }),
    'reviews/pr-7/r-sha.json': reviewRecord({ sha: `S\x1b\u202e\nFORGED-SHA` }),
  });
  const r = run(b, ['review', 'status', '--pr', '7']);
  assertSafe(r, 'review status');
  const lines = r.stdout.split('\n');
  assert.ok(lines.some((l) => l.startsWith(`  RAT${H_TOKENS}  reviewer-r `)), r.stdout);
  assert.ok(lines.some((l) => l.includes(`  RWHO${H_TOKENS} comment `)), r.stdout);
  assert.ok(lines.some((l) => l.endsWith('@ S␛<U+202E>␊FOR (outdated)')), `the first seven characters of the commit, shown: ${r.stdout}`);
  assert.equal(lines.filter((l) => l.startsWith('  ')).length, 3, 'one line per review');
  assert.equal(r.status, 1, 'no approval, so the gate is not open');
  assert.match(r.stdout, /^PENDING: Awaiting independent review of /m);
});

test('review status: a long reviewer id is cut, and a plain review prints as it did', () => {
  const { a, b } = bus();
  const head = pr7(a);
  const who = `LONG${'w'.repeat(200)}`;
  plant(a, {
    'reviews/pr-7/r-long.json': reviewRecord({ reviewer: who, at: '2026-12-18T01:00:00.000Z' }),
    'reviews/pr-7/r-plain.json': reviewRecord({ reviewer: 'reviewer-r', sha: head, at: '2026-12-18T02:00:00.000Z' }),
  });
  const r = run(b, ['review', 'status', '--pr', '7']);
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], `  2026-12-18T01:00:00.000Z  ${cutAt(who, 80)} comment          @ ccccccc (outdated)`);
  assert.equal(lines[1], `  2026-12-18T02:00:00.000Z  reviewer-r       comment          @ ${head.slice(0, 7)}`);
  // A time is bounded like any other field.
  plant(a, { 'reviews/pr-7/r-time.json': reviewRecord({ at: `0${'t'.repeat(200)}` }) });
  assert.ok(run(b, ['review', 'status', '--pr', '7']).stdout.split('\n')[0]!.startsWith(`  ${cutAt(`0${'t'.repeat(200)}`, 80)}  reviewer-r `));
});

test('review status: the gate line names reviewers from the bus with tokens, on one line', () => {
  const { a, b } = bus();
  const head = pr7(a);
  plant(a, { 'reviews/pr-7/r-ok.json': reviewRecord({ reviewer: `GATE${H}`, sha: head, verdict: 'approve' }) });
  const r = run(b, ['review', 'status', '--pr', '7']);
  assertSafe(r, 'review status gate line');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.split('\n').includes(`SUCCESS: Approved by GATE${H_TOKENS} on ${head.slice(0, 7)}`), r.stdout);
});

test('review gate-all: the line it prints shows the description with tokens; the commit status it sends is unchanged', () => {
  const { a, b } = bus();
  const head = pr7(a);
  plant(a, { 'reviews/pr-7/r-ok.json': reviewRecord({ reviewer: `GATE${H}`, sha: head, verdict: 'approve' }) });
  const sent = join(mkdtempSync(join(tmpdir(), 'lodestar-bus-text-')), 'sent.jsonl');
  // GitHub, stood in for: one open PR, and every status that is posted is written down.
  const stub = `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('/pulls?')) return new Response(JSON.stringify([{ number: 7, head: { sha: process.env.TEST_HEAD } }]), { status: 200 });
  if (init.method === 'POST') appendFileSync(process.env.TEST_SENT, String(init.body) + '\\n');
  return new Response('{}', { status: 201 });
};`;
  const r = run(b, ['review', 'gate-all'], { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'acme/app', TEST_HEAD: head, TEST_SENT: sent }, ['--import', `data:text/javascript,${encodeURIComponent(stub)}`]);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'gate-all');
  assert.ok(r.stdout.split('\n').includes(`#7 @ ${head.slice(0, 7)}: success (Approved by GATE${H_TOKENS} on ${head.slice(0, 7)})`), r.stdout);
  const status = JSON.parse(readFileSync(sent, 'utf8').trim());
  assert.equal(status.description, `Approved by GATE${H} on ${head.slice(0, 7)}`, 'the commit status is not terminal output: as before');
  assert.equal(status.state, 'success');
});

// ── posts ───────────────────────────────────────────────────────────────────────────────────────

const postRecord = (over: Record<string, unknown> = {}) => ({ id: 'p1', author: 'builder-a', theater: 'social', channel: 'linkedin', body: 'the body', state: 'queued', queuedAt: now(), ...over });
/** One hostile value per first-line field a record can carry (state and theater are checked against their lists on read). */
const hostilePost = (over: Record<string, unknown> = {}) =>
  postRecord({
    id: `PID${H}`,
    kind: `PKIND${H}`,
    channel: `PCHANNEL${H}`,
    author: `PAUTHOR${H}`,
    opp: `POPP${H}`,
    ref: `PREF${H}`,
    scheduledFor: `PAT${H}`,
    attempts: [{ at: now(), error: `PERROR${H}` }],
    ...over,
  });
const POST_MARKERS = ['PID', 'PKIND', 'PCHANNEL', 'PAUTHOR', 'POPP', 'PREF', 'PAT', 'PERROR'];

test('posts list: with no note under it, every first-line field (the last send error too) shows hidden characters as tokens', () => {
  const { a, b } = bus();
  plant(a, { 'posts/p1.json': JSON.stringify(hostilePost()) });
  const r = run(b, ['posts', 'list']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'posts list');
  const first = r.stdout.split('\n')[0]!;
  assert.equal(
    first,
    `PID${H_TOKENS}  [queued] PKIND${H_TOKENS} → PCHANNEL${H_TOKENS} (social) by PAUTHOR${H_TOKENS} · POPP${H_TOKENS} · ref PREF${H_TOKENS} · at PAT${H_TOKENS} · last send failed: PERROR${H_TOKENS}`,
  );
  assert.equal(r.stdout.split('\n')[1], '   │ the body', 'the body follows behind its gutter');
  for (const sub of ['due']) assertSafe(run(b, ['posts', sub]), `posts ${sub}`);
  // Each field is bounded at 200.
  const error = `E${'e'.repeat(400)}`;
  plant(a, { 'posts/p1.json': JSON.stringify(postRecord({ attempts: [{ at: now(), error }] })) });
  assert.ok(run(b, ['posts', 'list']).stdout.split('\n')[0]!.endsWith(` · last send failed: ${cutAt(error, 200)}`));
  // --json is the record as written.
  plant(a, { 'posts/p1.json': JSON.stringify(hostilePost()) });
  const json = JSON.parse(run(b, ['posts', 'list', '--json']).stdout);
  assert.equal(json[0].attempts[0].error, `PERROR${H}`);
  assert.equal(json[0].channel, `PCHANNEL${H}`);
});

test('posts list: over a HELD note the first line stays on recordText (decision 0072): never the raw bytes, and no backtick', () => {
  const { a, b } = bus();
  const record = hostilePost({ ref: `PREF\`lodestar posts published x\`${H}`, sendHeld: { at: now(), reason: 'a send may have gone out' } });
  plant(a, { 'posts/p1.json': JSON.stringify(record) });
  const r = run(b, ['posts', 'list']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'posts list, held');
  const [first, note] = r.stdout.split('\n');
  assert.match(note!, /^ {3}HELD: /);
  assert.ok(!first!.includes('`') && !first!.includes('␛') && !first!.includes('<U+'), `cleaned, not shown as tokens: ${first}`);
  for (const marker of POST_MARKERS) assert.ok(first!.includes(marker), `${marker}: ${first}`);
  assert.ok(first!.includes(`last send failed: ${recordText(`PERROR${H}`, 200)}`), first);
  assert.ok(first!.startsWith(`${recordText(`PID${H}`, 200)}  [queued] `), first);
});

test('posts queue: a repeated ref names the post already queued with its id and author as fields', () => {
  const { a, b } = bus();
  plant(a, { 'posts/p1.json': JSON.stringify(postRecord({ id: `QID${H}`, author: `QAUTHOR${H}`, ref: 'weekly-1' })) });
  const r = run(b, ['posts', 'queue', '--channel', 'linkedin', '--ref', 'weekly-1', 'again']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'posts queue');
  assert.equal(r.stdout, `already queued QID${H_TOKENS} (ref weekly-1, queued, by QAUTHOR${H_TOKENS})\n`);
  // Bounded as fields are.
  plant(a, { 'posts/p1.json': JSON.stringify(postRecord({ id: `I${'i'.repeat(300)}`, author: `A${'a'.repeat(300)}`, ref: 'weekly-1' })) });
  assert.equal(run(b, ['posts', 'queue', '--channel', 'linkedin', '--ref', 'weekly-1', 'again']).stdout, `already queued ${cutAt(`I${'i'.repeat(300)}`, 80)} (ref weekly-1, queued, by ${cutAt(`A${'a'.repeat(300)}`, 80)})\n`);
});

// ── report ──────────────────────────────────────────────────────────────────────────────────────

const NOW = Date.parse('2026-12-14T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();

/** A report with a hostile value in every section, each behind its own marker. */
function hostileReport(): RepoReport {
  const item = (marker: string) => ({ id: 'OPP-0001', title: `${marker}${H}` });
  return {
    source: `SOURCE${H}`,
    since: hoursAgo(24),
    until: hoursAgo(0),
    level: `LEVEL${H}`,
    publish: 'human',
    select: 'auto',
    heading: 'set',
    course: { set: true, line: `COURSE${H}`, source: 'bus', selects: true, onHeading: [item('ONHEADING')], offHeading: [item('OFFHEADING')], onCount: 1, offCount: 1, next: [{ id: 'OPP-0003', title: `PICKS${H}`, wsjf: 2, via: 'heading' }] },
    shipped: [item('SHIPPED')],
    published: [{ id: 'p1', channel: `PUBLISHED${H}` }],
    wins: [{ title: `WIN${H}` }],
    needsYou: [{ what: `NEEDSWHAT${H}`, detail: `NEEDSDETAIL${H}` }],
    inProgress: [{ opp: 'OPP-0001', title: 't', agent: `HOLDER${H}`, heartbeatHoursAgo: 1, stale: false }],
    openPrs: [{ pr: 7, opp: `PROPP${H}`, state: 'pending' }],
    trouble: [{ severity: 'incident', title: `TROUBLE${H}` }],
    closedIncidents: [{ id: 'INC-1', check: `INCCHECK${H}`, resolution: 'fixed', closedBy: 'builder-a', writeup: 'w.md', owner: 'human', due: '2026-12-20' }],
    due: [{ id: 'OPP-0004', title: `DUE${H}`, due: '2026-12-20', daysLeft: 6, overdue: false } as unknown as RepoReport['due'][number]],
    nextUp: [{ id: 'OPP-0005', title: `NEXT${H}`, wsjf: 1, selected: false, via: 'any' }],
    channels: [{ id: 'x-acme', platform: 'x', purpose: 'News', owner: 'human', connected: true, status: 'live', health: { level: 'trouble', reasons: [`CHANNEL${H}`] } } as RepoReport['channels'][number]],
    signals: [],
    spend: { totals: { usd: 3 }, cap: `CAP${H}`, weekSpent: { usd: 3 }, paused: true, pausedReason: `pickup is paused: PAUSED${H}`, lift: { by: `LIFTBY${H}`, at: `LIFTAT${H}`, spentSince: { usd: 1 } } },
    steer: { issue: 9, steered: [`STEERED${H}`], commands: [`COMMAND${H}`], more: `MORE${H}` } as RepoReport['steer'],
    warnings: [`WARNING${H}`],
  };
}

test('report: every line built from a report shows hidden characters as tokens, and no field starts a line or a section', () => {
  const text = renderReport([hostileReport()]);
  assert.ok(!UNSAFE.test(text), JSON.stringify(text));
  const lines = text.split('\n');
  assert.ok(!lines.some((l) => l.startsWith('FORGED')), text);
  const t = (marker: string) => `${marker}${H_TOKENS}`;
  // One line per site that prints a field: the project line, the level line, then each section.
  for (const line of [
    `## ${t('SOURCE')}`,
    `Automation level: ${t('LEVEL')} (publish: human)`,
    `- Course: ${t('COURSE')}`,
    `- On heading: OPP-0001 ${t('ONHEADING')}`,
    `- Off heading: OPP-0001 ${t('OFFHEADING')}`,
    `- Picks next: OPP-0003 ${t('PICKS')} (WSJF 2.0)`,
    `- ${t('NEEDSWHAT')}: ${t('NEEDSDETAIL')}`,
    `- This week: $3.00 of the ${t('CAP')} cap`,
    `- Pause lifted by ${t('LIFTBY')} at ${t('LIFTAT')}; $1.00 spent since`,
    `- Pickup is PAUSED: ${t('PAUSED')}`,
    `- OPP-0004 ${t('DUE')}: due 2026-12-20 (in 6 days)`,
    `- OPP-0001 ${t('SHIPPED')}`,
    `- post p1 on ${t('PUBLISHED')}`,
    `- ${t('WIN')}`,
    `- OPP-0001 t: ${t('HOLDER')}, heartbeat 1h ago`,
    `- #7 (${t('PROPP')}): pending`,
    `- x (x-acme): TROUBLE: ${t('CHANNEL')}`,
    `- incident: ${t('TROUBLE')}`,
    `- INC-1: the ${t('INCCHECK')} check, closed by builder-a: fixed (write-up w.md, owner human, due 2026-12-20)`,
    `- OPP-0005 ${t('NEXT')} (WSJF 1.0) (not selected yet)`,
    `- Steered since the last log: ${t('STEERED')}`,
    `- \`${t('COMMAND')}\``,
    `- ${t('MORE')}`,
    `_Warnings: ${t('WARNING')}_`,
  ]) {
    assert.ok(lines.includes(line), `missing ${JSON.stringify(line)} in\n${text}`);
  }
  // The sections are this code's and nothing else's: one project heading, each bold title once.
  assert.equal(lines.filter((l) => l.startsWith('## ')).length, 1);
  assert.equal(lines.filter((l) => l === '**Needs you**').length, 1);
  // The other steering form (a note in place of the commands) goes through the same guard.
  const noted = renderReport([{ ...hostileReport(), steer: { issue: 9, steered: [], commands: [], note: `NOTE${H}` } as RepoReport['steer'] }]);
  assert.ok(noted.split('\n').includes(`- ${t('NOTE')}`) && !UNSAFE.test(noted), noted);
});

test('report: text read from the bus by buildReport (a message, a claim, a post, an event) is shown with tokens; plain reports are unchanged', () => {
  const opp = { id: 'OPP-0001', title: 'Item', type: 'build', pillar: 'risks-opportunities', status: 'scored', summary: 's', source: ['t'], scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3, toil_hours_per_week: 0 }, depends_on: [], agent_mode: 'autonomous', acceptance: ['works'] };
  const input = (over: Partial<WarInput>): WarInput =>
    ({ mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities: [opp], agents: [], claims: [], messages: [], events: [], posts: [], prs: [], apps: [], warnings: [], ...over }) as WarInput;
  const hostile = input({
    claims: [{ opp: 'OPP-0001', agent: `HOLDER${H}`, branch: 'b', claimedAt: hoursAgo(2), heartbeatAt: hoursAgo(1) }],
    messages: [{ id: 'm1', from: `SENDER${H}`, to: ['human'], kind: 'decision-request', opp: 'OPP-0001', at: hoursAgo(1), body: `BODY${H}\nsecond line` }],
    posts: [{ id: 'p1', author: 'builder-a', theater: 'social', channel: `PUBLISHED${H}`, body: 'hi', state: 'published', queuedAt: hoursAgo(3), decidedAt: hoursAgo(2), publishedAt: hoursAgo(2) } as WarInput['posts'][number]],
    events: [{ id: 'e1', from: 'ci', theater: 'platform', severity: 'incident', title: `EVENT${H}`, at: hoursAgo(2) }],
  });
  const text = renderReport([buildReport(hostile, resolve({ level: 'guided' }, 'file'), new Set(['human']))]);
  assert.ok(!UNSAFE.test(text), JSON.stringify(text));
  assert.ok(!text.split('\n').some((l) => l.startsWith('FORGED')), text);
  for (const marker of ['HOLDER', 'SENDER', 'EVENT']) assert.ok(text.includes(`${marker}${H_TOKENS}`), `${marker}: ${text}`);
  // A report with nothing hidden in it is byte for byte what it was: `visible` leaves plain text alone.
  const plain = buildReport(input({ claims: [{ opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(2), heartbeatAt: hoursAgo(1) }] }), resolve({ level: 'guided' }, 'file'), new Set(['human']));
  assert.ok(renderReport([plain]).includes('- OPP-0001 Item: builder-a, heartbeat 1h ago'));
});

test('lodestar report: a hostile claim holder on the bus is shown with tokens on the terminal and in --out FILE; --json carries it as written', () => {
  const { a, b } = bus();
  plant(a, { 'claims/OPP-0001.json': claimRecord({ agent: `HOLDER${H}` }) });
  const r = run(b, ['report']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'report');
  assert.match(r.stdout, /^- OPP-0001 Example opportunity: HOLDER␛\[2K␛\]0;t␇<U\+009B>2K<U\+202E><U\+061C><U\+E0001>␊FORGED, heartbeat 0h ago$/m);
  const out = join(mkdtempSync(join(tmpdir(), 'lodestar-bus-text-')), 'log.md');
  assert.equal(run(b, ['report', '--out', out]).status, 0);
  const file = readFileSync(out, 'utf8');
  assert.ok(!UNSAFE.test(file) && file.includes(`HOLDER${H_TOKENS}`), JSON.stringify(file));
  const json = JSON.parse(run(b, ['report', '--json']).stdout);
  assert.equal(json[0].inProgress[0].agent, `HOLDER${H}`);
});

// ── warning and refusal lines ───────────────────────────────────────────────────────────────────

test('rank, status: the stale-marks warning names an unreadable presence file through safeLine', () => {
  const { a, b } = bus();
  plant(a, { ['agents/x\x1b[2K\u202e\u061c.json']: '{' });
  for (const command of ['rank', 'status']) {
    const r = run(b, [command]);
    assert.equal(r.status, 0, r.stderr);
    assertSafe(r, command);
    const warning = r.stderr.split('\n')[0]!;
    assert.ok(warning.startsWith("warning: stale marks go by heartbeat alone, a human's claim may show as stale (cannot tell who is a human or a reviewer:"), r.stderr);
    assert.ok(warning.includes('agents/x\\u001b[2K\\u202e\\u061c.json'), warning);
  }
});

test('rank: the could-not-reach-the-bus warning is one safe line', () => {
  const { b } = bus();
  // A remote name is this user's own input; the warning quotes git's command line, which repeats it.
  const r = run(b, ['rank'], { LODESTAR_REMOTE: 'no\x1b[2K\u202esuch' });
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'rank, bus unreachable');
  assert.match(r.stderr, /^warning: could not reach the bus \(.*no\\u001b\[2K\\u202esuch/);
  assert.equal(r.stderr.trimEnd().split('\n').length, 1);
});

test('inbox: the warning about your own unreadable presence record quotes the parser through safeLine', () => {
  const { a, b } = bus();
  plant(a, { 'agents/builder-b.json': '\u009b\u202ejunk' });
  const r = run(b, ['inbox']);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'inbox');
  const warning = r.stdout.split('\n')[0]!;
  assert.ok(warning.startsWith('warning: your presence record agents/builder-b.json is unreadable ('), r.stdout);
  assert.ok(warning.includes('\\u009b') && warning.endsWith('`lodestar hello` rewrites it'), warning);
});

test('claim: a refusal that names a hostile holder is one line (the bus conflict is collapsed before it is printed)', () => {
  const { a, b } = bus();
  const at = now();
  plant(a, { 'claims/OPP-0001.json': claimRecord({ agent: `x${H}`, heartbeatAt: at }) });
  const r = run(b, ['claim', 'OPP-0001']);
  assert.equal(r.status, 1);
  assertSafe(r, 'claim');
  assert.equal(r.stderr, `error: OPP-0001 is claimed by x${H_ESCAPED} (last heartbeat ${at})\n`);
  assert.equal(r.stdout, '');
  // The collapsed line is bounded as an error line is (1000), and says how long it was.
  plant(a, { 'claims/OPP-0001.json': claimRecord({ agent: 'y'.repeat(3000) }) });
  const longer = run(b, ['claim', 'OPP-0001']);
  assert.match(longer.stderr, /^error: OPP-0001 is claimed by y{977} \.\.\. \(cut, 30\d\d characters\)\n$/);
});

test('fail: every line of an error goes through safeLine, and the caller\'s own line breaks stay', () => {
  const { b } = bus();
  // An unknown command is repeated in the error, followed by the help text on its own lines.
  const r = run(b, ['no\x1b[2K\u202esuch']);
  assert.equal(r.status, 1);
  assertSafe(r, 'unknown command');
  const lines = r.stderr.split('\n');
  assert.equal(lines[0], 'error: unknown command "no\\u001b[2K\\u202esuch"');
  assert.equal(lines[1], '');
  assert.ok(lines.length > 40 && lines.some((l) => l.startsWith('  review status --pr N')), 'the help text follows, line by line, as written');
});

test('validate: a failure keeps its list form, and a line validate already cut is not cut a second time', () => {
  const { b } = bus();
  // A dependency cycle through 120 items is one error line of about 1,500 characters.
  const n = 120;
  const id = (i: number) => `OPP-${String(i + 1).padStart(4, '0')}`;
  for (let i = 0; i < n; i++) {
    writeFileSync(join(b, 'matrix', 'opportunities', `${id(i)}.yaml`), OPP_YAML.replace('id: OPP-0001', `id: ${id(i)}`).replace('agent_mode: autonomous', `agent_mode: autonomous\ndepends_on: [${id((i + 1) % n)}]`));
  }
  mkdirSync(join(b, 'matrix', 'opportunities'), { recursive: true });
  writeFileSync(join(b, 'matrix', 'opportunities', 'OPP-0999.yaml'), OPP_YAML.replace('id: OPP-0001', 'id: OPP-0999').replace('type: build', 'type: nonsense'));
  const r = run(b, ['validate']);
  assert.equal(r.status, 1);
  assertSafe(r, 'validate');
  const lines = r.stderr.trimEnd().split('\n');
  assert.match(lines[0]!, /^error: \d+ problem\(s\):$/);
  assert.ok(lines.length >= 3, r.stderr);
  for (const l of lines.slice(1)) assert.ok(l.startsWith('  ') && !l.startsWith('   '), `one problem per line, indented by two: ${l.slice(0, 60)}`);
  const cycle = lines.find((l) => l.includes('dependency cycle: '))!;
  assert.ok(cycle, r.stderr);
  assert.equal(cycle.match(/\(cut, \d+ characters\)/g)?.length, 1, 'cut once, by validate');
  assert.match(cycle, / \.\.\. \(cut, 1\d{3} characters\)$/);
  assert.equal([...cycle].length, 2 + 1000 + ' ... (cut, 1234 characters)'.length);
});

test('similar: a usage error (exit 2) prints what was typed through safeLine', () => {
  const { b } = bus();
  const r = run(b, ['similar', '--title', 'an idea', 'bare\x1b[2K\u202eword']);
  assert.equal(r.status, 2);
  assertSafe(r, 'similar');
  assert.equal(r.stderr, 'error: similar takes --title and --summary, not bare words: bare\\u001b[2K\\u202eword\n');
});
