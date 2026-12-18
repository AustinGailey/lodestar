/**
 * Incidents: a failed uptime or journey check, recorded on the bus so agents hear of it at once
 * (docs/incidents.md, decision 0013). One record per incident at `incidents/<id>.json`.
 *
 * `openIncident` writes, in ONE bus transaction: the record, the reserved id of the fix item, an
 * ops event (severity `incident`) and one `blocker` message to the human. The whole scored fix
 * item lives in the record: main only changes by PR, so the item reaches the matrix when the
 * agent that claims it commits the yaml on its branch (`lodestar claim` writes the file).
 *
 * It is safe to call again: while an incident for the same check is open, a repeat call attaches
 * to it (a new run url is added to the record) and writes no second item, event or message.
 */
import { lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BusConflict, transact, type BusView } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';
import type { Message } from './messages.ts';
import { newEvent } from './events.ts';
import { formatId } from './ids.ts';
import { newMessage } from './messages.ts';
import { Opportunity, OPP_ID, day } from '../matrix/schema.ts';

export interface Incident {
  id: string;
  /** The check that failed, as the caller names it (`uptime`, `journey:checkout`). */
  check: string;
  /** The first failing run. */
  url: string;
  /**
   * Failing runs reported while the incident was open: the first one, then the most recent ones,
   * at most `MAX_URLS` in all. `runs` counts every one reported, kept or not.
   */
  urls: string[];
  runs?: number;
  /** The id of the one `blocker` message the human was sent. Closing the incident closes it. */
  message?: string;
  detail?: string;
  /** The fix item's id, reserved in the same transaction that opened the incident. */
  opp: string;
  /** The whole scored fix item, until the claimant's PR puts it in the matrix. */
  item: Opportunity;
  state: 'open' | 'closed';
  openedAt: string;
  openedBy: string;
  resolution?: string;
  closedAt?: string;
  closedBy?: string;
  /** The write-up: where it is, who owns it, and the day it is due. */
  writeup?: string;
  owner?: string;
  due?: string;
}

export const INCIDENTS_DIR = 'docs/incidents';
export const TEMPLATE_FILE = `${INCIDENTS_DIR}/TEMPLATE.md`;
/** Days after closing that the write-up is due, unless `--due` says otherwise. */
export const WRITEUP_DUE_DAYS = 5;

/**
 * A plain incident id, the form `openIncident` writes: `INC-<8 digits>-<slug>`, the slug being
 * lower-case letters, digits and single hyphens, at most 64 characters in all. An id read from a
 * record is held to it before any location, on the bus or on the checkout, is worked out from it
 * (decision 0076).
 */
export const INCIDENT_ID = /^(?=.{1,64}$)INC-\d{8}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const incidentPath = (id: string) => `incidents/${id}.json`;
const json = (i: Incident) => JSON.stringify(i, null, 2) + '\n';
/**
 * What a caller may put in a record. The check name ends up in the fix item's title, the event and
 * the message a human reads, so it is held to a slug: nothing a shell or a renderer acts on.
 */
