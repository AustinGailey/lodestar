import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BusConflict, transact, type BusView, type Identity } from './bus.ts';
import { MalformedRecord, missingString, parseJson, readOne, readRecords, type Skipped } from './malformed.ts';

export const ROLES = ['buddy', 'builder', 'reviewer', 'human'] as const;
export type Role = (typeof ROLES)[number];

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/;

export interface AgentRecord {
  id: string;
  role: Role;
  startedAt: string;
  lastSeenAt: string;
  /**
   * Bus commit the agent last read its inbox at. Messages added to the bus after it are
   * unread, regardless of their (sender-clock) timestamps.
   */
  readCursor: string | null;
  note?: string;
}

export interface Agent {
  id: string;
  role: Role;
}

const localFile = (repo: string) => join(repo, '.lodestar', 'agent.json');

export function identityOf(agent: Agent): Identity {
  return { name: `lodestar:${agent.id}`, email: `${agent.id}@agents.lodestar.invalid` };
}

/** Who am I? LODESTAR_AGENT/LODESTAR_ROLE win over the local (gitignored) file. */
export function currentAgent(repo: string): Agent | null {
  const envId = process.env.LODESTAR_AGENT;
  if (envId) {
    const role = (process.env.LODESTAR_ROLE ?? 'builder') as Role;
    if (!ID_PATTERN.test(envId)) throw new Error(`invalid LODESTAR_AGENT "${envId}"`);
    if (!ROLES.includes(role)) throw new Error(`LODESTAR_ROLE must be one of: ${ROLES.join(', ')}`);
    return { id: envId, role };
  }
  const file = localFile(repo);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as Agent;
}

export function requireAgent(repo: string): Agent {
  const agent = currentAgent(repo);
  if (!agent) throw new Error('No agent identity. Run `lodestar hello --role <role>` first.');
  return agent;
}

export function agentPath(id: string) {
  return `agents/${id}.json`;
}

/** What `hello` wrote, and the path of an unreadable presence record of its own that it replaced. */
export type HelloRecord = AgentRecord & { replaced?: string };

/** Register (or re-register) this session on the bus and remember the identity locally. */
export function hello(repo: string, role: Role, id?: string, note?: string): HelloRecord {
  if (!ROLES.includes(role)) throw new Error(`role must be one of: ${ROLES.join(', ')}`);
  const existing = currentAgent(repo);
  const agentId = id ?? (existing?.role === role ? existing.id : `${role}-${randomBytes(2).toString('hex')}`);
  if (!ID_PATTERN.test(agentId)) throw new Error(`invalid agent id "${agentId}"`);
  const agent: Agent = { id: agentId, role };
  mkdirSync(join(repo, '.lodestar'), { recursive: true });
  writeFileSync(localFile(repo), JSON.stringify(agent, null, 2) + '\n');

  return register(repo, agent, note);
}

/**
 * Write this session's presence record. Its own record that cannot be read is replaced with a
 * fresh one (started now, nothing read yet), and the result names it. Only its own: `hello` can
 * already write any id with any role (decision 0002), so this adds no power.
 */
function register(repo: string, agent: Agent, note?: string): HelloRecord {
  const { id: agentId, role } = agent;
  const now = new Date().toISOString();
  let record!: AgentRecord;
  let replaced: string | undefined;
  transact(repo, `hello: ${agentId} (${role})`, identityOf(agent), (view) => {
    replaced = undefined;
    let prev: AgentRecord | null;
    try {
      prev = readAgent(view, agentId);
    } catch (e) {
      if (!(e instanceof MalformedRecord)) throw e;
      prev = null;
      replaced = e.path;
    }
    record = {
      id: agentId,
      role,
      startedAt: prev?.startedAt ?? now,
      lastSeenAt: now,
      readCursor: prev?.readCursor ?? null,
      ...(note ? { note } : {}),
    };
    return [{ path: agentPath(agentId), content: JSON.stringify(record, null, 2) + '\n' }];
  });
  return replaced ? { ...record, replaced } : record;
}

/**
 * Make sure this session is on the bus, for commands that must work from a cold start
 * (`lodestar quick`). No identity yet: register as a builder, like `hello --role builder`. An
 * identity the bus has not seen (LODESTAR_AGENT, or a copied agent.json): add its record, leaving
 * the local file alone. Already registered: nothing is written.
 */
export function ensureRegistered(repo: string, view: BusView | null): { agent: Agent; registered: boolean } {
  const existing = currentAgent(repo);
  if (!existing) {
    const record = hello(repo, 'builder');
    return { agent: { id: record.id, role: record.role }, registered: true };
  }
  // A malformed record of its own refuses, naming the file: `hello` rewrites it.
  if (view && readAgent(view, existing.id)) return { agent: existing, registered: false };
  register(repo, existing);
  return { agent: existing, registered: true };
}

