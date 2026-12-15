import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { transact, type BusView, type Identity } from './bus.ts';
import { missingString, parseJson, readRecords, type Skipped } from './malformed.ts';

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

/** Register (or re-register) this session on the bus and remember the identity locally. */
export function hello(repo: string, role: Role, id?: string, note?: string): AgentRecord {
  if (!ROLES.includes(role)) throw new Error(`role must be one of: ${ROLES.join(', ')}`);
  const existing = currentAgent(repo);
  const agentId = id ?? (existing?.role === role ? existing.id : `${role}-${randomBytes(2).toString('hex')}`);
  if (!ID_PATTERN.test(agentId)) throw new Error(`invalid agent id "${agentId}"`);
  const agent: Agent = { id: agentId, role };
  mkdirSync(join(repo, '.lodestar'), { recursive: true });
  writeFileSync(localFile(repo), JSON.stringify(agent, null, 2) + '\n');

  return register(repo, agent, note);
}

function register(repo: string, agent: Agent, note?: string): AgentRecord {
  const { id: agentId, role } = agent;
  const now = new Date().toISOString();
  let record!: AgentRecord;
  transact(repo, `hello: ${agentId} (${role})`, identityOf(agent), (view) => {
    const prev = view.readJson<AgentRecord>(agentPath(agentId));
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
  return record;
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
  if (view?.readJson<AgentRecord>(agentPath(existing.id))) return { agent: existing, registered: false };
  register(repo, existing);
  return { agent: existing, registered: true };
}

/** Every readable presence record; a malformed file is skipped and reported (src/bus/malformed.ts). */
export function listAgents(view: BusView, skipped?: Skipped[]): AgentRecord[] {
  return readRecords<AgentRecord>(
    view,
    view.list('agents'),
    parseJson,
    (a) => missingString(a, ['id', 'startedAt', 'lastSeenAt']) ?? (ROLES.includes(a.role) ? null : '"role" is not a known role'),
    skipped,
  );
}
