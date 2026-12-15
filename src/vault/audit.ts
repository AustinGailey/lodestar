/**
 * The persistent audit log (docs/vault.md, decision 0020): one row per attempt, in the database,
 * insert only, each row hashed together with the one before it.
 *
 * What a row holds: a sequence number, the time, the agent id, the connector and scope when the
 * call uses one, the tool name and how it ended (`ok`, `denied`, `error`). Never the input, the
 * result, an error text, a denial reason, a URL or a secret.
 *
 * What the chain is worth, plainly. It is SHA-256 with no key. `verify()` on its own catches a row
 * that was changed, removed or moved without the rest being recomputed. Someone who can write to
 * the database can change a row and recompute every later hash, cut rows off the end, or replace
 * the whole log, and `verify()` on its own will pass. Those are caught only by comparing with a
 * head (`seq:hash`) that was recorded somewhere the database's writers cannot reach:
 * `verify({ expect })`.
 */
import { createHash } from 'node:crypto';
import type { Db } from '../db/engine.ts';
import { deny, type Decision, type Governance, type ToolCall, type ToolOutcome } from '../runtime/governance.ts';
import type { Skill } from '../runtime/skills.ts';

export const GENESIS_HASH = '0'.repeat(64);
export const AUDIT_STATUSES = ['ok', 'denied', 'error'] as const;
export type AuditStatus = (typeof AUDIT_STATUSES)[number];
/** Recorded in place of a tool name the Buddy's skills do not include: the name is the model's own text. */
export const UNKNOWN_TOOL = '(unknown tool)';

const NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const HASH = /^[0-9a-f]{64}$/;

export interface AuditEntry {
  /** Who acted. Required: a row without one is refused. */
  agentId: string;
  /** Both or neither. A connector call has both. */
  connector?: string;
  scope?: string;
  /** A skill name, or one of the vault's own actions (`vault.read`, `vault.put`, ...). */
  tool: string;
  status: AuditStatus;
}

export interface AuditRow {
  seq: number;
  at: string;
  agentId: string;
  connector: string | null;
  scope: string | null;
  tool: string;
  status: AuditStatus;
  prevHash: string;
  hash: string;
}

/** A point in the log: `seq:hash`. An empty log's head is `0:` and 64 zeros. */
export interface AuditHead {
  seq: number;
  hash: string;
}

export const formatHead = (h: AuditHead) => `${h.seq}:${h.hash}`;

export function parseHead(text: string): AuditHead {
  const m = /^(\d{1,15}):([0-9a-f]{64})$/.exec(text.trim());
  if (!m) throw new Error('an anchor looks like SEQ:HASH, as `lodestar audit verify` prints it (a number, a colon, 64 hex characters)');
  return { seq: Number(m[1]), hash: m[2]! };
}

