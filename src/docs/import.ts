/**
 * Imports the documents a source can see into `sot_docs`, with where each came from. Reading
 * happens first and writing afterwards in one transaction. A row is keyed by (source, source id):
 * importing again updates it in place, and a document that did not change is not touched at all.
 *
 * THE RULE FOR WHAT MAY BE WRITTEN: a read that is missing, failed, malformed or partial says
 * nothing about the document. It is "unknown", never "empty".
 * - A stored row is replaced only by a complete, successful read of that document.
 * - A read that failed for one document (`DocsSourceError` scope `doc`), or that holds something
 *   the database cannot keep, leaves the row exactly as it is and is counted in `unreadable`.
 * - A partial read (`truncated`) never replaces stored text, whole or partial: the row keeps its
 *   text, hash, embedding and times, and is listed in `keptPartial`. For a document with no row
 *   yet, the partial text is stored and the row is marked `truncated`.
 * - Nothing is ever deleted or blanked: not for a document that is no longer listed, not for one
 *   in the trash.
 * - A failure that is not about one document (the token, the network, the listing) ends the run
 *   with nothing written at all.
 * A run with anything in `unreadable`, `keptPartial` or `truncated` is a partial run
 * (`isPartial`); the command says so and exits with `EXIT_PARTIAL`.
 *
 * The summary holds counts and local row ids only. Titles, text, URLs and source ids stay in the
 * database.
 */
import { createHash } from 'node:crypto';
import type { Db } from '../db/engine.ts';
import { DocsSourceError, type DocsSource, type SourceDoc, type SourceDocRef } from './types.ts';

/** The most documents one import reads. More than this ends the import with a message, nothing written. */
export const MAX_IMPORT_DOCS = 2000;
const MAX_LIST_PAGES = 200;

export interface ImportOptions {
  /** The time recorded as `fetched_at`. Injected so that tests are exact. */
  now: Date;
  /** Keep only this document and the documents under it. In the source's own id spelling. */
  root?: string;
  maxDocs?: number;
}

export interface ImportSummary {
  /** Documents the source listed, trashed ones included. */
  listed: number;
  skippedTrashed: number;
  /** Listed, but not under the root that was asked for. */
  outsideRoot: number;
  /** Local row ids, ascending. */
  added: number[];
  changed: number[];
  unchanged: number[];
  /** Rows added this run that hold only part of their document, and are marked so. A subset of `added`. */
  truncated: number[];
  /** Rows left exactly as stored because the new read of their document was partial. In none of the lists above. */
  keptPartial: number[];
  /** Documents that could not be read at all this run. Whatever was stored for them is untouched. */
  unreadable: number;
}

/** The exit code of `lodestar docs import` when the run was partial: something could not be read whole. */
export const EXIT_PARTIAL = 3;

/** True when the run could not read every document whole. What was stored before is kept either way. */
export const isPartial = (s: ImportSummary): boolean => s.unreadable > 0 || s.keptPartial.length > 0 || s.truncated.length > 0;

/** Text the database can keep. A NUL character cannot be stored, and dropping it would change the text. */
const storable = (doc: SourceDoc): boolean => ![doc.title, doc.body, doc.url, doc.version].some((t) => typeof t !== 'string' || t.includes('\0'));

/** `sot_docs.path` for an imported row: from the source and its id, never from the title. */
export const docPath = (source: string, sourceId: string): string => `${source}/${sourceId}`;

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The refs under `root` (itself included), following `parentId` among the listed documents only. */
function underRoot(refs: SourceDocRef[], root: string): SourceDocRef[] {
  const parent = new Map(refs.map((r) => [r.id, r.parentId]));
  const inside = (id: string): boolean => {
    const seen = new Set<string>();
    for (let at: string | undefined = id; at !== undefined && !seen.has(at); at = parent.get(at)) {
      if (at === root) return true;
      seen.add(at);
    }
    return false;
  };
  return refs.filter((r) => inside(r.id));
}

