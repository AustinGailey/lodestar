import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { fetchBus } from '../src/bus/bus.ts';
import { listClaims } from '../src/bus/claims.ts';
import { listMessages, thread, type Message } from '../src/bus/messages.ts';
import { git, repoRoot } from '../src/git.ts';
import { fixItem } from '../src/bus/incidents.ts';
import { loadMatrix } from '../src/matrix/load.ts';
import { nextReady, pickVerdict } from '../src/matrix/next.ts';
import { quickItem } from '../src/matrix/quick.ts';
import { SCORE_KEYS, checkRationale, missingRationale } from '../src/matrix/rationale.ts';
import { ScoreProposal, applyScores, decide, openQuestions, questionMarker, questionText, refForm, scoreRefusal, type DecideContext } from '../src/matrix/scoring.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');

// The caller's identity and private name list must not reach these tests.
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;
delete process.env.LODESTAR_PRIVATE_NAMES;
process.env.LODESTAR_PRIVATE_NAMES_FILE = '';
process.env.HOME = join(fileURLToPath(new URL('.', import.meta.url)), 'no-such-home');

function run(cwd: string, args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}
const as = (id: string, role = 'buddy') => ({ LODESTAR_AGENT: id, LODESTAR_ROLE: role });

const REASONS = { value: 'r', time_criticality: 'r', risk_reduction: 'r', feasibility: 'r', effort: 'r' };
const opp = (over: Record<string, unknown> = {}) =>
  Opportunity.parse({
    id: 'OPP-0002',
    title: 'A candidate',
    type: 'build',
    pillar: 'golden-path',
    status: 'candidate',
    summary: 's',
    source: ['notes/x'],
    agent_mode: 'autonomous',
    ...over,
  });

const dim = (score: number, over: Record<string, unknown> = {}) => ({ score, why: 'because of what the code shows', confidence: 'high', evidence: ['src/cli.ts'], ...over });
const proposal = (over: Record<string, unknown> = {}) =>
  ScoreProposal.parse({
    value: dim(7),
    time_criticality: dim(4, { evidence: [] }),
    risk_reduction: dim(3, { confidence: 'medium' }),
    feasibility: dim(8, { evidence: ['OPP-0001'] }),
    effort: { ...dim(3), raw: 3 },
    ...over,
  });
const ctx = (over: Partial<DecideContext> = {}): DecideContext => ({ effortSuggestion: 3, refExists: () => true, ...over });

// ── The rationale rule ─────────────────────────────────────────────────────────────────────────

test('rationale rule: an open scored item needs a non-empty reason for each of the five scores', () => {
  const scores = { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 };
  const ok = opp({ status: 'scored', scores, rationale: REASONS });
  assert.deepEqual(checkRationale([ok]), []);

  const missingKey = opp({ status: 'scored', scores, rationale: { value: 'r', time_criticality: 'r', risk_reduction: 'r', feasibility: 'r' } });
  assert.deepEqual(missingRationale(missingKey), ['effort']);
  assert.match(checkRationale([missingKey])[0]!, /OPP-0002\.yaml: rationale: status "scored" requires a reason for each score; missing effort/);

  const blank = opp({ status: 'selected', scores, acceptance: ['a'], rationale: { ...REASONS, value: '   ' } });
  assert.match(checkRationale([blank])[0]!, /status "selected".*missing value/);

  const none = opp({ status: 'scored', scores });
  assert.match(checkRationale([none])[0]!, /missing value, time_criticality, risk_reduction, feasibility, effort/);

  // Candidates, rejected and finished items are outside the rule: no rationale is invented for history.
  assert.deepEqual(checkRationale([opp(), opp({ id: 'OPP-0003', status: 'rejected' }), opp({ id: 'OPP-0004', status: 'done', scores, acceptance: ['a'], actuals: { effort: 3, completed_at: '2026-12-01' } })]), []);
});

// The exemption list this rule once had (OPP-0077 removed it). The name is spelled in two halves so
// that a search of the repo for it finds only history.
const OLD_LIST = join('matrix', ['rationale', 'legacy.yaml'].join('-'));
const OLD_NAME = ['rationale', 'legacy'].join('-');

