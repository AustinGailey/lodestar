/**
 * Sprint files and their burndown, `lodestar sprint draft|accept|burndown` (decision 0023).
 *
 * A sprint file (`matrix/sprints/SPRINT-NN.yaml`) is a plan: a start day, an end day and the items
 * in scope. Anyone may draft one; only a human accepts it, and accepting changes no item. Nothing
 * in the file says what is finished.
 *
 * The burndown is worked out, never tallied: an item's points are its `scores.effort` in the item
 * file at a commit, and the day it finished is the day of the commit, on that commit's
 * first-parent history, that set its file to `status: done`. The same sprint file, commit and
 * `--date` give the same output. No bus, no network, no model, and nothing is written.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { git } from '../git.ts';
import { MAX_ITEM_BYTES, readerEnv } from './external.ts';
import { refProblem } from './index.ts';
import { NOTE_MAX, oneLine } from './pi.ts';
import { OPP_ID, Opportunity, day } from './schema.ts';
import { issueLine, nameText } from '../untrusted.ts';

export const SPRINT_DIR = join('matrix', 'sprints');
/** `SPRINT-01` to `SPRINT-99`, then `SPRINT-100` on: one spelling per number. */
export const SPRINT_ID = /^SPRINT-(?:\d{2}|[1-9]\d{2,})$/;
export const SPRINT_STATUSES = ['draft', 'accepted'] as const;
/** The longest sprint, in days, first and last day included. */
export const MAX_SPRINT_DAYS = 92;
export const MAX_SPRINT_ITEMS = 100;
export const GOAL_MAX = 200;
/** Width of the bar in the text rendering, in characters, for the whole scope. */
export const BAR_WIDTH = 40;

const DAY_MS = 24 * 3600_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** Text a file may hold where it will be shown: already one line, with nothing to strip. */
const shown = (max: number) => z.string().max(max).refine((s) => s === oneLine(s, max), 'must be one line with no control or direction-changing characters');

export const Sprint = z
  .strictObject({
    id: z.string().regex(SPRINT_ID),
    status: z.enum(SPRINT_STATUSES),
    /** First day of the sprint (UTC). */
    start: day,
    /** Last day of the sprint (UTC); the whole day counts. */
    end: day,
    goal: shown(GOAL_MAX).optional(),
    /** The scope. Points and finish days are never written here: the burndown reads them from git. */
    items: z.array(z.string().regex(OPP_ID)).min(1).max(MAX_SPRINT_ITEMS),
    /** The human's acceptance. Present exactly when the status is `accepted`. */
    decision: z.strictObject({ by: shown(100).min(1), on: day, note: shown(NOTE_MAX) }).optional(),
  })
  .superRefine((s, ctx) => {
    const days = sprintDays(s.start, s.end);
    if (days < 1) ctx.addIssue({ code: 'custom', path: ['end'], message: 'end is before start' });
    else if (days > MAX_SPRINT_DAYS) ctx.addIssue({ code: 'custom', path: ['end'], message: `a sprint is at most ${MAX_SPRINT_DAYS} days` });
    if (new Set(s.items).size !== s.items.length) ctx.addIssue({ code: 'custom', path: ['items'], message: 'items lists an id twice' });
    if (s.status === 'draft' && s.decision) ctx.addIssue({ code: 'custom', path: ['decision'], message: 'status "draft" has no decision block' });
    if (s.status === 'accepted' && !s.decision) ctx.addIssue({ code: 'custom', path: ['decision'], message: 'status "accepted" requires a decision block (by, on, note)' });
  });
export type Sprint = z.infer<typeof Sprint>;

/** Days from `start` to `end`, both included. Below 1 when `end` is before `start`; NaN for a day that is not one. */
export function sprintDays(start: string, end: string): number {
  return Math.round((dayMs(end) - dayMs(start)) / DAY_MS) + 1;
}

/** The next free sprint id: one past the highest number among `matrix/sprints/SPRINT-*.yaml` file names. */
export function nextSprintId(fileNames: string[]): string {
  const taken = fileNames.flatMap((f) => {
    const m = /^SPRINT-(\d+)\.ya?ml$/.exec(f);
    return m ? [Number(m[1])] : [];
  });
  return `SPRINT-${String(Math.max(0, ...taken) + 1).padStart(2, '0')}`;
}

// ── Drafting and accepting ─────────────────────────────────────────────────────────────────────

export interface DraftOptions {
  id: string;
  start: string;
  end: string;
  items: string[];
  goal?: string;
}

/**
 * A draft sprint. Refuses, with every reason, dates that do not make a sprint, an id that is not
 * an item id or is given twice, and an item that is not in the matrix, has no estimate, or is
 * already finished or rejected. Nothing is written here, and a draft decides nothing.
 */
