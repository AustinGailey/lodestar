/**
 * Signals: privacy-safe product counts (docs/signals.md). One signal is one aggregate: a declared
 * name, a period and a number. It is never a record about a person, and the format has no field
 * that could carry one: no note, label or dimension, unknown keys are refused, and a name must be
 * declared under `signals:` in lodestar.yaml, which changes only by a reviewed PR.
 *
 * Records are immutable files on the bus, `signals/<name>/<stamp>-<agent>-<period>-<nnnn>.json`,
 * where nnnn counts the writes of that name and period: no two records can share a path, and a
 * write that would land on an existing file fails instead of replacing it. Recording the same
 * name and period again is a correction: the latest wins.
 * A signal that turns flagged logs one `warning` ops event in the business theater.
 *
 * The value is the one field that is a number, so it is the one place a number shaped like an id
 * (a phone number, a record id) could ride. It is bounded: at most DEFAULT_MAX_VALUE unless the
 * declaration raises it with `max_value` (never past MAX_VALUE_CEILING, seven digits), at most
 * MAX_DECIMALS decimal places, and whole above DEFAULT_MAX_VALUE: so never more than eight digits
 * in all. The bound cannot prove a short number is not an id; names are reviewed for that.
 * The same rule runs on every path in: flags, a batch, and code.
 *
 * No message built here repeats a refused name, key or value: the bus, a job's log and a CI log
 * are public, and the refused text is exactly what must not land there.
 */
import { transact, type BusView, type Change } from '../bus/bus.ts';
import { identityOf, type Agent } from '../bus/agents.ts';
import { newEvent, stampOf, type OpsEvent } from '../bus/events.ts';
import { CONFIG_FILE } from '../autonomy/policy.ts';

export const SIGNAL_KEYS = ['name', 'period', 'value', 'unit'] as const;
export const UNITS = ['count', 'seconds', 'minutes', 'hours', 'days', 'percent'] as const;
export type Unit = (typeof UNITS)[number];
export const THRESHOLD_KEYS = ['min', 'max', 'drop_pct', 'rise_pct'] as const;
export const GRANULARITIES = ['day', 'week', 'month'] as const;
export type Granularity = (typeof GRANULARITIES)[number];

export const MAX_NAME_LENGTH = 48;
/** The most a value may be unless its declaration says otherwise: six digits. */
export const DEFAULT_MAX_VALUE = 999_999;
/**
 * The most a declaration's `max_value` may allow, whatever lodestar.yaml says. Seven digits: a
 * national id or an account number (nine digits and up) and a phone number with its area code
 * (ten and up) do not fit. A value above DEFAULT_MAX_VALUE must also be whole, so the decimals
 * cannot add digits to a raised limit.
 */
export const MAX_VALUE_CEILING = 9_999_999;
/** Decimal places a value may have. More would let digits ride after the point. */
export const MAX_DECIMALS = 2;
/** The most records one `--file` batch may hold. A larger backfill is split into several calls. */
export const MAX_BATCH = 200;
export const MAX_DECLARED = 100;

/** What a job sends: one aggregate. */
export interface Signal {
  name: string;
  period: string;
  value: number;
  unit?: Unit;
}

/** What is kept on the bus: the signal, who recorded it and when. */
export interface SignalRecord extends Signal {
  id: string;
  by: string;
  at: string;
}

/** All optional. `min`/`max` bound the value; `drop_pct`/`rise_pct` bound the change since the previous period. */
export interface SignalThresholds {
  min?: number;
  max?: number;
  drop_pct?: number;
  rise_pct?: number;
  /** Not a threshold: the most a recorded value may be for this name (default DEFAULT_MAX_VALUE). A higher value is refused, not flagged. */
  max_value?: number;
}

/** The keys a declaration may hold: the thresholds and the cap. */
export const DECLARATION_KEYS = [...THRESHOLD_KEYS, 'max_value'] as const;

/** The declared names (the `signals:` key of lodestar.yaml) with their thresholds. */
export type SignalsConfig = Map<string, SignalThresholds>;

