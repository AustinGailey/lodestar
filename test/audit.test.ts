import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { openEmbedded, type Db } from '../src/db/engine.ts';
import { migrate } from '../src/db/migrate.ts';
import { scriptedDriver } from '../src/runtime/drivers/scripted.ts';
import { allowListPolicy, type ToolOutcome } from '../src/runtime/governance.ts';
import { runBuddy, type TranscriptEntry } from '../src/runtime/harness.ts';
import { parseBuddyManifest, parseSkillManifest } from '../src/runtime/manifest.ts';
import { defineSkill } from '../src/runtime/skills.ts';
import { AuditLog, GENESIS_HASH, PersistentAudit, UNKNOWN_TOOL, formatHead, parseHead, rowHash, type AuditEntry, type AuditRow } from '../src/vault/audit.ts';

// Postgres inside this process (PGlite): no server, no network. Every value is made up.

const FAKE = 'FAKE-SECRET-not-real-0000';
const AGENT = 'buddy:tester';

let db: Db;
before(async () => {
  db = await openEmbedded();
});
after(() => db.close());

async function fresh(): Promise<AuditLog> {
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  return new AuditLog(db);
}

const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({ agentId: AGENT, tool: 'echo', status: 'ok', ...over });
const fill = async (log: AuditLog, n: number) => {
  for (let i = 0; i < n; i++) await log.append(entry({ tool: `tool_${i}` }));
};
/** What only someone with write access to the database, past the triggers, can do. */
const withoutTriggers = async (sql: string, params?: unknown[]) => {
  await db.exec('ALTER TABLE audit_log DISABLE TRIGGER USER');
  await db.query(sql, params);
  await db.exec('ALTER TABLE audit_log ENABLE TRIGGER USER');
};
const stored = async (): Promise<AuditRow[]> => new AuditLog(db).rows();

test('audit log: rows chain from a fixed genesis, seq is in the hash, and an untouched log verifies', async () => {
  const log = await fresh();
  assert.deepEqual(await log.verify(), { ok: true, rows: 0, head: { seq: 0, hash: GENESIS_HASH } });
  const first = await log.append(entry({ connector: 'linkedin', scope: 'read' }));
  const second = await log.append(entry({ status: 'denied' }));
  assert.equal(first.seq, 1);
  assert.equal(first.prevHash, GENESIS_HASH);
  assert.equal(GENESIS_HASH, '0'.repeat(64));
  assert.equal(second.prevHash, first.hash);
  assert.equal(first.hash, rowHash(first));
  assert.notEqual(rowHash({ ...first, seq: 2 }), first.hash, 'the sequence number is part of what is hashed');
  for (const change of [{ at: '2000-01-01T00:00:00.000Z' }, { agentId: 'x' }, { connector: 'facebook' }, { scope: 'publish' }, { tool: 'other' }, { status: 'error' as const }, { prevHash: 'f'.repeat(64) }]) {
    assert.notEqual(rowHash({ ...first, ...change }), first.hash, `the hash covers ${Object.keys(change)[0]}`);
  }
  await fill(log, 12);
  const result = await log.verify();
  assert.deepEqual({ ok: result.ok, rows: result.rows, seq: result.head.seq }, { ok: true, rows: 14, seq: 14 });
  assert.deepEqual((await stored()).map((r) => r.seq), Array.from({ length: 14 }, (_, i) => i + 1), 'sequence numbers keep counting past 9');
  assert.deepEqual(parseHead(formatHead(result.head)), result.head);
  assert.throws(() => parseHead('12'), /SEQ:HASH/);
});