export function planDraft(opps: Opportunity[], { id, start, end, items, goal = '' }: DraftOptions): { ok: false; problems: string[] } | { ok: true; sprint: Sprint; text: string } {
  const problems: string[] = [];
  const days = sprintDays(start, end);
  if (!day.safeParse(start).success || !day.safeParse(end).success) problems.push('--start and --end take a real day like 2027-01-04');
  else if (days < 1) problems.push('--end is before --start');
  else if (days > MAX_SPRINT_DAYS) problems.push(`a sprint is at most ${MAX_SPRINT_DAYS} days`);
  if (!items.length) problems.push('a sprint needs at least one item (--items OPP-0001,OPP-0002)');
  if (items.length > MAX_SPRINT_ITEMS) problems.push(`a sprint holds at most ${MAX_SPRINT_ITEMS} items`);
  if (items.some((ref) => !OPP_ID.test(ref))) problems.push('--items takes item ids like OPP-0001, separated by commas');
  else {
    const byId = new Map(opps.map((o) => [o.id, o]));
    const seen = new Set<string>();
    for (const ref of items) {
      const o = byId.get(ref);
      if (seen.has(ref)) problems.push(`${ref} is listed twice`);
      else if (!o) problems.push(`${ref} is not in the matrix on this checkout`);
      else if (!o.scores) problems.push(`${ref} has no estimate (it is ${o.status}): score it first`);
      else if (o.status === 'done' || o.status === 'rejected') problems.push(`${ref} is ${o.status}: there is nothing left to burn down`);
      seen.add(ref);
    }
  }
  if (problems.length) return { ok: false, problems };
  const line = oneLine(goal, GOAL_MAX);
  const sprint = Sprint.parse({ id, status: 'draft', start, end, ...(line ? { goal: line } : {}), items });
  return { ok: true, sprint, text: renderSprint(sprint) };
}

const HEADER = (s: Sprint) =>
  [
    `# ${s.id}: a sprint plan (matrix/README.md, "Sprints and burndown").`,
    '# A draft decides nothing. A human accepts it: `lodestar sprint accept`. Accepting changes no item.',
    '# Nothing here says what is finished: `lodestar sprint burndown` reads that from git history.',
  ].join('\n') + '\n';

/** The file's bytes. Key order is fixed by the schema, so the same sprint always renders the same. */
export function renderSprint(s: Sprint): string {
  return HEADER(s) + YAML.stringify(s, { lineWidth: 0 });
}

/**
 * A human's acceptance of a draft: the sprint file with its status line changed and the decision
 * block added. The header and every other line stay as written. It touches no item.
 */
export function planAcceptance(text: string, { by, on, note = '' }: { by: string; on: string; note?: string }): { ok: false; problems: string[] } | { ok: true; text: string } {
  const sprint = Sprint.parse(YAML.parse(text));
  if (sprint.status !== 'draft') return { ok: false, problems: [`${sprint.id} is ${sprint.status}: only a draft sprint can be accepted`] };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^status:[ \t]*draft[ \t]*$/.test(l));
  if (at < 0 || lines.some((l, i) => i !== at && /^status:/.test(l)) || lines.some((l) => /^decision:/.test(l))) return { ok: false, problems: ['the sprint file has no single top-level `status: draft` line'] };
  lines[at] = 'status: accepted';
  const block = YAML.stringify({ decision: { by: oneLine(by, 100), on, note: oneLine(note) } }, { lineWidth: 0 }).trimEnd().split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out = [...lines, ...block, ''].join(eol);
  const parsed = Sprint.safeParse(YAML.parse(out));
  if (!parsed.success) return { ok: false, problems: [`the accepted sprint would be invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`] };
  return { ok: true, text: out };
}

// ── Loading and validating ─────────────────────────────────────────────────────────────────────

export interface LoadedSprint {
  file: string;
  sprint: Sprint;
}

/** Every file in `matrix/sprints/`. A repo with no such directory has no sprints, and that is not an error. */
export function loadSprints(repo: string): { sprints: LoadedSprint[]; errors: string[] } {
  const dir = join(repo, SPRINT_DIR);
  const sprints: LoadedSprint[] = [];
  const errors: string[] = [];
  if (!existsSync(dir)) return { sprints, errors };
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const where = nameText(`${SPRINT_DIR}/${file}`);
    let raw: unknown;
    try {
      raw = YAML.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (e) {
      errors.push(`${where}: invalid YAML: ${(e as Error).message.split('\n')[0]}`);
      continue;
    }
    const parsed = Sprint.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) errors.push(issueLine(where, issue));
      continue;
    }
    sprints.push({ file, sprint: parsed.data });
  }
  return { sprints, errors };
}

/**
 * Structure only: the file is named after its id, no id is used twice, and every item is in the
 * matrix. (The schema already holds dates, status and decision block together.) It cannot prove
 * who accepted: a decision block is text in a file. That is checked in review.
 */
