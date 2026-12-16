/**
 * The rationale rule: an open scored item (`scored`, `selected`) says why each of its five scores
 * is what it is. A score without a reason cannot be checked or argued with, and at autopilot a
 * `scored` item is one the heading may pick.
 *
 * Items scored before the rule existed are named in `matrix/rationale-legacy.yaml`. That list is
 * an exemption, not a place to park new work: it only ever gets shorter. An entry must be an open
 * item that still lacks rationale, so finishing the item or writing its rationale forces the entry
 * out, and `lodestar validate` prints the list on every run so it cannot be forgotten.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { OPP_ID, type Opportunity } from './schema.ts';
import { issueLine } from '../untrusted.ts';

/** The five scores every scored item carries, in the order they are written. */
export const SCORE_KEYS = ['value', 'time_criticality', 'risk_reduction', 'feasibility', 'effort'] as const;
export type ScoreKey = (typeof SCORE_KEYS)[number];

export const LEGACY_FILE = join('matrix', 'rationale-legacy.yaml');

const Legacy = z.strictObject({ ids: z.array(z.string().regex(OPP_ID)) });

/** The scores of `o` that have no reason written down (none, or only blank space). */
export function missingRationale(o: Pick<Opportunity, 'rationale'>): ScoreKey[] {
  return SCORE_KEYS.filter((k) => !(o.rationale?.[k] ?? '').trim());
}

const isOpenScored = (o: Opportunity) => o.status === 'scored' || o.status === 'selected';

/** The legacy list as committed. No file means no exemptions. */
export function loadLegacy(repo: string): { ids: string[]; errors: string[] } {
  const file = join(repo, LEGACY_FILE);
  if (!existsSync(file)) return { ids: [], errors: [] };
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return { ids: [], errors: [`${LEGACY_FILE}: invalid YAML: ${(e as Error).message.split('\n')[0]}`] };
  }
  const parsed = Legacy.safeParse(raw);
  if (!parsed.success) return { ids: [], errors: parsed.error.issues.map((i) => issueLine(LEGACY_FILE, i)) };
  return { ids: parsed.data.ids, errors: [] };
}

/**
 * Errors for the rule and for the list. An open scored item without full rationale is an error
 * unless the list names it. A list entry is an error when it no longer needs to be there: the item
 * is unknown, is not open and scored (finished, rejected, still a candidate), or has its rationale.
 */
export function checkRationale(opps: Opportunity[], legacy: string[]): string[] {
  const errors: string[] = [];
  const byId = new Map(opps.map((o) => [o.id, o]));
  const listed = new Set(legacy);
  if (listed.size !== legacy.length) errors.push(`${LEGACY_FILE}: an id is listed twice`);
  for (const o of opps) {
    if (!isOpenScored(o) || listed.has(o.id)) continue;
    const missing = missingRationale(o);
    if (missing.length) errors.push(`${o.id}.yaml: rationale: status "${o.status}" requires a reason for each score; missing ${missing.join(', ')} (\`lodestar score\` writes them)`);
  }
  for (const id of listed) {
    const o = byId.get(id);
    const why = !o
      ? 'is not in the matrix'
      : !isOpenScored(o)
        ? `is ${o.status}, and the rule covers only scored and selected items`
        : missingRationale(o).length === 0
          ? 'now has a reason for each score'
          : null;
    if (why) errors.push(`${LEGACY_FILE}: ${id} ${why}: remove it from the list (the list only shrinks)`);
  }
  return errors;
}

/** One line for `lodestar validate`, printed on every run while the list is not empty. */
export function legacyLine(legacy: string[]): string {
  return `rationale: ${legacy.length} legacy item${legacy.length === 1 ? '' : 's'} scored before the rule still lack${legacy.length === 1 ? 's' : ''} a reason for each score (${LEGACY_FILE}, shrink-only): ${legacy.join(', ')}`;
}