/** What is wrong with a presence record's shape, or null. The one check for presence records. */
export const agentProblem = (a: AgentRecord): string | null =>
  missingString(a, ['id', 'startedAt', 'lastSeenAt']) ?? (ROLES.includes(a.role) ? null : '"role" is not a known role');

/** Every readable presence record; a malformed file is skipped and reported (src/bus/malformed.ts). */
export function listAgents(view: BusView, skipped?: Skipped[]): AgentRecord[] {
  return readRecords<AgentRecord>(view, view.list('agents'), parseJson, agentProblem, skipped);
}

/**
 * The presence record of `id`, read by path: null when there is none. One that does not parse or
 * has the wrong shape throws `MalformedRecord`, naming the file and the repair.
 */
export function readAgent(view: BusView, id: string): AgentRecord | null {
  return readOne<AgentRecord>(view, agentPath(id), parseJson, agentProblem);
}

/**
 * A role question nobody can answer: the presence record(s) of `ids` cannot say which role they
 * hold (decision 0048). It is a `BusConflict`, so a command refuses with it and a transaction writes
 * nothing. Code that catches errors around a role check rethrows it, never treats it as "no".
 */
export class RoleUnknown extends BusConflict {
  constructor(
    readonly paths: string[],
    readonly ids: string[],
  ) {
    super(
      `cannot tell who is a human or a reviewer: unreadable presence record(s) on the bus: ${paths.join(', ')}. ` +
        'Nothing that depends on a role or on the automation level is answered until a human repairs or removes them (`lodestar validate --bus` lists every malformed record).',
    );
    this.name = 'RoleUnknown';
  }
}

/** The id a presence record's file name gives: `agents/<id>.json`, nothing nested; else null. */
const fileId = (path: string): string | null => /^agents\/([^/]+)\.json$/.exec(path)?.[1] ?? null;

/**
 * What the presence records say about roles. `agents`: the id and role of every record that shows
 * both. `unknown`: ids whose role nobody can tell, each with the files that make it so. Only a
 * record that parses into an object with a string `id`, under a file name of the form
 * `agents/<name>.json`, and whose role alone cannot be read, makes ids unknown: its `id` and the
 * `<name>` of its file (one id when they agree, both when they differ). Anything else that cannot
 * be read (it does not parse, is not an object, has no string `id`, sits in a sub-folder) could be
 * about any id, so this throws `RoleUnknown` as before: decision 0048 keeps the full refusal there.
 */
function readRoles(view: BusView | null): { agents: Agent[]; unknown: Map<string, string[]> } {
  const skipped: Skipped[] = [];
  const agents: Agent[] = view ? listAgents(view, skipped).map(({ id, role }) => ({ id, role })) : [];
  const unknown = new Map<string, string[]>();
  const anyId: string[] = [];
  for (const { path, value } of skipped) {
    const record = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Partial<Agent>) : null;
    const { id, role } = record ?? {};
    if (typeof id === 'string' && ROLES.includes(role as Role)) {
      agents.push({ id, role: role as Role });
      continue;
    }
    const named = fileId(path);
    if (!record || typeof id !== 'string' || named === null) {
      anyId.push(path);
      continue;
    }
    for (const who of new Set([id, named])) unknown.set(who, [...(unknown.get(who) ?? []), path]);
  }
  if (anyId.length) throw new RoleUnknown(anyId, []);
  return { agents, unknown };
}

/**
 * Who holds which role: id and role of every presence record. Every check that asks "is this a
 * human?" or "is this a reviewer?" reads the same records, so a skipped presence record must never
 * change the answer. A skipped record that still shows a string `id` and a known `role` keeps them;
 * one that does not could be a human whose settings would stop counting or a reviewer whose "no"
 * on a plan would vanish. This whole list refuses on any such record, naming the file
 * (`RoleUnknown`). `humansOf` and `reviewersOf` refuse only a question about an id such a record
 * may be about (decision 0048).
 */
export function rolesOf(view: BusView | null): Agent[] {
  const { agents, unknown } = readRoles(view);
  if (unknown.size) throw new RoleUnknown([...new Set([...unknown.values()].flat())].sort(), [...unknown.keys()].sort());
  return agents;
}

