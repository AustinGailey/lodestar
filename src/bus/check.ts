/**
 * `lodestar validate --bus`: read every claim, presence record, message and review record on the
 * bus and name the ones the list functions would skip (src/bus/malformed.ts).
 */
import type { BusView } from './bus.ts';
import { listAgents } from './agents.ts';
import { listClaims } from './claims.ts';
import { listMessages } from './messages.ts';
import type { Skipped } from './malformed.ts';
import { listReviews, readRequest } from '../review/review.ts';

export function checkBus(view: BusView): Skipped[] {
  const skipped: Skipped[] = [];
  listAgents(view, skipped);
  listClaims(view, skipped);
  listMessages(view, skipped);
  const prs = new Set(view.list('reviews').map((p) => Number(/^reviews\/pr-(\d+)\//.exec(p)?.[1])).filter(Number.isInteger));
  for (const pr of [...prs].sort((a, b) => a - b)) {
    if (view.exists(`reviews/pr-${pr}/request.json`)) readRequest(view, pr, skipped);
    listReviews(view, pr, skipped);
  }
  return skipped;
}