test('audit log: a row needs an agent id, and a connector comes with a scope', async () => {
  const log = await fresh();
  await assert.rejects(log.append(entry({ agentId: '' })), /needs an agent id/);
  await assert.rejects(log.append(entry({ agentId: undefined as unknown as string })), /needs an agent id/);
  await assert.rejects(log.append(entry({ connector: 'linkedin' })), /a connector and a scope, or neither/);
  await assert.rejects(log.append(entry({ scope: 'read' })), /a connector and a scope, or neither/);
  await assert.rejects(log.append(entry({ status: 'maybe' as 'ok' })), /ok, denied or error/);
  assert.equal((await stored()).length, 0);
  // The table refuses the same, for a writer that skips this module.
  const raw = (cols: string, vals: string) => db.exec(`INSERT INTO audit_log (seq, at, ${cols}, tool, status, prev_hash, hash) VALUES (1, 't', ${vals}, 'x', 'ok', '${GENESIS_HASH}', '${'a'.repeat(64)}')`);
  await assert.rejects(raw('agent_id', 'NULL'));
  await assert.rejects(raw('agent_id', `''`));
  await assert.rejects(raw('agent_id, connector', `'a', 'linkedin'`));
});

test('audit log: the database rejects UPDATE, DELETE and TRUNCATE, a second row with the same seq, and a fork', async () => {
  const log = await fresh();
  await fill(log, 3);
  await assert.rejects(db.exec(`UPDATE audit_log SET status = 'denied' WHERE seq = 2`), /append-only: UPDATE/);
  await assert.rejects(db.exec('DELETE FROM audit_log WHERE seq = 3'), /append-only: DELETE/);
  await assert.rejects(db.exec('TRUNCATE audit_log'), /append-only: TRUNCATE/);
  await assert.rejects(db.exec('TRUNCATE audit_log, vault_grants'), /append-only: TRUNCATE/);
  const rows = await stored();
  const insert = (seq: number, prev: string, hash: string) => db.query(`INSERT INTO audit_log (seq, at, agent_id, tool, status, prev_hash, hash) VALUES ($1, 't', 'a', 'x', 'ok', $2, $3)`, [seq, prev, hash]);
  await assert.rejects(insert(3, 'c'.repeat(64), 'd'.repeat(64)), /audit_log_pkey/);
  await assert.rejects(insert(4, rows[1]!.hash, 'd'.repeat(64)), /prev_hash/, 'two rows cannot follow the same row');
  await assert.rejects(insert(0, 'c'.repeat(64), 'd'.repeat(64)));
  assert.deepEqual(await stored(), rows, 'nothing changed');
  assert.equal((await log.verify()).ok, true);
});

