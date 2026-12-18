/**
 * Planner checks and config readers put text from hand-written files (an unknown key, a record
 * key, a YAML parser line, an evidence ref, a milestone name) into the errors they throw or print.
 * Each such line is one safe line: printable, bounded, hidden characters shown as escapes. A plain
 * file's message stays readable.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { z } from 'zod';
import { fileSettings, parseAutonomy } from '../src/autonomy/policy.ts';
import { policyFromMain } from '../src/autonomy/provenance.ts';
import { fileCap, pickupVerdict, spendStatus } from '../src/bus/spend.ts';
import { CHANNELS_FILE, addChannel, loadChannels, setChannel } from '../src/channels/registry.ts';
import { git } from '../src/git.ts';
import { fileHeading } from '../src/matrix/heading.ts';
import { loadMilestones } from '../src/matrix/milestones.ts';
import { Pi, planRejection, planSelection, selectItemText } from '../src/matrix/pi.ts';
import { LEGACY_FILE, loadLegacy } from '../src/matrix/rationale.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { applyScores } from '../src/matrix/scoring.ts';
import { Sprint, planAcceptance, renderSprint } from '../src/matrix/sprint.ts';
import { parseBuddyManifest, parseSkillManifest } from '../src/runtime/manifest.ts';
import { issueList } from '../src/untrusted.ts';
import { OPP_YAML, makeRemote, registerHuman } from './helpers.ts';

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

const ESC = '\x1b';
const RLO = '\u202e';
const BELL = '\u0007';
/** A key that tries everything: a backtick, a colour escape, a direction override, a line that poses as another error, a bell. */
const HOSTILE = `ev\`${ESC}[31mil${RLO}key\n  error: forged line${BELL}`;
/** HOSTILE as `quoted` shows it, cut at the 40 code points a key gets. */
const SHOWN = '"ev`\\u001b[31mil\\u202ekey\\n  error: forged line\\u0007"';
const LONG = 'k'.repeat(5000);
/** Two lines of a YAML map: the hostile key and an over-long one. */
const BAD_KEYS = `${JSON.stringify(HOSTILE)}: 1\n? ${LONG}\n: 1\n`;
/** A YAML error whose first line carries the file's own text: an alias name with an override, an escape and a bell. */
const BAD_ALIAS = `a: *${RLO}anc${ESC}x${BELL}\n`;
const ALIAS_SHOWN = 'Unresolved alias (the anchor must be set before the alias): \\u202eanc\\u001bx\\u0007';

/** Nothing a terminal would act on, no line that the file wrote for us, and no line without a bound. */
function assertSafe(out: string, lines?: number): void {
  assert.ok(!out.includes(ESC), `no escape character: ${JSON.stringify(out)}`);
  assert.ok(!out.includes(RLO), 'no direction override');
  assert.ok(!out.includes(BELL), 'no bell');
  assert.ok(!/^\s*error: forged line/m.test(out), 'no forged line');
  for (const line of out.split('\n')) assert.ok(line.length <= 1100, `a bounded line (${line.length})`);
  if (lines !== undefined) assert.equal(out.split('\n').length, lines, `${lines} line(s): ${JSON.stringify(out)}`);
}

/** The message a call throws. */
function thrown(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return assert.fail('expected a throw');
}

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `lodestar-${name}-`));
const config = (text: string) => {
  const dir = tmp('readers');
  writeFileSync(join(dir, 'lodestar.yaml'), text);
  return dir;
};

// ── The helper ─────────────────────────────────────────────────────────────────────────────────

test('issueList: several issues on one safe, bounded line, each as `path: message`', () => {
  const shape = z.strictObject({ title: z.string(), scores: z.strictObject({ value: z.number() }) });
  const two = shape.safeParse({ title: 3, scores: { value: 1, valeu: 2 } });
  assert.equal(issueList(two.error!.issues), 'title: Invalid input: expected string, received number; scores: unknown key "valeu"');
  const root = shape.safeParse({ title: 'x', scores: { value: 1 }, [HOSTILE]: 1, [LONG]: 1 });
  assert.equal(issueList(root.error!.issues), `(root): unknown keys ${SHOWN}, "${'k'.repeat(40)}" (cut, 5000 characters)`);
  // A record key travels in the path: it is quoted there.
  const record = z.strictObject({ checks: z.record(z.string(), z.string()) }).safeParse({ checks: { [HOSTILE]: 1 } });
  const line = issueList(record.error!.issues);
  assertSafe(line, 1);
  assert.equal(line, 'checks."ev`\\u001b[31mil\\u202ekey\\n  error: forged line\\u0007": Invalid input: expected string, received number');
  // The whole line is guarded too: a message with a line break stays one line, and a long list is cut.
  const custom = z.string().refine(() => false, { message: `no${ESC}\nway` }).safeParse('x');
  assert.equal(issueList(custom.error!.issues), '(root): no\\u001b\\nway');
  const many = z.array(z.string()).safeParse(Array.from({ length: 200 }, () => 1));
  const cut = issueList(many.error!.issues);
  assert.match(cut, / \.\.\. \(cut, \d+ characters\)$/);
  assert.ok(cut.length < 1100, String(cut.length));
});