/**
 * The ids that hold a role, read as a `Set`. While no presence record is unreadable it is a plain
 * set. While some are (`unknown`), it answers `has(id)` exactly for every id no such record may be
 * about, and throws `RoleUnknown` naming the file for an id one may be about. Every way of reading
 * the whole set (iterating, spreading, `size`, `forEach`, `keys`/`values`/`entries`, `Array.from`,
 * `new Set(x)`, the set operations, `JSON.stringify`) throws while any id is unknown: a member
 * might be missing, or one present might not belong. So an answer about known ids is the answer a
 * repaired bus gives whatever role the damaged record held, and anything else refuses.
 */
export class RoleSet extends Set<string> {
  #unknown = new Map<string, string[]>();

  static of(members: Iterable<string>, unknown: Map<string, string[]>): RoleSet {
    const out = new RoleSet(members);
    out.#unknown = new Map([...unknown].map(([id, paths]) => [id, [...paths]]));
    return out;
  }

  /**
   * The ids whose role cannot be read, with their files. Empty when every presence record is
   * readable. A fresh copy on every read (each file list copied and frozen): changing what it
   * returns never changes what this set refuses.
   */
  get unknown(): ReadonlyMap<string, readonly string[]> {
    return new Map([...this.#unknown].map(([id, paths]) => [id, Object.freeze([...paths])]));
  }

  #whole(): void {
    if (this.#unknown.size) throw new RoleUnknown([...new Set([...this.#unknown.values()].flat())].sort(), [...this.#unknown.keys()].sort());
  }

  override has(id: string): boolean {
    const paths = this.#unknown.get(id);
    if (paths) throw new RoleUnknown(paths, [id]);
    return super.has(id);
  }
  override get size(): number {
    this.#whole();
    return super.size;
  }
  override forEach(fn: (value: string, key: string, set: Set<string>) => void, thisArg?: unknown): void {
    this.#whole();
    super.forEach(fn, thisArg);
  }
  override keys(): SetIterator<string> {
    this.#whole();
    return super.keys();
  }
  override values(): SetIterator<string> {
    this.#whole();
    return super.values();
  }
  override entries(): SetIterator<[string, string]> {
    this.#whole();
    return super.entries();
  }
  override [Symbol.iterator](): SetIterator<string> {
    this.#whole();
    return super[Symbol.iterator]();
  }
  /** A Set stringifies to `{}` without being iterated: never let that pass for "no one". */
  toJSON(): string[] {
    this.#whole();
    return [...super.values()];
  }
}

// The set operations (Node 22+) read the receiver's members directly, not through the methods
// above: each refuses while any id is unknown. `this.size` is the check (it throws then).
for (const op of ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom'] as const) {
  const original = (Set.prototype as unknown as Record<string, unknown>)[op];
  if (typeof original !== 'function') continue;
  Object.defineProperty(RoleSet.prototype, op, {
    configurable: true,
    writable: true,
    value: function (this: RoleSet, ...args: unknown[]) {
      void this.size;
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    },
  });
}

/**
 * Who counts as a human: every identity registered on the bus with the human role, and no one
 * else. The bare id "human" gets no pass of its own (decision 0061): it is a message address
 * (`--to human` reaches every human), not an identity, so it counts only once something registers
 * under it as a human. The automation level, the spend cap, the heading, plan approvals, orders,
 * PI and sprint decisions and the publish and legal checks all read this set. An id whose presence
 * record has an unreadable role is unknown (`RoleSet`); while `agents/human.json` is one, so is
 * the id "human".
 */
export function humansOf(view: BusView | null): RoleSet {
  const { agents, unknown } = readRoles(view);
  return RoleSet.of(
    agents.filter((a) => a.role === 'human').map((a) => a.id),
    unknown,
  );
}

/**
 * Refuse unless `agent` declares the human role and is registered as a human on `view`. Every
 * human-only write calls this inside its transaction, so a declared role alone (an unregistered
 * id, or the bare id "human") never writes a record that the readers would then ignore.
 */
export function requireHuman(view: BusView, agent: Agent, what: string): void {
  if (agent.role !== 'human') throw new BusConflict(`only a human can ${what}`);
  if (!humansOf(view).has(agent.id)) {
    throw new BusConflict(
      `only a human can ${what}: ${agent.id} declares the human role but is not registered as a human on the bus. The human registers with \`lodestar hello --role human --id ${agent.id}\`.`,
    );
  }
}

/** Who counts as a reviewer (their newest decision settles a plan where the plan check is auto). */
export function reviewersOf(view: BusView | null): RoleSet {
  const { agents, unknown } = readRoles(view);
  return RoleSet.of(
    agents.filter((a) => a.role === 'reviewer').map((a) => a.id),
    unknown,
  );
}
