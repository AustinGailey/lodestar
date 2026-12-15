import { isStaleFor, type Claim } from '../bus/claims.ts';
import { fits, pinned, type Heading } from './heading.ts';
import { blockLabel, type ExternalDeps } from './ids.ts';
import { rank, readiness, type Ranked } from './score.ts';
import type { Opportunity } from './schema.ts';

/**
 * Why an item is offered: it fixes an open incident, a human selected it, the heading pins it, it
 * fits the heading, or `--any`.
 */
export type Via = 'incident' | 'selected' | 'pinned' | 'heading' | 'any';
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
  /**
   * Open incidents (decision 0013). Each carries its whole fix item, so the fix is offered first
   * even before a PR has put it in the matrix; once it is there, the matrix's copy is the one used.
   */
  incidents?: { item: Opportunity }[];
  /**
   * What each cross-repo dependency resolved to (`resolveExternal`). Absent, every item with such a
   * dependency stays blocked.
   */
  external?: ExternalDeps;
  /**
   * The human identities (`humansOf`). A claim one of them holds is never stale, so its item is
   * never offered (decision 0043). Every caller with a bus passes it; the empty default is only
   * for callers that have none.
   */
  humans?: ReadonlySet<string>;
}

/**
 * Work an agent may pick up now: ready (deps done, feasible), not human-led, and not under a
 * live claim. Where a human selects (`selectAuto` off) that is only `selected` items, unless
 * `any`. Where the heading selects, a human's `selected` picks still come first, then the
 * heading's pinned items in their listed order, then scored items that fit it, best WSJF first.
 *
 * The fix item of an open incident comes ahead of all of that, whoever selects, until the incident
 * is closed. The rest holds for it as for any item: it must be ready, not human-led and unclaimed,
 * a rejected or finished one is never offered, and one the heading's `exclude` names is not put first.
 */
export function nextReady(opps: Opportunity[], claims: Claim[], { any = false, limit = 5, now = Date.now(), selectAuto = false, heading = {}, incidents = [], external, humans = new Set<string>() }: NextOptions = {}): Next[] {
  const claimed = new Set(claims.filter((c) => !isStaleFor(c, humans, now)).map((c) => c.opp));
  const onMatrix = new Set(opps.map((o) => o.id));
  const fixes = new Set(incidents.map((i) => i.item.id).filter((id) => !heading.exclude?.includes(id)));
  const all = [...opps, ...incidents.map((i) => i.item).filter((item, n, items) => fixes.has(item.id) && !onMatrix.has(item.id) && items.findIndex((x) => x.id === item.id) === n)];
  const ready = rank(all, { external }).filter((r) => r.readiness.ready && r.opp.agent_mode !== 'human-led' && !claimed.has(r.opp.id));
  const via = (r: Ranked): Via | null =>
    fixes.has(r.opp.id)
      ? 'incident'
      : r.opp.status === 'selected'
        ? 'selected'
        : selectAuto && pinned(heading, r.opp.id)
          ? 'pinned'
          : selectAuto && fits(heading, r.opp)
            ? 'heading'
            : any
              ? 'any'
              : null;
  const order: Record<Via, number> = { incident: -1, selected: 0, pinned: 1, heading: 2, any: 3 };
  const first = (r: Next) => Number(r.via !== 'incident');
  const pin = (r: Next) => (r.via === 'pinned' ? heading.include!.indexOf(r.opp.id) : 0);
  return ready
    .flatMap((r): Next[] => {
      const v = via(r);
      return v ? [{ ...r, via: v }] : [];
    })
    .map((r, i) => ({ r, i }))
    .sort((a, b) => first(a.r) - first(b.r) || (selectAuto ? order[a.r.via] - order[b.r.via] || pin(a.r) - pin(b.r) : 0) || a.i - b.i)
    .map(({ r }) => r)
    .slice(0, limit);
}

/**
 * May an agent pick this one item? The same rule `nextReady` applies, for a single item: it must
 * be ready and not human-led, and either a human selected it or (where the heading selects) the
 * heading pins or fits it. The fix item of an open incident may be picked wherever `next` puts it
 * first. Claims are not looked at here; `claim` settles those.
 */
export function pickVerdict(o: Opportunity, opps: Opportunity[], { selectAuto = false, heading = {}, incidents = [], external }: Pick<NextOptions, 'selectAuto' | 'heading' | 'incidents' | 'external'> = {}): { ok: boolean; reason: string } {
  const no = (reason: string) => ({ ok: false, reason });
  if (o.agent_mode === 'human-led') return no(`${o.id} is human-led: it stays with a human at every level`);
  const r = readiness(o, new Map(opps.map((x) => [x.id, x])), external);
  if (!r.ready) {
    if (r.reason === 'dependencies') return no(`${o.id} is blocked by ${r.blockedBy.map((d) => blockLabel(d, external)).join(', ')}`);
    if (r.reason === 'feasibility') return no(`${o.id} is below the feasibility floor`);
    return no(`${o.id} is ${o.status}: only scored or selected items can be picked`);
  }
  if (incidents.some((i) => i.item.id === o.id) && !heading.exclude?.includes(o.id)) return { ok: true, reason: `${o.id} fixes an open incident` };
  if (o.status === 'selected') return { ok: true, reason: `a human selected ${o.id}` };
  if (!selectAuto) return no(`a human selects work here, and ${o.id} is not selected`);
  if (pinned(heading, o.id)) return { ok: true, reason: `the heading pins ${o.id}` };
  if (!fits(heading, o)) return no(`${o.id} is off the heading (\`lodestar heading\`); a human can select it or change the heading`);
  return { ok: true, reason: `${o.id} fits the heading` };
}
