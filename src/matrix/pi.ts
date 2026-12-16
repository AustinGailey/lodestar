/**
 * PI objective proposals, `lodestar pi propose` (decision 0022). A proposal is calculated from the
 * matrix alone: estimated capacity from past velocity, cost from calibrated effort, order from
 * WSJF. It decides nothing. A human selects or rejects it (`lodestar pi select|reject`), and that
 * decision is recorded in the same file.
 *
 * Everything here is pure or reads only `matrix/`: no bus, no network, no model. The same matrix,
 * day and flags give the same bytes. The heading is not applied: a proposal is the same for
 * everyone who runs it, and the human drops what is off course when selecting.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { EFFORT_POINTS, OPP_ID, Opportunity, PILLARS, day } from './schema.ts';
import { FEASIBILITY_FLOOR, rank, toilFactor } from './score.ts';
import { DEFAULT_WEEKS, MIN_SAMPLES, buildVelocity, calibrate } from './velocity.ts';
import { issueLine, nameText } from '../untrusted.ts';

export const PI_DIR = join('matrix', 'pis');
/** `PI-01` to `PI-99`, then `PI-100` on: one spelling per number, so a number is never taken twice. */
export const PI_ID = /^PI-(?:\d{2}|[1-9]\d{2,})$/;
export const PI_STATUSES = ['proposed', 'selected', 'rejected'] as const;
/** Why a ranked item is not in the proposal. */
export const NOT_FITTING_REASONS = ['capacity', 'dependency', 'feasibility', 'human-led', 'acceptance'] as const;
export type NotFittingReason = (typeof NOT_FITTING_REASONS)[number];
/** At most this many items are listed under `not_fitting`; the rest are counted. */
export const NOT_FITTING_LIMIT = 10;
/** The longest note a decision keeps. */
export const NOTE_MAX = 300;

const round2 = (n: number) => Math.round(n * 100) / 100;
const oppId = z.string().regex(OPP_ID);
const points = z.number().min(0);

export const PiItem = z.strictObject({
  id: oppId,
  wsjf: z.number().min(0),
  /** The raw estimate, `scores.effort`. */
  effort: z.union(EFFORT_POINTS.map((p) => z.literal(p)) as [z.ZodLiteral<1>, ...z.ZodLiteral<number>[]]),
  /** `calibrate().calibrated`: the estimate corrected by past estimate error. What counts against capacity. */
  cost: points,
  /** Where the correction came from (`type:build`, `pillar:governance`, `all`); `none`: the raw estimate was used. */
  basis: z.string().min(1),
  /** Already `selected` when the proposal was made: a commitment, not a proposal. */
  committed: z.boolean(),
  /**
   * The items of this proposal it waits on (decision 0029): every open dependency it has, each
   * earlier in `items`. Absent when it waits on none, and never on a committed item.
   */
  after: z.array(oppId).min(1).optional(),
});
export type PiItem = z.infer<typeof PiItem>;

export const Pi = z
  .strictObject({
    id: z.string().regex(PI_ID),
    status: z.enum(PI_STATUSES),
    proposed_on: day,
    weeks: z.number().int().min(1),
    /** Estimated capacity: an estimate from past velocity, never a promise. */
    capacity: z.strictObject({
      points_per_week: points,
      /** The velocity window, in weeks ending on `proposed_on`. */
      velocity_weeks: z.number().int().min(1),
      finished_items: z.number().int().min(0),
      finished_points: points,
      /** Weeks of the window in which nothing finished. */
      empty_weeks: z.number().int().min(0),
      /** `points_per_week` x `weeks`. */
      points,
      /** Cost of the committed items, which comes out of `points` first. */
      committed_points: points,
      /** Cost of the newly proposed items. */
      proposed_points: points,
    }),
    /** Why the estimate deserves less trust, or why nothing was proposed. Empty when there is nothing to say. */
    warnings: z.array(z.string()),
    objectives: z.array(
      z.strictObject({
        title: z.string().min(1),
        pillar: z.enum(PILLARS),
        items: z.array(oppId).min(1),
        points,
        cost_of_delay: points,
      }),
    ),
    items: z.array(PiItem),
    not_fitting: z.array(
      z.strictObject({
        id: oppId,
        reason: z.enum(NOT_FITTING_REASONS),
        /** For `dependency`: the ids it waits on. */
        blocked_by: z.array(z.string()).optional(),
      }),
    ),
    /** Items that did not fit and are not listed, because the list stops at `NOT_FITTING_LIMIT`. */
    not_fitting_omitted: z.number().int().min(0),
    /** The human's decision. Present exactly when the status is `selected` or `rejected`. */
    decision: z
      .strictObject({
        by: z.string().min(1),
        on: day,
        /** The items the human selected: a subset of `items`. Empty for a rejection. */
        items: z.array(oppId),
        note: z.string().max(NOTE_MAX),
      })
      .optional(),
  })
  .superRefine((p, ctx) => {
    if (p.status === 'proposed' && p.decision) ctx.addIssue({ code: 'custom', path: ['decision'], message: 'status "proposed" has no decision block' });
    if (p.status !== 'proposed' && !p.decision) ctx.addIssue({ code: 'custom', path: ['decision'], message: `status "${p.status}" requires a decision block (by, on, items, note)` });
    if (p.status === 'selected' && p.decision && p.decision.items.length === 0) ctx.addIssue({ code: 'custom', path: ['decision', 'items'], message: 'status "selected" requires at least one decided item' });
    if (p.status === 'rejected' && p.decision && p.decision.items.length > 0) ctx.addIssue({ code: 'custom', path: ['decision', 'items'], message: 'status "rejected" selects no item' });
  });
