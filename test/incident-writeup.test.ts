/**
 * Where an incident's write-up goes (decision 0076): the location is worked out from a checked
 * incident id and checked on the checkout before anything is created. Every record here is planted
 * by hand in the test's own temp remote, and every folder lives in the test's temp folder.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../src/git.ts';
import { fetchBus, transact, type Change } from '../src/bus/bus.ts';
import { identityOf } from '../src/bus/agents.ts';
import { listEvents } from '../src/bus/events.ts';
import { INCIDENT_ID, closeIncident, createWriteup, fixItem, incidentPath, listIncidents, openIncident, writeupFile, writeupFolder, writeupPath, type Incident } from '../src/bus/incidents.ts';
import { listMessages } from '../src/bus/messages.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
// The caller's identity must not reach these tests: an agent runs the suite with LODESTAR_AGENT set.
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

const ci = { id: 'ci-uptime', role: 'builder' as const };
const RUN = 'https://example.invalid/acme/app/actions/runs/1';
const RUN2 = 'https://example.invalid/acme/app/actions/runs/2';
const AT = '2026-12-15T08:00:00.000Z';
const PLAIN = 'INC-20261215-uptime';
const WRITEUP = 'docs/incidents/2026-12-15-uptime.md';
/** Ids of another shape: the prefix, and the number of digits. */
const OTHER_PREFIX = 'XNC-20261215-uptime';
const OTHER_DIGITS = 'INC-2026-uptime';

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}
const run = (cwd: string, args: string[]): Ran =>
  spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder', GITHUB_TOKEN: '', GITHUB_REPOSITORY: '', LODESTAR_INDEX: '' } });

const record = (over: Partial<Incident> = {}): Incident => {
  const id = over.id ?? PLAIN;
  const opp = over.opp ?? 'OPP-0009';
  return { id, check: 'uptime', url: RUN, urls: [RUN], opp, item: fixItem(opp, { id: PLAIN, check: 'uptime', url: RUN }), state: 'open', openedAt: AT, openedBy: 'ci-uptime', ...over };
};
const closedRecord = (over: Partial<Incident> = {}): Incident =>
  record({ state: 'closed', resolution: 'Rolled back', closedAt: '2026-12-15T10:00:00.000Z', closedBy: 'builder-a', owner: 'ops', due: '2026-12-20', writeup: WRITEUP, ...over });

/** Put a record on the bus as a hand edit would: no CLI, no checks. Returns the text as written. */
function plant(repo: string, file: string, incident: Incident): string {
  const content = JSON.stringify(incident, null, 2) + '\n';
  transact(repo, 'hand edit', identityOf(ci), (): Change[] => [{ path: `incidents/${file}.json`, content }]);
  return content;
}

/** Every entry under `dir`, with what it is (and a file's text, a link's target), `.git` and the bare origin aside. */
function tree(dir: string, at = ''): string[] {
  return readdirSync(join(dir, at)).sort().flatMap((name) => {
    if (name === '.git' || name === 'origin.git' || name === 'seed') return [];
    const rel = join(at, name);
    const s = lstatSync(join(dir, rel));
    if (s.isSymbolicLink()) return [`${rel} -> ${readlinkSync(join(dir, rel))}`];
    if (s.isDirectory()) return [`${rel}/`, ...tree(dir, rel)];
    return [`${rel}: ${readFileSync(join(dir, rel), 'utf8')}`];
  });
}

const bus = (repo: string) => {
  const view = fetchBus(repo);
  return { commit: view.commit, incidents: view.list('incidents').map((p) => [p, view.read(p)]), messages: listMessages(view).length };
};