test('rationale rule: the exemption list file is gone, and no file under src/ names it', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.equal(existsSync(join(root, OLD_LIST)), false);
  assert.ok(!readdirSync(join(root, 'matrix')).some((f) => f.includes('legacy')));
  const files = (readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  assert.ok(files.some((f) => f.endsWith(join('matrix', 'rationale.ts'))) && files.length > 50, 'the walk reaches the folders under src/');
  for (const f of files) assert.ok(!readFileSync(f, 'utf8').includes(OLD_NAME), `${f} names the list`);
});

test('rationale rule: loadMatrix returns opportunities and errors, nothing else', () => {
  assert.deepEqual(Object.keys(loadMatrix(repoRoot())), ['opportunities', 'errors']);
});

test('rationale rule on this repo: the matrix validates, and every scored or selected item has all five reasons', () => {
  const { opportunities, errors } = loadMatrix(repoRoot());
  assert.deepEqual(errors, []);
  const open = opportunities.filter((o) => o.status === 'scored' || o.status === 'selected');
  assert.ok(open.length > 0);
  for (const o of open) assert.deepEqual(missingRationale(o), [], o.id);
});

test('rationale rule: a leftover exemption list is ignored: it exempts nothing, prints nothing and is not an error', () => {
  const { clones: [a] } = makeRemote(1);
  const dir = join(a!, 'matrix', 'opportunities');
  const item = (id: string, extra = '') => `id: ${id}\ntitle: Old thing\ntype: build\npillar: golden-path\nstatus: scored\nsummary: s\nsource: [t]\nscores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 }\nagent_mode: autonomous\n${extra}`;
  const ERROR = 'OPP-0002.yaml: rationale: status "scored" requires a reason for each score; missing value, time_criticality, risk_reduction, feasibility, effort (`lodestar score` writes them)';
  // What an old checkout may still hold: the item named, named twice, an unknown id, a file the old
  // schema refused, and a file that is not YAML.
  const leftovers = ['ids: [OPP-0002]\n', 'ids: [OPP-0002, OPP-0002]\n', 'ids: [OPP-0044]\n', 'ids: nope\n', 'ids: [unclosed\n'];

  // An open scored item without reasons fails, with no list file and with each leftover.
  writeFileSync(join(dir, 'OPP-0002.yaml'), item('OPP-0002'));
  const bare = run(a!, ['validate']);
  assert.equal(bare.code, 1);
  assert.equal(bare.out, '');
  assert.equal(bare.err, `error: 1 problem(s):\n  ${ERROR}\n`);
  assert.deepEqual(loadMatrix(a!).errors, [ERROR]);
  for (const text of leftovers) {
    writeFileSync(join(a!, OLD_LIST), text);
    assert.deepEqual(run(a!, ['validate']), bare, text);
    assert.deepEqual(loadMatrix(a!).errors, [ERROR], text);
  }

  // With its reasons the item passes, and validate prints the `ok:` line alone, whatever the file says.
  rmSync(join(a!, OLD_LIST));
  writeFileSync(join(dir, 'OPP-0002.yaml'), item('OPP-0002', 'rationale: { value: r, time_criticality: r, risk_reduction: r, feasibility: r, effort: r }\n'));
  const fine = run(a!, ['validate']);
  assert.deepEqual(fine, { code: 0, out: 'ok: 2 opportunities valid\n', err: '' });
  for (const text of leftovers) {
    writeFileSync(join(a!, OLD_LIST), text);
    assert.deepEqual(run(a!, ['validate']), fine, text);
    assert.deepEqual(loadMatrix(a!).errors, [], text);
  }
});

test('rationale rule: the items the CLI itself creates as scored carry all five reasons', () => {
  assert.deepEqual(missingRationale(quickItem('OPP-0002', 'fix a typo', 'builder-a')), []);
  assert.deepEqual(missingRationale(fixItem('OPP-0002', { id: 'inc-1', check: 'smoke', url: 'https://example.invalid/run/1' })), []);
});

// ── decide ─────────────────────────────────────────────────────────────────────────────────────