/** The hash of a row: SHA-256 over a JSON array of fixed order that holds every field, `seq` and `prev_hash` included. */
export function rowHash(row: Omit<AuditRow, 'hash'>): string {
  const canonical = JSON.stringify(['lodestar-audit', 1, row.seq, row.at, row.agentId, row.connector, row.scope, row.tool, row.status, row.prevHash]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface VerifyResult {
  ok: boolean;
  rows: number;
  /** The last row that verified (the whole log's head when `ok`). */
  head: AuditHead;
  /** The first sequence number at which the log is not consistent. */
  brokenAt?: number;
  problem?: string;
  /** Set when an anchor was given: whether the log still contains that exact row. */
  anchor?: 'matches' | 'mismatch' | 'missing';
}

interface Stored {
  seq: string;
  at: string;
  agent_id: string;
  connector: string | null;
  scope: string | null;
  tool: string;
  status: AuditStatus;
  prev_hash: string;
  hash: string;
}

const SELECT = 'SELECT seq::text AS seq, at, agent_id, connector, scope, tool, status, prev_hash, hash FROM audit_log';
const toRow = (r: Stored): AuditRow => ({ seq: Number(r.seq), at: r.at, agentId: r.agent_id, connector: r.connector, scope: r.scope, tool: r.tool, status: r.status, prevHash: r.prev_hash, hash: r.hash });

function checked(entry: AuditEntry): AuditEntry {
  if (typeof entry.agentId !== 'string' || !entry.agentId || entry.agentId.length > 100) throw new Error('an audit row needs an agent id (100 characters at most)');
  if (typeof entry.tool !== 'string' || !entry.tool || entry.tool.length > 100) throw new Error('an audit row needs a tool name (100 characters at most)');
  if (!AUDIT_STATUSES.includes(entry.status)) throw new Error('an audit row ends in ok, denied or error');
  const { connector, scope } = entry;
  if ((connector === undefined) !== (scope === undefined)) throw new Error('an audit row has a connector and a scope, or neither');
  if (connector !== undefined && (!NAME.test(connector) || !NAME.test(scope!))) throw new Error('the connector and scope of an audit row must be lowercase names');
  return entry;
}

export class AuditLog {
  readonly #db: Db;
  readonly #now: () => Date;

  constructor(db: Db, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#now = now;
  }

  /**
   * Appends inside a transaction the caller already holds, so a change and its row commit together.
   * The table lock is what serialises writers: a transaction alone lets two of them read the same
   * head. The lock is held until that transaction ends.
   */
  async appendIn(tx: Db, entry: AuditEntry): Promise<AuditRow> {
    const e = checked(entry);
    await tx.exec('LOCK TABLE audit_log IN EXCLUSIVE MODE');
    // Ordered by the column, not by the `seq` text of the select list: as text, 9 sorts after 10.
    const last = (await tx.query<{ seq: string; hash: string }>('SELECT seq::text AS seq, hash FROM audit_log ORDER BY audit_log.seq DESC LIMIT 1')).rows[0];
    const body = {
      seq: last ? Number(last.seq) + 1 : 1,
      at: this.#now().toISOString(),
      agentId: e.agentId,
      connector: e.connector ?? null,
      scope: e.scope ?? null,
      tool: e.tool,
      status: e.status,
      prevHash: last ? last.hash : GENESIS_HASH,
    };
    const row: AuditRow = { ...body, hash: rowHash(body) };
    await tx.query('INSERT INTO audit_log (seq, at, agent_id, connector, scope, tool, status, prev_hash, hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
      row.seq,
      row.at,
      row.agentId,
      row.connector,
      row.scope,
      row.tool,
      row.status,
      row.prevHash,
      row.hash,
    ]);
    return row;
  }

  /** Appends one row in its own transaction. Throws when the row could not be written. */
  async append(entry: AuditEntry): Promise<AuditRow> {
    checked(entry);
    return this.#db.transaction((tx) => this.appendIn(tx, entry));
  }

  async rows(): Promise<AuditRow[]> {
    return (await this.#db.query<Stored>(`${SELECT} ORDER BY audit_log.seq`)).rows.map(toRow);
  }

  /**
   * Walks the chain from the first row. Not ok when a sequence number is missing or out of place,
   * a row does not point at the hash of the one before it, or a row's hash is not the hash of its
   * fields. With `expect`, also not ok unless the row at that sequence number still has that hash.
   * Read the module comment for what a pass without `expect` does and does not show.
   */
  async verify(opts: { expect?: AuditHead } = {}): Promise<VerifyResult> {
    const rows = await this.rows();
    let head: AuditHead = { seq: 0, hash: GENESIS_HASH };
    let broken: { at: number; problem: string } | undefined;
    for (const row of rows) {
      const want = head.seq + 1;
      if (row.seq !== want) broken = { at: want, problem: `row ${want} is missing (the next row is ${row.seq})` };
      else if (row.prevHash !== head.hash) broken = { at: row.seq, problem: `row ${row.seq} does not follow row ${head.seq}: the row before it was changed, removed or replaced` };
      else if (!HASH.test(row.hash) || rowHash(row) !== row.hash) broken = { at: row.seq, problem: `row ${row.seq} was changed after it was written` };
      if (broken) break;
      head = { seq: row.seq, hash: row.hash };
    }
    const result: VerifyResult = { ok: !broken, rows: rows.length, head };
    if (broken) Object.assign(result, { brokenAt: broken.at, problem: broken.problem });
    const { expect } = opts;
    if (expect) {
      const at = expect.seq === 0 ? GENESIS_HASH : rows.find((r) => r.seq === expect.seq)?.hash;
      result.anchor = at === undefined ? 'missing' : at === expect.hash ? 'matches' : 'mismatch';
      // An anchor past the verified part of the chain proves nothing, so a broken chain stays the first problem.
      if (result.anchor !== 'matches' && result.ok) {
        result.ok = false;
        result.problem =
          result.anchor === 'missing'
            ? `the log ends at row ${head.seq}, before the recorded row ${expect.seq}: rows were removed from the end, or this is another log`
            : `row ${expect.seq} is not the row that was recorded: the log was rewritten at or before it`;
      }
    }
    return result;
  }
}

/** A skill that reaches outside names the connector and scope it uses, in its manifest. */
const useOf = (skill: Skill | undefined) => (skill?.manifest.connector && skill.manifest.scope ? { connector: skill.manifest.connector, scope: skill.manifest.scope } : undefined);

export interface PersistentAuditOptions {
  log: AuditLog;
  /**
   * Who the Buddy is, for every row of this run. Required. It comes from whoever starts the run
   * (the bus agent id of the session, or `buddy:<name>`), never from the model or a tool call.
   */
  agentId: string;
  /** The Buddy's skills. A connector skill's manifest names its `connector` and `scope`. */
  skills: readonly Skill[];
  /** Asked after the grant check. Leave it out and every call is denied, and still recorded. */
  policy?: Governance;
  /** Whether the agent holds `connector:scope` (`CredentialVault.granted`). Leave it out and every connector skill is denied. */
  granted?: (agentId: string, connector: string, scope: string) => boolean | Promise<boolean>;
}

/**
 * The governance policy that writes the persistent log: the durable replacement for the in-memory
 * `AuditRecorder`. The dispatcher calls `after` once per attempt, so there is one row per attempt:
 * allowed, denied, bad input, unknown tool or failed.
 *
 * `after` throws when the row cannot be written, and the dispatcher then withholds the result from
 * the model. Deny is the default twice over: a connector skill needs the agent's grant for its
 * `connector:scope`, and then the policy must allow the call.
 */
export class PersistentAudit implements Governance {
  readonly #opts: PersistentAuditOptions;
  readonly #skills: Map<string, Skill>;

  constructor(opts: PersistentAuditOptions) {
    if (typeof opts.agentId !== 'string' || !opts.agentId) throw new Error('a persistent audit needs the agent id of the run');
    this.#opts = opts;
    this.#skills = new Map(opts.skills.map((s) => [s.manifest.name, s]));
  }

  async before(call: ToolCall): Promise<Decision> {
    const { policy, granted, agentId } = this.#opts;
    const use = useOf(this.#skills.get(call.tool));
    if (use && !(granted && (await granted(agentId, use.connector, use.scope)) === true)) return deny(`this Buddy has no grant for ${use.connector}:${use.scope}`);
    if (!policy) return deny('no policy is configured');
    return policy.before(call);
  }

  async after(call: ToolCall, outcome: ToolOutcome): Promise<void> {
    const skill = this.#skills.get(call.tool);
    // Only the fact of the outcome is kept. The call's input and the outcome's text never reach the row.
    await this.#opts.log.append({ agentId: this.#opts.agentId, ...useOf(skill), tool: skill ? skill.manifest.name : UNKNOWN_TOOL, status: outcome.status });
    await this.#opts.policy?.after(call, outcome);
  }
}