test('INCIDENT_ID: every id `incident open` writes is a plain incident id, and an id of another shape is not', () => {
  for (const id of [PLAIN, 'INC-20261215-journey-checkout', 'INC-20261215-journey-checkout-2', 'INC-20261215-check', 'INC-20261215-a', 'INC-20261215-0', `INC-20261215-${'a'.repeat(51)}`]) assert.ok(INCIDENT_ID.test(id), id);

  const other: Record<string, string[]> = {
    prefix: [OTHER_PREFIX, 'inc-20261215-uptime', 'INC20261215-uptime', '20261215-uptime'],
    digits: [OTHER_DIGITS, 'INC-2026121-uptime', 'INC-202612150-uptime', 'INC-2026121x-uptime', 'INC--uptime'],
    'upper-case letters in the slug': ['INC-20261215-Uptime', 'INC-20261215-upTime', 'INC-20261215-UPTIME', 'INC-20261215-up-Time', 'INC-20261215-up-tiMe', 'INC-20261215-up-time-A'],
    'a doubled hyphen': ['INC-20261215-up--time'],
    'a leading hyphen in the slug': ['INC-20261215--uptime'],
    'a trailing hyphen in the slug': ['INC-20261215-uptime-'],
    'an empty slug': ['INC-20261215-', 'INC-20261215'],
    'the start anchor': ['xINC-20261215-uptime', ' INC-20261215-uptime', `x\n${PLAIN}`],
    'the end anchor': [`${PLAIN}\n`, `${PLAIN}\nx`, `${PLAIN}\r`, `${PLAIN} `],
    length: [`INC-20261215-${'a'.repeat(52)}`, `INC-20261215-${'a'.repeat(200)}`],
  };
  for (const [part, ids] of Object.entries(other)) for (const id of ids) assert.equal(INCIDENT_ID.test(id), false, `${part}: ${JSON.stringify(id)}`);
  // The slug holds lower-case letters, digits and hyphens: no other character, printable or not.
  for (let code = 0; code < 0x250; code++) {
    const c = String.fromCharCode(code);
    if (/[a-z0-9-]/.test(c)) continue;
    assert.equal(INCIDENT_ID.test(`INC-20261215-up${c}time`), false, `U+${code.toString(16)} in the slug`);
    assert.equal(INCIDENT_ID.test(`INC-20261215-up-ti${c}me`), false, `U+${code.toString(16)} in a later part of the slug`);
  }
  assert.equal(INCIDENT_ID.flags, '', 'no flag: `$` is the end of the id');

  // What `openIncident` really writes, for check names at the edges of what it accepts.
  const { clones: [a] } = makeRemote(1);
  const checks = ['uptime', 'Journey.Checkout_v2', 'x'.repeat(64), '9..', 'a-._-b'];
  const ids = checks.map((check) => openIncident(a!, ci, { check, url: RUN, knownIds: [] }, AT).incident.id);
  closeIncident(a!, ci, { id: ids[0]! }, { resolution: 'fixed' }, AT);
  ids.push(openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: [] }, AT).incident.id);
  assert.deepEqual(ids, [PLAIN, 'INC-20261215-journey-checkout-v2', `INC-20261215-${'x'.repeat(30)}`, 'INC-20261215-9', 'INC-20261215-a-b', `${PLAIN}-2`]);
  for (const id of ids) assert.ok(INCIDENT_ID.test(id), id);
});

test('writeupPath: a plain incident id names the write-up; an id of another shape names none', () => {
  assert.equal(writeupPath(PLAIN), WRITEUP);
  assert.equal(writeupPath('INC-20270104-journey-checkout-2'), 'docs/incidents/2027-01-04-journey-checkout-2.md');
  for (const id of [OTHER_PREFIX, OTHER_DIGITS, 'INC-20261215-Uptime', `${PLAIN}\n`, '']) assert.throws(() => writeupPath(id), /^Error: refused: only a plain incident id \(INC-<date>-<check>\) names a write-up$/, JSON.stringify(id));
});

/** A bare folder standing for a checkout, and a folder next to it. */
function checkout(): { repo: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-writeup-'));
  const repo = join(root, 'checkout');
  const outside = join(root, 'elsewhere');
  mkdirSync(repo);
  mkdirSync(outside);
  return { repo, outside };
}
const NOT_PLAIN = /^Error: refused: docs\/incidents on this checkout is not a plain directory inside it\.$/;
const NOT_REGULAR = /^Error: refused: the write-up's entry in docs\/incidents on this checkout is not a regular file\.$/;