/** One declared signal as the report shows it: the latest period, the one before, and what is flagged. */
export interface SignalView {
  name: string;
  period: string;
  value: number;
  unit?: Unit;
  /** When the latest value was recorded. */
  at: string;
  /** The period before the latest that has a value, in the same granularity and unit. */
  previous?: { period: string; value: number };
  /** `value - previous.value`. Absent with a single period: there is no change to show yet. */
  change?: number;
  /** The change as a percentage of the previous value. Absent when that was 0. */
  changePct?: number;
  /** Why the signal is flagged; empty when no threshold is crossed. */
  flags: string[];
  /**
   * Set when the job has gone quiet (see quietSince). Never part of `flags`: those decide the
   * once-per-crossing warning event inside recordSignals, which must not depend on the clock.
   */
  quiet?: Quiet;
}

/** A signal whose job stopped recording: the first period it owes, and how many periods have ended with no record. */
export interface Quiet {
  expected: string;
  missed: number;
}

/** A refusal, with every problem named and none of the refused text repeated. */
export class SignalRefused extends Error {
  constructor(readonly problems: string[]) {
    super(`signal refused:\n  ${problems.join('\n  ')}`);
  }
}

const SLUG = /^[a-z][a-z0-9]*(-[a-z0-9]+){0,4}$/;
const UUID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/i;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const hexRuns = (s: string) => s.match(/[0-9a-f]{8,}/gi) ?? [];

/**
 * Is the text shaped like an id? A UUID, a run of four or more digits, or a run of eight or more
 * hex characters. The same checks run on the text with its hyphens removed, so an id split into
 * groups is caught too; there a hex run must hold a digit, or two plain words that happen to be
 * spelled in a-f would trip it.
 */
export function idShaped(text: string): boolean {
  if (UUID.test(text) || /\d{4,}/.test(text) || hexRuns(text).length > 0) return true;
  const joined = text.replace(/-/g, '');
  return /\d{4,}/.test(joined) || hexRuns(joined).some((run) => /\d/.test(run));
}

/** Why a name is refused, or null. The message never contains the name. */
export function nameProblem(name: unknown): string | null {
  if (typeof name !== 'string') return 'name must be a string';
  if (!name) return 'name is empty';
  if (name.includes('@')) return 'name is shaped like an email address; a signal names a count, never a person';
  if (name.length > MAX_NAME_LENGTH) return `name is longer than ${MAX_NAME_LENGTH} characters`;
  if (idShaped(name)) return 'name is shaped like an id (a long run of digits or hex characters); a signal names a count, never a person or a record';
  if (!SLUG.test(name)) return 'name must be a lowercase slug: letters and digits in up to five groups joined by hyphens, starting with a letter (no spaces, no free text)';
  return null;
}

const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** ISO 8601: a year has 53 weeks when 1 January is a Thursday, or a Wednesday in a leap year. */
function isoWeeksIn(year: number): number {
  const jan1 = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  return jan1 === 4 || (jan1 === 3 && leap(year)) ? 53 : 52;
}

/** The granularity of a period that names a real day, ISO week or month; null for anything else. */
export function granularityOf(period: unknown): Granularity | null {
  if (typeof period !== 'string') return null;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(period);
  const week = /^(\d{4})-W(\d{2})$/.exec(period);
  const month = /^(\d{4})-(\d{2})$/.exec(period);
  const year = Number((day ?? week ?? month)?.[1]);
  if (!(year >= 2000 && year <= 2100)) return null;
  if (day) {
    const d = new Date(Date.UTC(year, Number(day[2]) - 1, Number(day[3])));
    return d.getUTCFullYear() === year && d.getUTCMonth() === Number(day[2]) - 1 && d.getUTCDate() === Number(day[3]) ? 'day' : null;
  }
  if (week) return Number(week[2]) >= 1 && Number(week[2]) <= isoWeeksIn(year) ? 'week' : null;
  return Number(month![2]) >= 1 && Number(month![2]) <= 12 ? 'month' : null;
}

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** When a period starts (UTC), for a period `granularityOf` accepts or the one right after such a period. */
function periodStart(period: string): number | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(period);
  if (day) return Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
  const month = /^(\d{4})-(\d{2})$/.exec(period);
  if (month) return Date.UTC(Number(month[1]), Number(month[2]) - 1, 1);
  const week = /^(\d{4})-W(\d{2})$/.exec(period);
  if (!week) return null;
  // ISO 8601: week 1 is the week (Monday to Sunday) that holds 4 January.
  const jan4 = Date.UTC(Number(week[1]), 0, 4);
  return jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS + (Number(week[2]) - 1) * 7 * DAY_MS;
}

