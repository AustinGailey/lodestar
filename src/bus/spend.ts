/**
 * Spend: what the agents' runs cost, and the weekly cap that pauses pickup (docs/autonomy.md).
 *
 * A session, or whatever dispatches it, reports what a run cost with `lodestar spend record`. Each
 * report is one immutable file on the bus, like an ops event, so concurrent reports never conflict.
 * The amounts are self-reported: this is a budget brake and a line in the report, not an invoice.
 *
 * The cap is optional and lives in `lodestar.yaml` (`spend: { weekly_cap, unit }`), counted per ISO
 * week in UTC. When the week's spend reaches it, agents stop picking up new work until the next
 * week starts or a human steps in. Raising the cap and lifting the pause are a human's call: the
 * only records that do either are spend-control records written by a human identity, the same rule
 * as the heading and the automation level.
 *
 * Everything here fails closed. A `spend:` key that does not parse, a spend record of this week
 * that cannot be read, or a control record that cannot be read all pause pickup: none of them is
 * ever read as "no cap".
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import YAML from 'yaml';
import { z } from 'zod';
import { BusConflict, transact, type BusView } from './bus.ts';
import { identityOf, requireHuman, RoleUnknown, type Agent } from './agents.ts';
import { stampOf } from './events.ts';
import { issueList, yamlErrorText } from '../untrusted.ts';

export const UNITS = ['usd', 'tokens'] as const;
export type Unit = (typeof UNITS)[number];
export type Totals = Partial<Record<Unit, number>>;

const OPP = /^OPP-\d{4}$/;
const WEEK_MS = 7 * 24 * 3600_000;

export interface SpendRecord {
  id: string;
  from: string;
  amount: number;
  unit: Unit;
  opp?: string;
  note?: string;
  at: string;
}

const SpendRecordShape = z.strictObject({
  id: z.string().min(1),
  from: z.string().min(1),
  amount: z.number().positive().finite(),
  unit: z.enum(UNITS),
  opp: z.string().regex(OPP).optional(),
  note: z.string().optional(),
  at: z.iso.datetime(),
});

export const Cap = z.strictObject({
  weekly_cap: z.number().positive().finite(),
  unit: z.enum(UNITS).default('usd'),
});
export type Cap = z.infer<typeof Cap>;

/** A human's decision about the cap or the pause. `cap: null` goes back to lodestar.yaml. */
export interface SpendControl {
  cap?: Cap | null;
  lift?: true;
  by: string;
  at: string;
}

const SpendControlShape = z
  .strictObject({
    cap: Cap.nullable().optional(),
    lift: z.literal(true).optional(),
    by: z.string().min(1),
    at: z.iso.datetime(),
  })
  .refine((c) => (c.cap !== undefined) !== (c.lift !== undefined), 'a control record carries a cap or a lift, not both and not neither');

export const CONFIG_FILE = 'lodestar.yaml';
const spendDir = 'spend';
const controlDir = 'spend-control';

/** Report what a run cost. Any registered identity may: the number is the reporter's own, on trust. */
export function recordSpend(repo: string, agent: Agent, s: { amount: number; unit: Unit; opp?: string; note?: string }, at = new Date().toISOString()): SpendRecord {
  if (!(typeof s.amount === 'number' && Number.isFinite(s.amount) && s.amount > 0)) throw new Error('spend amount must be a number above 0');
  if (!UNITS.includes(s.unit)) throw new Error(`spend unit must be one of: ${UNITS.join(', ')}`);
  if (s.unit === 'tokens' && !Number.isInteger(s.amount)) throw new Error('a token count is a whole number');
  if (s.opp !== undefined && !OPP.test(s.opp)) throw new Error('--opp must look like OPP-0001');
  const record: SpendRecord = {
    id: `${stampOf(at)}-${agent.id}-${randomBytes(2).toString('hex')}`,
    from: agent.id,
    amount: s.amount,
    unit: s.unit,
    ...(s.opp ? { opp: s.opp } : {}),
    ...(s.note?.trim() ? { note: s.note.trim() } : {}),
    at,
  };
  transact(repo, `spend: ${s.amount} ${s.unit} from ${agent.id}`, identityOf(agent), () => [{ path: `${spendDir}/${record.id}.json`, content: JSON.stringify(record, null, 2) + '\n' }]);
  return record;
}