test('writeupFile: the write-up is named from the id, inside the checkout, and created as a new file only', () => {
  const { repo } = checkout();
  // Nothing exists yet: the folder is made with the file.
  const w = writeupFile(repo, PLAIN);
  assert.deepEqual(w, { path: WRITEUP, file: join(repo, WRITEUP), exists: false });
  assert.deepEqual(tree(repo), [], 'working the location out creates nothing');
  createWriteup(w, 'first\n');
  assert.deepEqual(tree(repo), ['docs/', 'docs/incidents/', `${WRITEUP}: first\n`]);
  // On the checkout already, as a regular file: found, and never written over.
  assert.deepEqual(writeupFile(repo, PLAIN), { ...w, exists: true });
  assert.throws(() => createWriteup(w, 'second\n'), /EEXIST/);
  assert.equal(readFileSync(w.file, 'utf8'), 'first\n');
  // A second incident goes into the folder that is there.
  createWriteup(writeupFile(repo, `${PLAIN}-2`), 'next\n');
  assert.equal(readFileSync(join(repo, 'docs/incidents/2026-12-15-uptime-2.md'), 'utf8'), 'next\n');
  assert.throws(() => writeupFile(repo, OTHER_DIGITS), /only a plain incident id/);
});

test('writeupFile: a checkout reached through a link is the same checkout', () => {
  const { repo, outside } = checkout();
  const linked = join(outside, 'link-to-checkout');
  symlinkSync(repo, linked);
  mkdirSync(join(repo, 'docs/incidents'), { recursive: true });
  assert.equal(writeupFolder(linked), repo);
  assert.deepEqual(writeupFile(linked, PLAIN), { path: WRITEUP, file: join(repo, WRITEUP), exists: false });
});

test('writeupFile: the folder must be a plain directory of the checkout, parents included', () => {
  const cases: Record<string, (repo: string, outside: string) => void> = {
    'the folder is a link to a directory next to the checkout': (repo, outside) => {
      mkdirSync(join(repo, 'docs'));
      symlinkSync(outside, join(repo, 'docs/incidents'));
    },
    'the folder is a link to another directory of the checkout': (repo) => {
      mkdirSync(join(repo, 'docs/notes'), { recursive: true });
      symlinkSync(join(repo, 'docs/notes'), join(repo, 'docs/incidents'));
    },
    'the folder is a link to nothing': (repo, outside) => {
      mkdirSync(join(repo, 'docs'));
      symlinkSync(join(outside, 'absent'), join(repo, 'docs/incidents'));
    },
    'the folder is a regular file': (repo) => {
      mkdirSync(join(repo, 'docs'));
      writeFileSync(join(repo, 'docs/incidents'), 'a file\n');
    },
    'the parent is a link to a directory that has no such folder': (repo, outside) => symlinkSync(outside, join(repo, 'docs')),
    'the parent is a link to a directory that has the folder': (repo, outside) => {
      mkdirSync(join(outside, 'incidents'));
      symlinkSync(outside, join(repo, 'docs'));
    },
    'the parent is a link to nothing': (repo, outside) => symlinkSync(join(outside, 'absent'), join(repo, 'docs')),
    'the parent is a regular file': (repo) => writeFileSync(join(repo, 'docs'), 'a file\n'),
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const { repo, outside } = checkout();
    arrange(repo, outside);
    const before = tree(dirname(repo));
    assert.throws(() => writeupFolder(repo), NOT_PLAIN, name);
    assert.throws(() => writeupFile(repo, PLAIN), NOT_PLAIN, name);
    assert.deepEqual(tree(dirname(repo)), before, `${name}: nothing was created`);
  }
});

test('writeupFile: the entry must be absent or a regular file, judged without following a link; the write makes a new file only', () => {
  const cases: Record<string, (file: string, outside: string) => void> = {
    'the entry is a link to a file': (file, outside) => {
      writeFileSync(join(outside, 'other.md'), 'kept\n');
      symlinkSync(join(outside, 'other.md'), file);
    },
    'the entry is a link to nothing': (file, outside) => symlinkSync(join(outside, 'absent.md'), file),
    'the entry is a directory': (file) => mkdirSync(file),
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const { repo, outside } = checkout();
    mkdirSync(join(repo, 'docs/incidents'), { recursive: true });
    const w = writeupFile(repo, PLAIN);
    arrange(w.file, outside);
    const before = tree(dirname(repo));
    assert.throws(() => writeupFile(repo, PLAIN), NOT_REGULAR, name);
    // The write itself: an entry that appeared after the check is never written through.
    assert.throws(() => createWriteup(w, 'new\n'), /EEXIST/, name);
    assert.deepEqual(tree(dirname(repo)), before, `${name}: nothing was created or changed`);
  }
});