/** The period of a granularity that holds an instant, in UTC: `2026-12-15`, `2026-W51`, `2026-12`. */
export function periodAt(ms: number, granularity: Granularity): string {
  const iso = new Date(ms).toISOString();
  if (granularity === 'day') return iso.slice(0, 10);
  if (granularity === 'month') return iso.slice(0, 7);
  // An ISO week belongs to the year of its Thursday.
  const midnight = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  const thursday = new Date(midnight + (3 - ((new Date(midnight).getUTCDay() + 6) % 7)) * DAY_MS);
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / (7 * DAY_MS));
  return `${thursday.getUTCFullYear()}-W${pad(week)}`;
}

/** The period right after this one, in the same granularity; null when the text is not shaped like a period. */
export function nextPeriod(period: string): string | null {
  const start = periodStart(period);
  if (start === null) return null;
  const granularity: Granularity = period.includes('W') ? 'week' : period.length === 7 ? 'month' : 'day';
  // A month starts on its first day, so 32 days later is always inside the next month.
  return periodAt(start + (granularity === 'day' ? 1 : granularity === 'week' ? 7 : 32) * DAY_MS, granularity);
}

/** The instant a period ends (UTC): the start of the next one. Null when it is not a period. */
export function periodEnd(period: string): number | null {
  const next = nextPeriod(period);
  return next === null ? null : periodStart(next);
}

/**
 * How long after the owed period ends a signal still counts as current, in days, by granularity.
 * It covers a job that records a finished period shortly after it ends.
 */
export const QUIET_GRACE_DAYS: Record<Granularity, number> = { day: 1, week: 2, month: 3 };

/**
 * Has the job gone quiet? With L the latest period, the job owes L+1. The signal is quiet from the
 * end of L+1 plus the grace for its granularity (UTC), and not before: so a latest period that is
 * current, or in the future, is never quiet. `expected` is L+1. `missed` is the number of periods
 * after L whose end has passed at `now`; the grace is not counted in it, so it is at least 1 when
 * quiet. Pure: the clock is the `now` passed in.
 */
export function quietSince(latestPeriod: string, now: number): Quiet | null {
  const granularity = granularityOf(latestPeriod);
  if (!granularity) return null;
  const expected = nextPeriod(latestPeriod)!;
  if (!(now >= periodEnd(expected)! + QUIET_GRACE_DAYS[granularity] * DAY_MS)) return null;
  let missed = 0;
  for (let p = expected; periodEnd(p)! <= now; p = nextPeriod(p)!) missed++;
  return { expected, missed };
}

const PERIOD_HELP = 'period must be a real day (YYYY-MM-DD), ISO week (YYYY-Www) or month (YYYY-MM)';
const VALUE_HELP = `value must be a plain number from 0 up to the signal's limit, with at most ${MAX_DECIMALS} decimal places (none above ${DEFAULT_MAX_VALUE}) and no sign (a count, never text or an id)`;

/** The most a value may be for a declared name. */
export const maxValueOf = (config: SignalsConfig, name: string): number => config.get(name)?.max_value ?? DEFAULT_MAX_VALUE;
const overLimit = (max: number) =>
  `value is above this signal's limit of ${max}; a number that long can be an id. Only if the count itself is really that large, raise \`max_value\` for the name in ${CONFIG_FILE} (at most ${MAX_VALUE_CEILING}) in a reviewed PR: a raised limit lets longer numbers through`;

