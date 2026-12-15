/**
 * Flags on imported documents: candidates for a human to look at, never verdicts. Three rules, all
 * deterministic (the time is passed in, thresholds are fixed numbers, the order is by local id) and
 * none of them understands what a document means:
 *
 * - `stale`: last edited more than `staleDays` ago.
 * - `possible-conflict`: two documents declare the same fact, written as a `Key: value` line, with
 *   different values. Counted when the two share a title, or when few documents declare that key.
 * - `possible-duplicate`: two documents whose words overlap heavily but whose text is not identical.
 *
 * A flag that involves a document imported only in part is marked `partial`.
 * What the rules miss is listed in docs/docs-connector.md.
 */
import type { Db } from '../db/engine.ts';

export const DEFAULT_STALE_DAYS = 180;
/** Jaccard overlap of three-word shingles at or above which two documents are a possible duplicate. */
export const DEFAULT_OVERLAP = 0.8;
/** Pairs are compared among at most this many documents (lowest local ids first); the rest are counted as skipped. */
export const DEFAULT_MAX_PAIR_DOCS = 500;
/** A key declared by more documents than this is a per-document field (an owner, a status), not a shared fact. */
export const MAX_KEY_DOCS = 5;
const SHINGLE = 3;
const DAY_MS = 86_400_000;

export const FLAG_KINDS = ['stale', 'possible-conflict', 'possible-duplicate'] as const;
export type FlagKind = (typeof FLAG_KINDS)[number];

/** How each kind is worded for a person. Always as something to look at. */
export const FLAG_WORDING: Record<FlagKind, string> = {
  stale: 'possibly stale',
  'possible-conflict': 'possible conflict',
  'possible-duplicate': 'possible duplicate',
};

export interface FlagDoc {
  id: number;
  title: string;
  body: string;
  /** ISO timestamp of the last edit, when known. */
  editedAt?: string;
  contentSha256: string;
  truncated: boolean;
}

export interface Flag {
  kind: FlagKind;
  docId: number;
  /** The other document of a pair. Always the higher local id. */
  otherDocId?: number;
  rule: 'age' | 'same-title-different-value' | 'same-key-different-value' | 'word-overlap';
  /** True when a document involved was imported only in part. */
  partial: boolean;
  /** Local only: may quote the documents. Stored in `doc_flags.detail`, never printed. */
  detail: Record<string, unknown>;
}

export interface FlagOptions {
  now: Date;
  staleDays?: number;
  overlap?: number;
  maxPairDocs?: number;
}

export interface FlagResult {
  flags: Flag[];
  docs: number;
  /** Pairs not compared because the documents were beyond `maxPairDocs`. */
  skippedPairs: number;
}

const normal = (s: string): string =>
  s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * The facts a document declares: lines written `Key: value`, optionally as a list item or with the
 * key in bold. Code blocks are skipped, and so is a value that starts with `//` (a URL). Returns
 * each normalised key with the set of normalised values stated for it.
 */
export function declaredFacts(body: string): Map<string, Set<string>> {
  const facts = new Map<string, Set<string>>();
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const m = /^\s*(?:[-*+]\s+|\d+\.\s+)?([^:\n]{1,60}?)\s*:\s*(\S.*)$/.exec(line);
    if (!m || m[2]!.startsWith('//')) continue;
    const key = normal(m[1]!).replace(/^#+\s*/, '');
    const value = normal(m[2]!).replace(/[.;,]+$/, '');
    if (!/\p{L}/u.test(key) || !value) continue;
    if (!facts.has(key)) facts.set(key, new Set());
    facts.get(key)!.add(value);
  }
  return facts;
}

/** The set of three-word shingles of a text's words. */
export function shingles(body: string): Set<string> {
  const words = body.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + SHINGLE <= words.length; i++) out.add(words.slice(i, i + SHINGLE).join(' '));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / (a.size + b.size - shared);
}

const ORDER = (a: Flag, b: Flag): number => FLAG_KINDS.indexOf(a.kind) - FLAG_KINDS.indexOf(b.kind) || a.docId - b.docId || (a.otherDocId ?? 0) - (b.otherDocId ?? 0);

