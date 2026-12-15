import { randomBytes } from 'node:crypto';
import YAML from 'yaml';
import { transact, type BusView } from './bus.ts';
import { git } from '../git.ts';
import { agentPath, identityOf, readAgent, type Agent, type AgentRecord } from './agents.ts';
import { listClaims } from './claims.ts';
import { isStr, MalformedRecord, missingString, readRecords, type Skipped } from './malformed.ts';

/** Commits are immutable, so this is a pure function and safe inside a change function. */
function isAncestor(repo: string, a: string, b: string): boolean {
  try {
    git(repo, ['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch {
    return false;
  }
}

export const KINDS = ['question', 'answer', 'handoff', 'blocker', 'decision-request', 'decision', 'fyi', 'review', 'order'] as const;
export type Kind = (typeof KINDS)[number];

export interface Message {
  id: string;
  from: string;
  /** Agent ids, roles ("builder"), opportunity ids ("OPP-0007"), or "all". */
  to: string[];
  kind: Kind;
  opp?: string;
  replyTo?: string;
  at: string;
  body: string;
}

function serialize(m: Message): string {
  const { id: _id, body, ...front } = m;
  return `---\n${YAML.stringify(front)}---\n\n${body.trim()}\n`;
}

export function parseMessage(path: string, text: string): Message {
  const match = /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`malformed message ${path}`);
  const front = YAML.parse(match[1]!) as Omit<Message, 'id' | 'body'>;
  const id = path.replace(/^messages\//, '').replace(/\.md$/, '');
  return { ...front, id, body: match[2]!.trim() };
}

/** Every readable message, oldest first; a malformed file is skipped and reported (src/bus/malformed.ts). */
export function listMessages(view: BusView, skipped?: Skipped[]): Message[] {
  return readRecords(
    view,
    view.list('messages'),
    parseMessage,
    (m) => missingString(m, ['from', 'kind', 'at']) ?? (Array.isArray(m.to) && m.to.every(isStr) ? null : '"to" is not a list of names'),
    skipped,
  ).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

/** A new message as a bus change, for callers that write it inside their own transaction. */
export function newMessage(
  from: string,
  msg: { to: string[]; kind: Kind; body: string; opp?: string; replyTo?: string },
  at = new Date().toISOString(),
): { message: Message; path: string; content: string } {
  const message: Message = {
    id: `${at.replace(/[-:.]/g, '')}-${from}-${randomBytes(2).toString('hex')}`,
    from,
    to: msg.to,
    kind: msg.kind,
    ...(msg.opp ? { opp: msg.opp } : {}),
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
    at,
    body: msg.body,
  };
  return { message, path: `messages/${message.id}.md`, content: serialize(message) };
}

export function post(
  repo: string,
  agent: Agent,
  msg: { to: string[]; kind: Kind; body: string; opp?: string; replyTo?: string },
): Message {
  if (!KINDS.includes(msg.kind)) throw new Error(`kind must be one of: ${KINDS.join(', ')}`);
  if (msg.to.length === 0) throw new Error('message needs at least one recipient');
  const at = new Date().toISOString();
  // Filenames sort chronologically and are unique, so concurrent posts never collide.
  const stamp = at.replace(/[-:.]/g, ''); // e.g. 20260930T141503123Z
  const message: Message = {
    id: `${stamp}-${agent.id}-${randomBytes(2).toString('hex')}`,
    from: agent.id,
    to: msg.to,
    kind: msg.kind,
    ...(msg.opp ? { opp: msg.opp } : {}),
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
    at,
    body: msg.body,
  };
  transact(repo, `post: ${message.kind} from ${agent.id} to ${msg.to.join(',')}`, identityOf(agent), () => [
    { path: `messages/${message.id}.md`, content: serialize(message) },
  ]);
  return message;
}

/**
 * Messages addressed to this agent: by id, by role, to "all", or about an opportunity it holds.
 * Its own presence record holds the read cursor; when that record is malformed there is no cursor,
 * so every addressed message counts as unread and `warn` hears which file to repair (read-only).
 */
export function inbox(view: BusView, agent: Agent, { unreadOnly = true, warn }: { unreadOnly?: boolean; warn?: (line: string) => void } = {}): Message[] {
  let record: AgentRecord | null = null;
  try {
    record = readAgent(view, agent.id);
  } catch (e) {
    if (!(e instanceof MalformedRecord)) throw e;
    warn?.(`your presence record ${e.path} is unreadable (${e.why}), so every message addressed to you shows as unread; \`lodestar hello\` rewrites it`);
  }
  const held = new Set(listClaims(view).filter((c) => c.agent === agent.id).map((c) => c.opp));
  const addressed = new Set([agent.id, agent.role, 'all']);
  const fresh = unreadOnly && record?.readCursor ? view.addedSince(record.readCursor, 'messages') : null;
  return listMessages(view).filter(
    (m) =>
      m.from !== agent.id &&
      (m.to.some((t) => addressed.has(t) || held.has(t)) || (m.opp !== undefined && held.has(m.opp))) &&
      (!fresh || fresh.has(`messages/${m.id}.md`)),
  );
}

/** Mark everything visible at bus commit `readAt` (the view you displayed) as read. */
export function markRead(repo: string, agent: Agent, readAt: string): void {
  transact(repo, `read: ${agent.id}`, identityOf(agent), (view) => {
    // A malformed record of its own refuses, naming the file: rewriting it would lose what it holds.
    const record = readAgent(view, agent.id);
    if (!record || record.readCursor === readAt) return [];
    // Never move the cursor backwards (e.g. two inbox sessions for the same agent).
    if (record.readCursor && isAncestor(repo, readAt, record.readCursor)) return [];
    const next = { ...record, readCursor: readAt, lastSeenAt: new Date().toISOString() };
    return [{ path: agentPath(agent.id), content: JSON.stringify(next, null, 2) + '\n' }];
  });
}

export function thread(view: BusView, opp: string): Message[] {
  return listMessages(view).filter((m) => m.opp === opp || m.to.includes(opp));
}