// ── Planner checks ─────────────────────────────────────────────────────────────────────────────

const SPRINT = renderSprint(Sprint.parse({ id: 'SPRINT-01', status: 'draft', start: '2027-03-01', end: '2027-03-05', items: ['OPP-0001'] }));
const PI = YAML.stringify(
  Pi.parse({
    id: 'PI-01',
    status: 'proposed',
    proposed_on: '2027-03-01',
    weeks: 2,
    capacity: { points_per_week: 2, velocity_weeks: 8, finished_items: 0, finished_points: 0, empty_weeks: 8, points: 4, committed_points: 0, proposed_points: 3 },
    warnings: [],
    objectives: [],
    items: [{ id: 'OPP-0001', wsjf: 5, effort: 3, cost: 3, basis: 'none', committed: false }],
    not_fitting: [],
    not_fitting_omitted: 0,
  }),
  { lineWidth: 0 },
);
const SCORED = OPP_YAML.replace('status: selected', 'status: scored');

test('sprint accept and pi select / reject: a result that would be invalid is named as `path: message`', () => {
  // Both planners parse the file strictly first, so no file text reaches these two lines; an empty
  // `by` does. They share the shape of every other schema line.
  const accepted = planAcceptance(SPRINT, { by: '', on: '2027-03-01' });
  assert.ok(!accepted.ok);
  assert.equal(accepted.problems.length, 1);
  assert.match(accepted.problems[0]!, /^the accepted sprint would be invalid: decision\.by: Too small: expected string to have >=1 characters$/);
  const opps = [Opportunity.parse(YAML.parse(SCORED))];
  for (const decide of [() => planSelection(PI, opps, { by: '', on: '2027-03-02' }), () => planRejection(PI, { by: '', on: '2027-03-02' })]) {
    assert.match(thrown(decide), /^the decided PI would be invalid: decision\.by: Too small: expected string to have >=1 characters$/);
  }
  // With a name, the same inputs are decided.
  assert.ok(planAcceptance(SPRINT, { by: 'human-cccc', on: '2027-03-01' }).ok);
  assert.ok(planSelection(PI, opps, { by: 'human-cccc', on: '2027-03-02' }).ok);
  assert.ok(planRejection(PI, { by: 'human-cccc', on: '2027-03-02' }).ok);
});

test('pi select: an item file with a hostile unknown key is refused in one safe line', () => {
  const message = thrown(() => selectItemText(SCORED + BAD_KEYS));
  assertSafe(message, 1);
  assert.equal(message, `the selected item would be invalid: (root): unknown keys ${SHOWN}, "${'k'.repeat(40)}" (cut, 5000 characters)`);
  assert.equal(thrown(() => selectItemText(`${SCORED}titel: typo\n`)), 'the selected item would be invalid: (root): unknown key "titel"');
  assert.match(thrown(() => selectItemText(SCORED.replace('acceptance: [it works]', 'acceptance: []'))), /^the selected item would be invalid: acceptance: /);
});

test('score: an item file with a hostile unknown key is refused in one safe line', () => {
  const candidate = OPP_YAML.replace('status: selected', 'status: candidate').replace(/^scores: .*\n/m, '').replace(/^rationale: .*\n/m, '');
  const decision = {
    kind: 'apply' as const,
    scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 },
    rationale: { value: 'r', time_criticality: 'r', risk_reduction: 'r', feasibility: 'r', effort: 'r' },
  };
  assert.equal((YAML.parse(applyScores(candidate, decision)) as { status: string }).status, 'scored', 'the plain item is scored');
  const message = thrown(() => applyScores(candidate + BAD_KEYS, decision));
  assertSafe(message, 1);
  assert.equal(message, `the scored item would be invalid: (root): unknown keys ${SHOWN}, "${'k'.repeat(40)}" (cut, 5000 characters)`);
  assert.equal(thrown(() => applyScores(`${candidate}titel: typo\n`, decision)), 'the scored item would be invalid: (root): unknown key "titel"');
});

