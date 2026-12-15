/**
 * Velocity and estimate calibration, `lodestar velocity`: how many points finished per week, and
 * how far the estimates (`scores.effort`) were from what the work took (`actuals.effort`), overall
 * and by type and pillar. Pure: built from the matrix, so the CLI only loads files and prints.
 *
 * Whoever scores a new item (the Buddy) reads the same numbers through `calibrate`: the factor for
 * the item's type or pillar turns a raw effort guess into one corrected by past misses.
 */
import { EFFORT_POINTS, type Opportunity } from './schema.ts';

export const DEFAULT_WEEKS = 8;
/** A group needs this many finished items before its own factor is trusted over a wider one. */
export const MIN_SAMPLES = 3;

const WEEK_MS = 7 * 24 * 3600_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface WeekBucket {
  /** First UTC day of the 7-day bucket. Buckets end at `now`, so the last one is the past 7 days. */
  from: string;
  items: number;
  /** Actual points finished in the bucket. */
  points: number;
}

export interface ErrorStats {
  /** Finished items that have both an estimate and actuals. */
  n: number;
  estimated: number;
  actual: number;
  /** actual / estimated over the group: above 1 means the work runs over its estimates. */
  factor: number;
  /** Signed error of the totals, in percent: +25 means 25% more effort than estimated. */
  biasPct: number;
  /** Mean of each item's |actual - estimate| / estimate, in percent. Misses do not cancel here. */
  meanAbsErrorPct: number;
}

export interface Velocity {
  /** The UTC day the numbers were taken on. */
  today: string;
  weeks: number;
  /** Oldest first. */
  buckets: WeekBucket[];
  /** Actual points finished in the window. */
  points: number;
  items: number;
  pointsPerWeek: number;
  /** Null when no finished item has an estimate. */
  error: ErrorStats | null;
  byType: Record<string, ErrorStats>;
  byPillar: Record<string, ErrorStats>;
  minSamples: number;
}

interface Sample {
  type: string;
  pillar: string;
  estimate: number;
  actual: number;
}

function stats(samples: Sample[]): ErrorStats | null {
  if (!samples.length) return null;
  const estimated = samples.reduce((sum, s) => sum + s.estimate, 0);
  const actual = samples.reduce((sum, s) => sum + s.actual, 0);
  const abs = samples.reduce((sum, s) => sum + Math.abs(s.actual - s.estimate) / s.estimate, 0) / samples.length;
  return { n: samples.length, estimated: round2(estimated), actual: round2(actual), factor: round2(actual / estimated), biasPct: Math.round((actual / estimated - 1) * 100), meanAbsErrorPct: Math.round(abs * 100) };
}

function groupBy(samples: Sample[], key: 'type' | 'pillar'): Record<string, ErrorStats> {
  const groups = new Map<string, Sample[]>();
  for (const s of samples) groups.set(s[key], [...(groups.get(s[key]) ?? []), s]);
  return Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, group]) => [name, stats(group)!]));
}

/**
 * Points per week over the last `weeks` 7-day buckets ending at `now`, and estimate error over
 * every finished item. An item whose `completed_at` is not a date, or is in the future, still
 * counts toward estimate error but lands in no week.
 */
export function buildVelocity(opps: Opportunity[], now: number, { weeks = DEFAULT_WEEKS } = {}): Velocity {
  const done = opps.filter((o) => o.status === 'done' && o.actuals);
  const buckets: WeekBucket[] = Array.from({ length: weeks }, (_, i) => ({ from: dayOf(now - (weeks - i) * WEEK_MS + 24 * 3600_000), items: 0, points: 0 }));
  for (const o of done) {
    const at = Date.parse(o.actuals!.completed_at);
    if (Number.isNaN(at) || at > now) continue;
    const back = Math.floor((now - at) / WEEK_MS);
    const bucket = buckets[weeks - 1 - back];
    if (!bucket) continue;
    bucket.items += 1;
    bucket.points = round2(bucket.points + o.actuals!.effort);
  }
  const points = round2(buckets.reduce((sum, b) => sum + b.points, 0));
  const samples: Sample[] = done.filter((o) => o.scores).map((o) => ({ type: o.type, pillar: o.pillar, estimate: o.scores!.effort, actual: o.actuals!.effort }));
  return {
    today: dayOf(now),
    weeks,
    buckets,
    points,
    items: buckets.reduce((sum, b) => sum + b.items, 0),
    pointsPerWeek: round2(points / weeks),
    error: stats(samples),
    byType: groupBy(samples, 'type'),
    byPillar: groupBy(samples, 'pillar'),
    minSamples: MIN_SAMPLES,
  };
}

