/**
 * Ops events: what agents working the business, community and social theaters report doing,
 * so the Observatory can show work that isn't a matrix item or a message. One immutable file per
 * event, like messages, so concurrent reports never conflict.
 */
import { randomBytes } from 'node:crypto';
import { transact, type BusView } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';
import { THEATERS, type Theater } from '../matrix/schema.ts';

export const SEVERITIES = ['info', 'win', 'warning', 'incident'] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface OpsEvent {
  id: string;
  from: string;
  theater: Theater;
  severity: Severity;
  title: string;
  detail?: string;
  opp?: string;
  link?: string;
  /** Set by a part of Lodestar that counts its own events, e.g. `dispatch-launch` (src/dispatch). */
  kind?: string;
  at: string;
}

export const stampOf = (at: string) => at.replace(/[-:.]/g, '');

/** An event as a bus change, for callers that write it inside their own transaction. */
export function newEvent(
  from: string,
  e: { theater: Theater; title: string; severity: Severity; detail?: string; opp?: string; kind?: string; link?: string },
  at = new Date().toISOString(),
): { event: OpsEvent; path: string; content: string } {
  const event: OpsEvent = {
    id: `${stampOf(at)}-${from}-${randomBytes(2).toString('hex')}`,
    from,
    theater: e.theater,
    severity: e.severity,
    title: e.title,
    ...(e.detail ? { detail: e.detail } : {}),
    ...(e.opp ? { opp: e.opp } : {}),
    ...(e.kind ? { kind: e.kind } : {}),
    ...(e.link ? { link: e.link } : {}),
    at,
  };
  return { event, path: `events/${event.id}.json`, content: JSON.stringify(event, null, 2) + '\n' };
}

export function logEvent(
  repo: string,
  agent: Agent,
  e: { theater: Theater; title: string; severity?: Severity; detail?: string; opp?: string; link?: string },
): OpsEvent {
  if (!THEATERS.includes(e.theater)) throw new Error(`theater must be one of: ${THEATERS.join(', ')}`);
  const severity = e.severity ?? 'info';
  if (!SEVERITIES.includes(severity)) throw new Error(`severity must be one of: ${SEVERITIES.join(', ')}`);
  if (!e.title.trim()) throw new Error('event needs a title');
  if (e.link !== undefined && !/^https?:\/\/[^\s"'<>]+$/i.test(e.link)) throw new Error('event link must be an http(s) URL');
  const at = new Date().toISOString();
  const event: OpsEvent = {
    id: `${stampOf(at)}-${agent.id}-${randomBytes(2).toString('hex')}`,
    from: agent.id,
    theater: e.theater,
    severity,
    title: e.title.trim(),
    ...(e.detail ? { detail: e.detail } : {}),
    ...(e.opp ? { opp: e.opp } : {}),
    ...(e.link ? { link: e.link } : {}),
    at,
  };
  transact(repo, `event: ${e.theater} ${severity} from ${agent.id}`, identityOf(agent), () => [
    { path: `events/${event.id}.json`, content: JSON.stringify(event, null, 2) + '\n' },
  ]);
  return event;
}

export function listEvents(view: BusView): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const p of view.list('events')) {
    try {
      const e = view.readJson<OpsEvent>(p);
      if (e && typeof e.id === 'string' && typeof e.at === 'string' && typeof e.title === 'string' && THEATERS.includes(e.theater) && SEVERITIES.includes(e.severity)) out.push(e);
    } catch {
      // a malformed record must not take the Observatory down (see OPP-0025)
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}