test('decide: a confident, evidenced proposal applies all five scores, each with a rationale', () => {
  const d = decide(proposal({ toil_hours_per_week: 2 }), ctx());
  assert.equal(d.kind, 'apply');
  if (d.kind !== 'apply') return;
  assert.deepEqual(d.scores, { value: 7, time_criticality: 4, risk_reduction: 3, feasibility: 8, effort: 3, toil_hours_per_week: 2 });
  assert.deepEqual(Object.keys(d.rationale), [...SCORE_KEYS]);
  assert.equal(d.rationale.value, 'because of what the code shows. Confidence high. Evidence: src/cli.ts.');
  assert.equal(d.rationale.time_criticality, 'because of what the code shows. Confidence high.');
  assert.match(d.rationale.risk_reduction, /Confidence medium\./);
});

test('decide: low confidence on any dimension asks instead of writing, and names only that dimension', () => {
  const d = decide(proposal({ value: dim(7, { confidence: 'low' }) }), ctx());
  assert.deepEqual(d, { kind: 'ask', uncertain: [{ dimension: 'value', reason: 'confidence is low' }] });
});

test('decide: feasibility or effort with no evidence asks; the other dimensions may go without', () => {
  const d = decide(proposal({ feasibility: dim(8, { evidence: [] }), effort: { ...dim(3, { evidence: [] }), raw: 3 } }), ctx());
  assert.equal(d.kind, 'ask');
  if (d.kind !== 'ask') return;
  assert.deepEqual(d.uncertain.map((u) => [u.dimension, u.reason]), [['feasibility', 'no evidence is cited'], ['effort', 'no evidence is cited']]);
});

test('decide: effort that differs from the velocity suggestion needs a structured deviation_reason', () => {
  const silent = decide(proposal({ effort: { ...dim(3), raw: 3 } }), ctx({ effortSuggestion: 5 }));
  assert.equal(silent.kind, 'ask');
  if (silent.kind === 'ask') assert.match(silent.uncertain[0]!.reason, /proposed 3 differs from the velocity suggestion 5 for a raw guess of 3, and no deviation_reason is given/);
  // Saying so in `why` is not enough: the field is what counts.
  const prose = decide(proposal({ effort: { ...dim(3, { why: 'differs from velocity because the module is tiny' }), raw: 3 } }), ctx({ effortSuggestion: 5 }));
  assert.equal(prose.kind, 'ask');
  assert.throws(() => proposal({ effort: { ...dim(3), raw: 3, deviation_reason: '  ' } }), /must not be empty/);

  const reasoned = decide(proposal({ effort: { ...dim(3), raw: 3, deviation_reason: 'one file, and the test already exists' } }), ctx({ effortSuggestion: 5 }));
  assert.equal(reasoned.kind, 'apply');
  if (reasoned.kind === 'apply') assert.match(reasoned.rationale.effort, /Velocity suggested 5 for a raw guess of 3; 3 because one file, and the test already exists\./);

  const corrected = decide(proposal({ effort: { ...dim(5), raw: 3 } }), ctx({ effortSuggestion: 5 }));
  assert.equal(corrected.kind, 'apply');
  if (corrected.kind === 'apply') assert.match(corrected.rationale.effort, /Raw guess 3, corrected by `lodestar velocity`\./);
});

test('decide: evidence must have a known form and point at something; otherwise the proposal is invalid, not a question', () => {
  for (const [ref, form] of [['src/cli.ts', 'path'], ['docs/decisions/', 'path'], ['OPP-0007', 'opp'], ['pr:#12', 'pr'], ['issue:#3', 'issue'], ['bus:20261215T035445174Z-builder-b008-091a', 'bus']] as const) assert.equal(refForm(ref), form, ref);
  for (const ref of ['', 'I read it', '../secrets', '/etc/passwd', 'src/../x', 'pr:12', 'issue:#0', 'https://example.invalid/x', 'bus:']) assert.equal(refForm(ref), null, ref);

  const shapeless = decide(proposal({ feasibility: dim(8, { evidence: ['trust me'] }) }), ctx());
  assert.equal(shapeless.kind, 'invalid');
  if (shapeless.kind === 'invalid') assert.match(shapeless.problems[0]!, /feasibility: evidence "trust me" has no known form/);

  const seen: string[] = [];
  const missing = decide(proposal({ value: dim(7, { evidence: ['src/nope.ts', 'pr:#4'] }) }), ctx({ refExists: (ref, form) => (seen.push(`${form}:${ref}`), ref !== 'src/nope.ts') }));
  assert.equal(missing.kind, 'invalid');
  if (missing.kind === 'invalid') assert.deepEqual(missing.problems, ['value: evidence "src/nope.ts" points at nothing in this repo or on the bus']);
  assert.ok(seen.includes('pr:pr:#4'));
});