test('incident close: a record whose id is not a plain incident id is refused, open or closed, and the bus is unchanged', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, OTHER_PREFIX, record({ id: OTHER_PREFIX }));
  plant(a!, OTHER_DIGITS, closedRecord({ id: OTHER_DIGITS, check: 'journey', opp: 'OPP-0008' }));
  const before = bus(a!);
  const refusal = (named: string) =>
    new RegExp(`^Error: refused: the record of ${named} does not hold a plain incident id \\(INC-<date>-<check>\\), so no write-up location is worked out from it\\. Nothing was closed and nothing was written\\. Tell the human: the record needs repair; until then the heading's \`exclude\` keeps its fix item from jumping the queue \\(docs/incidents\\.md, "Working it"\\)\\.$`);
  assert.throws(() => closeIncident(a!, ci, { id: OTHER_PREFIX }, { resolution: 'fixed' }), refusal(`incident ${OTHER_PREFIX}`));
  assert.throws(() => closeIncident(a!, ci, { check: 'uptime' }, { resolution: 'fixed' }), refusal('the open incident for the uptime check'));
  assert.throws(() => closeIncident(a!, ci, { id: OTHER_DIGITS }, { resolution: 'fixed' }), refusal(`incident ${OTHER_DIGITS}`), 'a closed record is checked too');
  // An id nobody has a record for is still "no incident": the check is on the record that was found.
  assert.throws(() => closeIncident(a!, ci, { id: 'INC-nope' }, { resolution: 'fixed' }), /^Error: no incident INC-nope /);
  assert.deepEqual(bus(a!), before);
  assert.deepEqual(listIncidents(fetchBus(a!)).map((i) => [i.id, i.state]), [[OTHER_DIGITS, 'closed'], [OTHER_PREFIX, 'open']], 'both records are still listed');
});

test('incident open: a run attaches only to a record with a plain incident id; otherwise a new incident is opened and reported', () => {
  const { clones: [a] } = makeRemote(1);
  const planted = plant(a!, OTHER_PREFIX, record({ id: OTHER_PREFIX }));
  const first = openIncident(a!, ci, { check: 'uptime', url: RUN2, knownIds: ['OPP-0009'] }, '2026-12-16T08:00:00.000Z');
  assert.deepEqual([first.created, first.attached, first.incident.id, first.incident.opp], [true, false, 'INC-20261216-uptime', 'OPP-0010']);
  const view = fetchBus(a!);
  assert.deepEqual(view.list('incidents'), ['incidents/INC-20261216-uptime.json', `incidents/${OTHER_PREFIX}.json`], 'one new record, under its own id');
  assert.equal(view.read(`incidents/${OTHER_PREFIX}.json`), planted, 'the planted record is as it was');
  assert.deepEqual(view.readJson<Incident>(incidentPath(first.incident.id))!.urls, [RUN2]);
  assert.deepEqual(listEvents(view).map((e) => e.severity), ['incident'], 'the failed check reached the log');
  assert.deepEqual(listMessages(view).map((m) => [m.kind, m.opp]), [['blocker', 'OPP-0010']], 'and the human has one message');
  // The next run of the same check attaches to the new incident, as before.
  const second = openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0009'] }, '2026-12-16T09:00:00.000Z');
  assert.deepEqual([second.created, second.attached, second.incident.id, second.incident.urls], [false, true, 'INC-20261216-uptime', [RUN2, RUN]]);
  assert.equal(fetchBus(a!).read(`incidents/${OTHER_PREFIX}.json`), planted);
});

test('incident close (CLI): an open incident and the same one once closed name the same write-up, worked out from the id', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, PLAIN, record());
  const first = run(a!, ['incident', 'close', PLAIN, '--resolution', 'Rolled back', '--owner', 'ops', '--due', '2026-12-31']);
  assert.deepEqual([first.status, first.stderr], [0, '']);
  assert.equal(first.stdout, `closed ${PLAIN}. Write-up: ${WRITEUP} (owner ops, due 2026-12-31); commit it in a PR\n`);
  const text = readFileSync(join(a!, WRITEUP), 'utf8');
  for (const want of [`# Incident ${PLAIN}: the uptime check failed`, '- **Owner:** ops', 'Rolled back']) assert.ok(text.includes(want), want);
  assert.equal(git(a!, ['status', '--porcelain', '--untracked-files=all']).trim(), `?? ${WRITEUP}`, 'the one new file');

  const second = run(a!, ['incident', 'close', PLAIN, '--resolution', 'something else']);
  assert.deepEqual([second.status, second.stderr], [0, '']);
  assert.equal(second.stdout, `already closed: ${PLAIN}. Write-up: ${WRITEUP} (owner ops, due 2026-12-31), already on this checkout\n`);
  assert.equal(readFileSync(join(a!, WRITEUP), 'utf8'), text, 'the write-up is not written twice');
});