export type Pi = z.infer<typeof Pi>;

export const piNumber = (id: string): number => Number(id.slice('PI-'.length));
export const piIdOf = (n: number): string => `PI-${String(n).padStart(2, '0')}`;

/** The next free PI id: one past the highest number among `matrix/pis/PI-*.yaml` file names. */
export function nextPiId(fileNames: string[]): string {
  const taken = fileNames.flatMap((f) => (/^PI-(\d+)\.ya?ml$/.exec(f) ? [Number(/^PI-(\d+)\./.exec(f)![1])] : []));
  return piIdOf(Math.max(0, ...taken) + 1);
}

export interface ProposeOptions {
  id: string;
  /** The day the proposal is made, `YYYY-MM-DD` (UTC). Velocity is measured over the weeks ending on it. */
  date: string;
  /** Length of the PI in weeks. */
  weeks: number;
  velocityWeeks?: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The proposal for a PI of `weeks` weeks. Items already `selected` come first as commitments and
 * use capacity first. Then `scored` items in WSJF order, each taken when its cost fits what is
 * left. An item is proposed when it is feasible, has acceptance criteria, is not `human-led`, and
 * every dependency is done or already in this proposal's `items` (decision 0029). An item waiting
 * only on local `scored` or `selected` items is held back until all of them are taken, then placed
 * right after the last one, with `after` naming them; it pays its own cost. A dependency in another
 * project is not resolved here, so it blocks, as does any blocker that is not taken: such an item
 * is listed with reason `dependency` and every id it waits on. Nothing is proposed when velocity is
 * zero or the commitments already exceed capacity.
 */
export function buildProposal(opps: Opportunity[], { id, date, weeks, velocityWeeks = DEFAULT_WEEKS }: ProposeOptions): Pi {
  // The whole of `date` counts: work finished on that day is in the last week, whenever the command runs.
  const now = Date.parse(`${date}T00:00:00Z`) + 24 * 3600_000 - 1;
  const v = buildVelocity(opps, now, { weeks: velocityWeeks });
  const capacity = round2(v.pointsPerWeek * weeks);
  const emptyWeeks = v.buckets.filter((b) => b.items === 0).length;
  const ranked = rank(opps);
  const entry = (o: Opportunity, wsjf: number | null, committed: boolean): PiItem => {
    const c = calibrate(v, o.scores!.effort, { type: o.type, pillar: o.pillar });
    return { id: o.id, wsjf: wsjf ?? 0, effort: o.scores!.effort, cost: c.calibrated, basis: c.basis, committed };
  };

  const items: PiItem[] = ranked.filter((r) => r.opp.status === 'selected' && r.opp.agent_mode !== 'human-led').map((r) => entry(r.opp, r.wsjf, true));
  const committedPoints = round2(items.reduce((sum, i) => sum + i.cost, 0));

  const warnings: string[] = [];
  if (v.items < MIN_SAMPLES) warnings.push(`the velocity window holds ${plural(v.items, 'finished item')}, fewer than ${MIN_SAMPLES}: estimated capacity rests on very little history`);
  if (emptyWeeks * 2 >= v.weeks) warnings.push(`${emptyWeeks} of the ${plural(v.weeks, 'week')} in the velocity window have no finished work: estimated capacity is uneven`);
  const peak = v.buckets.reduce((best, b) => (b.points > best.points ? b : best), v.buckets[0]!);
  if (v.points > 0 && peak.points * 2 > v.points) warnings.push(`the week from ${peak.from} holds ${peak.points} of the ${v.points} finished points, more than half: estimated capacity leans on one week`);
  const zero = v.pointsPerWeek === 0;
  const over = !zero && committedPoints > capacity;
  if (zero) warnings.push(`no finished work in the last ${plural(v.weeks, 'week')}, so estimated capacity is 0 and nothing new is proposed. Try a longer window (--velocity-weeks), or select by hand`);
  if (over) warnings.push(`committed (already selected) items cost ${committedPoints} points, more than the estimated capacity of ${capacity}: nothing new is proposed`);

  // Every entry keeps its rank position, so `not_fitting` stays in WSJF order however items were held back.
  const listed: { at: number; entry: Pi['not_fitting'][number] }[] = [];
  const taken = new Set(items.map((i) => i.id));
  const byId = new Map(opps.map((o) => [o.id, o]));
  // A blocker that could still be taken into this proposal: a local, agent-workable scored or selected item.
  const chainable = (ref: string) => {
    const b = byId.get(ref);
    return !!b && (b.status === 'scored' || b.status === 'selected') && b.agent_mode !== 'human-led';
  };
  const held: { at: number; r: (typeof ranked)[number] }[] = [];
  let left = round2(capacity - committedPoints);
  /** The usual checks for an item whose dependencies are all done or taken. True when it was taken. */
  const place = (at: number, r: (typeof ranked)[number]): boolean => {
    const o = r.opp;
    if (o.scores!.feasibility < FEASIBILITY_FLOOR) listed.push({ at, entry: { id: o.id, reason: 'feasibility' } });
    else if (o.acceptance.length === 0) listed.push({ at, entry: { id: o.id, reason: 'acceptance' } });
    else {
      const item = entry(o, r.wsjf, false);
      if (zero || over || item.cost > left) listed.push({ at, entry: { id: o.id, reason: 'capacity' } });
      else {
        items.push(r.readiness.blockedBy.length ? { ...item, after: [...r.readiness.blockedBy] } : item);
        taken.add(o.id);
        left = round2(left - item.cost);
        return true;
      }
    }
    return false;
  };
  /** After an item is taken: place every held item whose blockers are now all taken, in WSJF order, cascading. */
  const release = () => {
    for (let i = 0; i < held.length; ) {
      const h = held[i]!;
      if (!h.r.readiness.blockedBy.every((ref) => taken.has(ref))) i++;
      else {
        held.splice(i, 1);
        if (place(h.at, h.r)) i = 0;
      }
    }
  };
  ranked.forEach((r, at) => {
    const o = r.opp;
    if (o.agent_mode === 'human-led') {
      // Never proposed and never counted, selected or not: it is a human's work on a human's schedule.
      if (o.status === 'scored' || o.status === 'selected') listed.push({ at, entry: { id: o.id, reason: 'human-led' } });
      return;
    }
    if (o.status !== 'scored') return;
    const blockedBy = r.readiness.blockedBy;
    if (blockedBy.length && !blockedBy.every(chainable)) listed.push({ at, entry: { id: o.id, reason: 'dependency', blocked_by: blockedBy } });
    else if (blockedBy.length && !blockedBy.every((ref) => taken.has(ref))) held.push({ at, r });
    else if (place(at, r)) release();
  });
  // Still held: a blocker was never taken (it did not fit, or the items wait on each other).
  for (const h of held) listed.push({ at: h.at, entry: { id: h.r.opp.id, reason: 'dependency', blocked_by: h.r.readiness.blockedBy } });
  const notFitting = listed.sort((a, b) => a.at - b.at).map((l) => l.entry);

  const delay = (o: Opportunity) => o.scores!.value + o.scores!.time_criticality + o.scores!.risk_reduction + toilFactor(o.scores!.toil_hours_per_week);
  const objectives = PILLARS.flatMap((pillar) => {
    const group = items.filter((i) => byId.get(i.id)!.pillar === pillar);
    if (!group.length) return [];
    return [
      {
        title: `${pillar}: ${group.map((i) => oneLine(byId.get(i.id)!.title)).join('; ')}`,
        pillar,
        items: group.map((i) => i.id),
        points: round2(group.reduce((sum, i) => sum + i.cost, 0)),
        cost_of_delay: round2(group.reduce((sum, i) => sum + delay(byId.get(i.id)!), 0)),
      },
    ];
  }).sort((a, b) => b.cost_of_delay - a.cost_of_delay || a.pillar.localeCompare(b.pillar));

  return Pi.parse({
    id,
    status: 'proposed',
    proposed_on: date,
    weeks,
    capacity: {
      points_per_week: v.pointsPerWeek,
      velocity_weeks: v.weeks,
      finished_items: v.items,
      finished_points: v.points,
      empty_weeks: emptyWeeks,
      points: capacity,
      committed_points: committedPoints,
      proposed_points: round2(items.filter((i) => !i.committed).reduce((sum, i) => sum + i.cost, 0)),
    },
    warnings,
    objectives,
    items,
    not_fitting: notFitting.slice(0, NOT_FITTING_LIMIT),
    not_fitting_omitted: Math.max(0, notFitting.length - NOT_FITTING_LIMIT),
  });
}

const HEADER = (p: Pi) =>
  [
    `# ${p.id}: a PI proposal, calculated by \`lodestar pi propose\` (matrix/README.md, "PI proposals").`,
    '# A proposal decides nothing. A human selects or rejects it: `lodestar pi select` / `lodestar pi reject`.',
    '# Capacity is estimated from past velocity. It is an estimate, never a promise.',
    '# The heading and its `exclude` are not applied here. Drop items with `--drop` when selecting.',
    '# `cost` is the raw `effort` corrected by past estimate error (`basis`; `none`: the raw estimate).',
  ].join('\n') + '\n';

/** The file's bytes. Key order is fixed by the schema, so the same proposal always renders the same. */
export function renderProposal(p: Pi): string {
  return HEADER(p) + YAML.stringify(p, { lineWidth: 0 });
}

/** A few lines for the terminal: what was proposed, against what, and every warning. */
export function describeProposal(p: Pi): string {
  const c = p.capacity;
  const fresh = p.items.filter((i) => !i.committed);
  const out = [
    `${p.id} (${plural(p.weeks, 'week')}, proposed on ${p.proposed_on})`,
    `  estimated capacity: ${c.points} points (${c.points_per_week} points/week over the last ${plural(c.velocity_weeks, 'week')}: ${plural(c.finished_items, 'finished item')}, ${c.finished_points} points, ${plural(c.empty_weeks, 'empty week')})`,
    `  committed (already selected): ${plural(p.items.length - fresh.length, 'item')}, ${c.committed_points} points`,
    `  proposed: ${plural(fresh.length, 'item')}, ${c.proposed_points} points${fresh.length ? `: ${fresh.map((i) => i.id).join(', ')}` : ''}`,
    ...(fresh.some((i) => i.after) ? [`  chained: ${fresh.flatMap((i) => (i.after ? [`${i.id} after ${i.after.join(', ')}`] : [])).join('; ')}`] : []),
    ...p.objectives.map((o) => `  objective: ${o.title} (${o.points} points)`),
    `  not fitting: ${p.not_fitting.length + p.not_fitting_omitted}${p.not_fitting.length ? ` (${p.not_fitting.map((n) => `${n.id} ${n.reason}`).join(', ')}${p.not_fitting_omitted ? `, and ${p.not_fitting_omitted} more` : ''})` : ''}`,
    ...p.warnings.map((w) => `  warning: ${w}`),
  ];
  return out.join('\n') + '\n';
}

export interface LoadedPi {
  file: string;
  pi: Pi;
}

/** Every file in `matrix/pis/`. A repo with no such directory has no PIs, and that is not an error. */
export function loadPis(repo: string): { pis: LoadedPi[]; errors: string[] } {
  const dir = join(repo, PI_DIR);
  const pis: LoadedPi[] = [];
  const errors: string[] = [];
  if (!existsSync(dir)) return { pis, errors };
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const where = nameText(`${PI_DIR}/${file}`);
    let raw: unknown;
    try {
      raw = YAML.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (e) {
      errors.push(`${where}: invalid YAML: ${(e as Error).message.split('\n')[0]}`);
      continue;
    }
    const parsed = Pi.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) errors.push(issueLine(where, issue));
      continue;
    }
    pis.push({ file, pi: parsed.data });
  }
  return { pis, errors };
}