export interface Calibration {
  /** The raw estimate that was asked about. */
  effort: number;
  factor: number;
  /** Which history the factor came from: `type:build`, `pillar:golden-path`, `all`, or `none` (too little history). */
  basis: string;
  samples: number;
  /** effort × factor, unrounded to the scale. */
  calibrated: number;
  /** The point on the effort scale nearest `calibrated`: what to write in `scores.effort`. */
  suggested: number;
}

/**
 * Correct a raw effort guess by past estimate error. Uses the item's type when that has at least
 * `MIN_SAMPLES` finished items, else its pillar, else everything finished, else leaves it alone.
 */
export function calibrate(v: Velocity, effort: number, { type, pillar }: { type?: string; pillar?: string } = {}): Calibration {
  const candidates: [string, ErrorStats | null | undefined][] = [
    [`type:${type}`, type ? v.byType[type] : undefined],
    [`pillar:${pillar}`, pillar ? v.byPillar[pillar] : undefined],
    ['all', v.error],
  ];
  const [basis, used] = candidates.find(([, s]) => s && s.n >= v.minSamples) ?? ['none', null];
  const factor = used?.factor ?? 1;
  const calibrated = round2(effort * factor);
  // Nearest point on the scale; a tie goes to the larger one, since running over costs more than running under.
  const suggested = EFFORT_POINTS.reduce<number>((best, p) => (Math.abs(p - calibrated) <= Math.abs(best - calibrated) ? p : best), EFFORT_POINTS[0]);
  return { effort, factor, basis, samples: used?.n ?? 0, calibrated, suggested };
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

const signed = (n: number) => `${n > 0 ? '+' : ''}${n}%`;

/** "estimate 5 -> 6.5 (x1.3 from type:build, 4 items): use 5" */
export function calibrationLine(c: Calibration): string {
  if (c.basis === 'none') return `estimate ${c.effort}: too little history to correct it, use ${c.suggested}`;
  return `estimate ${c.effort} -> ${c.calibrated} (x${c.factor} from ${c.basis}, ${c.samples} item${c.samples === 1 ? '' : 's'}): use ${c.suggested}`;
}

/** Plain text for the terminal. */
export function renderVelocity(v: Velocity): string {
  const out: string[] = [];
  out.push(
    `VELOCITY (last ${v.weeks} week${v.weeks === 1 ? '' : 's'}, to ${v.today})\n` +
      `  ${v.pointsPerWeek} points/week (${v.points} points, ${v.items} item${v.items === 1 ? '' : 's'})\n` +
      table([['  WEEK FROM', 'ITEMS', 'POINTS'], ...v.buckets.map((b) => [`  ${b.from}`, String(b.items), String(b.points)])]),
  );
  if (!v.error) {
    out.push('ESTIMATE ERROR\n  No finished item has both an estimate and actuals yet.');
  } else {
    const row = (name: string, s: ErrorStats) => [`  ${name}`, String(s.n), String(s.estimated), String(s.actual), `x${s.factor}`, signed(s.biasPct), `${s.meanAbsErrorPct}%`];
    out.push(
      `ESTIMATE ERROR (actual vs estimated effort; a factor from fewer than ${v.minSamples} items is not used to calibrate)\n` +
        table([
          ['  GROUP', 'N', 'ESTIMATED', 'ACTUAL', 'FACTOR', 'BIAS', 'MEAN ABS ERROR'],
          row('all', v.error),
          ...Object.entries(v.byType).map(([name, s]) => row(`type:${name}`, s)),
          ...Object.entries(v.byPillar).map(([name, s]) => row(`pillar:${name}`, s)),
        ]),
    );
  }
  return out.join('\n\n') + '\n';
}