export const CHECK_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_URL = 500;
export const MAX_DETAIL = 1000;
export const MAX_RESOLUTION = 2000;
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Run urls kept on a record: the first one and the most recent `MAX_URLS - 1`. */
export const MAX_URLS = 10;
/** Printable ASCII only: no spaces, no control characters, none of the shell's own characters. */
const URL_OK = /^https?:\/\/(?:(?!["'<>\`\\$(){}|;])[\x21-\x7e])+$/i;
/** Control characters (escape sequences included), which a terminal would act on rather than show. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const CHECK_RULE = 'letters, digits, ".", "_" and "-" only, starting with a letter or a digit, at most 64 characters (for example `uptime` or `journey-checkout`)';
const num = (id: string) => Number(id.replace(/^OPP-/, ''));

const slugOf = (check: string) =>
  check
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30)
    .replace(/-$/, '') || 'check';

export function listIncidents(view: BusView, skipped?: string[]): Incident[] {
  const out: Incident[] = [];
  for (const p of view.list('incidents')) {
    try {
      const i = view.readJson<Incident>(p);
      if (i && typeof i.id === 'string' && typeof i.check === 'string' && typeof i.openedAt === 'string' && (i.state === 'open' || i.state === 'closed') && OPP_ID.test(i.item?.id ?? '')) out.push(i);
      else if (i) skipped?.push(p);
    } catch {
      // a malformed record must not take `next` or the report down; a caller that must not widen
      // anything because of it asks for the paths
      skipped?.push(p);
    }
  }
  return out.sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id));
}

export const openIncidents = (incidents: Incident[]) => incidents.filter((i) => i.state === 'open');

/** The fix for an incident as a matrix item: scored, top of the ranking, ready to claim. */
export function fixItem(oppId: string, incident: { id: string; check: string; url: string }): Opportunity {
  return Opportunity.parse({
    id: oppId,
    title: `Fix the failing ${incident.check} check (incident ${incident.id})`.slice(0, 120),
    type: 'build',
    pillar: 'security-stability',
    status: 'scored',
    summary: `The ${incident.check} check failed (${incident.url}). Opened by \`lodestar incident open\` as incident ${incident.id}: find the cause, restore the check, then close the incident with \`lodestar incident close ${incident.id} --resolution "..."\`.`,
    source: [`incident:${incident.id}`],
    scores: { value: 9, time_criticality: 10, risk_reduction: 9, feasibility: 8, effort: 3, toil_hours_per_week: 0 },
    rationale: {
      value: 'A placeholder set by `lodestar incident open`: a failing check blocks whatever it guards.',
      time_criticality: 'A check that guards real users is failing now.',
      risk_reduction: 'A placeholder: until the check passes, nothing says the path it guards works.',
      feasibility: 'A placeholder: the check ran before, so the path to green exists.',
      effort: 'A placeholder: nobody has looked at the cause yet. Record the real effort in actuals.',
    },
    depends_on: [],
    agent_mode: 'autonomous',
    acceptance: [`The ${incident.check} check passes again`, `Incident ${incident.id} is closed with its resolution and the write-up has an owner and a due date`],
  });
}

/** Why agent pickup is paused when an incident opens (the weekly spend cap, docs/autonomy.md). */
export interface PickupPause {
  reason: string;
  /** Would a human's `lodestar spend resume` end it? */
  liftable: boolean;
}

/**
 * What the human is told: what failed, and the single action open to them.
 *
 * Every command in it is built from the tool's own ids (the item id and the incident id, which is
 * a slug). The caller's text (check, url, detail) is never placed inside a command: a human pastes
 * these, and a pasted command must not carry what a CI job or anyone else on the bus wrote. The
 * detail is quoted as the reporter's words with its backticks taken out, so it cannot pass for a
 * command of ours either.
 */
export function incidentMessage(i: Incident, { humanAssigns, paused }: { humanAssigns: boolean; paused?: PickupPause }): string {
  const order = `\`lodestar post --to builder --kind order --opp ${i.opp} "fix incident ${i.id}"\``;
  const action = paused
    ? `Agent pickup is paused (${paused.reason.replace(/^pickup is paused: /, '')}), and an incident's fix obeys the pause like any other pickup: no agent takes ${i.opp} until the pause ends. ` +
      (paused.liftable ? 'The one action open to you is to lift it: `lodestar spend resume`.' : 'The one action open to you is to fix what `lodestar spend` reports.') +
      (humanAssigns ? ` A human assigns work at this automation level, so an agent then also needs your order: ${order}.` : '')
    : humanAssigns
      ? `A human assigns work at this automation level, so the one action open to you is to put an agent on it: ${order}.`
      : `Agents take ${i.opp} ahead of everything else, so nothing is needed from you. The one action open to you is to call it off if it is a false alarm: \`lodestar incident close ${i.id} --resolution "false alarm"\`.`;
  const detail = i.detail ? [`Reported detail (the reporter's words, not a command): ${i.detail.replace(/\`/g, "'")}`] : [];
  return [`Incident ${i.id}: the ${i.check} check failed.`, `Run: ${i.url}`, ...detail, `Fix item: ${i.opp} (first in \`lodestar next\` until the incident is closed).`, '', action].join('\n');
}

export interface OpenResult {
  incident: Incident;
  /** A new incident was opened (record, fix item, event and message written). */
  created: boolean;
  /** An open incident for this check already existed and this run's url was added to it. */
  attached: boolean;
}

/**
 * Open an incident for a failed check, or attach to the open one for the same check.
 * `knownIds` are the opportunity ids on the caller's checkout; the fix item's id is reserved here,
 * inside the transaction, so a repeat call never burns an id.
 */
export function openIncident(
  repo: string,
  agent: Agent,
  o: { check: string; url: string; detail?: string; knownIds: string[]; humanAssigns?: boolean; paused?: PickupPause },
  at = new Date().toISOString(),
): OpenResult {
  const check = o.check.trim();
  if (!check) throw new Error(`incident needs --check: the name of the failed check, ${CHECK_RULE}`);
  if (!CHECK_OK.test(check)) throw new Error(`refused --check: a check name is ${CHECK_RULE}`);
  if (o.url.length > MAX_URL) throw new Error(`refused --url: at most ${MAX_URL} characters (got ${o.url.length})`);
  if (!URL_OK.test(o.url)) throw new Error('incident needs --url: the http(s) address of the failing run, with no spaces, quotes, backticks, backslashes or any of < > $ ( ) { } | ;');
  // One line only: a detail with line breaks could pass for the tool's own lines in the message.
  const detail = o.detail ? oneLine(o.detail, Number.MAX_SAFE_INTEGER) || undefined : undefined;
  if (detail && detail.length > MAX_DETAIL) throw new Error(`refused the detail: at most ${MAX_DETAIL} characters (got ${detail.length}); the run url carries the rest`);
  let result!: OpenResult;
  transact(repo, `incident: ${check} failed, reported by ${agent.id}`, identityOf(agent), (view) => {
    const all = listIncidents(view);
    // A run attaches only to a record with a plain incident id: the record is written back under it.
    const open = all.find((i) => i.state === 'open' && i.check === check && INCIDENT_ID.test(i.id));
    if (open) {
      if (open.urls.includes(o.url)) {
        result = { incident: open, created: false, attached: false };
        return [];
      }
      // The first run and the most recent ones are kept; `runs` counts them all.
      const urls = [...open.urls, o.url];
      const incident: Incident = { ...open, urls: urls.length > MAX_URLS ? [urls[0]!, ...urls.slice(-(MAX_URLS - 1))] : urls, runs: (open.runs ?? open.urls.length) + 1 };
      result = { incident, created: false, attached: true };
      return [{ path: incidentPath(incident.id), content: json(incident) }];
    }
    const base = `INC-${at.slice(0, 10).replace(/-/g, '')}-${slugOf(check)}`;
    const taken = new Set(all.map((i) => i.id));
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    const reserved = view.list('ids').map((p) => p.replace(/^ids\//, ''));
    const opp = formatId(Math.max(0, ...[...o.knownIds, ...reserved].map(num)) + 1);
    const item = fixItem(opp, { id, check, url: o.url });
    const draft: Incident = { id, check, url: o.url, urls: [o.url], runs: 1, ...(detail ? { detail } : {}), opp, item, state: 'open', openedAt: at, openedBy: agent.id };
    const event = newEvent(agent.id, { theater: 'platform', severity: 'incident', title: `incident ${id}: the ${check} check failed`, detail, opp, link: o.url }, at);
    const message = newMessage(agent.id, { to: ['human'], kind: 'blocker', opp, body: incidentMessage(draft, { humanAssigns: o.humanAssigns ?? false, paused: o.paused }) }, at);
    const incident: Incident = { ...draft, message: message.message.id };
    result = { incident, created: true, attached: false };
    return [
      { path: incidentPath(id), content: json(incident) },
      { path: `ids/${opp}`, content: JSON.stringify({ id: opp, agent: agent.id, title: item.title, at }, null, 2) + '\n' },
      { path: event.path, content: event.content },
      { path: message.path, content: message.content },
    ];
  });
  return result;
}

const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * 24 * 3600_000).toISOString().slice(0, 10);

/** `docs/incidents/2026-12-15-uptime.md`, from the incident's id. Only a plain incident id names a write-up. */
export function writeupPath(id: string): string {
  if (!INCIDENT_ID.test(id)) throw new Error('refused: only a plain incident id (INC-<date>-<check>) names a write-up');
  return `${INCIDENTS_DIR}/${id.slice(4, 8)}-${id.slice(8, 10)}-${id.slice(10, 12)}-${id.slice(13)}.md`;
}

/** What is at a name, judged without following a link; nothing when the name is free. */
const entryOf = (file: string) => lstatSync(file, { throwIfNoEntry: false });

/**
 * The write-up folder on a checkout, checked before anything is created in it: each part of
 * `docs/incidents` that exists is that very directory inside the checkout, with links followed.
 * A part that does not exist yet is made by `createWriteup`. Returns the checkout's real root.
 */
export function writeupFolder(repo: string): string {
  const root = realpathSync(repo);
  let at = root;
  for (const part of INCIDENTS_DIR.split('/')) {
    at = join(at, part);
    if (!entryOf(at)) break;
    let plain = false;
    try {
      plain = realpathSync(at) === at && statSync(at).isDirectory();
    } catch {
      // an entry that leads nowhere is not a directory
    }
    if (!plain) throw new Error(`refused: ${INCIDENTS_DIR} on this checkout is not a plain directory inside it.`);
  }
  return root;
}

/** Where an incident's write-up is on a checkout. Worked out from the id, never read from a record. */
export interface WriteupFile {
  /** Relative to the checkout: `docs/incidents/2026-12-15-uptime.md`. */
  path: string;
  file: string;
  /** The write-up is already on the checkout, as a regular file. */
  exists: boolean;
}

/**
 * The write-up of an incident on a checkout: the folder is checked (`writeupFolder`), and the entry
 * itself is absent or a regular file, judged without following a link.
 */
export function writeupFile(repo: string, id: string): WriteupFile {
  const path = writeupPath(id);
  const file = join(writeupFolder(repo), path);
  const entry = entryOf(file);
  if (entry && !entry.isFile()) throw new Error(`refused: the write-up's entry in ${INCIDENTS_DIR} on this checkout is not a regular file.`);
  return { path, file, exists: entry !== undefined };
}

/** Create a write-up that is not on the checkout yet. The write only ever makes a new file at that name. */
export function createWriteup(w: WriteupFile, text: string): void {
  mkdirSync(join(w.file, '..'), { recursive: true });
  writeFileSync(w.file, text, { flag: 'wx' });
}

export interface CloseResult {
  incident: Incident;
  /** False when it was closed before this call: nothing was written to the bus. */
  closed: boolean;
}

/**
 * Close an incident, named by its id or by the check it is open for: record the resolution, who
 * owns the write-up and the day it is due. Closing a closed incident changes nothing.
 */
export function closeIncident(
  repo: string,
  agent: Agent,
  ref: { id?: string; check?: string },
  o: { resolution: string; owner?: string; due?: string },
  at = new Date().toISOString(),
): CloseResult {
  // Line breaks stay for the write-up; every other control character goes.
  const resolution = o.resolution.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
  if (!resolution) throw new Error('incident close needs --resolution: what fixed it, or why it was a false alarm');
  if (o.due !== undefined && !day.safeParse(o.due).success) throw new Error('--due must be a date like 2027-01-04');
  if (resolution.length > MAX_RESOLUTION) throw new Error(`refused the resolution: at most ${MAX_RESOLUTION} characters (got ${resolution.length}); the write-up carries the rest`);
  // The owner is copied into the answer to the human, the log and the write-up: a name, never prose.
  const owner = o.owner?.trim() || agent.id;
  if (!OWNER_PATTERN.test(owner)) throw new Error('refused the owner: an agent id or a short name (letters, digits, ".", "_", "-", at most 64 characters)');
  let result!: CloseResult;
  transact(repo, `incident: ${ref.id ?? ref.check} closed by ${agent.id}`, identityOf(agent), (view) => {
    const all = listIncidents(view);
    const found = ref.id ? all.find((i) => i.id === ref.id) : all.find((i) => i.state === 'open' && i.check === ref.check);
    if (!found) throw new BusConflict(ref.id ? `no incident ${ref.id} (see \`lodestar incident list --all\`)` : `no open incident for the ${ref.check} check`);
    // Before the open/closed branch: the record's bus path and the write-up are both named from this id.
    if (!INCIDENT_ID.test(found.id)) {
      throw new BusConflict(
        `refused: the record of ${ref.id ? `incident ${ref.id}` : `the open incident for the ${ref.check} check`} does not hold a plain incident id (INC-<date>-<check>), so no write-up location is worked out from it. ` +
          'Nothing was closed and nothing was written. Tell the human: the record needs repair; until then the heading\'s `exclude` keeps its fix item from jumping the queue (docs/incidents.md, "Working it").',
      );
    }
    if (found.state === 'closed') {
      result = { incident: found, closed: false };
      return [];
    }
    const incident: Incident = { ...found, state: 'closed', resolution, closedAt: at, closedBy: agent.id, writeup: writeupPath(found.id), owner, due: o.due ?? addDays(at, WRITEUP_DUE_DAYS) };
    result = { incident, closed: true };
    // The same transaction answers the blocker the human was sent, so the thread says how it
    // ended. Readers do not depend on this reply (the opener may be the closer, and a reply from
    // the asker closes nothing): `isIncidentBlocker` closes the blocker from the record itself.
    const blocker = view.list('messages').map((p) => p.replace(/^messages\//, '').replace(/\.md$/, '')).find((id) => id === found.message);
    const reply = newMessage(agent.id, { to: ['human'], kind: 'answer', opp: found.opp, ...(blocker ? { replyTo: blocker } : {}), body: `Incident ${found.id} is closed: ${oneLine(resolution)}\nNothing more is needed from you on it. Write-up: ${incident.writeup} (owner ${owner}, due ${incident.due}).` }, at);
    return [
      { path: incidentPath(incident.id), content: json(incident) },
      { path: reply.path, content: reply.content },
    ];
  });
  return result;
}

const oneLine = (text: string, max = 200) => {
  const flat = text.replace(CONTROL, ' ').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Is this message the `blocker` an incident sent to the human? By the id stored on the record, or,
 * for a record written before the id was stored, by what `openIncident` always wrote.
 */
export function isIncidentBlocker(i: Incident, m: Pick<Message, 'id' | 'kind' | 'from' | 'opp' | 'at'>): boolean {
  if (m.kind !== 'blocker') return false;
  return i.message ? m.id === i.message : m.from === i.openedBy && m.opp === i.opp && m.at === i.openedAt;
}

/**
 * Drop the blockers of closed incidents from a list of open asks. Closing an incident ends what it
 * asked of the human, whoever closed it and whether or not its fix item ever reached `main` (a
 * false alarm never does), so no reader shows it as waiting on them.
 */
export function withoutClosedIncidentAsks<M extends Pick<Message, 'id' | 'kind' | 'from' | 'opp' | 'at'>>(asks: M[], incidents: Incident[]): M[] {
  const closed = incidents.filter((i) => i.state === 'closed');
  return closed.length ? asks.filter((m) => !closed.some((i) => isIncidentBlocker(i, m))) : asks;
}

/** The event `incident open` logged for an incident: its title starts with the incident's id. */
export const isIncidentEvent = (i: Pick<Incident, 'id'>, e: { severity: string; title: string }) => e.severity === 'incident' && e.title.startsWith(`incident ${i.id}:`);

/** The resolution on one line, for the log. */
export const resolutionLine = (i: Incident) => oneLine(i.resolution ?? '');

/** The write-up template, used when the repo has no `docs/incidents/TEMPLATE.md` of its own. */
export const DEFAULT_TEMPLATE = `# Incident {{id}}: the {{check}} check failed

- **Status:** write-up due
- **Owner:** {{owner}}
- **Due:** {{due}}
- **Opened:** {{opened_at}} by {{opened_by}}
- **Closed:** {{closed_at}} by {{closed_by}}
- **Fix item:** {{opp}}
- **Failing runs:**
{{runs}}

## Resolution
{{resolution}}

## What happened
_Owner: what users saw, from when to when, and how it was noticed._

## Cause
_Owner: the cause, and why the checks before this one did not catch it._

## What we change
_Owner: one line per follow-up, each with its item id (\`lodestar new --source "incident:{{id}}"\`)._
`;

/** Fill a template's `{{name}}` fields from a closed incident. Unknown fields are left as written. */
export function renderWriteup(i: Incident, template = DEFAULT_TEMPLATE): string {
  const fields: Record<string, string> = {
    id: i.id,
    check: i.check,
    url: i.url,
    runs: i.urls.map((u) => `  - ${u}`).join('\n') + ((i.runs ?? i.urls.length) > i.urls.length ? `\n  - (${i.runs} failing runs in all: the first and the most recent ${i.urls.length - 1} are listed)` : ''),
    opp: i.opp,
    opened_at: i.openedAt,
    opened_by: i.openedBy,
    closed_at: i.closedAt ?? '',
    closed_by: i.closedBy ?? '',
    resolution: i.resolution ?? '',
    owner: i.owner ?? '',
    due: i.due ?? '',
  };
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => fields[name] ?? whole);
}