// ── Commands ───────────────────────────────────────────────────────────────────────────────────

test('due --check: a hostile milestone name and owner are one safe line each on stderr', () => {
  const dir = tmp('due');
  git(dir, ['init', '--quiet']);
  mkdirSync(join(dir, 'matrix', 'opportunities'), { recursive: true });
  const name = `la${ESC}[31m${RLO}unch\n  error: forged line${BELL}`;
  const owner = `o${ESC}[2J${RLO}ps\n  error: forged line`;
  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), `${OPP_YAML}due: '2020-01-01'\nowner: ${JSON.stringify(owner)}\nmilestone: ${JSON.stringify(name)}\n`);
  writeFileSync(join(dir, 'lodestar.yaml'), `milestones:\n  ${JSON.stringify(name)}: '2019-12-01'\n`);
  // The table on stdout shows names as written (not an error line, not this check): stderr only.
  const r = run(dir, ['due', '--check']);
  assert.equal(r.code, 1);
  assertSafe(r.err);
  const lines = r.err.trimEnd().split('\n');
  assert.equal(lines.length, 3, r.err);
  assert.equal(lines[0], 'error: 2 date problem(s):');
  assert.match(lines[1]!, /^ {2}OPP-0001 is \d+ days overdue \(due 2020-01-01, owner o\\u001b\[2J\\u202eps\\n {2}error: forged line\)$/);
  assert.equal(lines[2], '  OPP-0001 is due 2020-01-01, after la\\u001b[31m\\u202eunch\\n  error: forged line\\u0007 (2019-12-01)');
  // A plain file reads as before.
  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), `${OPP_YAML}due: '2020-01-01'\nowner: ops\n`);
  writeFileSync(join(dir, 'lodestar.yaml'), "milestones:\n  launch: '2099-01-04'\n");
  assert.match(run(dir, ['due', '--check']).err, /^error: 1 date problem\(s\):\n {2}OPP-0001 is \d+ days overdue \(due 2020-01-01, owner ops\)\n$/);
});

test('pi select: a hostile --only or --drop value is printed as one safe line', () => {
  const { clones: [repo] } = makeRemote(1);
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0001.yaml'), SCORED);
  mkdirSync(join(repo!, 'matrix', 'pis'));
  writeFileSync(join(repo!, 'matrix', 'pis', 'PI-01.yaml'), PI);
  registerHuman(repo!, 'human-cccc');
  const human = { LODESTAR_AGENT: 'human-cccc', LODESTAR_ROLE: 'human' };
  const typed = `OPP-9${ESC}[31m${RLO}\n  error: forged line${BELL}`;
  for (const flag of ['--only', '--drop']) {
    const r = run(repo!, ['pi', 'select', 'PI-01', flag, typed], human);
    assert.equal(r.code, 1, flag);
    assertSafe(r.err);
    assert.equal(r.err, "error: PI-01 was not selected; nothing was written:\n  OPP-9\\u001b[31m\\u202e\\n  error: forged line\\u0007 is not in PI-01's items\n", flag);
  }
  assert.equal(run(repo!, ['pi', 'select', 'PI-01', '--only', 'OPP-0999'], human).err, "error: PI-01 was not selected; nothing was written:\n  OPP-0999 is not in PI-01's items\n");
});

