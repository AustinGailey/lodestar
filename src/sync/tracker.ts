/**
 * One-way mirror of the matrix into an external tracker (GitHub Issues first; the project
 * planner later). The matrix is canonical: a tracker never writes back, and closing or editing
 * an item by hand there changes nothing here.
 */
import type { Opportunity } from '../matrix/schema.ts';
import { readiness, wsjf } from '../matrix/score.ts';

/** What the matrix wants an item to look like in the tracker. */
export interface Desired {
  key: string; // opportunity id
  title: string;
  body: string;
  labels: string[]; // managed labels only
}

/** An item as it exists in the tracker. */
export interface Tracked {
  key: string;
  ref: string; // tracker-native id (issue number)
  title: string;
  body: string;
  labels: string[]; // all labels, including ones humans added
  open: boolean;
}

export interface Tracker {
  list(): Promise<Tracked[]>;
  ensureLabels(labels: string[]): Promise<void>;
  create(item: Desired): Promise<string>;
  update(ref: string, item: Desired, labels: string[]): Promise<void>;
  close(ref: string, comment: string, reason: CloseReason): Promise<void>;
}

export type CloseReason = 'completed' | 'not_planned';

export type Action =
  | { kind: 'create'; item: Desired }
  | { kind: 'update'; ref: string; item: Desired; labels: string[] }
  | { kind: 'close'; ref: string; key: string; comment: string; reason: CloseReason };

export const MANAGED_LABEL = 'lodestar';
const MANAGED = (l: string) => l === MANAGED_LABEL || l.startsWith('pillar:') || l.startsWith('mode:');
const MIRRORED = new Set(['scored', 'selected']);
const marker = (id: string) => `<!-- lodestar:${id} -->`;
const MARKER_RE = /<!-- lodestar:(OPP-\d+) -->/;

/** The opportunity id a tracker body belongs to, if Lodestar wrote it. */
export const keyOf = (body: string | null | undefined): string | null => body?.match(MARKER_RE)?.[1] ?? null;

export function desired(o: Opportunity, all: Map<string, Opportunity>, fileUrl: (id: string) => string): Desired {
  const r = readiness(o, all);
  const ready = r.ready ? 'yes' : r.blockedBy.length ? `blocked by ${r.blockedBy.join(', ')}` : `no (${r.reason})`;
  const lines = [
    marker(o.id),
    `> Mirrored from the Opportunity Matrix ([\`${o.id}.yaml\`](${fileUrl(o.id)})). The matrix is canonical: edits here are overwritten, and closing this issue changes nothing in the matrix.`,
    '',
    o.summary.replace(/\s+/g, ' ').trim(),
    '',
    '| WSJF | Status | Ready | Mode | Milestone |',
    '|---|---|---|---|---|',
    `| ${wsjf(o)?.toFixed(2) ?? '-'} | ${o.status} | ${ready} | ${o.agent_mode} | ${o.milestone ?? '-'} |`,
  ];
  if (o.depends_on.length) lines.push('', `**Depends on:** ${o.depends_on.join(', ')}`);
  if (o.acceptance.length) lines.push('', '**Acceptance**', ...o.acceptance.map((a) => `- ${a}`));
  return {
    key: o.id,
    title: `${o.id}: ${o.title}`,
    body: lines.join('\n') + '\n',
    labels: [MANAGED_LABEL, `pillar:${o.pillar}`, `mode:${o.agent_mode}`],
  };
}

// Compare bodies the way a tracker may store them: no CRLF, no trailing whitespace.
const norm = (s: string) => s.replace(/\r\n/g, '\n').trimEnd();
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/** Keys with more than one tracker item (the sync uses one and leaves the rest alone). */
export function duplicates(existing: Tracked[]): string[] {
  const seen = new Map<string, number>();
  for (const t of existing) seen.set(t.key, (seen.get(t.key) ?? 0) + 1);
  return [...seen].filter(([, n]) => n > 1).map(([k]) => k);
}

/**
 * Diff the matrix against the tracker. Scored and selected items are mirrored; any other
 * status (done, rejected, back to candidate) gets its open issue closed. Never reopens a closed item (a human closing it
 * is respected, though its content still tracks the matrix) and never touches items it
 * didn't create or labels humans added.
 */
export function planSync(opps: Opportunity[], existing: Tracked[], fileUrl: (id: string) => string): Action[] {
  const all = new Map(opps.map((o) => [o.id, o]));
  const byKey = new Map<string, Tracked>();
  for (const t of existing) if (!byKey.has(t.key) || t.open) byKey.set(t.key, t); // prefer an open duplicate
  const actions: Action[] = [];
  for (const o of opps) {
    const t = byKey.get(o.id);
    if (MIRRORED.has(o.status)) {
      const want = desired(o, all, fileUrl);
      if (!t) {
        actions.push({ kind: 'create', item: want });
        continue;
      }
      const labels = [...t.labels.filter((l) => !MANAGED(l)), ...want.labels];
      if (t.title !== want.title || norm(t.body) !== norm(want.body) || !sameSet(t.labels, labels)) {
        actions.push({ kind: 'update', ref: t.ref, item: want, labels });
      }
    } else if (t?.open) {
      const reason: CloseReason = o.status === 'done' ? 'completed' : 'not_planned';
      actions.push({ kind: 'close', ref: t.ref, key: o.id, comment: `${o.id} is \`${o.status}\` in the matrix; closing.`, reason });
    }
  }
  return actions;
}

export async function applySync(tracker: Tracker, actions: Action[]): Promise<void> {
  const labels = [...new Set(actions.flatMap((a) => (a.kind === 'close' ? [] : a.item.labels)))];
  if (labels.length) await tracker.ensureLabels(labels);
  for (const a of actions) {
    if (a.kind === 'create') await tracker.create(a.item);
    else if (a.kind === 'update') await tracker.update(a.ref, a.item, a.labels);
    else await tracker.close(a.ref, a.comment, a.reason);
  }
}