test('incident close (CLI): on a closed record the stored write-up is never the location; the worked-out one is used and a note says so', () => {
  const { clones: [a] } = makeRemote(1);
  const stored = 'docs/notes/other.md';
  const planted = plant(a!, PLAIN, closedRecord({ writeup: stored }));
  const before = bus(a!);
  const r = run(a!, ['incident', 'close', PLAIN, '--resolution', 'x']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `already closed: ${PLAIN}. Write-up: ${WRITEUP} (owner ops, due 2026-12-20); commit it in a PR\n`);
  assert.equal(r.stderr, 'note: the record names another write-up; using the one worked out from the id\n');
  assert.ok(!(r.stdout + r.stderr).includes(stored), 'the stored value is not printed');
  assert.deepEqual(tree(a!).filter((e) => e.startsWith('docs')).map((e) => e.split(':')[0]), ['docs/', 'docs/incidents/', WRITEUP], 'written at the worked-out location and nowhere else');
  assert.ok(!existsSync(join(a!, stored)));
  assert.deepEqual(bus(a!), before, 'closing a closed incident changes nothing on the bus');
  assert.equal(fetchBus(a!).read(incidentPath(PLAIN)), planted, 'the record is not rewritten');
});

test('incident close (CLI): no note when the stored write-up is the worked-out one, or when the record stores none', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, PLAIN, closedRecord());
  const { writeup: _none, ...bare } = closedRecord({ id: `${PLAIN}-2`, opp: 'OPP-0008' });
  plant(a!, `${PLAIN}-2`, bare);
  const same = run(a!, ['incident', 'close', PLAIN, '--resolution', 'x']);
  assert.deepEqual([same.status, same.stderr, same.stdout], [0, '', `already closed: ${PLAIN}. Write-up: ${WRITEUP} (owner ops, due 2026-12-20); commit it in a PR\n`]);
  const none = run(a!, ['incident', 'close', `${PLAIN}-2`, '--resolution', 'x']);
  assert.deepEqual([none.status, none.stderr, none.stdout], [0, '', `already closed: ${PLAIN}-2. Write-up: docs/incidents/2026-12-15-uptime-2.md (owner ops, due 2026-12-20); commit it in a PR\n`]);
});

test('incident close (CLI): a record whose id is not a plain incident id is refused on one line, exit 1, and nothing changes', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, OTHER_PREFIX, record({ id: OTHER_PREFIX }));
  plant(a!, OTHER_DIGITS, closedRecord({ id: OTHER_DIGITS, check: 'journey', opp: 'OPP-0008' }));
  const before = [bus(a!), tree(dirname(a!))];
  const line = (named: string) =>
    `error: refused: the record of ${named} does not hold a plain incident id (INC-<date>-<check>), so no write-up location is worked out from it. Nothing was closed and nothing was written. Tell the human: the record needs repair; until then the heading's \`exclude\` keeps its fix item from jumping the queue (docs/incidents.md, "Working it").\n`;
  for (const [args, named] of [
    [[OTHER_PREFIX], `incident ${OTHER_PREFIX}`],
    [['--check', 'uptime'], 'the open incident for the uptime check'],
    [[OTHER_DIGITS], `incident ${OTHER_DIGITS}`],
  ] as const) {
    const r = run(a!, ['incident', 'close', ...args, '--resolution', 'fixed']);
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', line(named)]);
  }
  // An id with no record keeps its own answer.
  const nope = run(a!, ['incident', 'close', 'INC-nope', '--resolution', 'fixed']);
  assert.deepEqual([nope.status, nope.stdout], [1, '']);
  assert.match(nope.stderr, /^error: no incident INC-nope /);
  assert.deepEqual([bus(a!), tree(dirname(a!))], before, 'no bus write, no folder, no file');
  assert.equal(git(a!, ['status', '--porcelain', '--untracked-files=all']).trim(), '');
});

