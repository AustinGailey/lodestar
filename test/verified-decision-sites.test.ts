/**
 * OPP-0119 (decision 0070): the command sites that gained a GitHub path, run as the real CLI in a
 * spawned process. Fixtures only: a temp remote and clones, no token, and a fetch trap loaded into
 * every process, so nothing here can reach GitHub.
 *
 * "verified off" tests pin the whole output of each changed site, byte for byte. They use nothing
 * this item added, so the same tests pass on the code before it: that is the proof that the
 * output is unchanged. They also show that no site calls GitHub, and that the sites which did not
 * fetch main before still do not (main's ref in the clone stays behind the remote).
 *
 * The other tests cover the refusing side of the GitHub path: verified mode on in this checkout,
 * on only in main as last fetched (a stale checkout), and a lodestar.yaml nobody can read. The
 * passing side needs GitHub's answers, which a spawned process cannot be given (OPP-0174); it is
 * tested through the functions the CLI calls (test/github-decisions.test.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { git } from '../src/git.ts';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { post as send } from '../src/bus/messages.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { buildProposal, renderProposal } from '../src/matrix/pi.ts';
import { Sprint, renderSprint } from '../src/matrix/sprint.ts';
import { makeRemote, registerHuman } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');

delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;
delete process.env.LODESTAR_PRIVATE_NAMES;
process.env.LODESTAR_PRIVATE_NAMES_FILE = '';
process.env.HOME = join(fileURLToPath(new URL('.', import.meta.url)), 'no-such-home');

const ident = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const BUILDER = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };
const HUMAN = { LODESTAR_AGENT: 'austin', LODESTAR_ROLE: 'human' };
/** Declares the human role without being registered as one. */
const POSER = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'human' };
const DAY = '2027-03-02';
const LOCKED = 'post-locked';
const PLAIN = 'post-plain';
const LOCK_AT = '2026-12-01T10:00:00.000Z';
const VERIFIED_ON = 'autonomy: { level: full }\nhumans:\n  github: [octocat]\n  verified: true\n  decisions_issue: 7\n';

interface World {
  origin: string;
  /** The checkout the commands run in. */
  a: string;
  /** A second clone, used to move main on the remote. */
  b: string;
  trapLog: string;
  run: (args: string[], who?: Record<string, string>) => { code: number; out: string; err: string };
  /** Main as this checkout last fetched it. */
  mainRef: () => string;
  /** Commit a change on main from the second clone and push it; the checkout does not fetch it. */
  moveMain: (file: string, text: string) => void;
  item: (id: string) => string;
  pi: (id: string) => string;
  sprint: () => string;
  postRecord: (id: string) => string;
  setConfig: (yaml: string | null) => void;
}

/**
 * One remote and two clones. Main holds three items (OPP-0001 selected, OPP-0002 and OPP-0003
 * scored), two PI proposals and a draft sprint; the bus holds a builder, a registered human, and
 * two approved posts, one of which a run took and left.
 */
