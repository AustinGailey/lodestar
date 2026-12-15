/**
 * `lodestar similar`: is this idea already in the matrix? Intake (the Opportunity Buddy skill) runs
 * it before drafting a candidate, so "no duplicates" is a check anyone can rerun and not a matter
 * of a model's judgment.
 *
 * Pure and offline: words only, no model and no network. An idea and an item are compared by the
 * words they share after stop words are dropped and plain endings are cut. A word counts for more
 * the fewer items use it (so "lodestar" or "agent" say little and "burndown" says a lot), and a
 * word in a title counts twice. The score is the cosine of the two weighted word lists: 0 means
 * nothing shared, 1 the same words. Every item is compared, finished and rejected ones included: an
 * idea that was built or turned down is still a duplicate.
 */
import type { Opportunity } from './schema.ts';

/** At or over this score an item counts as a match. The CLI default, the tests and the intake skill all read this one constant. */
export const DEFAULT_SIMILAR_THRESHOLD = 0.3;
/** How many of the nearest items are listed; intake reads them before drafting, match or not. */
export const DEFAULT_SIMILAR_LIMIT = 3;
const TITLE_WEIGHT = 2;

const STOP_WORDS = new Set(
  `a about after all also an and any are as at be been before both but by can cannot could do does done each else every for from
  get had has have he her him his how if in into is it its let may more most must my need needs new no not now of on once one only
  or other our out over own same she should so some such than that the their them then there these they this those through to too
  under until up use used using was we were what when where which while who whose why will with within without would yet you your
  lodestar opp opps item items opportunity opportunities`.split(/\s+/),
);

/** Cut plain English endings so "connectors" meets "connector" and "proposes" meets "proposal". Rough on purpose: it only has to be the same on both sides. */
function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1);
  for (const ending of ['ing', 'ed', 'al', 'e']) {
    if (w.length - ending.length >= 4 && w.endsWith(ending)) {
      w = w.slice(0, -ending.length);
      break;
    }
  }
  return w;
}

/** The words of a text that carry meaning: lower case, letters and digits of any script, no stop words, endings cut. Order kept, repeats kept. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (STOP_WORDS.has(raw) || /^\d+$/.test(raw)) continue;
    const w = stem(raw);
    if (w.length > 1 && !STOP_WORDS.has(w)) out.push(w);
  }
  return out;
}

export interface Idea {
  title: string;
  summary?: string;
}

export interface SimilarHit {
  id: string;
  title: string;
  status: Opportunity['status'];
  /** 0 to 1, rounded to two places. */
  score: number;
  /** Shared words, the ones that count for most first. */
  shared: string[];
}

export interface SimilarResult {
  threshold: number;
  /** The nearest items, best first, whether or not they reach the threshold. */
  nearest: SimilarHit[];
  /** Every item at or over the threshold, best first. Empty means the idea looks new. */
  matches: SimilarHit[];
}

type Bag = Map<string, number>;

function bag(title: string, summary: string): Bag {
  const out: Bag = new Map();
  for (const t of new Set(tokens(summary))) out.set(t, 1);
  for (const t of new Set(tokens(title))) out.set(t, TITLE_WEIGHT);
  return out;
}

/**
 * Compare one idea with every item. `limit` caps `nearest` only: `matches` is never cut short,
 * because a match left out would read as "no duplicate".
 */
export function findSimilar(idea: Idea, opps: Opportunity[], opts: { threshold?: number; limit?: number } = {}): SimilarResult {
  const threshold = opts.threshold ?? DEFAULT_SIMILAR_THRESHOLD;
  const limit = opts.limit ?? DEFAULT_SIMILAR_LIMIT;
  const bags = opps.map((o) => bag(o.title, o.summary));
  // A word used by fewer items says more. Smoothed, so a word in every item still counts a little.
  const seen = new Map<string, number>();
  for (const b of bags) for (const t of b.keys()) seen.set(t, (seen.get(t) ?? 0) + 1);
  const rarity = (t: string) => Math.log(1 + (opps.length + 1) / ((seen.get(t) ?? 0) + 1));
  const weigh = (b: Bag) => new Map([...b].map(([t, w]) => [t, w * rarity(t)] as const));
  const norm = (b: Map<string, number>) => Math.sqrt([...b.values()].reduce((sum, w) => sum + w * w, 0));

  const mine = weigh(bag(idea.title, idea.summary ?? ''));
  const myNorm = norm(mine);
  const hits: SimilarHit[] = opps.map((o, i) => {
    const theirs = weigh(bags[i]!);
    const shared = [...mine.keys()].filter((t) => theirs.has(t));
    const dot = shared.reduce((sum, t) => sum + mine.get(t)! * theirs.get(t)!, 0);
    const score = dot === 0 ? 0 : dot / (myNorm * norm(theirs));
    shared.sort((a, b) => mine.get(b)! * theirs.get(b)! - mine.get(a)! * theirs.get(a)! || a.localeCompare(b));
    return { id: o.id, title: o.title, status: o.status, score: Math.round(score * 100) / 100, shared };
  });
  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { threshold, nearest: hits.filter((h) => h.score > 0).slice(0, limit), matches: hits.filter((h) => h.score >= threshold) };
}

const line = (h: SimilarHit) => `  ${h.score.toFixed(2)}  ${h.id}  ${h.status.padEnd(9)}  ${h.title}${h.shared.length ? `\n        shares: ${h.shared.slice(0, 8).join(', ')}` : ''}`;

export function renderSimilar(r: SimilarResult): string {
  const out: string[] = [];
  if (r.matches.length) {
    out.push(`MATCH: ${r.matches.length} item(s) at or over ${r.threshold}. Do not draft a second one: skip the idea, or send the new evidence to the item.`);
    for (const h of r.matches) out.push(line(h));
    const rest = r.nearest.filter((h) => h.score < r.threshold);
    if (rest.length) out.push('Nearest below the threshold:', ...rest.map(line));
  } else {
    out.push(`No item at or over ${r.threshold}.`);
    if (r.nearest.length) out.push('Nearest (read them before drafting; reworded duplicates share few words):', ...r.nearest.map(line));
  }
  return out.join('\n') + '\n';
}