const PLAIN = new RegExp(`^(0|[1-9]\\d*)(\\.\\d{1,${MAX_DECIMALS}})?$`);
/**
 * A number within the hard bounds: finite, 0 or more, not negative zero, at most
 * MAX_VALUE_CEILING, at most MAX_DECIMALS decimal places, and whole when above DEFAULT_MAX_VALUE
 * (so at most eight digits in all, seven on a raised limit). Checked on the number itself (its
 * shortest decimal form), so the rule is the same however the number arrived. The per-name limit
 * is checked where the declaration is known (recordSignals, and the views).
 */
const validValue = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && !Object.is(v, -0) && v <= MAX_VALUE_CEILING && (v <= DEFAULT_MAX_VALUE || Number.isInteger(v)) && PLAIN.test(String(v));

/**
 * A `--value` flag as a number, or null. Plain decimal digits only, at most MAX_DECIMALS after
 * the point: no sign, exponent, hex, separators or trailing text. `Number()` would take several of those; nothing here is coerced.
 */
export function parseValueText(text: string): number | null {
  if (!/^(0|[1-9]\d{0,6})(\.\d{1,2})?$/.test(text)) return null;
  const n = Number(text);
  return validValue(n) ? n : null;
}

/** Check one record as a job sends it. Problems are prefixed by the caller; none repeats the input. */
export function parseSignal(raw: unknown): { signal: Signal } | { problems: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { problems: ['must be an object with name, period and value'] };
  const r = raw as Record<string, unknown>;
  const problems: string[] = [];
  if (Object.keys(r).some((k) => !(SIGNAL_KEYS as readonly string[]).includes(k))) {
    problems.push(`has a key the format does not allow (the only keys are ${SIGNAL_KEYS.join(', ')}): there is no field for free text`);
  }
  const name = nameProblem(r.name);
  if (name) problems.push(name);
  if (!granularityOf(r.period)) problems.push(PERIOD_HELP);
  if (!validValue(r.value)) problems.push(VALUE_HELP);
  if (r.unit !== undefined && !(UNITS as readonly unknown[]).includes(r.unit)) problems.push(`unit must be one of: ${UNITS.join(', ')}`);
  if (problems.length) return { problems };
  const unit = r.unit as Unit | undefined;
  return { signal: { name: r.name as string, period: r.period as string, value: (r.value as number) + 0, ...(unit && unit !== 'count' ? { unit } : {}) } };
}

/**
 * A `--file` batch: a JSON array of records (or one record). Throws SignalRefused naming every
 * problem by the record's position. Strict: a number written with an exponent is refused before
 * parsing, because once parsed it cannot be told from a plain one.
 */
export function parseBatch(text: string): Signal[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new SignalRefused(['the batch is not valid JSON: send an array of { name, period, value } records']);
  }
  // Outside strings, valid JSON has only punctuation, numbers and three literals: any other e/E is an exponent.
  const bare = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\b(?:true|false|null)\b/g, '');
  if (/[eE]/.test(bare)) throw new SignalRefused(['a number in the batch uses exponent notation; write it out in plain digits']);
  const list = Array.isArray(doc) ? doc : [doc];
  if (!list.length) throw new SignalRefused(['the batch is empty']);
  if (list.length > MAX_BATCH) throw new SignalRefused([`the batch has more than ${MAX_BATCH} records`]);
  const out: Signal[] = [];
  const problems: string[] = [];
  list.forEach((raw, i) => {
    const parsed = parseSignal(raw);
    if ('problems' in parsed) problems.push(...parsed.problems.map((p) => `record ${i + 1}: ${p}`));
    else out.push(parsed.signal);
  });
  if (problems.length) throw new SignalRefused(problems);
  return out;
}

export const signalPath = (s: { name: string; id: string }) => `signals/${s.name}/${s.id}.json`;
const RECORD_KEYS = ['id', 'by', 'at', ...SIGNAL_KEYS] as readonly string[];
/** Order written: by time, then by id. */
export const written = (a: SignalRecord, b: SignalRecord) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id);