function world(): World {
  const { origin, clones } = makeRemote(2);
  const [a, b] = clones as [string, string];
  const file = (id: string) => join(a, 'matrix', 'opportunities', `${id}.yaml`);
  const seed = Opportunity.parse(YAML.parse(readFileSync(file('OPP-0001'), 'utf8')));
  const scored = (id: string) => Opportunity.parse({ ...seed, id, title: `Item ${id}`, status: 'scored' });
  for (const id of ['OPP-0002', 'OPP-0003']) writeFileSync(file(id), YAML.stringify(scored(id)));
  const opps = [seed, scored('OPP-0002'), scored('OPP-0003')];
  mkdirSync(join(a, 'matrix', 'pis'), { recursive: true });
  for (const id of ['PI-01', 'PI-02']) writeFileSync(join(a, 'matrix', 'pis', `${id}.yaml`), renderProposal(buildProposal(opps, { id, date: '2027-03-01', weeks: 2 })));
  mkdirSync(join(a, 'matrix', 'sprints'), { recursive: true });
  writeFileSync(join(a, 'matrix', 'sprints', 'SPRINT-01.yaml'), renderSprint(Sprint.parse({ id: 'SPRINT-01', status: 'draft', start: '2027-03-01', end: '2027-03-05', items: ['OPP-0001'] })));
  git(a, ['add', '.']);
  git(a, ['commit', '--quiet', '-m', 'matrix, proposals and a sprint'], { env: ident });
  git(a, ['push', '--quiet', 'origin', 'HEAD:main']);
  git(a, ['fetch', '--quiet', 'origin']);
  git(b, ['pull', '--quiet', 'origin', 'main']);

  const now = new Date().toISOString();
  transact(a, 'hello: builder-a', { name: 't', email: 't@example.invalid' }, () => [
    { path: 'agents/builder-a.json', content: JSON.stringify({ id: 'builder-a', role: 'builder', startedAt: now, lastSeenAt: now, readCursor: null }, null, 2) + '\n' },
  ]);
  registerHuman(a, 'austin');
  const record = (id: string, over: Record<string, unknown> = {}) => ({ id, author: 'herald-a', theater: 'social', channel: 'x', body: 'hi', state: 'approved', queuedAt: '2026-12-01T08:00:00.000Z', decidedBy: 'reviewer-r', decidedAt: '2026-12-01T09:00:00.000Z', ...over });
  transact(a, 'posts', { name: 't', email: 't@example.invalid' }, () => [
    { path: `posts/${LOCKED}.json`, content: JSON.stringify(record(LOCKED, { sending: { run: 'a1'.repeat(8), by: 'runner-1', at: LOCK_AT } })) },
    { path: `posts/${PLAIN}.json`, content: JSON.stringify(record(PLAIN)) },
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'lodestar-sites-'));
  const trapLog = join(dir, 'fetched');
  const stub = join(dir, 'nofetch.mjs');
  writeFileSync(stub, `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async (u) => { appendFileSync(${JSON.stringify(trapLog)}, String(u) + '\\n'); throw new Error('no network in this test'); };\n`);
  const run: World['run'] = (args, who = BUILDER) => {
    const r = spawnSync(process.execPath, ['--import', tsx, '--import', stub, cli, ...args], { cwd: a, env: { ...process.env, GITHUB_TOKEN: '', GITHUB_REPOSITORY: '', ...who }, encoding: 'utf8' });
    return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
  };
  return {
    origin,
    a,
    b,
    trapLog,
    run,
    mainRef: () => git(a, ['rev-parse', 'refs/remotes/origin/main']).trim(),
    moveMain: (name, text) => {
      git(b, ['pull', '--quiet', 'origin', 'main']);
      writeFileSync(join(b, name), text);
      git(b, ['add', '.']);
      git(b, ['commit', '--quiet', '-m', `main moves: ${name}`], { env: ident });
      git(b, ['push', '--quiet', 'origin', 'HEAD:main']);
    },
    item: (id) => readFileSync(file(id), 'utf8'),
    pi: (id) => readFileSync(join(a, 'matrix', 'pis', `${id}.yaml`), 'utf8'),
    sprint: () => readFileSync(join(a, 'matrix', 'sprints', 'SPRINT-01.yaml'), 'utf8'),
    postRecord: (id) => fetchBus(a).read(`posts/${id}.json`) ?? '',
    setConfig: (yaml) => {
      if (yaml !== null) writeFileSync(join(a, 'lodestar.yaml'), yaml);
    },
  };
}

const MANUAL_WAIT = 'automation level manual: a human assigns work here. Wait for an order, or ask the human.';