test('proposal schema: every dimension, a real confidence, a why, and effort on the scale with its raw guess', () => {
  assert.throws(() => ScoreProposal.parse({ value: dim(7) }));
  assert.throws(() => proposal({ value: dim(7, { confidence: 'sure' }) }));
  assert.throws(() => proposal({ value: dim(7, { why: ' ' }) }), /must not be empty/);
  assert.throws(() => proposal({ value: dim(11) }));
  assert.throws(() => proposal({ effort: { ...dim(4), raw: 4 } }));
  assert.throws(() => proposal({ effort: dim(3) }));
  assert.throws(() => proposal({ status: 'selected' }), /Unrecognized key/);
});

// ── Guards ─────────────────────────────────────────────────────────────────────────────────────

const GO = { ok: true, reason: 'agents pick their own work' };
const buddy = { id: 'buddy-a', human: false };

test('guards: no scoring your own draft, by reservation or by source', () => {
  assert.equal(scoreRefusal(opp(), buddy, { work: GO }), null);
  assert.match(scoreRefusal(opp(), buddy, { reservedBy: 'buddy-a', work: GO })!, /your own draft/);
  assert.match(scoreRefusal(opp({ source: ['agent:buddy-a'] }), buddy, { work: GO })!, /your own draft/);
  assert.equal(scoreRefusal(opp({ source: ['agent:buddy-b'] }), buddy, { reservedBy: 'buddy-b', work: GO }), null);
});

test('guards: no scoring an item you hold a claim on', () => {
  assert.match(scoreRefusal(opp(), buddy, { claimedBy: 'buddy-a', work: GO })!, /you hold the claim on OPP-0002/);
  assert.equal(scoreRefusal(opp(), buddy, { claimedBy: 'builder-z', work: GO }), null);
});

test('guards: a human-led item is scored only by a human identity', () => {
  assert.match(scoreRefusal(opp({ agent_mode: 'human-led' }), buddy, { work: GO })!, /human-led: a human scores it/);
  assert.equal(scoreRefusal(opp({ agent_mode: 'human-led' }), { id: 'human', human: true }, { work: GO }), null);
});

test('guards: only a candidate is scored; scored, selected, done and rejected items are never touched', () => {
  const scores = { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 };
  for (const o of [
    opp({ status: 'scored', scores }),
    opp({ status: 'selected', scores, acceptance: ['a'] }),
    opp({ status: 'done', scores, acceptance: ['a'], actuals: { effort: 3, completed_at: '2026-12-01' } }),
    opp({ status: 'rejected' }),
  ]) {
    assert.match(scoreRefusal(o, buddy, { work: GO })!, new RegExp(`is ${o.status}: \`score\` only scores a candidate`));
    assert.match(scoreRefusal(o, { id: 'human', human: true }, { work: GO })!, /only scores a candidate/, 'a human does not rescore through `score` either');
  }
});

test('guards: scoring waits when the work check says WAIT', () => {
  assert.match(scoreRefusal(opp(), buddy, { work: { ok: false, reason: 'automation level manual: a human assigns work here.' } })!, /a human assigns work here\. Scoring waits too/);
});

// ── Questions ──────────────────────────────────────────────────────────────────────────────────

const msg = (over: Partial<Message>): Message => ({ id: 'm1', from: 'buddy-a', to: ['human'], kind: 'question', opp: 'OPP-0002', at: '2026-12-15T00:00:00.000Z', body: questionMarker('OPP-0002', 'effort') + '\ntext', ...over });