/**
 * Every well-formed signal record on the bus, in the order written. A malformed file (hand-edited,
 * an unknown key, a name that would be refused today) is counted and skipped, never shown: it
 * must not take the report down, and its content is not repeated anywhere.
 */
export function readSignals(view: BusView): { records: SignalRecord[]; skipped: number } {
  const records: SignalRecord[] = [];
  let skipped = 0;
  for (const path of view.list('signals')) {
    try {
      const raw = view.readJson<Record<string, unknown>>(path);
      const parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? parseSignal(Object.fromEntries(Object.entries(raw).filter(([k]) => !['id', 'by', 'at'].includes(k)))) : null;
      if (
        !raw ||
        !parsed ||
        'problems' in parsed ||
        Object.keys(raw).some((k) => !RECORD_KEYS.includes(k)) ||
        typeof raw.id !== 'string' ||
        path !== signalPath({ name: parsed.signal.name, id: raw.id }) ||
        typeof raw.by !== 'string' ||
        !AGENT_ID.test(raw.by) ||
        typeof raw.at !== 'string' ||
        !Number.isFinite(Date.parse(raw.at))
      ) {
        skipped++;
        continue;
      }
      records.push({ id: raw.id, ...parsed.signal, by: raw.by, at: raw.at });
    } catch {
      skipped++;
    }
  }
  return { records: records.sort(written), skipped };
}

export const listSignals = (view: BusView): SignalRecord[] => readSignals(view).records;

/** The records the intake reads: declared names only, recorded in the last `sinceDays`, oldest first. */
export function recentSignals(records: SignalRecord[], config: SignalsConfig, now: number, sinceDays?: number): SignalRecord[] {
  const from = sinceDays === undefined ? -Infinity : now - sinceDays * 24 * 3_600_000;
  return records.filter((r) => config.has(r.name) && r.value <= maxValueOf(config, r.name) && Date.parse(r.at) >= from).sort(written);
}

/** A name keeps the granularity of its first record: the change is only ever between like periods. */
export function granularityOfName(own: SignalRecord[]): Granularity | null {
  return own.length ? granularityOf([...own].sort(written)[0]!.period) : null;
}

/** One name's value per period, the latest write winning, periods in order. Other granularities are left out. */
export function latestByPeriod(records: SignalRecord[], name: string): SignalRecord[] {
  const own = records.filter((r) => r.name === name).sort(written);
  const granularity = granularityOfName(own);
  const byPeriod = new Map<string, SignalRecord>();
  for (const r of own) if (granularityOf(r.period) === granularity) byPeriod.set(r.period, r);
  // Zero-padded and of one granularity, so text order is time order.
  return [...byPeriod.values()].sort((a, b) => a.period.localeCompare(b.period));
}

/** A number as the report prints it: at most two decimals, no trailing zeros. */
export const fmt = (n: number) => String(Math.round(n * 100) / 100);
const fmtPct = (n: number) => `${(Math.round(n * 10) / 10).toFixed(1)}%`;
/** A value with its unit: `120`, `4.5 hours`, `12%`. */
export const withUnit = (n: number, unit?: Unit) => (unit === 'percent' ? `${fmt(n)}%` : unit && unit !== 'count' ? `${fmt(n)} ${unit}` : fmt(n));

/**
 * One name's view from its records, or null when it has none. Pure. `quiet` is worked out only
 * when `now` is given: without it nothing is quiet, which is how recordSignals calls this.
 */