test('score --from: a YAML error, a hostile unknown key and a hostile evidence ref are one safe line each', () => {
  const { clones: [repo] } = makeRemote(1);
  const item = join(repo!, 'matrix', 'opportunities', 'OPP-0002.yaml');
  writeFileSync(item, OPP_YAML.replace('OPP-0001', 'OPP-0002').replace('status: selected', 'status: candidate').replace(/^scores: .*\n/m, '').replace(/^rationale: .*\n/m, ''));
  assert.equal(run(repo!, ['hello', '--role', 'buddy', '--id', 'buddy-a']).code, 0);
  const from = join(repo!, 'proposal.yaml');
  const dim = (score: number, over: Record<string, unknown> = {}) => ({ score, why: 'because of what the code shows', confidence: 'high', evidence: ['OPP-0001'], ...over });
  const proposal = { value: dim(7), time_criticality: dim(4), risk_reduction: dim(3), feasibility: dim(8), effort: { ...dim(3), raw: 3 } };
  const score = (text: string) => {
    writeFileSync(from, text);
    const r = run(repo!, ['score', 'OPP-0002', '--from', from, '--dry-run']);
    assert.equal(r.code, 1, r.out + r.err);
    assertSafe(r.err);
    return r.err;
  };

  // The proposal's YAML-error line: an unresolved alias name is the file's own text.
  assert.equal(score(BAD_ALIAS), `error: could not read the proposal ${from}: ${ALIAS_SHOWN}\n`);
  assert.match(score('value: [unclosed\n'), /^error: could not read the proposal .*proposal\.yaml: Flow sequence in block collection must be sufficiently indented and end with a \] at line 2, column 1:\n$/);

  // A schema line per issue: an unknown key at the top and one inside a dimension.
  const nested = { ...proposal, value: { ...proposal.value, [HOSTILE]: 1 } };
  assert.equal(
    score(`${YAML.stringify(nested)}${BAD_KEYS}`),
    `error: the proposal is invalid:\n  value: unknown key ${SHOWN}\n  (root): unknown keys ${SHOWN}, "${'k'.repeat(40)}" (cut, 5000 characters)\n`,
  );
  assert.equal(score(YAML.stringify({ ...proposal, valeu: 1, effort: dim(3) })), 'error: the proposal is invalid:\n  effort.raw: Invalid input: expected number, received undefined\n  (root): unknown key "valeu"\n');

  // The proposal check quotes an evidence ref as written.
  const ref = `src/x${ESC}[31m${RLO}\n  error: forged line${BELL}`;
  assert.equal(
    score(YAML.stringify({ ...proposal, value: dim(7, { evidence: [ref] }), feasibility: dim(8, { evidence: ['src/does-not-exist.ts'] }) })),
    'error: the proposal is invalid; nothing was written:\n' +
      '  value: evidence "src/x\\u001b[31m\\u202e\\n  error: forged line\\u0007" has no known form (a path in this repo, OPP-0007, pr:#12, issue:#12, bus:<message id>)\n' +
      '  feasibility: evidence "src/does-not-exist.ts" points at nothing in this repo or on the bus\n',
  );
});

// ── Config readers: a hostile key ──────────────────────────────────────────────────────────────

test('heading: a hostile key in lodestar.yaml is one safe line; a plain mistake stays readable', () => {
  const message = thrown(() => fileHeading(config(`heading:\n  ${JSON.stringify(HOSTILE)}: 1\n  ? ${LONG}\n  : 1\n`)));
  assertSafe(message, 1);
  assert.equal(message, `lodestar.yaml: heading is invalid: (root): unknown keys ${SHOWN}, "${'k'.repeat(40)}" (cut, 5000 characters)`);
  assert.equal(thrown(() => fileHeading(config('heading:\n  speed: fast\n'))), 'lodestar.yaml: heading is invalid: (root): unknown key "speed"');
  assert.match(thrown(() => fileHeading(config('heading:\n  pillars: [sideways]\n  max_effort: -1\n'))), /^lodestar\.yaml: heading is invalid: pillars\.0: Invalid option: .*; max_effort: Too small: /);
  assert.deepEqual(fileHeading(config('heading:\n  note: steady\n')), { note: 'steady' });
});

test('autonomy: a hostile key is one safe line from every caller; a plain mistake stays readable', () => {
  const unknown = `autonomy:\n  level: autopilot\n  ${JSON.stringify(HOSTILE)}: 1\n`;
  const want = `autonomy is invalid: (root): unknown key ${SHOWN}`;
  assert.equal(thrown(() => parseAutonomy({ level: 'autopilot', [HOSTILE]: 1 })), `lodestar.yaml: ${want}`);
  assert.equal(thrown(() => fileSettings(config(unknown))), `lodestar.yaml: ${want}`);
  // The reader of main's file passes its own `where`; its message reaches `autonomy check`.
  assert.equal(thrown(() => policyFromMain(unknown)), `lodestar.yaml on main: ${want}`);
  // A key of `checks` that is no check is an unknown key there.
  for (const message of [thrown(() => fileSettings(config(`autonomy:\n  level: autopilot\n  checks:\n    ${JSON.stringify(HOSTILE)}: human\n`))), thrown(() => policyFromMain(`autonomy:\n  level: autopilot\n  checks:\n    ${JSON.stringify(HOSTILE)}: human\n`))]) {
    assertSafe(message, 1);
    assert.match(message, /^lodestar\.yaml(?: on main)?: autonomy is invalid: checks: unknown key "ev`\\u001b\[31mil\\u202ekey\\n {2}error: forged line\\u0007"$/);
  }
  assert.match(thrown(() => parseAutonomy('fast')), /^lodestar\.yaml: autonomy is invalid: \(root\): Invalid input: expected object, received string$/);
  assert.match(thrown(() => parseAutonomy({ level: 'warp' })), /^lodestar\.yaml: autonomy is invalid: level: Invalid option: /);
  assert.deepEqual(fileSettings(config('autonomy:\n  level: autopilot\n')), { level: 'autopilot' });
});