export function checkSprints(sprints: LoadedSprint[], known: Iterable<string>): string[] {
  const have = new Set(known);
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const { file, sprint } of sprints) {
    const where = nameText(`${SPRINT_DIR}/${file}`);
    if (file !== `${sprint.id}.yaml`) errors.push(`${where}: filename must be ${sprint.id}.yaml`);
    if (seen.has(sprint.id)) errors.push(`${where}: duplicate id ${sprint.id}`);
    seen.add(sprint.id);
    for (const ref of sprint.items) if (!have.has(ref)) errors.push(`${where}: names ${ref}, which is not in the matrix`);
  }
  return errors;
}

// ── History ────────────────────────────────────────────────────────────────────────────────────

/** What git says about one item at a commit. */
export interface ItemHistory {
  id: string;
  /** `scores.effort` in the item file at the commit; null when the item has no estimate there. */
  points: number | null;
  /** The UTC day of the commit that set the file to `status: done`; null while it is not done. */
  doneOn: string | null;
}

export interface History {
  /** The commit everything was read at. */
  commit: string;
  /** The clone is shallow: a finish day can be later than the real one, because older commits are missing. */
  shallow: boolean;
  items: ItemHistory[];
}

/** A refusal to read history, with a message that holds no caller text. */
export class HistoryError extends Error {}

/**
 * Reads each item's estimate and finish day from git, at `ref` (a branch, a tag or `HEAD`).
 *
 * The finish day is found on the first-parent history of the commit, among the commits that
 * changed the item's file: going back from the newest, as long as the file says `done`, the oldest
 * of that run is the commit that finished it (on `main`, the merge of its PR), and that commit's
 * committer date, in UTC, is the day. An item that was reopened and finished again finishes on the
 * later day. A file that is missing, too large or not a valid item at a commit is not done there.
 *
 * Every git command runs with `readerEnv` and the repository named outright (`GIT_DIR`), so an
 * inherited `GIT_DIR`, object directory or injected config cannot send the read anywhere else, and
 * with replace refs off, so the history read is the one that was committed. No shell, no network.
 */
export function readHistory(repo: string, ref: string, ids: string[]): History {
  if (refProblem(ref)) throw new HistoryError('--ref takes a plain branch or tag name, or HEAD');
  if (ids.some((id) => !OPP_ID.test(id))) throw new HistoryError('an item id looks like OPP-0001');
  let run: (args: string[], raw?: boolean) => string;
  let commit: string;
  try {
    const gitDir = git(repo, ['rev-parse', '--absolute-git-dir'], { env: readerEnv(process.env), exactEnv: true });
    const pinned = { env: readerEnv(process.env, gitDir), exactEnv: true };
    run = (args, raw = false) => git(repo, ['--no-replace-objects', ...args], { ...pinned, raw });
    commit = run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  } catch {
    throw new HistoryError('that ref is not a commit in this repository');
  }
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new HistoryError('that ref is not a commit in this repository');

  /** The item as its file reads at a commit; null when it is not there, too large or not that item. */
  const itemAt = (at: string, id: string): Opportunity | null => {
    const blob = `${at}:matrix/opportunities/${id}.yaml`;
    try {
      const size = Number(run(['cat-file', '-s', blob]));
      if (!Number.isFinite(size) || size > MAX_ITEM_BYTES) return null;
      const parsed = Opportunity.safeParse(YAML.parse(run(['cat-file', 'blob', blob], true)));
      return parsed.success && parsed.data.id === id ? parsed.data : null;
    } catch {
      return null;
    }
  };

  const items = ids.map((id): ItemHistory => {
    const now = itemAt(commit, id);
    if (!now) throw new HistoryError(`${id} is not a valid item at commit ${commit.slice(0, 12)}`);
    const points = now.scores?.effort ?? null;
    if (now.status !== 'done') return { id, points, doneOn: null };
    let touched: string[];
    try {
      touched = run(['log', '--first-parent', '--format=%H %ct', commit, '--', `matrix/opportunities/${id}.yaml`]).split('\n').filter(Boolean);
    } catch {
      throw new HistoryError(`the history of ${id} could not be read`);
    }
    let finished: number | null = null;
    for (const line of touched) {
      const m = /^([0-9a-f]{40,64}) (\d+)$/.exec(line);
      if (!m || itemAt(m[1]!, id)?.status !== 'done') break;
      finished = Number(m[2]);
    }
    if (finished === null) throw new HistoryError(`the history of ${id} could not be read`);
    return { id, points, doneOn: dayOf(finished * 1000) };
  });

  let shallow = false;
  try {
    shallow = run(['rev-parse', '--is-shallow-repository']) === 'true';
  } catch {
    shallow = false;
  }
  return { commit, shallow, items };
}

// ── The burndown ───────────────────────────────────────────────────────────────────────────────