/**
 * Structure only: the file is named after its id, no id is used twice, every item named is in the
 * matrix, objectives and the decision name only items of the proposal, and every `after` names an
 * item earlier in `items` (not itself). (The schema already
 * holds status and decision block together.) This cannot prove who decided: a decision block is
 * text in a file. That is checked in review (the review skill's Human decisions row).
 */
export function checkPis(pis: LoadedPi[], known: Iterable<string>): string[] {
  const have = new Set(known);
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const { file, pi } of pis) {
    const where = nameText(`${PI_DIR}/${file}`);
    if (file !== `${pi.id}.yaml`) errors.push(`${where}: filename must be ${pi.id}.yaml`);
    if (seen.has(pi.id)) errors.push(`${where}: duplicate id ${pi.id}`);
    seen.add(pi.id);
    const inProposal = new Set(pi.items.map((i) => i.id));
    if (inProposal.size !== pi.items.length) errors.push(`${where}: items lists an id twice`);
    for (const ref of new Set([...inProposal, ...pi.not_fitting.map((n) => n.id), ...pi.objectives.flatMap((o) => o.items), ...(pi.decision?.items ?? [])])) {
      if (!have.has(ref)) errors.push(`${where}: names ${ref}, which is not in the matrix`);
    }
    for (const o of pi.objectives) for (const ref of o.items) if (!inProposal.has(ref)) errors.push(`${where}: objective "${o.pillar}" names ${ref}, which is not in items`);
    for (const ref of pi.decision?.items ?? []) if (!inProposal.has(ref)) errors.push(`${where}: decision names ${ref}, which is not in items`);
    const position = new Map(pi.items.map((i, at) => [i.id, at]));
    pi.items.forEach((i, at) => {
      for (const ref of i.after ?? []) {
        if (ref === i.id) errors.push(`${where}: ${i.id} is after itself`);
        else if (!position.has(ref)) errors.push(`${where}: ${i.id} is after ${ref}, which is not in items`);
        else if (position.get(ref)! > at) errors.push(`${where}: ${i.id} is after ${ref}, which comes later in items`);
      }
    });
  }
  return errors;
}

