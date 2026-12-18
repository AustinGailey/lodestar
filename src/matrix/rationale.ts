/**
 * The rationale rule: an open scored item (`scored`, `selected`) says why each of its five scores
 * is what it is. A score without a reason cannot be checked or argued with, and at autopilot a
 * `scored` item is one the heading may pick.
 */
import type { Opportunity } from './schema.ts';

/** The five scores every scored item carries, in the order they are written. */
export const SCORE_KEYS = ['value', 'time_criticality', 'risk_reduction', 'feasibility', 'effort'] as const;
export type ScoreKey = (typeof SCORE_KEYS)[number];

/** The scores of `o` that have no reason written down (none, or only blank space). */
export function missingRationale(o: Pick<Opportunity, 'rationale'>): ScoreKey[] {
  return SCORE_KEYS.filter((k) => !(o.rationale?.[k] ?? '').trim());
}

const isOpenScored = (o: Opportunity) => o.status === 'scored' || o.status === 'selected';

/** Errors for the rule: an open scored item without a reason for each score. Nothing exempts one. */
export function checkRationale(opps: Opportunity[]): string[] {
  const errors: string[] = [];
  for (const o of opps) {
    if (!isOpenScored(o)) continue;
    const missing = missingRationale(o);
    if (missing.length) errors.push(`${o.id}.yaml: rationale: status "${o.status}" requires a reason for each score; missing ${missing.join(', ')} (\`lodestar score\` writes them)`);
  }
  return errors;
}
