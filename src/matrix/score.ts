import { isQualified, type ExternalDeps } from './ids.ts';
import type { Opportunity } from './schema.ts';

/** Minimum feasibility before an item may be worked; below it, raise access/skill opportunities instead. */
export const FEASIBILITY_FLOOR = 5;

/** Toil hours/week mapped onto the 1–10 scale (20h/week of toil saturates). */
export function toilFactor(hoursPerWeek: number): number {
  return Math.min(10, hoursPerWeek / 2);
}

/** Weighted Shortest Job First: cost of delay divided by job size. */
export function wsjf(o: Opportunity): number | null {
  if (!o.scores) return null;
  const s = o.scores;
  const costOfDelay = s.value + s.time_criticality + s.risk_reduction + toilFactor(s.toil_hours_per_week);
  return Math.round((costOfDelay / s.effort) * 100) / 100;
}

export interface Readiness {
  ready: boolean;
  blockedBy: string[];
  reason?: string;
}

/**
 * A dependency in another project (`project/OPP-NNNN`) is met only when `external` says it resolved
 * to `done`. Without the map, or with any other result, it blocks: a caller that does not resolve
 * cross-repo dependencies can show an item as blocked, never as ready.
 */
export function readiness(o: Opportunity, all: Map<string, Opportunity>, external?: ExternalDeps): Readiness {
  const blockedBy = o.depends_on.filter((d) => (isQualified(d) ? external?.get(d) !== 'done' : all.get(d)?.status !== 'done'));
  if (o.status !== 'selected' && o.status !== 'scored') return { ready: false, blockedBy, reason: o.status };
  if (blockedBy.length) return { ready: false, blockedBy, reason: 'dependencies' };
  if ((o.scores?.feasibility ?? 0) < FEASIBILITY_FLOOR) return { ready: false, blockedBy, reason: 'feasibility' };
  return { ready: true, blockedBy };
}

export interface Ranked {
  opp: Opportunity;
  wsjf: number | null;
  readiness: Readiness;
}

/** Open items sorted by WSJF (unscored last), selected before scored on ties. */
export function rank(opps: Opportunity[], { includeClosed = false, external }: { includeClosed?: boolean; external?: ExternalDeps } = {}): Ranked[] {
  const all = new Map(opps.map((o) => [o.id, o]));
  return opps
    .filter((o) => includeClosed || (o.status !== 'done' && o.status !== 'rejected'))
    .map((opp) => ({ opp, wsjf: wsjf(opp), readiness: readiness(opp, all, external) }))
    .sort(
      (a, b) =>
        (b.wsjf ?? -1) - (a.wsjf ?? -1) ||
        Number(b.opp.status === 'selected') - Number(a.opp.status === 'selected') ||
        a.opp.id.localeCompare(b.opp.id),
    );
}