test('audit log: appends at the same moment are serialised by the lock, with no gap and no fork', async () => {
  const log = await fresh();
  await Promise.all(Array.from({ length: 25 }, (_, i) => log.append(entry({ tool: `tool_${i}` }))));
  const rows = await stored();
  assert.deepEqual(rows.map((r) => r.seq), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.equal(new Set(rows.map((r) => r.prevHash)).size, 25);
  assert.equal((await log.verify()).ok, true);
});

test('tamper evidence: an edited, deleted or reordered row breaks the chain at the right place', async () => {
  let log = await fresh();
  await fill(log, 6);
  assert.equal((await log.verify()).ok, true);

  await withoutTriggers(`UPDATE audit_log SET status = 'denied' WHERE seq = 3`);
  let result = await log.verify();
  assert.deepEqual({ ok: result.ok, brokenAt: result.brokenAt, head: result.head.seq }, { ok: false, brokenAt: 3, head: 2 });
  assert.match(result.problem!, /row 3 was changed after it was written/);

  for (const column of ['agent_id', 'tool', 'at']) {
    log = await fresh();
    await fill(log, 4);
    await withoutTriggers(`UPDATE audit_log SET ${column} = 'x' WHERE seq = 2`);
    assert.equal((await log.verify()).brokenAt, 2, column);
  }

  log = await fresh();
  await fill(log, 6);
  await withoutTriggers('DELETE FROM audit_log WHERE seq = 4');
  result = await log.verify();
  assert.deepEqual({ ok: result.ok, brokenAt: result.brokenAt }, { ok: false, brokenAt: 4 });
  assert.match(result.problem!, /row 4 is missing/);

  // Deleted and renumbered so that no number is missing: the next row no longer follows.
  log = await fresh();
  await fill(log, 6);
  await withoutTriggers('DELETE FROM audit_log WHERE seq = 4');
  await withoutTriggers('UPDATE audit_log SET seq = seq - 1 WHERE seq > 4');
  assert.equal((await log.verify()).brokenAt, 4);

  // Two rows swapped.
  log = await fresh();
  await fill(log, 6);
  await withoutTriggers('UPDATE audit_log SET seq = 100 WHERE seq = 2');
  await withoutTriggers('UPDATE audit_log SET seq = 2 WHERE seq = 3');
  await withoutTriggers('UPDATE audit_log SET seq = 3 WHERE seq = 100');
  result = await log.verify();
  assert.deepEqual({ ok: result.ok, brokenAt: result.brokenAt }, { ok: false, brokenAt: 2 });

  // The first row removed.
  log = await fresh();
  await fill(log, 3);
  await withoutTriggers('DELETE FROM audit_log WHERE seq = 1');
  assert.equal((await log.verify()).brokenAt, 1);
});

test('threat model, stated by test: the chain has no key, so a full rewrite and a cut tail pass verify() alone and are caught only against a recorded head', async () => {
  const log = await fresh();
  await fill(log, 6);
  const anchor = (await log.verify()).head;
  assert.equal(anchor.seq, 6);

  // The log grows: the anchor still matches, because the check is on the row at that number.
  await fill(log, 2);
  let result = await log.verify({ expect: anchor });
  assert.deepEqual({ ok: result.ok, anchor: result.anchor, head: result.head.seq }, { ok: true, anchor: 'matches', head: 8 });
  assert.equal((await log.verify({ expect: { seq: 0, hash: GENESIS_HASH } })).anchor, 'matches');

  // A cut tail: consistent on its own, caught by the anchor.
  await withoutTriggers('DELETE FROM audit_log WHERE seq > 4');
  assert.equal((await log.verify()).ok, true, 'verify() alone cannot see a cut tail');
  result = await log.verify({ expect: anchor });
  assert.deepEqual({ ok: result.ok, anchor: result.anchor }, { ok: false, anchor: 'missing' });
  assert.match(result.problem!, /rows were removed from the end, or this is another log/);

  // A rewrite carried through: row 2 is changed and every later hash recomputed, as anyone who can
  // write to the database can do. Consistent on its own, caught by the anchor.
  await fill(log, 2);
  const rows = await stored();
  let prev = rows[0]!.hash;
  for (const row of rows.slice(1)) {
    const body = { ...row, status: row.seq === 2 ? ('denied' as const) : row.status, prevHash: prev };
    prev = rowHash(body);
    await withoutTriggers('UPDATE audit_log SET status = $1, prev_hash = $2, hash = $3 WHERE seq = $4', [body.status, `${'e'.repeat(60)}${String(row.seq).padStart(4, '0')}`, prev, row.seq]);
  }
  prev = rows[0]!.hash;
  for (const row of rows.slice(1)) {
    await withoutTriggers('UPDATE audit_log SET prev_hash = $1 WHERE seq = $2', [prev, row.seq]);
    prev = (await stored()).find((r) => r.seq === row.seq)!.hash;
  }
  assert.equal((await stored())[1]!.status, 'denied');
  assert.equal((await log.verify()).ok, true, 'verify() alone cannot see a rewrite that was carried through');
  result = await log.verify({ expect: anchor });
  assert.deepEqual({ ok: result.ok, anchor: result.anchor }, { ok: false, anchor: 'mismatch' });
  assert.match(result.problem!, /row 6 is not the row that was recorded/);

  // A broken chain is reported first, whatever the anchor says.
  await withoutTriggers(`UPDATE audit_log SET tool = 'x' WHERE seq = 3`);
  result = await log.verify({ expect: anchor });
  assert.deepEqual({ ok: result.ok, brokenAt: result.brokenAt }, { ok: false, brokenAt: 3 });
});

const lastOutcome = (transcript: readonly TranscriptEntry[]): ToolOutcome => {
  const last = transcript.at(-1);
  assert.ok(last && last.role === 'tool');
  return last.outcome;
};

test('every connector call is audited: one row per attempt through the real dispatcher, with agent id and scope, and nothing of the call in it', async () => {
  const log = await fresh();
  let fetched = 0;
  const skills = [
    defineSkill({ name: 'echo', description: 'Returns the text it is given.' }, { text: z.string() }, ({ text }) => text),
    defineSkill({ name: 'fetch_page', description: 'Reads a page through the connector.', connector: 'linkedin', scope: 'read' }, { text: z.string() }, ({ text }) => (fetched++, `page for ${text}`)),
    defineSkill({ name: 'post_page', description: 'Posts through the connector.', connector: 'linkedin', scope: 'publish' }, { text: z.string() }, ({ text }) => (fetched++, text)),
    defineSkill({ name: 'explode', description: 'Always fails.', connector: 'webhook', scope: 'publish' }, {}, () => {
      throw new Error(`failed while holding ${FAKE}`);
    }),
    defineSkill({ name: 'forbidden', description: 'Not on the allow-list.' }, {}, () => 'ran'),
  ];
  const buddy = parseBuddyManifest('name: tester\nsystem_prompt: test\nskills: [echo, fetch_page, post_page, explode, forbidden]\n');
  const grants = new Set(['linkedin:read', 'webhook:publish']);
  const governance = new PersistentAudit({
    log,
    agentId: AGENT,
    skills,
    policy: allowListPolicy(['echo', 'fetch_page', 'post_page', 'explode']),
    granted: (agent, connector, scope) => agent === AGENT && grants.has(`${connector}:${scope}`),
  });
  const attempts = [
    { tool: 'echo', input: { text: FAKE } }, // allowed, no connector
    { tool: 'fetch_page', input: { text: FAKE } }, // allowed, granted
    { tool: 'post_page', input: { text: FAKE } }, // allowed by policy, no grant
    { tool: 'forbidden', input: {} }, // denied by policy
    { tool: 'fetch_page', input: { text: 1, extra: FAKE } }, // bad input
    { tool: `no_such_tool_${FAKE}`, input: { text: FAKE } }, // unknown tool, named by the model
    { tool: 'explode', input: {} }, // throws
  ];
  const outcomes: ToolOutcome[] = [];
  const turns = attempts.flatMap((a) => [
    () => ({ toolCalls: [a] }),
  ]);
  await runBuddy({
    buddy,
    skills,
    governance,
    prompt: 'go',
    maxTurns: 20,
    driver: scriptedDriver([...turns.map((turn, i) => (t: readonly TranscriptEntry[]) => (i > 0 && outcomes.push(lastOutcome(t)), turn())), (t) => (outcomes.push(lastOutcome(t)), { final: 'done' })]),
  });
  assert.deepEqual(outcomes.map((o) => o.status), ['ok', 'ok', 'denied', 'denied', 'denied', 'denied', 'error']);
  assert.equal(fetched, 1, 'the skill without a grant never ran');

  const rows = await stored();
  assert.deepEqual(
    rows.map((r) => `${r.tool} ${r.connector ?? '-'}:${r.scope ?? '-'} ${r.status}`),
    ['echo -:- ok', 'fetch_page linkedin:read ok', 'post_page linkedin:publish denied', 'forbidden -:- denied', 'fetch_page linkedin:read denied', `${UNKNOWN_TOOL} -:- denied`, 'explode webhook:publish error'],
    'exactly one row per attempt',
  );
  for (const r of rows) assert.equal(r.agentId, AGENT, 'every row has the agent id');
  for (const r of rows.filter((r) => ['fetch_page', 'post_page', 'explode'].includes(r.tool))) assert.ok(r.connector && r.scope, 'every connector row has a connector and a scope');
  const text = JSON.stringify((await db.query('SELECT * FROM audit_log')).rows);
  assert.ok(!text.includes(FAKE), 'no input, result, error text or model-chosen tool name is in a row');
  assert.ok(!/page for|no_such_tool|not on the allow-list|no grant|failed while/.test(text), 'no result text and no denial reason');
  assert.deepEqual(Object.keys((await db.query('SELECT * FROM audit_log LIMIT 1')).rows[0]!).sort(), ['agent_id', 'at', 'connector', 'hash', 'prev_hash', 'scope', 'seq', 'status', 'tool']);
  assert.equal((await log.verify()).ok, true);
});

test('persistent audit: deny by default, an agent id is required, and a result whose row cannot be written is withheld', async () => {
  const log = await fresh();
  const skills = [defineSkill({ name: 'fetch_page', description: 'Reads a page.', connector: 'linkedin', scope: 'read' }, {}, () => `page ${FAKE}`)];
  const buddy = parseBuddyManifest('name: tester\nsystem_prompt: test\nskills: [fetch_page]\n');
  assert.throws(() => new PersistentAudit({ log, agentId: '', skills }), /needs the agent id/);
  assert.throws(() => new PersistentAudit({ log, agentId: undefined as unknown as string, skills }), /needs the agent id/);

  const once = async (governance: PersistentAudit) => {
    let outcome: ToolOutcome | undefined;
    await runBuddy({ buddy, skills, governance, prompt: 'go', driver: scriptedDriver([{ toolCalls: [{ tool: 'fetch_page', input: {} }] }, (t) => ((outcome = lastOutcome(t)), { final: 'done' })]) });
    return outcome!;
  };
  const policy = allowListPolicy(['fetch_page']);
  // No policy, no grant function, a grant function that answers something other than true: all denied, all recorded.
  assert.equal((await once(new PersistentAudit({ log, agentId: AGENT, skills, granted: () => true }))).status, 'denied');
  assert.equal((await once(new PersistentAudit({ log, agentId: AGENT, skills, policy }))).status, 'denied');
  assert.equal((await once(new PersistentAudit({ log, agentId: AGENT, skills, policy, granted: () => 'yes' as unknown as boolean }))).status, 'denied');
  assert.equal((await once(new PersistentAudit({ log, agentId: AGENT, skills, policy, granted: () => true }))).status, 'ok');
  assert.deepEqual((await stored()).map((r) => r.status), ['denied', 'denied', 'denied', 'ok']);

  class Down extends AuditLog {
    override append(): Promise<AuditRow> {
      return Promise.reject(new Error('the audit log is unavailable'));
    }
  }
  const withheld = await once(new PersistentAudit({ log: new Down(db), agentId: AGENT, skills, policy, granted: () => true }));
  assert.equal(withheld.status, 'error');
  assert.ok(!JSON.stringify(withheld).includes(FAKE), 'the result of an unrecorded call does not reach the model');
  assert.equal((await stored()).length, 4);
});

test('skill manifest: a connector comes with a scope', () => {
  assert.deepEqual(parseSkillManifest('name: fetch_page\ndescription: Reads a page.\nconnector: linkedin\nscope: read\n'), { name: 'fetch_page', description: 'Reads a page.', connector: 'linkedin', scope: 'read' });
  assert.throws(() => parseSkillManifest('name: fetch_page\ndescription: Reads a page.\nconnector: linkedin\n'), /a connector and a scope, or neither/);
  assert.throws(() => parseSkillManifest('name: fetch_page\ndescription: Reads a page.\nscope: read\n'), /a connector and a scope, or neither/);
  assert.throws(() => parseSkillManifest('name: fetch_page\ndescription: Reads a page.\nconnector: Linked In\nscope: read\n'), /lowercase/);
});