export function assessSignal(name: string, records: SignalRecord[], thresholds: SignalThresholds = {}, now?: number): SignalView | null {
  const periods = latestByPeriod(records, name);
  const latest = periods.at(-1);
  if (!latest) return null;
  // Like with like: a previous period counts only when it was recorded in the same unit.
  const before = periods.at(-2);
  const previous = before && (before.unit ?? 'count') === (latest.unit ?? 'count') ? before : undefined;
  const change = previous ? latest.value - previous.value : undefined;
  const changePct = previous && previous.value > 0 ? (change! / previous.value) * 100 : undefined;
  const flags: string[] = [];
  const t = thresholds;
  if (t.min !== undefined && latest.value < t.min) flags.push(`below the minimum of ${fmt(t.min)}`);
  if (t.max !== undefined && latest.value > t.max) flags.push(`above the maximum of ${fmt(t.max)}`);
  if (t.drop_pct !== undefined && changePct !== undefined && changePct <= -t.drop_pct) flags.push(`down ${fmtPct(-changePct)} since ${previous!.period} (limit ${fmt(t.drop_pct)}%)`);
  if (t.rise_pct !== undefined && changePct !== undefined && changePct >= t.rise_pct) flags.push(`up ${fmtPct(changePct)} since ${previous!.period} (limit ${fmt(t.rise_pct)}%)`);
  const quiet = now === undefined ? null : quietSince(latest.period, now);
  return {
    name,
    period: latest.period,
    value: latest.value,
    ...(latest.unit ? { unit: latest.unit } : {}),
    at: latest.at,
    ...(previous ? { previous: { period: previous.period, value: previous.value } } : {}),
    ...(change !== undefined ? { change } : {}),
    ...(changePct !== undefined ? { changePct } : {}),
    flags,
    ...(quiet ? { quiet } : {}),
  };
}

/**
 * One view per declared name that has a value: flagged or quiet ones first, then by name.
 * Undeclared names are never shown, and neither is a record above its name's limit (one written
 * before the limit existed, or by hand). With `now`, a name whose job has gone quiet is marked;
 * a declared name with no record has no view at all, so it is never quiet.
 */
export function assessSignals(all: SignalRecord[], config: SignalsConfig, now?: number): SignalView[] {
  const records = all.filter((r) => r.value <= maxValueOf(config, r.name));
  const views = [...config].map(([name, t]) => assessSignal(name, records, t, now)).filter((v): v is SignalView => v !== null);
  const first = (v: SignalView) => Number(v.flags.length > 0 || v.quiet !== undefined);
  return views.sort((a, b) => first(b) - first(a) || a.name.localeCompare(b.name));
}

/** The title of the warning event and of the report's to-watch line: the name and numbers only. */
export const flagTitle = (v: SignalView) => `signal ${v.name}: ${withUnit(v.value, v.unit)} for ${v.period}, ${v.flags.join('; ')}`;

/** The report's to-watch line for a quiet signal: the name and a period only. */
export const quietTitle = (v: SignalView) => `signal ${v.name}: quiet, no period since ${v.period}`;

/** One report line: the latest value, the change since the previous period, the flag when a threshold is crossed, and whether the job has gone quiet. */
export function signalLine(v: SignalView): string {
  const sign = (n: number) => (n > 0 ? '+' : '');
  const change =
    v.previous === undefined || v.change === undefined
      ? 'no earlier period to compare'
      : `${sign(v.change)}${withUnit(v.change, v.unit)}${v.changePct !== undefined ? ` (${sign(v.changePct)}${fmtPct(v.changePct)})` : ''} since ${v.previous.period}`;
  return `${v.name}: ${withUnit(v.value, v.unit)} for ${v.period}, ${change}${v.flags.length ? ` · FLAGGED: ${v.flags.join('; ')}` : ''}${
    v.quiet ? ` · QUIET: no period since ${v.period}, ${v.quiet.expected} is overdue (${v.quiet.missed} missed)` : ''
  }`;
}

/**
 * Keep signals on the bus, all in one transaction: every record is written or none is. Refused,
 * with nothing written, when a name is not declared, a value is above its name's limit, a name
 * and period appear twice in the batch, or a period's granularity differs from the one the name
 * already has. Each record's id ends in the period and the count of earlier writes of that name
 * and period, so ids cannot clash inside a batch; a path that is somehow taken throws, and the
 * files are counted before the transaction commits. A signal that turns
 * flagged logs one warning event in the same transaction; one that was already flagged, or a
 * correction of a period that already raised one, logs nothing more.
 */