test('verified off: the work and release checks, claim and quick print what they printed before, call nothing, and fetch main no more than before', () => {
  const w = world();
  w.setConfig('autonomy: { level: manual }\nhumans:\n  github: [octocat]\n  verified: false\n  decisions_issue: 7\n');
  // Main moves on the remote. A site that reads main only when verified mode may be on leaves the clone's ref behind.
  const behind = w.mainRef();
  w.moveMain('NOTES.md', 'main moved\n');

  assert.deepEqual(w.run(['autonomy', 'check', 'work', '--opp', 'OPP-0001']), { code: 1, out: `WAIT (work: human, level manual): ${MANUAL_WAIT}\n`, err: '' });
  assert.deepEqual(w.run(['autonomy', 'check', 'work']), { code: 1, out: `WAIT (work: human, level manual): ${MANUAL_WAIT}\n`, err: '' });
  assert.deepEqual(w.run(['autonomy', 'check', 'release']), { code: 1, out: 'WAIT (release: human, level manual): automation level manual: a human ships releases here\n', err: '' });
  assert.deepEqual(w.run(['autonomy', 'check', 'release'], HUMAN), { code: 0, out: 'GO (release: human, level manual): a human is releasing\n', err: '' });
  assert.deepEqual(w.run(['quick', 'tidy the readme']), {
    code: 1,
    out: '',
    err: `error: ${MANUAL_WAIT} \`quick\` cannot take work on its own here: ask the human to create the item and send you an \`order\` for it, then \`lodestar claim\` it.\n`,
  });
  assert.equal(w.mainRef(), behind, 'the work check, the release check and a refused quick do not fetch main');
  // `claim` reads the item's status on main first, so it fetched main before this item too.
  assert.deepEqual(w.run(['claim', 'OPP-0001']), { code: 1, out: '', err: `error: ${MANUAL_WAIT}\n` });

  // A registered human's order on the bus still orders the work.
  send(w.a, { id: 'austin', role: 'human' }, { to: ['builder-a'], kind: 'order', opp: 'OPP-0001', body: 'take it' });
  assert.deepEqual(w.run(['autonomy', 'check', 'work', '--opp', 'OPP-0001']), { code: 0, out: 'GO (work: human, level manual): austin ordered this work\n', err: '' });
  assert.deepEqual(w.run(['autonomy', 'check', 'work', '--opp', 'OPP-0002']), { code: 1, out: `WAIT (work: human, level manual): ${MANUAL_WAIT}\n`, err: '' }, 'the order names one item');
  assert.deepEqual(w.run(['claim', 'OPP-0001']), { code: 0, out: 'claimed OPP-0001. Work on branch: opp/OPP-0001-example-opportunity\n', err: '' });
  // A for-human claim never used the work verdict, and still does not.
  assert.deepEqual(w.run(['claim', 'OPP-0002', '--for-human', '--note', 'austin decided it in chat']), { code: 1, out: '', err: 'error: --for-human is only for human-led items; OPP-0002 is autonomous\n' });

  w.setConfig('autonomy: { level: full }\n');
  const quick = w.run(['quick', 'tidy the readme']);
  assert.deepEqual(quick, {
    code: 0,
    out: 'claimed OPP-0004; wrote matrix/opportunities/OPP-0004.yaml. Work on branch: opp/OPP-0004-tidy-the-readme\nFinish it like any other item: commit the file in your PR with `status: done` and `actuals`, review gate, merge, `lodestar release`.\n',
    err: '',
  });
  assert.equal(existsSync(w.trapLog), false, 'no GitHub call while verified mode is off');
});

