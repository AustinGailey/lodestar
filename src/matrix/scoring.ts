/**
 * Scoring a candidate (`lodestar score OPP-XXXX --from FILE`). Whoever scores writes a proposal:
 * for each of the five dimensions a score, one line of why, a confidence and the evidence behind
 * it. `decide` then does one of three things, and never a mix: it applies all five scores with
 * their rationale, it asks (one question per uncertain dimension, nothing written to the item), or
 * it rejects a malformed proposal. Everything here is pure: the CLI reads the repo and the bus and
 * passes the facts in.
 *
 * Scoring moves `candidate -> scored` and nothing else. It never selects, never claims, and never
 * touches the heading or the automation level; who may pick a scored item is still decided by
 * `next` (the heading's filters and `exclude`, the feasibility floor, the `select` check, the cap).
 */
import YAML from 'yaml';
import { z } from 'zod';
import type { Message } from '../bus/messages.ts';
import { EFFORT_POINTS, OPP_ID, Opportunity } from './schema.ts';
import { SCORE_KEYS, type ScoreKey } from './rationale.ts';

export const CONFIDENCES = ['high', 'medium', 'low'] as const;

const line = z.string().refine((s) => s.trim().length > 0, 'must not be empty');
const dimension = {
  /** One line: why this score and not a neighbouring one. Becomes the item's `rationale` entry. */
  why: line,
  confidence: z.enum(CONFIDENCES),
  /** What the score rests on: a path in this repo, `OPP-0007`, `pr:#12`, `issue:#12`, `bus:<message id>`. */
  evidence: z.array(z.string()).default([]),
  /** For an uncertain dimension: what the scorer needs to know. Goes into the question. */
  question: line.optional(),
};
const Rating = z.strictObject({ score: z.number().int().min(1).max(10), ...dimension });
const Effort = z.strictObject({
  score: z.union(EFFORT_POINTS.map((p) => z.literal(p)) as [z.ZodLiteral<1>, ...z.ZodLiteral<number>[]]),
  /** The scorer's own guess in points, before `lodestar velocity --estimate` corrects it. */
  raw: z.number().positive(),
  /** Required when `score` is not the point velocity suggests for `raw`: why it differs. */
  deviation_reason: line.optional(),
  ...dimension,
});

export const ScoreProposal = z.strictObject({
  value: Rating,
  time_criticality: Rating,
  risk_reduction: Rating,
  feasibility: Rating,
  effort: Effort,
  toil_hours_per_week: z.number().min(0).optional(),
});
export type ScoreProposal = z.infer<typeof ScoreProposal>;

/** Dimensions whose score must rest on at least one piece of evidence: they are the ones a guess gets wrong. */
export const EVIDENCE_REQUIRED: readonly ScoreKey[] = ['feasibility', 'effort'];

export type RefForm = 'opp' | 'pr' | 'issue' | 'bus' | 'path';