test('questions: the text cites evidence by id, and an open question is found again until it is answered', () => {
  const p = proposal({ effort: { ...dim(3, { confidence: 'low', evidence: ['OPP-0001', 'bus:abc'], question: 'Is the importer already written?' }), raw: 3 } });
  const text = questionText('OPP-0002', p, { dimension: 'effort', reason: 'confidence is low' });
  assert.equal(text.split('\n')[0], '[score OPP-0002 effort]');
  assert.match(text, /Evidence so far: OPP-0001, bus:abc\./);
  assert.match(text, /What I need to know: Is the importer already written\?/);
  assert.match(text, /No score was written for any dimension/);

  assert.deepEqual([...openQuestions([msg({})], 'OPP-0002')], ['effort']);
  assert.deepEqual([...openQuestions([msg({}), msg({ id: 'm2', kind: 'answer', replyTo: 'm1', from: 'human', body: 'yes' })], 'OPP-0002')], []);
  // Another item's question, another kind, or an unmarked question does not count.
  assert.deepEqual([...openQuestions([msg({ opp: 'OPP-0003' }), msg({ kind: 'fyi' }), msg({ body: 'how big is it?' })], 'OPP-0002')], []);
});

// ── applyScores ────────────────────────────────────────────────────────────────────────────────

const CANDIDATE = `# a comment that stays
id: OPP-0002
title: A candidate
type: build
pillar: golden-path
status: candidate
summary: Something worth doing.
source:
  - notes/x
rationale:
  effort: Provisional 3 from intake.
  note: kept
depends_on: []
agent_mode: agent+review
acceptance: []
`;