test('verified off: pi select, pi reject, sprint accept and posts reject print what they printed before, call nothing and do not fetch main', () => {
  const w = world();
  w.setConfig('autonomy: { level: full }\nhumans:\n  github: [octocat]\n  verified: false\n  decisions_issue: 7\n');
  const behind = w.mainRef();
  w.moveMain('NOTES.md', 'main moved\n');
  const [pi1, pi2, sprint] = [w.pi('PI-01'), w.pi('PI-02'), w.sprint()];

  // An agent, and an id that only declares the human role, decide nothing.
  for (const who of [BUILDER, POSER]) {
    for (const sub of ['select', 'reject']) {
      assert.deepEqual(w.run(['pi', sub, 'PI-01', '--date', DAY], who), {
        code: 1,
        out: '',
        err: `error: only a human can ${sub} a PI. An agent never decides one: when the human has decided, carry it in a PR that quotes the decision and where it was made (matrix/README.md, "PI proposals").\n`,
      });
    }
    assert.deepEqual(w.run(['sprint', 'accept', 'SPRINT-01', '--date', DAY], who), {
      code: 1,
      out: '',
      err: 'error: only a human can accept a sprint. An agent never decides one: when the human has decided, carry it in a PR that quotes the decision and where it was made (matrix/README.md, "Sprints and burndown").\n',
    });
  }
  assert.deepEqual(w.run(['posts', 'reject', PLAIN]), { code: 1, out: '', err: 'error: only a human can pass a post through the publish gate\n' });
  assert.deepEqual(w.run(['posts', 'reject', PLAIN], POSER), { code: 1, out: '', err: 'error: builder-a declares the human role but is not registered as a human on the bus (`lodestar hello --role human`); only a human rejects a post\n' });
  assert.deepEqual([w.pi('PI-01'), w.pi('PI-02'), w.sprint()], [pi1, pi2, sprint], 'a refusal writes nothing');

  // The registered human decides on the bus, as before.
  assert.deepEqual(w.run(['pi', 'select', 'PI-01', '--date', DAY, '--note', 'go'], HUMAN), {
    code: 0,
    out: 'PI-01: selected by austin on 2027-03-02: OPP-0001\n  every chosen item was already selected; no item file changed\nCommit matrix/pis/PI-01.yaml and the item files in a PR; it reaches main through the review gate.\n',
    err: '',
  });
  assert.deepEqual(YAML.parse(w.pi('PI-01')).decision, { by: 'austin', on: DAY, items: ['OPP-0001'], note: 'go' });
  assert.deepEqual(w.run(['pi', 'reject', 'PI-02', '--date', DAY], HUMAN), { code: 0, out: 'PI-02: rejected by austin on 2027-03-02. No item was touched. Commit matrix/pis/PI-02.yaml in a PR.\n', err: '' });
  assert.deepEqual(YAML.parse(w.pi('PI-02')).decision, { by: 'austin', on: DAY, items: [], note: '' });
  assert.deepEqual(w.run(['sprint', 'accept', 'SPRINT-01', '--date', DAY, '--note', 'go'], HUMAN), { code: 0, out: 'SPRINT-01: accepted by austin on 2027-03-02. No item was touched. Commit matrix/sprints/SPRINT-01.yaml in a PR.\n', err: '' });
  assert.deepEqual(YAML.parse(w.sprint()).decision, { by: 'austin', on: DAY, note: 'go' });

  // Rejecting a post: the first line, the body, and one line more only when a run had taken it.
  const locked = w.run(['posts', 'reject', LOCKED, '--reason', 'checked'], HUMAN);
  assert.deepEqual(locked, {
    code: 0,
    out: `${LOCKED}  [rejected] post → x (social) by herald-a\n   │ hi\n\nnote: a run by "runner-1" took this post at ${LOCK_AT} and recorded no result, so it may already be out: check the channel. No run will send it now.\n`,
    err: '',
  });
  assert.deepEqual(w.run(['posts', 'reject', PLAIN], HUMAN), { code: 0, out: `${PLAIN}  [rejected] post → x (social) by herald-a\n   │ hi\n\n`, err: '' });
  const stored = JSON.parse(w.postRecord(LOCKED)) as { decidedBy: string; reason: string; state: string };
  assert.deepEqual([stored.state, stored.decidedBy, stored.reason], ['rejected', 'austin', 'checked']);

  assert.equal(w.mainRef(), behind, 'none of these fetched main');
  assert.equal(existsSync(w.trapLog), false, 'no GitHub call while verified mode is off');
});