/** Which known form an evidence ref has, by its shape alone; null when it has none. */
export function refForm(ref: string): RefForm | null {
  if (OPP_ID.test(ref)) return 'opp';
  if (/^pr:#[1-9]\d*$/.test(ref)) return 'pr';
  if (/^issue:#[1-9]\d*$/.test(ref)) return 'issue';
  if (/^bus:[\w-]+$/.test(ref)) return 'bus';
  // A path inside the repo: relative, no `..`, no scheme, nothing a shell or a URL would read differently.
  if (/^[\w.@-]+(\/[\w.@-]+)*\/?$/.test(ref) && !ref.split('/').includes('..') && !ref.split('/').includes('.')) return 'path';
  return null;
}

export interface DecideContext {
  /** The point `lodestar velocity --estimate <raw>` suggests for this item's type and pillar. */
  effortSuggestion: number;
  /** Does this ref (already of a known form) point at something real: a file here, an item, a bus message? */
  refExists: (ref: string, form: RefForm) => boolean;
}

export interface Uncertain {
  dimension: ScoreKey;
  /** Why the dimension is uncertain, in words fit for the question. */
  reason: string;
}

export type Decision =
  | { kind: 'invalid'; problems: string[] }
  | { kind: 'ask'; uncertain: Uncertain[] }
  | { kind: 'apply'; scores: Record<ScoreKey, number> & { toil_hours_per_week?: number }; rationale: Record<ScoreKey, string> };

/**
 * Apply, ask or reject. A dimension is uncertain when its confidence is `low`, when it is
 * feasibility or effort and cites no evidence, or when it is effort, differs from the velocity
 * suggestion and gives no `deviation_reason`. One uncertain dimension means no score is written.
 * An evidence ref of no known form, or one that points at nothing, makes the proposal invalid: that
 * is a mistake to fix, not a question for someone else.
 */
export function decide(proposal: ScoreProposal, ctx: DecideContext): Decision {
  const problems: string[] = [];
  const uncertain: Uncertain[] = [];
  for (const k of SCORE_KEYS) {
    const d = proposal[k];
    for (const ref of d.evidence) {
      const form = refForm(ref);
      if (!form) problems.push(`${k}: evidence "${ref}" has no known form (a path in this repo, OPP-0007, pr:#12, issue:#12, bus:<message id>)`);
      else if (!ctx.refExists(ref, form)) problems.push(`${k}: evidence "${ref}" points at nothing in this repo or on the bus`);
    }
    const reasons: string[] = [];
    if (d.confidence === 'low') reasons.push('confidence is low');
    if (EVIDENCE_REQUIRED.includes(k) && d.evidence.length === 0) reasons.push('no evidence is cited');
    if (k === 'effort' && proposal.effort.score !== ctx.effortSuggestion && !proposal.effort.deviation_reason) {
      reasons.push(`the proposed ${proposal.effort.score} differs from the velocity suggestion ${ctx.effortSuggestion} for a raw guess of ${proposal.effort.raw}, and no deviation_reason is given`);
    }
    if (reasons.length) uncertain.push({ dimension: k, reason: reasons.join('; ') });
  }
  if (problems.length) return { kind: 'invalid', problems };
  if (uncertain.length) return { kind: 'ask', uncertain };

  const scores = Object.fromEntries(SCORE_KEYS.map((k) => [k, proposal[k].score])) as Record<ScoreKey, number> & { toil_hours_per_week?: number };
  if (proposal.toil_hours_per_week !== undefined) scores.toil_hours_per_week = proposal.toil_hours_per_week;
  const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
  const rationale = Object.fromEntries(
    SCORE_KEYS.map((k) => {
      const d = proposal[k];
      const parts = [sentence(d.why)];
      if (k === 'effort' && proposal.effort.score !== ctx.effortSuggestion) parts.push(sentence(`Velocity suggested ${ctx.effortSuggestion} for a raw guess of ${proposal.effort.raw}; ${proposal.effort.score} because ${proposal.effort.deviation_reason!.trim()}`));
      else if (k === 'effort' && proposal.effort.raw !== proposal.effort.score) parts.push(`Raw guess ${proposal.effort.raw}, corrected by \`lodestar velocity\`.`);
      parts.push(`Confidence ${d.confidence}.`);
      if (d.evidence.length) parts.push(`Evidence: ${d.evidence.join(', ')}.`);
      return [k, parts.join(' ')];
    }),
  ) as Record<ScoreKey, string>;
  return { kind: 'apply', scores, rationale };
}

export interface Caller {
  id: string;
  /** A human identity: the human role, registered as such on the bus. */
  human: boolean;
}

export interface GuardFacts {
  /** The agent that reserved this id with `lodestar new`, from the bus. */
  reservedBy?: string;
  /** The agent holding a claim on the item, from the bus. */
  claimedBy?: string;
  /** The `work` check for the caller (`lodestar autonomy check work`). */
  work: { ok: boolean; reason: string };
}

/**
 * Why `caller` may not score `opp`, or null. Scoring is what makes an item pickable where the
 * heading selects, so nobody scores their own draft or an item they hold, agents leave human-led
 * items to humans, only a candidate is scored (no rescoring, and nothing selected, done or
 * rejected is touched), and where a human assigns work scoring waits like everything else.
 */
export function scoreRefusal(opp: Pick<Opportunity, 'id' | 'status' | 'agent_mode' | 'source'>, caller: Caller, facts: GuardFacts): string | null {
  if (opp.status !== 'candidate') return `${opp.id} is ${opp.status}: \`score\` only scores a candidate, and never rescores or changes an item past that`;
  if (facts.reservedBy === caller.id || opp.source.includes(`agent:${caller.id}`)) return `${opp.id} is your own draft: another agent or a human scores it`;
  if (facts.claimedBy === caller.id) return `you hold the claim on ${opp.id}: another agent or a human scores it`;
  if (opp.agent_mode === 'human-led' && !caller.human) return `${opp.id} is human-led: a human scores it`;
  if (!facts.work.ok) return `${facts.work.reason} Scoring waits too: it is what makes an item pickable.`;
  return null;
}

/** First line of every scoring question: how a rerun finds the one it already asked. */
export const questionMarker = (opp: string, dimension: ScoreKey) => `[score ${opp} ${dimension}]`;

/** The question for one uncertain dimension. Evidence is cited by id, never quoted. */
export function questionText(opp: string, proposal: ScoreProposal, u: Uncertain): string {
  const d = proposal[u.dimension];
  return [
    questionMarker(opp, u.dimension),
    `Scoring ${opp}: \`${u.dimension}\` is not written because ${u.reason}. No score was written for any dimension.`,
    `Tentative: ${d.score}. ${d.why.trim()}`,
    `Evidence so far: ${d.evidence.length ? d.evidence.join(', ') : 'none'}.`,
    d.question ? `What I need to know: ${d.question.trim()}` : `What would settle it: a fact, a file or an item that says what \`${u.dimension}\` should be.`,
    'Reply with `--kind answer --reply-to` this message; the next scoring run reads it.',
  ].join('\n');
}

/** Dimensions of `opp` with a scoring question nobody has answered yet (an `answer` replying to it). */
export function openQuestions(messages: Message[], opp: string): Set<ScoreKey> {
  const answered = new Set(messages.filter((m) => m.kind === 'answer' && m.replyTo).map((m) => m.replyTo!));
  const open = new Set<ScoreKey>();
  for (const m of messages) {
    if (m.kind !== 'question' || m.opp !== opp || answered.has(m.id)) continue;
    const first = m.body.split('\n')[0]!.trim();
    const k = SCORE_KEYS.find((key) => first === questionMarker(opp, key));
    if (k) open.add(k);
  }
  return open;
}

/**
 * The item's file with the scores applied: `scores`, the five `rationale` entries and
 * `status: scored`. Every other field, comment and line is left as written. Throws when the result
 * would not be a valid item, so a bad write never reaches the disk.
 */
export function applyScores(text: string, decision: Extract<Decision, { kind: 'apply' }>): string {
  const doc = YAML.parseDocument(text);
  if ((doc.get('status') as unknown) !== 'candidate') throw new Error('only a candidate is scored');
  doc.set('status', 'scored');
  doc.set('scores', doc.createNode(decision.scores));
  const kept = (doc.get('rationale') as YAML.YAMLMap | undefined)?.toJSON() as Record<string, string> | undefined;
  doc.set('rationale', doc.createNode({ ...kept, ...decision.rationale }));
  const out = doc.toString();
  const parsed = Opportunity.safeParse(YAML.parse(out));
  if (!parsed.success) throw new Error(`the scored item would be invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
  return out;
}