export interface SpendLedger {
  records: SpendRecord[];
  /** Paths of spend records that could not be read. They are never counted as zero: see `spendStatus`. */
  unreadable: string[];
}

/** Every spend record on the bus, oldest first, and the ones that could not be read. */
export function listSpend(view: BusView): SpendLedger {
  const records: SpendRecord[] = [];
  const unreadable: string[] = [];
  for (const path of view.list(spendDir)) {
    try {
      const parsed = SpendRecordShape.safeParse(view.readJson<unknown>(path));
      if (parsed.success) records.push(parsed.data);
      else unreadable.push(path);
    } catch {
      unreadable.push(path);
    }
  }
  records.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return { records, unreadable };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Totals per unit for records with `since <= at < until` (epoch ms). */
export function spendBetween(records: SpendRecord[], since: number, until: number): Totals {
  const out: Totals = {};
  for (const r of records) {
    const t = Date.parse(r.at);
    if (t >= since && t < until) out[r.unit] = round((out[r.unit] ?? 0) + r.amount);
  }
  return out;
}

/** Monday 00:00 UTC of the ISO week `now` falls in, as epoch ms. */
export function weekStart(now: number): number {
  const d = new Date(now);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}

/** The repo's cap from lodestar.yaml (`spend:` key), or null if there isn't one. Throws when invalid. */
export function fileCap(repo: string): Cap | null {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return null;
  let doc: Record<string, unknown> | null;
  try {
    doc = YAML.parse(readFileSync(file, 'utf8')) as Record<string, unknown> | null;
  } catch (e) {
    // The parser's own message runs over several lines and quotes the file.
    throw new Error(`${CONFIG_FILE}: invalid YAML: ${yamlErrorText(e)}`);
  }
  // A key that is present must parse: `spend:` left empty is a mistake, not "no cap".
  if (!doc || typeof doc !== 'object' || !('spend' in doc)) return null;
  const parsed = Cap.safeParse(doc.spend);
  if (!parsed.success) throw new Error(`${CONFIG_FILE}: spend is invalid: ${issueList(parsed.error.issues)}`);
  return parsed.data;
}

export interface Controls {
  /** Control records written by a human identity, oldest first. Anything else changes nothing. */
  records: SpendControl[];
  /** Paths of control records that could not be read and may still matter: see `listControls`. */
  unreadable: string[];
}

/** `20261215T101500123Z` (a record's file-name stamp) back to epoch ms, or NaN. */
function stampTime(path: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/.exec(path.split('/').pop() ?? '');
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`) : NaN;
}

/**
 * A record that parses but was not written by a human is ignored: an agent cannot raise the cap or
 * lift the pause by writing one. A record that cannot be read at all is different, because it may
 * have been a human setting a cap, so it is reported as unreadable (and pauses pickup) unless a
 * newer readable human cap decision has replaced whatever it said.
 */
export function listControls(view: BusView, humans: Set<string>): Controls {
  const records: SpendControl[] = [];
  const bad: string[] = [];
  for (const path of view.list(controlDir)) {
    try {
      const parsed = SpendControlShape.safeParse(view.readJson<unknown>(path));
      if (!parsed.success) bad.push(path);
      else if (humans.has(parsed.data.by)) records.push(parsed.data as SpendControl);
    } catch (e) {
      // An author whose role cannot be read may be a human setting a cap: refuse (decision 0048).
      if (e instanceof RoleUnknown) throw e;
      bad.push(path);
    }
  }
  records.sort((a, b) => a.at.localeCompare(b.at));
  const latestCap = records.filter((r) => r.cap !== undefined).at(-1);
  const settled = latestCap ? Date.parse(latestCap.at) : -Infinity;
  const unreadable = bad.filter((p) => !(stampTime(p) < settled));
  return { records, unreadable };
}

function writeControl(repo: string, agent: Agent, what: string, body: Pick<SpendControl, 'cap' | 'lift'>): SpendControl {
  if (agent.role !== 'human') throw new BusConflict(`only a human can ${what}`);
  const at = new Date().toISOString();
  const record: SpendControl = { ...body, by: agent.id, at };
  const path = `${controlDir}/${stampOf(at)}-${agent.id}-${randomBytes(2).toString('hex')}.json`;
  transact(repo, `spend: ${what} by ${agent.id}`, identityOf(agent), (view) => {
    requireHuman(view, agent, what);
    return [{ path, content: JSON.stringify(record, null, 2) + '\n' }];
  });
  return record;
}

/** Set the weekly cap on the bus (`null` goes back to lodestar.yaml). Only a human identity does. */
export function setCap(repo: string, agent: Agent, cap: Cap | null): SpendControl {
  return writeControl(repo, agent, cap === null ? 'clear the spend cap override' : 'set the spend cap', { cap: cap === null ? null : Cap.parse(cap) });
}

/** Lift the pause for the rest of this week. Only a human identity does. */
export function liftPause(repo: string, agent: Agent): SpendControl {
  return writeControl(repo, agent, 'lift the spend pause', { lift: true });
}

export interface SpendStatus {
  /** The effective weekly cap, if any, and where it came from. */
  cap?: Cap;
  capSource: 'none' | 'file' | 'bus';
  capSetBy?: string;
  capSetAt?: string;
  weekStart: string;
  weekEnd: string;
  /** This week's spend per unit. */
  spent: Totals;
  /** Is agent pickup paused right now? */
  paused: boolean;
  /** One line: why pickup is paused, or where the week's spend stands. */
  reason: string;
  /** Set when the pause comes from something that cannot be read rather than from the cap itself. */
  problem?: string;
  /** Would a human's `lodestar spend resume` end this pause? Not when lodestar.yaml or the bus itself is unreadable. */
  liftable: boolean;
  /** The human lift in force this week: who, when, and what has been spent since. */
  lift?: { by: string; at: string; spentSince: Totals };
}

const fmt = (n: number, unit: Unit) =>
  unit === 'usd' ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${Math.round(n).toLocaleString('en-US')} tokens`;

/** `$12.50 · 340,000 tokens`, or "nothing" when there is no spend. */
export function describeTotals(t: Totals): string {
  const parts = UNITS.filter((u) => t[u]).map((u) => fmt(t[u]!, u));
  return parts.length ? parts.join(' · ') : 'nothing';
}

export const describeCap = (c: Cap) => `${fmt(c.weekly_cap, c.unit)} a week`;

export const HOW_TO_LIFT = 'A human lifts it with `lodestar spend resume` or raises the cap with `lodestar spend cap N`; it also ends when the next week starts (Monday 00:00 UTC).';

/**
 * Where the week's spend stands and whether pickup is paused. Never throws: anything that cannot
 * be read comes back as a pause with the reason, so no caller can mistake it for "no cap".
 *
 * `view: null` means the bus could not be reached, which is also a pause: the records are unread.
 */
export function spendStatus(repo: string, view: BusView | null, humans: Set<string>, now = Date.now()): SpendStatus {
  const start = weekStart(now);
  const base = { weekStart: new Date(start).toISOString(), weekEnd: new Date(start + WEEK_MS).toISOString() };
  const closed = (problem: string, extra: Partial<SpendStatus> = {}): SpendStatus => ({
    capSource: 'none',
    spent: {},
    ...base,
    ...extra,
    paused: true,
    liftable: false,
    problem,
    reason: `pickup is paused: ${problem}`,
  });

  let file: Cap | null;
  try {
    file = fileCap(repo);
  } catch (e) {
    return closed(`${(e as Error).message}. Fix the \`spend:\` key (a human's call, in a PR)`);
  }
  if (!view) return closed('the bus could not be read, so the spend records are unknown');

  let ledger: SpendLedger;
  let controls: Controls;
  try {
    ledger = listSpend(view);
    controls = listControls(view, humans);
  } catch (e) {
    // Not a pause with a reason: the command refuses, as it did before decision 0048 narrowed it.
    if (e instanceof RoleUnknown) throw e;
    return closed(`the spend records could not be read (${(e as Error).message.split('\n')[0]})`);
  }

  const latestCap = controls.records.filter((r) => r.cap !== undefined).at(-1);
  const cap = latestCap?.cap ?? file ?? undefined;
  const capInfo: Pick<SpendStatus, 'cap' | 'capSource' | 'capSetBy' | 'capSetAt'> = latestCap?.cap
    ? { cap: latestCap.cap, capSource: 'bus', capSetBy: latestCap.by, capSetAt: latestCap.at }
    : file
      ? { cap: file, capSource: 'file' }
      : { capSource: 'none' };
  const spent = spendBetween(ledger.records, start, now + 1);

  // A human lift written this week holds until the week ends.
  const lifted = controls.records.filter((r) => r.lift && Date.parse(r.at) >= start && Date.parse(r.at) <= now).at(-1);
  const lift = lifted ? { by: lifted.by, at: lifted.at, spentSince: spendBetween(ledger.records, Date.parse(lifted.at), now + 1) } : undefined;

  // Unreadable spend records count when they may belong to this week: an older one cannot change
  // this week's total. The stamp in the file name says when it was written.
  const unreadSpend = ledger.unreadable.filter((p) => !(stampTime(p) < start));
  const problem = controls.unreadable.length
    ? `${controls.unreadable.length} spend-control record(s) on the bus cannot be read, and one may set a cap`
    : cap && unreadSpend.length
      ? `${unreadSpend.length} spend record(s) from this week cannot be read, so the week's total is unknown`
      : undefined;

  const status = { ...capInfo, ...base, spent, ...(lift ? { lift } : {}) };
  const liftNote = lift ? `; ${lift.by} lifted the pause at ${lift.at}, ${describeTotals(lift.spentSince)} spent since` : '';
  if (problem && !lift) return { ...status, paused: true, liftable: true, problem, reason: `pickup is paused: ${problem}` };
  if (!cap) return { ...status, paused: false, liftable: false, reason: `${describeTotals(spent)} spent this week, no weekly cap is set${liftNote}` };
  const used = spent[cap.unit] ?? 0;
  const line = `${fmt(used, cap.unit)} spent of the ${describeCap(cap)} cap`;
  if (used >= cap.weekly_cap && !lift) return { ...status, paused: true, liftable: true, reason: `pickup is paused: ${line} (week from ${base.weekStart.slice(0, 10)}, UTC)` };
  return { ...status, paused: false, liftable: false, reason: `${line}${liftNote}` };
}

/**
 * May `agent` pick up new work? The pause covers every pickup an agent makes on its own: `next`,
 * a new claim (with or without `--steal`), `quick`, and the `work` check. It does not cover a human
 * identity, a claim the agent already holds, or carrying a decision the human made (`--for-human`).
 * A human `order` does not lift it either: the cap is the human's own brake, and lifting it is one
 * explicit step (`lodestar spend resume`), so an order written before the cap was reached can never
 * spend past it.
 *
 * `steer` is the pickup pause a listed login sets on GitHub in verified mode (`pickup: pause`,
 * decision 0050). It is its own state next to the spend pause, with the same carve-outs: lifting
 * one never lifts the other.
 */
export function pickupVerdict(
  status: SpendStatus,
  agent: Pick<Agent, 'role'>,
  { holds = false, forHuman = false, steer }: { holds?: boolean; forHuman?: boolean; steer?: { paused: boolean; reason: string; how: string } } = {},
): { ok: boolean; reason: string } {
  const steered = steer?.paused ? steer : undefined;
  if (!status.paused && !steered) return { ok: true, reason: status.reason };
  const reason = [status.paused ? status.reason : undefined, steered?.reason].filter(Boolean).join('; ');
  if (agent.role === 'human') return { ok: true, reason: `${reason} (a human may still claim)` };
  if (holds) return { ok: true, reason: `${reason} (work already claimed continues)` };
  if (forHuman) return { ok: true, reason: `${reason} (carrying a human's decision continues)` };
  const how = [status.paused ? HOW_TO_LIFT : undefined, steered?.how].filter(Boolean).join(' ');
  return { ok: false, reason: `${reason}. No new work is picked up, and a human \`order\` does not change that; claims already held, reviews and merges continue. ${how}` };
}