export async function importDocs(db: Db, source: DocsSource, opts: ImportOptions): Promise<ImportSummary> {
  if (!/^[a-z][a-z0-9]*$/.test(source.name)) throw new Error('a docs source name is lower-case letters and digits');
  const maxDocs = opts.maxDocs ?? MAX_IMPORT_DOCS;

  // 1. List everything the source can see.
  const listed = new Map<string, SourceDocRef>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_PAGES) throw new DocsSourceError('the listing did not end; nothing was imported');
    const { docs, next } = await source.listDocs(cursor);
    for (const d of docs) if (!listed.has(d.id)) listed.set(d.id, d);
    if (listed.size > maxDocs) throw new DocsSourceError(`the source lists more than ${maxDocs} documents; narrow the import with --root. Nothing was imported`);
    if (!next) break;
    cursor = next;
  }
  const all = [...listed.values()];
  const scoped = opts.root === undefined ? all : underRoot(all, opts.root);
  const wanted = scoped.filter((r) => !r.trashed).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // 2. Read each document. A document trashed between the listing and the read is skipped too.
  // One that cannot be read is unknown: it is counted, and its stored row is not looked at again.
  const docs: SourceDoc[] = [];
  let trashedOnRead = 0;
  let unreadable = 0;
  for (const ref of wanted) {
    let doc: SourceDoc;
    try {
      doc = await source.getDoc(ref.id);
    } catch (e) {
      if (!(e instanceof DocsSourceError) || e.scope !== 'doc') throw e;
      unreadable++;
      continue;
    }
    if (doc.id !== ref.id || !storable(doc)) unreadable++;
    else if (doc.trashed) trashedOnRead++;
    else docs.push(doc);
  }

  // 3. Write, all or nothing.
  const summary: ImportSummary = { listed: all.length, skippedTrashed: scoped.length - wanted.length + trashedOnRead, outsideRoot: all.length - scoped.length, added: [], changed: [], unchanged: [], truncated: [], keptPartial: [], unreadable };
  const fetchedAt = opts.now.toISOString();
  await db.transaction(async (tx) => {
    for (const doc of docs) {
      const hash = sha256(doc.body);
      const fields = [doc.title, doc.body, doc.url, doc.version, doc.editedAt ?? null, hash, doc.truncated];
      const { rows } = await tx.query<{ id: string | number; same: boolean }>(
        `SELECT id, (title = $3 AND body = $4 AND source_url = $5 AND source_version = $6 AND source_edited_at IS NOT DISTINCT FROM $7::timestamptz AND content_sha256 = $8 AND truncated = $9) AS same
           FROM sot_docs WHERE source = $1 AND source_id = $2`,
        [source.name, doc.id, ...fields],
      );
      let id: number;
      if (rows.length && doc.truncated) {
        // Partial text says nothing about the rest of the document, so it never replaces what is stored.
        summary.keptPartial.push(Number(rows[0]!.id));
        continue;
      }
      if (!rows.length) {
        const inserted = await tx.query<{ id: string | number }>(
          `INSERT INTO sot_docs (path, source, source_id, title, body, source_url, source_version, source_edited_at, content_sha256, truncated, fetched_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9, $10, $11::timestamptz) RETURNING id`,
          [docPath(source.name, doc.id), source.name, doc.id, ...fields, fetchedAt],
        );
        id = Number(inserted.rows[0]!.id);
        summary.added.push(id);
      } else {
        id = Number(rows[0]!.id);
        if (rows[0]!.same) summary.unchanged.push(id);
        else {
          // The text changed, so an embedding computed from the old text no longer describes it.
          await tx.query(
            `UPDATE sot_docs SET title = $2, body = $3, source_url = $4, source_version = $5, source_edited_at = $6::timestamptz, content_sha256 = $7, truncated = $8,
                    fetched_at = $9::timestamptz, updated_at = $9::timestamptz, embedding = CASE WHEN content_sha256 = $7 THEN embedding ELSE NULL END
              WHERE id = $1`,
            [id, ...fields, fetchedAt],
          );
          summary.changed.push(id);
        }
      }
      if (doc.truncated) summary.truncated.push(id);
    }
  });
  for (const list of [summary.added, summary.changed, summary.unchanged, summary.truncated, summary.keptPartial]) list.sort((a, b) => a - b);
  return summary;
}