const NOTE = 'verified mode is on (humans.verified in lodestar.yaml): a bus identity with the human role passes no check, and a human decides on GitHub as a listed login';
const NO_TOKEN = 'no GITHUB_TOKEN is set, so GitHub evidence of a human decision cannot be read and counts as missing';
const fileRefusal = (line: string) => `error: ${NOTE}. A listed login decides this with a comment line \`${line}\` on the decisions issue, written after the file's newest commit on main, and it can't be read now: ${NO_TOKEN}. Nothing was written\n`;
const postRefusal = (id: string) => `error: ${NOTE}. Rejecting a post on the bus records a hold a listed login gave with a comment line \`post ${id}: hold\` on the decisions issue, which can't be read now: ${NO_TOKEN}. Nothing was written\n`;

/** The four decisions, each refused in the words of the GitHub path, with nothing written. */
function refusedOnGithubPath(w: World, who: Record<string, string>, label: string): void {
  const before = [w.pi('PI-01'), w.pi('PI-02'), w.sprint(), w.item('OPP-0002'), w.postRecord(LOCKED), w.postRecord(PLAIN)];
  assert.deepEqual(w.run(['pi', 'select', 'PI-01', '--date', DAY], who), { code: 1, out: '', err: fileRefusal('pi PI-01: Approved') }, `${label}: pi select`);
  assert.deepEqual(w.run(['pi', 'reject', 'PI-02', '--date', DAY], who), { code: 1, out: '', err: fileRefusal('pi PI-02: no') }, `${label}: pi reject`);
  assert.deepEqual(w.run(['sprint', 'accept', 'SPRINT-01', '--date', DAY], who), { code: 1, out: '', err: fileRefusal('sprint SPRINT-01: Approved') }, `${label}: sprint accept`);
  assert.deepEqual(w.run(['posts', 'reject', LOCKED, '--reason', 'checked'], who), { code: 1, out: '', err: postRefusal(LOCKED) }, `${label}: posts reject`);
  assert.deepEqual(w.run(['posts', 'reject', PLAIN], who), { code: 1, out: '', err: postRefusal(PLAIN) }, `${label}: posts reject, no lock`);
  assert.deepEqual([w.pi('PI-01'), w.pi('PI-02'), w.sprint(), w.item('OPP-0002'), w.postRecord(LOCKED), w.postRecord(PLAIN)], before, `${label}: the PI files, the sprint file, the items and both post records are byte for byte as they were`);
}