export function recordSignals(
  repo: string,
  agent: Agent,
  signals: Signal[],
  config: SignalsConfig,
  opts: { now?: number } = {},
): { records: SignalRecord[]; warnings: OpsEvent[] } {
  const problems: string[] = [];
  const where = (i: number) => (signals.length > 1 ? `record ${i + 1}: ` : '');
  const seen = new Set<string>();
  const batchGranularity = new Map<string, Granularity>();
  signals.forEach((s, i) => {
    const checked = parseSignal(s);
    if ('problems' in checked) return void problems.push(...checked.problems.map((p) => where(i) + p));
    if (!config.has(s.name)) return void problems.push(`${where(i)}name is not declared under \`signals:\` in ${CONFIG_FILE}; declare it there in a reviewed PR first`);
    const max = maxValueOf(config, s.name);
    if (s.value > max) problems.push(where(i) + overLimit(max));
    const key = `${s.name} ${s.period}`;
    if (seen.has(key)) problems.push(`${where(i)}repeats a name and period already in this batch`);
    seen.add(key);
    const g = granularityOf(s.period)!;
    if ((batchGranularity.get(s.name) ?? g) !== g) problems.push(`${where(i)}mixes period granularities for one name; a name keeps one of day, week or month`);
    batchGranularity.set(s.name, batchGranularity.get(s.name) ?? g);
  });
  if (!signals.length) problems.push('nothing to record');
  if (problems.length) throw new SignalRefused(problems);

  const at = new Date(opts.now ?? Date.now()).toISOString();
  let records: SignalRecord[] = [];
  let warnings: OpsEvent[] = [];
  transact(repo, `signals: ${signals.length} recorded by ${agent.id}`, identityOf(agent), (view) => {
    const history = listSignals(view);
    const changes: Change[] = [];
    const late: string[] = [];
    const paths = new Set<string>();
    // Every file under signals/, well-formed or not: a record never lands on a path that is taken.
    const onBus = new Set(view.list('signals'));
    records = [];
    warnings = [];
    signals.forEach((s, i) => {
      const own = history.filter((r) => r.name === s.name);
      const kept = granularityOfName(own);
      if (kept && kept !== granularityOf(s.period)) return void late.push(`${where(i)}the name is recorded by ${kept}, and this period is not a ${kept}; a name keeps one granularity`);
      // Deterministic and unique: the period, then how many writes of this name and period came before.
      const nth = own.filter((r) => r.period === s.period).length;
      const record: SignalRecord = { id: `${stampOf(at)}-${agent.id}-${s.period}-${String(nth).padStart(4, '0')}`, ...s, by: agent.id, at };
      const path = signalPath(record);
      if (onBus.has(path) || paths.has(path)) throw new Error(`signal record ${i + 1} would overwrite a record already on the bus; nothing was written`);
      paths.add(path);
      const thresholds = config.get(s.name);
      const flagged = (upTo: SignalRecord[]) => (assessSignal(s.name, upTo, thresholds)?.flags.length ?? 0) > 0;
      // Was this period already reported as flagged by an earlier write? Then this is a correction, not news.
      const sorted = [...own].sort(written);
      const reportedBefore = sorted.some((r, n) => r.period === s.period && flagged(sorted.slice(0, n + 1)));
      const turned = !flagged(own) && !reportedBefore && flagged([...own, record]);
      history.push(record);
      records.push(record);
      changes.push({ path, content: JSON.stringify(record, null, 2) + '\n' });
      if (!turned) return;
      const e = newEvent(agent.id, { theater: 'business', severity: 'warning', title: flagTitle(assessSignal(s.name, history, thresholds)!).slice(0, 200) }, at);
      warnings.push(e.event);
      changes.push({ path: e.path, content: e.content });
    });
    if (late.length) throw new SignalRefused(late);
    // Loud, never silent: every signal has its own file, or nothing is written.
    if (paths.size !== signals.length || records.length !== signals.length) throw new Error(`signal record would write ${paths.size} file(s) for ${signals.length} record(s); nothing was written`);
    return changes;
  });
  return { records, warnings };
}