/** C0 (tab and newline included), DEL, C1, zero-width, direction-changing and line/paragraph-separator characters. */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g;

/** Caller's text made safe to store and show: one line, no control or direction-changing characters, bounded. */
export function oneLine(text: string, max = NOTE_MAX): string {
  return text
    .replace(UNSAFE_TEXT, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Caller's text made safe to print, keeping its line breaks: CRLF and a lone CR become a newline,
 * every other character `oneLine` removes (tabs included) becomes a space, and trailing spaces go.
 * Not bounded unless `max` is given.
 */
export function multiLine(text: string, max = Infinity): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(UNSAFE_TEXT, ' ').trimEnd())
    .join('\n')
    .slice(0, max);
}

export interface DecideOptions {
  /** The human deciding. The caller has already checked that it is a registered human. */
  by: string;
  /** The day of the decision, `YYYY-MM-DD` (UTC). */
  on: string;
  note?: string;
  /** Select only these items of the proposal. */
  only?: string[];
  /** Select everything (or `only`) except these. */
  drop?: string[];
}

export type Selection = { ok: false; problems: string[] } | { ok: true; chosen: string[]; flip: string[]; piText: string };

/**
 * A human's selection of a proposal: which items are chosen, which of them flip from `scored` to
 * `selected`, and the PI file with the decision recorded. Refuses, with every reason, when the PI
 * is not `proposed`, when `only` or `drop` names an item that is not in the proposal, when nothing
 * is left, when a chosen item is no longer `scored` (a committed one: `selected`), lacks
 * acceptance criteria or is `human-led`, or when a chosen item is `after` one that is left out and
 * is not by now `done` or `selected` in the matrix (decision 0029). Nothing is written here.
 */
