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
import { BusConflict, transact, type BusView } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';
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
  /** Every failing run reported while the incident was open, first one included. */
  urls: string[];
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

export const incidentPath = (id: string) => `incidents/${id}.json`;
const json = (i: Incident) => JSON.stringify(i, null, 2) + '\n';
const URL_OK = /^https?:\/\/[^\s"'<>]+$/i;
const num = (id: string) => Number(id.replace(/^OPP-/, ''));

const slugOf = (check: string) =>
  check
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30)
    .replace(/-$/, '') || 'check';

export function listIncidents(view: BusView): Incident[] {
  const out: Incident[] = [];
  for (const p of view.list('incidents')) {
    try {
      const i = view.readJson<Incident>(p);
      if (i && typeof i.id === 'string' && typeof i.check === 'string' && typeof i.openedAt === 'string' && (i.state === 'open' || i.state === 'closed') && OPP_ID.test(i.item?.id ?? '')) out.push(i);
    } catch {
      // a malformed record must not take `next` or the report down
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
      time_criticality: 'A check that guards real users is failing now.',
      effort: 'A placeholder: nobody has looked at the cause yet. Record the real effort in actuals.',
    },
    depends_on: [],
    agent_mode: 'autonomous',
    acceptance: [`The ${incident.check} check passes again`, `Incident ${incident.id} is closed with its resolution and the write-up has an owner and a due date`],
  });
}

/** What the human is told: what failed, and the single action open to them. */
export function incidentMessage(i: Incident, { humanAssigns }: { humanAssigns: boolean }): string {
  const action = humanAssigns
    ? `A human assigns work at this automation level, so the one action open to you is to put an agent on it: \`lodestar post --to builder --kind order --opp ${i.opp} "fix the ${i.check} check"\`.`
    : `Agents take ${i.opp} ahead of everything else, so nothing is needed from you. The one action open to you is to call it off if it is a false alarm: \`lodestar incident close ${i.id} --resolution "false alarm"\`.`;
  return [`Incident ${i.id}: the ${i.check} check failed.`, `Run: ${i.url}`, ...(i.detail ? [i.detail] : []), `Fix item: ${i.opp} (first in \`lodestar next\` until the incident is closed).`, '', action].join('\n');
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
  o: { check: string; url: string; detail?: string; knownIds: string[]; humanAssigns?: boolean },
  at = new Date().toISOString(),
): OpenResult {
  const check = o.check.trim();
  if (!check || check.length > 80 || /[\r\n]/.test(check)) throw new Error('incident needs --check: the name of the failed check, one line of at most 80 characters');
  if (!URL_OK.test(o.url)) throw new Error('incident needs --url: the http(s) address of the failing run');
  const detail = o.detail?.trim() || undefined;
  let result!: OpenResult;
  transact(repo, `incident: ${check} failed, reported by ${agent.id}`, identityOf(agent), (view) => {
    const all = listIncidents(view);
    const open = all.find((i) => i.state === 'open' && i.check === check);
    if (open) {
      if (open.urls.includes(o.url)) {
        result = { incident: open, created: false, attached: false };
        return [];
      }
      const incident = { ...open, urls: [...open.urls, o.url] };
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
    const incident: Incident = { id, check, url: o.url, urls: [o.url], ...(detail ? { detail } : {}), opp, item, state: 'open', openedAt: at, openedBy: agent.id };
    const event = newEvent(agent.id, { theater: 'platform', severity: 'incident', title: `incident ${id}: the ${check} check failed`, detail, opp, link: o.url }, at);
    const message = newMessage(agent.id, { to: ['human'], kind: 'blocker', opp, body: incidentMessage(incident, { humanAssigns: o.humanAssigns ?? false }) }, at);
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

/** `docs/incidents/2026-12-15-uptime.md`, from the incident's id. */
export function writeupPath(id: string): string {
  const m = /^INC-(\d{4})(\d{2})(\d{2})-(.+)$/.exec(id);
  return `${INCIDENTS_DIR}/${m ? `${m[1]}-${m[2]}-${m[3]}-${m[4]}` : id.toLowerCase()}.md`;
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
  const resolution = o.resolution.trim();
  if (!resolution) throw new Error('incident close needs --resolution: what fixed it, or why it was a false alarm');
  if (o.due !== undefined && !day.safeParse(o.due).success) throw new Error('--due must be a date like 2027-01-04');
  const owner = o.owner?.trim() || agent.id;
  let result!: CloseResult;
  transact(repo, `incident: ${ref.id ?? ref.check} closed by ${agent.id}`, identityOf(agent), (view) => {
    const all = listIncidents(view);
    const found = ref.id ? all.find((i) => i.id === ref.id) : all.find((i) => i.state === 'open' && i.check === ref.check);
    if (!found) throw new BusConflict(ref.id ? `no incident ${ref.id} (see \`lodestar incident list --all\`)` : `no open incident for the ${ref.check} check`);
    if (found.state === 'closed') {
      result = { incident: found, closed: false };
      return [];
    }
    const incident: Incident = { ...found, state: 'closed', resolution, closedAt: at, closedBy: agent.id, writeup: writeupPath(found.id), owner, due: o.due ?? addDays(at, WRITEUP_DUE_DAYS) };
    result = { incident, closed: true };
    return [{ path: incidentPath(incident.id), content: json(incident) }];
  });
  return result;
}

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
    runs: i.urls.map((u) => `  - ${u}`).join('\n'),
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
