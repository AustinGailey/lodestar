import { isStale, type Claim } from '../bus/claims.ts';
import { fits, pinned, type Heading } from './heading.ts';
import { rank, readiness, type Ranked } from './score.ts';
import type { Opportunity } from './schema.ts';

/** Why an item is offered: a human selected it, the heading pins it, it fits the heading, or `--any`. */
export type Via = 'selected' | 'pinned' | 'heading' | 'any';
export interface Next extends Ranked {
  via: Via;
}

export interface NextOptions {
  any?: boolean;
  limit?: number;
  now?: number;
  /** The `select` check is auto: the heading selects, so scored items that fit it are offered too. */
  selectAuto?: boolean;
  heading?: Heading;
}

/**
 * Work an agent may pick up now: ready (deps done, feasible), not human-led, and not under a
 * live claim. Where a human selects (`selectAuto` off) that is only `selected` items, unless
 * `any`. Where the heading selects, a human's `selected` picks still come first, then the
 * heading's pinned items in their listed order, then scored items that fit it, best WSJF first.
 */
export function nextReady(opps: Opportunity[], claims: Claim[], { any = false, limit = 5, now = Date.now(), selectAuto = false, heading = {} }: NextOptions = {}): Next[] {
  const claimed = new Set(claims.filter((c) => !isStale(c, now)).map((c) => c.opp));
  const ready = rank(opps).filter((r) => r.readiness.ready && r.opp.agent_mode !== 'human-led' && !claimed.has(r.opp.id));
  const via = (r: Ranked): Via | null =>
    r.opp.status === 'selected' ? 'selected' : selectAuto && pinned(heading, r.opp.id) ? 'pinned' : selectAuto && fits(heading, r.opp) ? 'heading' : any ? 'any' : null;
  const order: Record<Via, number> = { selected: 0, pinned: 1, heading: 2, any: 3 };
  const pin = (r: Next) => (r.via === 'pinned' ? heading.include!.indexOf(r.opp.id) : 0);
  return ready
    .flatMap((r): Next[] => {
      const v = via(r);
      return v ? [{ ...r, via: v }] : [];
    })
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (selectAuto ? order[a.r.via] - order[b.r.via] || pin(a.r) - pin(b.r) : 0) || a.i - b.i)
    .map(({ r }) => r)
    .slice(0, limit);
}

/**
 * May an agent pick this one item? The same rule `nextReady` applies, for a single item: it must
 * be ready and not human-led, and either a human selected it or (where the heading selects) the
 * heading pins or fits it. Claims are not looked at here; `claim` settles those.
 */
export function pickVerdict(o: Opportunity, opps: Opportunity[], { selectAuto = false, heading = {} }: Pick<NextOptions, 'selectAuto' | 'heading'> = {}): { ok: boolean; reason: string } {
  const no = (reason: string) => ({ ok: false, reason });
  if (o.agent_mode === 'human-led') return no(`${o.id} is human-led: it stays with a human at every level`);
  const r = readiness(o, new Map(opps.map((x) => [x.id, x])));
  if (!r.ready) {
    if (r.reason === 'dependencies') return no(`${o.id} is blocked by ${r.blockedBy.join(', ')}`);
    if (r.reason === 'feasibility') return no(`${o.id} is below the feasibility floor`);
    return no(`${o.id} is ${o.status}: only scored or selected items can be picked`);
  }
  if (o.status === 'selected') return { ok: true, reason: `a human selected ${o.id}` };
  if (!selectAuto) return no(`a human selects work here, and ${o.id} is not selected`);
  if (pinned(heading, o.id)) return { ok: true, reason: `the heading pins ${o.id}` };
  if (!fits(heading, o)) return no(`${o.id} is off the heading (\`lodestar heading\`); a human can select it or change the heading`);
  return { ok: true, reason: `${o.id} fits the heading` };
}