export function planSelection(piText: string, opps: Opportunity[], { by, on, note = '', only, drop = [] }: DecideOptions): Selection {
  const pi = Pi.parse(YAML.parse(piText));
  const problems: string[] = [];
  if (pi.status !== 'proposed') return { ok: false, problems: [`${pi.id} is ${pi.status}: only a proposed PI can be selected`] };
  const inProposal = new Map(pi.items.map((i) => [i.id, i]));
  for (const ref of new Set([...(only ?? []), ...drop])) if (!inProposal.has(ref)) problems.push(`${ref} is not in ${pi.id}'s items`);
  const chosen = pi.items.map((i) => i.id).filter((ref) => (!only || only.includes(ref)) && !drop.includes(ref));
  if (!problems.length && !chosen.length) problems.push(`nothing is left to select from ${pi.id}; \`lodestar pi reject\` records a rejection`);
  const byId = new Map(opps.map((o) => [o.id, o]));
  const flip: string[] = [];
  for (const ref of chosen) {
    const o = byId.get(ref);
    if (!o) problems.push(`${ref} is not in the matrix on this checkout`);
    else if (o.agent_mode === 'human-led') problems.push(`${ref} is human-led: it is not selected through a PI`);
    else if (o.acceptance.length === 0) problems.push(`${ref} has no acceptance criteria: add them first, or drop it`);
    else if (o.status === 'scored') flip.push(ref);
    else if (!(o.status === 'selected' && inProposal.get(ref)!.committed)) problems.push(`${ref} is ${o.status}, not scored: drop it (--drop ${ref})`);
    for (const blocker of inProposal.get(ref)?.after ?? []) {
      const status = byId.get(blocker)?.status;
      if (!chosen.includes(blocker) && status !== 'done' && status !== 'selected') problems.push(`${ref} comes after ${blocker} in ${pi.id}: keep ${blocker}, or drop ${ref} too (--drop ${ref})`);
    }
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, chosen, flip, piText: recordDecision(piText, 'selected', { by, on, items: chosen, note: oneLine(note) }) };
}