/** The flags for a set of documents. Pure: the same input always gives the same flags in the same order. */
export function computeFlags(input: FlagDoc[], opts: FlagOptions): FlagResult {
  const staleDays = opts.staleDays ?? DEFAULT_STALE_DAYS;
  const overlap = opts.overlap ?? DEFAULT_OVERLAP;
  const maxPairDocs = opts.maxPairDocs ?? DEFAULT_MAX_PAIR_DOCS;
  const docs = [...input].sort((a, b) => a.id - b.id);
  const flags: Flag[] = [];

  for (const d of docs) {
    if (!d.editedAt) continue;
    const age = opts.now.getTime() - Date.parse(d.editedAt);
    if (age > staleDays * DAY_MS) flags.push({ kind: 'stale', docId: d.id, rule: 'age', partial: d.truncated, detail: { age_days: Math.floor(age / DAY_MS), stale_days: staleDays } });
  }

  const paired = docs.slice(0, maxPairDocs);
  const pairs = (n: number) => (n * (n - 1)) / 2;
  const facts = paired.map((d) => declaredFacts(d.body));
  const words = paired.map((d) => shingles(d.body));
  const titles = paired.map((d) => normal(d.title));
  const keyDocs = new Map<string, number>();
  for (const f of facts) for (const key of f.keys()) keyDocs.set(key, (keyDocs.get(key) ?? 0) + 1);

  for (let i = 0; i < paired.length; i++) {
    for (let j = i + 1; j < paired.length; j++) {
      const a = paired[i]!;
      const b = paired[j]!;
      const partial = a.truncated || b.truncated;
      const sameTitle = titles[i] !== '' && titles[i] === titles[j];
      const keys: string[] = [];
      for (const [key, values] of facts[i]!) {
        const other = facts[j]!.get(key);
        if (!other || [...values].some((v) => other.has(v))) continue;
        if (sameTitle || keyDocs.get(key)! <= MAX_KEY_DOCS) keys.push(key);
      }
      if (keys.length) flags.push({ kind: 'possible-conflict', docId: a.id, otherDocId: b.id, rule: sameTitle ? 'same-title-different-value' : 'same-key-different-value', partial, detail: { keys: keys.sort() } });
      if (a.contentSha256 !== b.contentSha256) {
        const score = jaccard(words[i]!, words[j]!);
        if (score >= overlap) flags.push({ kind: 'possible-duplicate', docId: a.id, otherDocId: b.id, rule: 'word-overlap', partial, detail: { overlap: Math.round(score * 1000) / 1000, threshold: overlap } });
      }
    }
  }
  return { flags: flags.sort(ORDER), docs: docs.length, skippedPairs: pairs(docs.length) - pairs(paired.length) };
}

/** Recomputes the flags for every imported document and replaces what `doc_flags` held, in one transaction. */
export async function refreshFlags(db: Db, opts: FlagOptions): Promise<FlagResult> {
  const { rows } = await db.query<{ id: string | number; title: string; body: string; edited: string | null; hash: string | null; truncated: boolean }>(
    `SELECT id, title, body, to_char(source_edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS edited, content_sha256 AS hash, truncated
       FROM sot_docs WHERE source IS NOT NULL ORDER BY id`,
  );
  const result = computeFlags(
    rows.map((r) => ({ id: Number(r.id), title: r.title, body: r.body, ...(r.edited ? { editedAt: r.edited } : {}), contentSha256: r.hash ?? '', truncated: r.truncated })),
    opts,
  );
  await db.transaction(async (tx) => {
    await tx.exec('DELETE FROM doc_flags');
    for (const f of result.flags) {
      await tx.query('INSERT INTO doc_flags (doc_id, kind, other_doc_id, rule, partial, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)', [f.docId, f.kind, f.otherDocId ?? null, f.rule, f.partial, JSON.stringify(f.detail), opts.now.toISOString()]);
    }
  });
  return result;
}