const NOTHING = 'This call closed nothing and wrote nothing. Run the same command again once the folder is a plain directory and the entry is absent or a regular file.';
const CLOSED_ONLY =
  "This call closed the incident for the uptime check on the bus; its write-up was not written. Run `lodestar incident close` again with the incident's id (`lodestar incident list --all` shows it) once the folder is a plain directory and the entry is absent or a regular file: that writes it.";
const FOLDER = 'error: refused: docs/incidents on this checkout is not a plain directory inside it.';
const ENTRY = "error: refused: the write-up's entry in docs/incidents on this checkout is not a regular file.";

test('incident close (CLI): a folder that is not a plain directory of the checkout refuses before the bus is touched, by id and by --check', () => {
  const arrange: Record<string, (repo: string, outside: string) => void> = {
    'the folder is a link': (repo, outside) => {
      mkdirSync(join(repo, 'docs'));
      symlinkSync(outside, join(repo, 'docs/incidents'));
    },
    'the parent is a link': (repo, outside) => symlinkSync(outside, join(repo, 'docs')),
  };
  for (const [name, make] of Object.entries(arrange)) {
    const { clones: [a] } = makeRemote(1);
    const outside = join(dirname(a!), 'elsewhere');
    mkdirSync(outside);
    make(a!, outside);
    plant(a!, PLAIN, record());
    plant(a!, `${PLAIN}-2`, closedRecord({ id: `${PLAIN}-2`, check: 'journey', opp: 'OPP-0008' }));
    const before = [bus(a!), tree(dirname(a!))];
    for (const args of [[PLAIN], ['--check', 'uptime'], [`${PLAIN}-2`]]) {
      const r = run(a!, ['incident', 'close', ...args, '--resolution', 'fixed']);
      assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', `${FOLDER} ${NOTHING}\n`], `${name}: ${args.join(' ')}`);
    }
    assert.deepEqual([bus(a!), tree(dirname(a!))], before, `${name}: the incident is still open and nothing was created`);
  }
});

test('incident close (CLI): an entry that is not a regular file refuses, and the line says what this call did', () => {
  const arrange: Record<string, (file: string, outside: string) => void> = {
    'the entry is a link to a file': (file, outside) => {
      writeFileSync(join(outside, 'other.md'), 'kept\n');
      symlinkSync(join(outside, 'other.md'), file);
    },
    'the entry is a link to nothing': (file, outside) => symlinkSync(join(outside, 'absent.md'), file),
  };
  for (const [name, make] of Object.entries(arrange)) {
    const { clones: [a] } = makeRemote(1);
    const outside = join(dirname(a!), 'elsewhere');
    mkdirSync(outside);
    mkdirSync(join(a!, 'docs/incidents'), { recursive: true });
    make(join(a!, WRITEUP), outside);
    make(join(a!, 'docs/incidents/2026-12-15-uptime-2.md'), outside);
    plant(a!, PLAIN, record());
    plant(a!, `${PLAIN}-2`, closedRecord({ id: `${PLAIN}-2`, check: 'journey', opp: 'OPP-0008' }));
    const before = [bus(a!), tree(dirname(a!))];

    // The id was typed: checked before the bus is touched, for an open incident and a closed one.
    for (const id of [PLAIN, `${PLAIN}-2`]) {
      const r = run(a!, ['incident', 'close', id, '--resolution', 'fixed']);
      assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', `${ENTRY} ${NOTHING}\n`], `${name}: ${id}`);
    }
    assert.deepEqual([bus(a!), tree(dirname(a!))], before, `${name}: the incident is still open and nothing was created`);

    // With --check the id is known only once the incident is closed: the line says so.
    const r = run(a!, ['incident', 'close', '--check', 'uptime', '--resolution', 'fixed']);
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', `${ENTRY} ${CLOSED_ONLY}\n`], name);
    assert.deepEqual(listIncidents(fetchBus(a!)).map((i) => [i.id, i.state, i.writeup]), [[PLAIN, 'closed', WRITEUP], [`${PLAIN}-2`, 'closed', WRITEUP]]);
    assert.deepEqual(tree(dirname(a!)), before[1], `${name}: nothing was created on the checkout`);
  }
});