/** A human's rejection of a proposal: the PI file with the decision recorded. It touches no item. */
export function planRejection(piText: string, { by, on, note = '' }: Pick<DecideOptions, 'by' | 'on' | 'note'>): { ok: false; problems: string[] } | { ok: true; piText: string } {
  const pi = Pi.parse(YAML.parse(piText));
  if (pi.status !== 'proposed') return { ok: false, problems: [`${pi.id} is ${pi.status}: only a proposed PI can be rejected`] };
  return { ok: true, piText: recordDecision(piText, 'rejected', { by, on, items: [], note: oneLine(note) }) };
}

/** The PI file with its status changed and the decision block added. The header and every other line stay as written. */
function recordDecision(piText: string, status: 'selected' | 'rejected', decision: NonNullable<Pi['decision']>): string {
  const eol = piText.includes('\r\n') ? '\r\n' : '\n';
  const lines = piText.split(/\r?\n/);
  const at = lines.findIndex((l) => /^status:[ \t]*proposed[ \t]*$/.test(l));
  if (at < 0 || lines.some((l, i) => i !== at && /^status:/.test(l)) || lines.some((l) => /^decision:/.test(l))) throw new Error('the PI file has no single top-level `status: proposed` line; nothing was written');
  lines[at] = `status: ${status}`;
  const block = YAML.stringify({ decision }, { lineWidth: 0 }).trimEnd().split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out = [...lines, ...block, ''].join(eol);
  const parsed = Pi.safeParse(YAML.parse(out));
  if (!parsed.success) throw new Error(`the decided PI would be invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
  return out;
}

/**
 * The item's file with `status: scored` changed to `status: selected`, and nothing else: one line
 * differs, so no score, comment or wrapping moves. Throws when the file has no single top-level
 * `status: scored` line or the result would not be a valid item.
 */
export function selectItemText(text: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const hits = lines.flatMap((l, i) => (/^status:/.test(l) ? [i] : []));
  const m = hits.length === 1 ? /^status:[ \t]*(?:scored|'scored'|"scored")([ \t]*(?:#.*)?)$/.exec(lines[hits[0]!]!) : null;
  if (!m) throw new Error('the item file has no single top-level `status: scored` line');
  lines[hits[0]!] = `status: selected${m[1]}`;
  const out = lines.join(eol);
  const parsed = Opportunity.safeParse(YAML.parse(out));
  if (!parsed.success) throw new Error(`the selected item would be invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
  if (parsed.data.status !== 'selected') throw new Error('the item file did not end up selected');
  return out;
}