test('spend: a hostile key is one safe line, also in the reason pickup is paused', () => {
  const dir = config(`spend:\n  weekly_cap: 5\n  ${JSON.stringify(HOSTILE)}: 1\n`);
  const want = `lodestar.yaml: spend is invalid: (root): unknown key ${SHOWN}`;
  assert.equal(thrown(() => fileCap(dir)), want);
  const status = spendStatus(dir, null, new Set());
  assert.equal(status.paused, true);
  assert.equal(status.reason, `pickup is paused: ${want}. Fix the \`spend:\` key (a human's call, in a PR)`);
  assertSafe(pickupVerdict(status, { role: 'builder' }).reason, 1);
  assert.equal(thrown(() => fileCap(config('spend: { weekly_cap: 5, cap: 9 }\n'))), 'lodestar.yaml: spend is invalid: (root): unknown key "cap"');
  assert.match(thrown(() => fileCap(config('spend: 150\n'))), /^lodestar\.yaml: spend is invalid: \(root\): Invalid input: expected object, received number$/);
  assert.deepEqual(fileCap(config('spend:\n  weekly_cap: 150\n')), { weekly_cap: 150, unit: 'usd' });
});

const CHANNEL = { id: 'x-acme-tea', platform: 'x', handle: 'acmetea', purpose: 'Product news and replies', owner: 'human', status: 'planned' };
const channels = (...entries: Record<string, unknown>[]) => {
  const dir = tmp('channels');
  writeFileSync(join(dir, CHANNELS_FILE), YAML.stringify({ channels: entries }, { lineWidth: 0 }));
  return dir;
};

test('channels: a hostile key in an entry is one safe line, on load and on a change; values are still never echoed', () => {
  const { channels: loaded, errors } = loadChannels(channels({ ...CHANNEL, [HOSTILE]: 1, [LONG]: 1 }, { ...CHANNEL, id: 'x-acme-two', handle: 'acmetwo' }));
  assert.deepEqual(errors, [`channels.yaml: channel x-acme-tea: (entry) unknown keys ${SHOWN}, "${'k'.repeat(40)}" (cut, 5000 characters)`]);
  assert.deepEqual(loaded.map((c) => c.id), ['x-acme-two'], 'the valid entry still loads');
  assert.deepEqual(loadChannels(channels({ ...CHANNEL, colour: 'red' })).errors, ['channels.yaml: channel x-acme-tea: (entry) unknown key "colour"']);

  // Inside the adapter (the union branch, reached through the recursion with its `adapter` prefix):
  // an adapter takes extra settings, so a key there is not an error and is never printed; the bad
  // setting beside it is named by its path, and its value is not echoed.
  const adapter = { use: 'mock', token_env: 'sk-secret value', [HOSTILE]: 1 };
  const inAdapter = loadChannels(channels({ ...CHANNEL, adapter, [HOSTILE]: 1 })).errors;
  assert.deepEqual(inAdapter, ['channels.yaml: channel x-acme-tea: adapter.token_env must be the name of an environment variable, not a value', `channels.yaml: channel x-acme-tea: (entry) unknown key ${SHOWN}`]);
  for (const e of inAdapter) assertSafe(e, 1);

  // add and set go through the same check.
  const fresh = tmp('channels');
  const added = thrown(() => addChannel(fresh, { platform: 'x', purpose: 'Product news', owner: 'human', name: 'Acme Tea', adapter: { ...adapter } }));
  assert.equal(added, 'channel x-acme-tea is invalid: adapter.token_env must be the name of an environment variable, not a value');
  const dir = channels(CHANNEL);
  const set = thrown(() => setChannel(dir, 'x-acme-tea', { [HOSTILE]: 1, adapter } as never));
  assertSafe(set, 1);
  assert.equal(set, `channel x-acme-tea is invalid: adapter.token_env must be the name of an environment variable, not a value; (entry) unknown key ${SHOWN}`);
});