export interface Burndown {
  id: string;
  status: Sprint['status'];
  start: string;
  end: string;
  /** The day the burndown is read on (UTC). Days after it have no value yet. */
  as_of: string;
  /** The commit the estimates and finish days were read at. */
  commit: string;
  /** Sum of the items' estimates. */
  scope_points: number;
  /** Points left at the end of `as_of` (at the end of the sprint, once it is over). */
  remaining_points: number;
  days: {
    day: string;
    /** Points not finished by the end of this day; null for a day after `as_of`. */
    remaining: number | null;
    /** The straight line from the whole scope before the first day to nothing at the end of the last. */
    ideal: number;
  }[];
  items: {
    id: string;
    points: number;
    /** The day git says it finished; null while it is open or finished after `as_of`. */
    done_on: string | null;
  }[];
  notes: string[];
}

/**
 * Points remaining per day of the sprint, from what git said about each item. Pure: the same
 * sprint, history and `asOf` give the same result. An item counts as finished from the day of its
 * finishing commit on; one finished before the sprint started never counts against a day.
 */
export function buildBurndown(sprint: Sprint, history: History, asOf: string): Burndown {
  const known = new Map(history.items.map((h) => [h.id, h]));
  const notes: string[] = [];
  const items = sprint.items.map((id) => {
    const h = known.get(id);
    if (!h) throw new HistoryError(`the history of ${id} was not read`);
    return { id, points: h.points ?? 0, done_on: h.doneOn !== null && h.doneOn <= asOf ? h.doneOn : null };
  });
  const scope = round2(items.reduce((sum, i) => sum + i.points, 0));
  const left = (d: string) => round2(items.reduce((sum, i) => sum + (i.done_on !== null && i.done_on <= d ? 0 : i.points), 0));
  const n = sprintDays(sprint.start, sprint.end);
  const days = Array.from({ length: n }, (_, i) => {
    const d = dayOf(dayMs(sprint.start) + i * DAY_MS);
    return { day: d, remaining: d <= asOf ? left(d) : null, ideal: round2(scope * (1 - (i + 1) / n)) };
  });

  if (sprint.status === 'draft') notes.push('this sprint is a draft: no human has accepted it');
  if (asOf < sprint.start) notes.push('the sprint has not started');
  const unestimated = sprint.items.filter((id) => known.get(id)!.points === null);
  if (unestimated.length) notes.push(`${unestimated.join(', ')}: no estimate, counted as 0 points`);
  const early = items.filter((i) => i.done_on !== null && i.done_on < sprint.start);
  if (early.length) notes.push(`${early.map((i) => i.id).join(', ')}: finished before the sprint started`);
  const late = items.filter((i) => i.done_on !== null && i.done_on > sprint.end);
  if (late.length) notes.push(`${late.map((i) => i.id).join(', ')}: finished after the sprint ended`);
  if (history.shallow) notes.push('this clone is shallow: a finish day can be later than the real one. Fetch the full history for exact days');

  return {
    id: sprint.id,
    status: sprint.status,
    start: sprint.start,
    end: sprint.end,
    as_of: asOf,
    commit: history.commit,
    scope_points: scope,
    remaining_points: left(asOf < sprint.end ? asOf : sprint.end),
    days,
    items,
    notes,
  };
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

/** Plain text for the terminal: one row per day of the sprint, then the items. */
export function renderBurndown(b: Burndown, sprint?: Pick<Sprint, 'goal' | 'decision'>): string {
  const bar = (points: number) => '#'.repeat(b.scope_points > 0 ? Math.round((points / b.scope_points) * BAR_WIDTH) : 0);
  const who = sprint?.decision ? `accepted by ${oneLine(sprint.decision.by, 100)} on ${sprint.decision.on}` : b.status;
  const out = [
    `${b.id} BURNDOWN (${b.start} to ${b.end}, ${plural(b.days.length, 'day')}; ${who})`,
    ...(sprint?.goal ? [`  goal: ${oneLine(sprint.goal, GOAL_MAX)}`] : []),
    `  scope: ${plural(b.items.length, 'item')}, ${b.scope_points} points; remaining on ${b.as_of}: ${b.remaining_points} points`,
    `  read from git history at commit ${b.commit.slice(0, 12)}: nothing here is tallied by hand`,
    table([['  DAY', 'REMAINING', 'IDEAL', ''], ...b.days.map((d) => [`  ${d.day}`, d.remaining === null ? '-' : String(d.remaining), String(d.ideal), d.remaining === null ? '' : bar(d.remaining)])]),
    table([['  ITEM', 'POINTS', 'FINISHED'], ...b.items.map((i) => [`  ${i.id}`, String(i.points), i.done_on ?? '-'])]),
    ...b.notes.map((n) => `  note: ${n}`),
  ];
  return out.join('\n') + '\n';
}
