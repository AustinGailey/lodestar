/**
 * A quick item: the minimal, valid opportunity `lodestar quick "<what>"` writes for a one-off ask,
 * so the work shows up in status, the dashboard and the reports like any other. It is `scored`
 * with small placeholder scores and its one acceptance criterion is the ask itself, so finishing
 * it takes only `status: done` and `actuals`, through the same PR, review gate and release.
 */
import { Opportunity, type PILLARS, type TYPES } from './schema.ts';

const TITLE_MAX = 80;

/** Why a quick item's placeholder scores are what they are: nobody weighed them, and the text says so. */
const QUICK_RATIONALE = {
  value: 'Placeholder from `lodestar quick`: someone asked for it in passing; nobody weighed its value.',
  time_criticality: 'Placeholder from `lodestar quick`: asked for now, with no deadline given.',
  risk_reduction: 'Placeholder from `lodestar quick`: no risk was named with the ask.',
  feasibility: 'Placeholder from `lodestar quick`: the agent taking it is already doing it.',
  effort: 'Placeholder from `lodestar quick`: a one-off ask is small by definition. Record the real effort in actuals.',
};

/** One line, at most 80 characters. */
export function quickTitle(what: string): string {
  const line = what.trim().split('\n')[0]!.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1).trimEnd()}…` : line;
}

export function quickItem(
  id: string,
  what: string,
  agentId: string,
  opts: { type?: (typeof TYPES)[number]; pillar?: (typeof PILLARS)[number] } = {},
): Opportunity {
  const ask = what.trim();
  return Opportunity.parse({
    id,
    title: quickTitle(ask),
    type: opts.type ?? 'build',
    pillar: opts.pillar ?? 'golden-path',
    status: 'scored',
    summary: `One-off ask, registered with \`lodestar quick\`: ${ask}`,
    source: [`quick:${agentId}`],
    scores: { value: 3, time_criticality: 3, risk_reduction: 1, feasibility: 9, effort: 1, toil_hours_per_week: 0 },
    rationale: QUICK_RATIONALE,
    depends_on: [],
    agent_mode: 'autonomous',
    acceptance: [ask],
  });
}