test('verified on in this checkout, no token: each decision is refused on the GitHub path in fixed words, for an agent and for a bus human alike', () => {
  const w = world();
  w.setConfig(VERIFIED_ON);
  for (const who of [BUILDER, HUMAN, POSER]) refusedOnGithubPath(w, who, who.LODESTAR_AGENT + '/' + who.LODESTAR_ROLE);
  // A PI is selected whole from its line: picking part of it is refused before anything is read.
  for (const flag of ['--only', '--drop']) {
    assert.deepEqual(w.run(['pi', 'select', 'PI-01', flag, 'OPP-0001', '--date', DAY], HUMAN), { code: 1, out: '', err: 'error: in verified mode a PI is selected whole from its GitHub line: --only and --drop are refused. Nothing was written\n' });
  }
  assert.deepEqual(w.run(['posts', 'reject', 'no-such-post'], HUMAN), { code: 1, out: '', err: 'error: no queued post no-such-post\n' });
  // Approving is not rejecting: `posts approve` never takes the rejection path.
  assert.deepEqual(w.run(['posts', 'approve', PLAIN]), { code: 1, out: '', err: `error: post ${PLAIN} is already approved\n` });
  // The legal gate has no route yet, and says which item carries it.
  assert.deepEqual(w.run(['posts', 'legal', PLAIN, '--pass'], { LODESTAR_AGENT: 'herald-a', LODESTAR_ROLE: 'builder' }), {
    code: 1,
    out: '',
    err: `error: the author of a post cannot record its legal verdict. ${NOTE}; a human legal pass has no GitHub route yet (OPP-0149)\n`,
  });
  // `lodestar autonomy` names every route, and what has none yet.
  const shown = w.run(['autonomy']).out.split('\n');
  assert.ok(shown.includes('  work orders, releases, PI and sprint decisions: comment lines `order OPP-XXXX: Approved`, `release <full HEAD sha>: Approved`, `pi PI-NN: Approved`, `sprint SPRINT-NN: Approved` on the decisions issue (decision 0070).'), shown.join('\n'));
  assert.ok(shown.includes("  rejecting a post: `lodestar posts reject` records a hold a listed login gave (`post ID: hold`), only from a read with an account agents don't share (decision 0070)."), shown.join('\n'));
  assert.ok(shown.includes('  the legal gate, the spend cap and its lift, and Observatory commands have no GitHub route yet (OPP-0149). The way out is always humans.verified: false in lodestar.yaml on main.'), shown.join('\n'));
  // What still has no route says which item carries it.
  assert.deepEqual(w.run(['spend', 'resume'], HUMAN), { code: 1, out: '', err: `error: ${NOTE}. Lifting the spend pause on the bus has no GitHub route yet (OPP-0149), so it can't be decided while verified mode is on: set humans.verified: false in lodestar.yaml on main (a PR a listed login approves) to decide it on the bus\n` });
  assert.equal(existsSync(w.trapLog), false, 'no token, so nothing was called');
  // With a token and a repository the read is tried (and here trapped): the environment reaches the GitHub path.
  const tried = w.run(['pi', 'select', 'PI-01', '--date', DAY], { ...HUMAN, GITHUB_TOKEN: 'fixture-token', GITHUB_REPOSITORY: 'acme/app' });
  assert.deepEqual(tried, { code: 1, out: '', err: fileRefusal('pi PI-01: Approved').replace(NO_TOKEN, 'GitHub could not be read (no network in this test), so evidence of a human decision counts as missing') });
  assert.equal(readFileSync(w.trapLog, 'utf8'), 'https://api.github.com/user\n', 'one call, to ask whose token this is; the trap answered it');
});

test('a stale checkout (verified off here, on in main as last fetched): a registered bus human decides nothing, and nothing is written', () => {
  const w = world();
  // Main turns verified mode on; this checkout fetched it and still holds its own, older lodestar.yaml.
  w.setConfig('autonomy: { level: full }\nhumans:\n  github: [octocat]\n  verified: false\n');
  w.moveMain('lodestar.yaml', VERIFIED_ON);
  git(w.a, ['fetch', '--quiet', 'origin']);
  refusedOnGithubPath(w, HUMAN, 'stale checkout, bus human');
  refusedOnGithubPath(w, BUILDER, 'stale checkout, agent');
  assert.equal(existsSync(w.trapLog), false);
});

test('an unreadable lodestar.yaml in this checkout: each decision is refused and nothing is written', () => {
  const w = world();
  w.setConfig('humans: [\n');
  const before = [w.pi('PI-01'), w.pi('PI-02'), w.sprint(), w.postRecord(LOCKED)];
  for (const args of [['pi', 'select', 'PI-01'], ['pi', 'reject', 'PI-02'], ['sprint', 'accept', 'SPRINT-01'], ['posts', 'reject', LOCKED]]) {
    const r = w.run([...args], HUMAN);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.out, '', args.join(' '));
    // The PI and sprint decisions take the GitHub path and say why it can't be read; `posts` stops earlier, on its own config.
    assert.match(r.err, args[0] === 'posts' ? /^error: Flow sequence in block collection/ : /^error: verified mode is on .* it can't be read now: verified mode is off in lodestar\.yaml on main as just read \(or main was never fetched, or this checkout's lodestar\.yaml can't be read\), so the decisions issue is not read\. Nothing was written\n$/, args.join(' '));
  }
  assert.deepEqual([w.pi('PI-01'), w.pi('PI-02'), w.sprint(), w.postRecord(LOCKED)], before);
  assert.equal(existsSync(w.trapLog), false);
});