test('applyScores: writes scores, five reasons and status scored, and leaves every other field alone', () => {
  const d = decide(proposal(), ctx());
  assert.equal(d.kind, 'apply');
  if (d.kind !== 'apply') return;
  const out = applyScores(CANDIDATE, d);
  const before = YAML.parse(CANDIDATE) as Record<string, unknown>;
  const after = YAML.parse(out) as Record<string, any>;
  assert.equal(after.status, 'scored');
  assert.deepEqual(after.scores, d.scores);
  assert.deepEqual(after.rationale, { ...d.rationale, note: 'kept' });
  for (const k of Object.keys(before).filter((k) => !['status', 'scores', 'rationale'].includes(k))) assert.deepEqual(after[k], before[k], k);
  assert.deepEqual(Object.keys(after).filter((k) => k !== 'scores'), Object.keys(before), 'no field is added but scores: nothing selects, dates or assigns the item');
  assert.match(out, /^# a comment that stays$/m);
  assert.deepEqual(missingRationale(Opportunity.parse(after)), []);
  assert.throws(() => applyScores(CANDIDATE.replace('status: candidate', 'status: rejected'), d), /only a candidate is scored/);
});

test('after scoring: an item the human excluded from the heading stays unpicked, and select: human still needs a human', () => {
  const d = decide(proposal(), ctx());
  if (d.kind !== 'apply') return assert.fail('expected apply');
  const scored = Opportunity.parse(YAML.parse(applyScores(CANDIDATE.replace('agent+review', 'autonomous'), d)));
  const heading = { exclude: ['OPP-0002'] };
  assert.deepEqual(nextReady([scored], [], { selectAuto: true, heading }), []);
  assert.equal(pickVerdict(scored, [scored], { selectAuto: true, heading }).ok, false);
  // Where a human selects, a scored item is not offered at all: scoring did not select it.
  assert.deepEqual(nextReady([scored], [], { selectAuto: false }), []);
  assert.match(pickVerdict(scored, [scored], { selectAuto: false }).reason, /a human selects work here/);
  // Below the feasibility floor it is not ready, whatever the heading says.
  const low = decide(proposal({ feasibility: dim(4, { evidence: ['OPP-0001'] }) }), ctx());
  if (low.kind !== 'apply') return assert.fail('expected apply');
  const infeasible = Opportunity.parse(YAML.parse(applyScores(CANDIDATE.replace('agent+review', 'autonomous'), low)));
  assert.deepEqual(nextReady([infeasible], [], { selectAuto: true }), []);
});

// ── The command, on a real repo and bus ────────────────────────────────────────────────────────

const PROPOSAL = {
  value: dim(7, { evidence: ['matrix/opportunities/OPP-0001.yaml'] }),
  time_criticality: dim(4, { evidence: [] }),
  risk_reduction: dim(3, { confidence: 'medium', evidence: [] }),
  feasibility: dim(8, { evidence: ['OPP-0001'] }),
  effort: { ...dim(3, { evidence: ['pr:#1'] }), raw: 3 },
};

/** A clone with candidate OPP-0002 (written by hand, so nobody reserved it) and a proposal file. */
function setup(over: { item?: string; proposal?: Record<string, unknown> } = {}) {
  const { clones: [a] } = makeRemote(1);
  const file = join(a!, 'matrix', 'opportunities', 'OPP-0002.yaml');
  writeFileSync(file, over.item ?? CANDIDATE);
  const from = join(a!, 'proposal.yaml');
  writeFileSync(from, YAML.stringify({ ...PROPOSAL, ...over.proposal }));
  run(a!, ['hello', '--role', 'buddy', '--id', 'buddy-a']);
  return { repo: a!, file, from, before: readFileSync(file, 'utf8') };
}
const untouched = (s: { file: string; before: string }) => {
  assert.equal(readFileSync(s.file, 'utf8'), s.before, 'the item file is byte-identical');
  assert.equal((YAML.parse(s.before) as { status: string }).status, 'candidate');
};
const snapshot = (repo: string) => {
  const view = fetchBus(repo);
  return { claims: listClaims(view).length, headings: view.list('heading').length + view.list('headings').length, autonomy: view.list('autonomy').length, messages: listMessages(view).length };
};

test('score: applies a confident proposal, and changes nothing but the item file', () => {
  const s = setup();
  const busBefore = snapshot(s.repo);
  const dry = run(s.repo, ['score', 'OPP-0002', '--from', s.from, '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /APPLY \(dry run, nothing written\): OPP-0002 candidate -> scored/);
  untouched(s);

  const r = run(s.repo, ['score', 'OPP-0002', '--from', s.from]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /APPLIED: OPP-0002 candidate -> scored/);
  assert.match(r.out, /do not claim or start an item you scored/);
  const { opportunities, errors } = loadMatrix(s.repo);
  assert.deepEqual(errors, []);
  const o = opportunities.find((x) => x.id === 'OPP-0002')!;
  assert.equal(o.status, 'scored');
  assert.equal(o.scores!.effort, 3);
  assert.deepEqual(missingRationale(o), []);
  assert.equal(o.agent_mode, 'agent+review');
  assert.deepEqual(o.acceptance, []);
  // Nothing was claimed, selected, posted or set: the bus is as it was, and only one file changed.
  assert.deepEqual(snapshot(s.repo), busBefore);
  assert.equal(git(s.repo, ['status', '--porcelain', '--', 'matrix', 'lodestar.yaml']).trim(), '?? matrix/opportunities/OPP-0002.yaml');

  // No rescoring: the second run is refused and the file stays as the first left it.
  const scoredText = readFileSync(s.file, 'utf8');
  const again = run(s.repo, ['score', 'OPP-0002', '--from', s.from]);
  assert.equal(again.code, 1);
  assert.match(again.err, /OPP-0002 is scored: `score` only scores a candidate/);
  assert.equal(readFileSync(s.file, 'utf8'), scoredText);
});

test('score: an uncertain proposal writes nothing, posts one question per uncertain dimension, exits 3, and a rerun does not ask twice', () => {
  const s = setup({ proposal: { feasibility: dim(8, { evidence: [] }), effort: { ...dim(3, { confidence: 'low', evidence: ['pr:#1'] }), raw: 3 } } });
  const dry = run(s.repo, ['score', 'OPP-0002', '--from', s.from, '--dry-run']);
  assert.equal(dry.code, 3);
  assert.match(dry.out, /would post a question to human/);
  assert.equal(thread(fetchBus(s.repo), 'OPP-0002').length, 0);

  const r = run(s.repo, ['score', 'OPP-0002', '--from', s.from]);
  assert.equal(r.code, 3, r.err);
  assert.match(r.out, /ASK: OPP-0002 stays candidate; no score was written\. Uncertain: feasibility, effort/);
  untouched(s);
  let questions = thread(fetchBus(s.repo), 'OPP-0002');
  assert.deepEqual(questions.map((m) => [m.kind, m.from, m.to.join(), m.body.split('\n')[0]]), [
    ['question', 'buddy-a', 'human', '[score OPP-0002 feasibility]'],
    ['question', 'buddy-a', 'human', '[score OPP-0002 effort]'],
  ]);
  assert.equal(listClaims(fetchBus(s.repo)).length, 0);

  // The same run again: both questions are open, none is posted.
  const again = run(s.repo, ['score', 'OPP-0002', '--from', s.from]);
  assert.equal(again.code, 3);
  assert.equal((again.out.match(/already open; not asked again/g) ?? []).length, 2);
  assert.equal(thread(fetchBus(s.repo), 'OPP-0002').length, 2);
  untouched(s);

  // Once effort's question is answered, a run that is still unsure may ask it again; feasibility's stays single.
  const effortQ = questions.find((m) => m.body.startsWith('[score OPP-0002 effort]'))!;
  run(s.repo, ['post', '--to', 'buddy-a', '--kind', 'answer', '--opp', 'OPP-0002', '--reply-to', effortQ.id, 'It is half written.'], as('human', 'human'));
  const third = run(s.repo, ['score', 'OPP-0002', '--from', s.from]);
  assert.equal(third.code, 3);
  questions = thread(fetchBus(s.repo), 'OPP-0002').filter((m) => m.kind === 'question');
  assert.equal(questions.filter((m) => m.body.startsWith('[score OPP-0002 feasibility]')).length, 1);
  assert.equal(questions.filter((m) => m.body.startsWith('[score OPP-0002 effort]')).length, 2);
  untouched(s);
});

test('score: a question about a claimed item goes to its holder, about a human-led item to the human', () => {
  const s = setup({ proposal: { value: dim(7, { confidence: 'low', evidence: [] }) } });
  // Another agent holds the candidate (a human assigned it, say): the question is theirs.
  writeFileSync(join(s.repo, 'matrix', 'opportunities', 'OPP-0002.yaml'), s.before);
  run(s.repo, ['hello', '--role', 'builder', '--id', 'builder-z'], {});
  const claimed = run(s.repo, ['claim', 'OPP-0002'], as('builder-z', 'builder'));
  assert.equal(claimed.code, 0, claimed.err);
  const r = run(s.repo, ['score', 'OPP-0002', '--from', s.from], as('buddy-a'));
  assert.equal(r.code, 3, r.err);
  assert.deepEqual(thread(fetchBus(s.repo), 'OPP-0002').filter((m) => m.kind === 'question').map((m) => m.to), [['builder-z']]);

  const h = setup({ item: CANDIDATE.replace('agent+review', 'human-led'), proposal: { value: dim(7, { confidence: 'low', evidence: [] }) } });
  run(h.repo, ['hello', '--role', 'human', '--id', 'human']);
  const asHuman = run(h.repo, ['score', 'OPP-0002', '--from', h.from], as('human', 'human'));
  assert.equal(asHuman.code, 3, asHuman.err);
  assert.deepEqual(thread(fetchBus(h.repo), 'OPP-0002').map((m) => m.to), [['human']]);
  untouched(h);
});

test('score: every guard refuses with exit 1 and leaves the file byte-identical and the bus silent', () => {
  // (a) own draft: the caller reserved the id with `new`.
  const own = setup();
  const made = run(own.repo, ['new', '--title', 'My own idea', '--type', 'build', '--pillar', 'golden-path', '--source', 'notes/x'], as('buddy-a'));
  assert.match(made.out, /reserved OPP-0003/);
  const mine = { file: join(own.repo, 'matrix', 'opportunities', 'OPP-0003.yaml'), before: '' };
  mine.before = readFileSync(mine.file, 'utf8');
  let r = run(own.repo, ['score', 'OPP-0003', '--from', own.from], as('buddy-a'));
  assert.equal(r.code, 1);
  assert.match(r.err, /OPP-0003 is your own draft/);
  untouched(mine);
  // ...and another agent may score it.
  run(own.repo, ['hello', '--role', 'buddy', '--id', 'buddy-b'], {});
  assert.equal(run(own.repo, ['score', 'OPP-0003', '--from', own.from], as('buddy-b')).code, 0);

  // (a) own draft by source.
  const src = setup({ item: CANDIDATE.replace('notes/x', 'agent:buddy-a') });
  r = run(src.repo, ['score', 'OPP-0002', '--from', src.from], as('buddy-a'));
  assert.equal(r.code, 1);
  assert.match(r.err, /your own draft/);
  untouched(src);

  // (b) the caller holds the claim.
  const held = setup();
  assert.equal(run(held.repo, ['claim', 'OPP-0002'], as('buddy-a')).code, 0);
  r = run(held.repo, ['score', 'OPP-0002', '--from', held.from], as('buddy-a'));
  assert.equal(r.code, 1);
  assert.match(r.err, /you hold the claim on OPP-0002/);
  untouched(held);

  // (c) human-led, as an agent; and as an identity that only declares the human role.
  const led = setup({ item: CANDIDATE.replace('agent+review', 'human-led') });
  r = run(led.repo, ['score', 'OPP-0002', '--from', led.from], as('buddy-a'));
  assert.equal(r.code, 1);
  assert.match(r.err, /human-led: a human scores it/);
  r = run(led.repo, ['score', 'OPP-0002', '--from', led.from], as('pretender', 'human'));
  assert.equal(r.code, 1);
  assert.match(r.err, /human-led: a human scores it/);
  untouched(led);
  run(led.repo, ['hello', '--role', 'human', '--id', 'human']);
  assert.equal(run(led.repo, ['score', 'OPP-0002', '--from', led.from], as('human', 'human')).code, 0, 'a registered human scores it');

  // (d) not a candidate: the seeded OPP-0001 is selected.
  const sel = setup();
  const selected = { file: join(sel.repo, 'matrix', 'opportunities', 'OPP-0001.yaml'), before: '' };
  selected.before = readFileSync(selected.file, 'utf8');
  r = run(sel.repo, ['score', 'OPP-0001', '--from', sel.from], as('buddy-a'));
  assert.equal(r.code, 1);
  assert.match(r.err, /OPP-0001 is selected: `score` only scores a candidate/);
  assert.equal(readFileSync(selected.file, 'utf8'), selected.before);

  // (e) the work check says WAIT.
  const wait = setup();
  writeFileSync(join(wait.repo, 'lodestar.yaml'), 'autonomy:\n  level: manual\n');
  assert.equal(run(wait.repo, ['autonomy', 'check', 'work'], as('buddy-a')).code, 1);
  r = run(wait.repo, ['score', 'OPP-0002', '--from', wait.from], as('buddy-a'));
  assert.equal(r.code, 1);
  assert.match(r.err, /a human assigns work here.*Scoring waits too/);
  untouched(wait);

  for (const s of [src, held, wait]) assert.equal(listMessages(fetchBus(s.repo)).length, 0);
});

test('score: a malformed proposal, a ref that points nowhere, or a private name fails without writing or posting', () => {
  const bad = setup({ proposal: { value: dim(7, { evidence: ['src/does-not-exist.ts'] }) } });
  let r = run(bad.repo, ['score', 'OPP-0002', '--from', bad.from]);
  assert.equal(r.code, 1);
  assert.match(r.err, /value: evidence "src\/does-not-exist\.ts" points at nothing/);
  untouched(bad);

  const shape = setup({ proposal: { effort: dim(3) } });
  r = run(shape.repo, ['score', 'OPP-0002', '--from', shape.from]);
  assert.equal(r.code, 1);
  assert.match(r.err, /the proposal is invalid:\n\s+effort\.raw/);
  untouched(shape);

  r = run(shape.repo, ['score', 'OPP-0002']);
  assert.equal(r.code, 1);
  assert.match(r.err, /score requires --from FILE/);

  // A question passes the privacy guard before it is posted; a rationale before it is written.
  const names = { LODESTAR_PRIVATE_NAMES: 'ZebraFinch' };
  const ask = setup({ proposal: { value: dim(7, { confidence: 'low', evidence: [], why: 'the zebra-finch launch needs it' }) } });
  r = run(ask.repo, ['score', 'OPP-0002', '--from', ask.from], names);
  assert.equal(r.code, 1);
  assert.match(r.err, /a question would hold a name from the private list; nothing was posted/);
  assert.doesNotMatch(r.out + r.err, /zebra/i);
  assert.equal(listMessages(fetchBus(ask.repo)).length, 0);
  untouched(ask);

  const apply = setup({ proposal: { value: dim(7, { evidence: [], why: 'the ZebraFinch launch needs it' }) } });
  r = run(apply.repo, ['score', 'OPP-0002', '--from', apply.from], names);
  assert.equal(r.code, 1);
  assert.match(r.err, /the rationale would hold a name from the private list; nothing was written/);
  untouched(apply);
});