test('runtime manifests: a hostile key in a Buddy or skill manifest is one safe line', () => {
  const buddy = thrown(() => parseBuddyManifest(`name: a\nsystem_prompt: x\n${BAD_KEYS}`));
  assertSafe(buddy, 1);
  assert.equal(buddy, `Buddy manifest is not valid: (root): unknown keys ${SHOWN}, "${'k'.repeat(40)}" (cut, 5000 characters)`);
  const skill = thrown(() => parseSkillManifest(`name: a\ndescription: d\n${JSON.stringify(HOSTILE)}: 1\n`, 'skills/a.yaml'));
  assertSafe(skill, 1);
  assert.equal(skill, `skills/a.yaml is not valid: (root): unknown key ${SHOWN}`);
  assert.equal(thrown(() => parseBuddyManifest('name: a\nsystem_prompt: x\ntools_allowed: all\n')), 'Buddy manifest is not valid: (root): unknown key "tools_allowed"');
  assert.match(thrown(() => parseBuddyManifest('name: Bad Name\nsystem_prompt: x\nskills: [echo, echo]\n')), /^Buddy manifest is not valid: name: use lowercase letters, digits and _ .*; skills: a skill is listed twice$/);
});

// ── Config readers: a YAML error ───────────────────────────────────────────────────────────────

test('milestones and the rationale legacy list: a YAML error is one safe line', () => {
  const dir = config(BAD_ALIAS);
  assert.deepEqual(loadMilestones(dir), { milestones: {}, errors: [`lodestar.yaml: invalid YAML: ${ALIAS_SHOWN}`] });
  mkdirSync(join(dir, 'matrix'));
  writeFileSync(join(dir, LEGACY_FILE), BAD_ALIAS);
  assert.deepEqual(loadLegacy(dir), { ids: [], errors: [`${LEGACY_FILE}: invalid YAML: ${ALIAS_SHOWN}`] });
  // A parser error that quotes no file text reads as before: its first line.
  writeFileSync(join(dir, 'lodestar.yaml'), 'milestones: [unclosed\n');
  assert.deepEqual(loadMilestones(dir).errors, ['lodestar.yaml: invalid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1:']);
  writeFileSync(join(dir, LEGACY_FILE), 'ids: [unclosed\n');
  assert.deepEqual(loadLegacy(dir).errors, [`${LEGACY_FILE}: invalid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1:`]);
});

test('channels: a YAML error is one safe line per parser error', () => {
  const dir = tmp('channels');
  // An escape the parser does not know: its message quotes the characters after the backslash.
  writeFileSync(join(dir, CHANNELS_FILE), `channels: "\\x${ESC}${RLO}"\n`);
  const { errors } = loadChannels(dir);
  assert.deepEqual(errors, ['channels.yaml: invalid YAML: Invalid escape sequence \\x\\u001b\\u202e at line 1, column 12:']);
  writeFileSync(join(dir, CHANNELS_FILE), 'channels: [unclosed\n');
  assert.deepEqual(loadChannels(dir).errors, ['channels.yaml: invalid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1:']);
});

test('heading, autonomy and spend: broken YAML in lodestar.yaml is one safe line, not the parser text that quotes the file', () => {
  const want = `lodestar.yaml: invalid YAML: ${ALIAS_SHOWN}`;
  const dir = config(BAD_ALIAS);
  assert.equal(thrown(() => fileHeading(dir)), want);
  assert.equal(thrown(() => fileSettings(dir)), want);
  assert.equal(thrown(() => fileCap(dir)), want);
  const status = spendStatus(dir, null, new Set());
  assert.equal(status.paused, true);
  assert.equal(status.liftable, false);
  assert.equal(status.reason, `pickup is paused: ${want}. Fix the \`spend:\` key (a human's call, in a PR)`);
  // The parser's message runs over several lines and quotes the file: only its first line is kept.
  const quoting = config(`heading: [unclosed\nnote: "${ESC}[31m${RLO} quoted by the parser"\n`);
  const first = 'lodestar.yaml: invalid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1:';
  for (const read of [fileHeading, fileSettings, fileCap]) {
    const message = thrown(() => read(quoting));
    assertSafe(message, 1);
    assert.equal(message, first);
  }
  assert.equal(spendStatus(quoting, null, new Set()).reason, `pickup is paused: ${first}. Fix the \`spend:\` key (a human's call, in a PR)`);
});
