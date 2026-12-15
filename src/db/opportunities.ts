import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { crossCheck } from '../matrix/load.ts';
import { Opportunity } from '../matrix/schema.ts';
import type { Db } from './engine.ts';

const FILE_NAME = /^OPP-\d{4}\.yaml$/;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** An import that was refused before anything was written. `errors` says which file and why. */
export class ImportRejected extends Error {
  constructor(readonly errors: string[]) {
    super(`import rejected, nothing was written:\n${errors.map((e) => `  ${e}`).join('\n')}`);
  }
}

interface MatrixFile {
  name: string;
  raw: Buffer;
  /** The file as parsed, before the schema applies defaults. */
  doc: unknown;
  opp: Opportunity;
}

/** Reads and validates every opportunity file in `dir` with the same rules as `lodestar validate`. Throws `ImportRejected` on any error. */
export function readMatrixFiles(dir: string): MatrixFile[] {
  const errors: string[] = [];
  const files: MatrixFile[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort()) {
    const raw = readFileSync(join(dir, name));
    let doc: unknown;
    try {
      doc = YAML.parse(raw.toString('utf8'));
    } catch (e) {
      errors.push(`${name}: invalid YAML: ${(e as Error).message}`);
      continue;
    }
    const parsed = Opportunity.safeParse(doc);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) errors.push(`${name}: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
      continue;
    }
    if (name !== `${parsed.data.id}.yaml`) {
      errors.push(`${name}: filename must be ${parsed.data.id}.yaml`);
      continue;
    }
    files.push({ name, raw, doc, opp: parsed.data });
  }
  errors.push(...crossCheck(files.map((f) => f.opp)));
  if (errors.length) throw new ImportRejected(errors);
  return files;
}

export interface ImportSummary {
  files: number;
  added: string[];
  changed: string[];
  removed: string[];
}

const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));

/**
 * Makes the `opportunities` and `opportunity_deps` tables mirror the files in `dir`: new files are
 * added, changed files replaced, rows whose file is gone removed. All files are validated first and
 * all writes happen in one transaction, so a rejected or failed import leaves the tables as they were.
 */
export async function importMatrix(db: Db, dir: string): Promise<ImportSummary> {
  const files = readMatrixFiles(dir);
  return db.transaction(async (tx) => {
    const before = new Map((await tx.query<{ id: string; raw_sha256: string }>('SELECT id, raw_sha256 FROM opportunities')).rows.map((r) => [r.id, r.raw_sha256]));
    const ids = files.map((f) => f.opp.id);
    const summary: ImportSummary = { files: files.length, added: [], changed: [], removed: [...before.keys()].filter((id) => !ids.includes(id)).sort() };

    await tx.query('DELETE FROM opportunity_deps');
    await tx.query('DELETE FROM opportunities WHERE NOT (id = ANY($1::text[]))', [ids]);
    for (const { name, raw, doc, opp: o } of files) {
      const hash = sha256(raw);
      if (!before.has(o.id)) summary.added.push(o.id);
      else if (before.get(o.id) !== hash) summary.changed.push(o.id);
      await tx.query(
        `INSERT INTO opportunities AS o
           (id, file_name, title, type, pillar, milestone, theater, category, status, summary, agent_mode, due, owner,
            source, acceptance, scores, rationale, actuals, doc, raw, raw_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         ON CONFLICT (id) DO UPDATE SET
           file_name = excluded.file_name, title = excluded.title, type = excluded.type, pillar = excluded.pillar,
           milestone = excluded.milestone, theater = excluded.theater, category = excluded.category, status = excluded.status,
           summary = excluded.summary, agent_mode = excluded.agent_mode, due = excluded.due, owner = excluded.owner,
           source = excluded.source, acceptance = excluded.acceptance, scores = excluded.scores, rationale = excluded.rationale,
           actuals = excluded.actuals, doc = excluded.doc, raw = excluded.raw, raw_sha256 = excluded.raw_sha256,
           imported_at = CASE WHEN o.raw_sha256 = excluded.raw_sha256 THEN o.imported_at ELSE excluded.imported_at END`,
        [
          o.id, name, o.title, o.type, o.pillar, o.milestone ?? null, o.theater ?? null, o.category ?? null, o.status, o.summary,
          o.agent_mode, o.due ?? null, o.owner ?? null, o.source, o.acceptance, json(o.scores), json(o.rationale), json(o.actuals),
          json(doc), new Uint8Array(raw), hash,
        ],
      );
    }
    for (const { opp: o } of files) {
      for (const [position, dep] of o.depends_on.entries()) {
        await tx.query('INSERT INTO opportunity_deps (opp_id, depends_on, position) VALUES ($1, $2, $3)', [o.id, dep, position]);
      }
    }
    return summary;
  });
}

/** Every stored file, name and bytes, in name order. Fails if a stored file no longer matches its checksum. */
export async function storedFiles(db: Db): Promise<{ name: string; raw: Uint8Array }[]> {
  const { rows } = await db.query<{ file_name: string; raw: Uint8Array; raw_sha256: string }>('SELECT file_name, raw, raw_sha256 FROM opportunities ORDER BY file_name');
  return rows.map((r) => {
    if (!FILE_NAME.test(r.file_name)) throw new Error(`stored file name ${JSON.stringify(r.file_name)} is not an opportunity file name`);
    if (sha256(r.raw) !== r.raw_sha256) throw new Error(`${r.file_name}: stored bytes do not match their checksum`);
    return { name: r.file_name, raw: r.raw };
  });
}

/** Writes every stored opportunity file into `outDir` under its own name, byte for byte. Returns the names. */
export async function exportMatrix(db: Db, outDir: string): Promise<string[]> {
  const files = await storedFiles(db);
  mkdirSync(outDir, { recursive: true });
  for (const f of files) writeFileSync(join(outDir, f.name), f.raw);
  return files.map((f) => f.name);
}

interface Row {
  id: string; title: string; type: string; pillar: string; milestone: string | null; theater: string | null; category: string | null;
  status: string; summary: string; agent_mode: string; due: string | null; owner: string | null; source: string[]; acceptance: string[];
  scores: unknown; rationale: unknown; actuals: unknown; doc: unknown; depends_on: string[];
}

/** The opportunities as the typed columns hold them (not from `doc`), in id order, in the shape `loadMatrix` returns. */
export async function readOpportunities(db: Db): Promise<{ fromColumns: Record<string, unknown>; doc: unknown }[]> {
  const { rows } = await db.query<Row>(
    `SELECT o.id, o.title, o.type, o.pillar, o.milestone, o.theater, o.category, o.status, o.summary, o.agent_mode,
            o.due::text AS due, o.owner, o.source, o.acceptance, o.scores, o.rationale, o.actuals, o.doc,
            ARRAY(SELECT d.depends_on FROM opportunity_deps d WHERE d.opp_id = o.id ORDER BY d.position) AS depends_on
       FROM opportunities o ORDER BY o.id`,
  );
  return rows.map(({ doc, ...r }) => ({ doc, fromColumns: Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) }));
}

/**
 * Compares the database with the files in `dir`. Returns one line per difference; none means the
 * stored bytes equal the files, no file is missing on either side, and every row's typed columns
 * say what the schema says about its file.
 */
export async function checkMatrix(db: Db, dir: string): Promise<string[]> {
  const problems: string[] = [];
  const onDisk = new Map(readdirSync(dir).filter((f) => f.endsWith('.yaml')).map((f) => [f, readFileSync(join(dir, f))]));
  const stored = await storedFiles(db);
  for (const f of stored) {
    const disk = onDisk.get(f.name);
    if (!disk) problems.push(`${f.name}: in the database but not in the folder`);
    else if (!disk.equals(f.raw)) problems.push(`${f.name}: the database copy differs from the file`);
    onDisk.delete(f.name);
  }
  for (const name of [...onDisk.keys()].sort()) problems.push(`${name}: in the folder but not in the database`);
  for (const { fromColumns, doc } of await readOpportunities(db)) {
    const parsed = Opportunity.safeParse(doc);
    if (!parsed.success) problems.push(`${String(fromColumns.id)}: the stored document no longer passes the schema`);
    else if (!sameValue(parsed.data, fromColumns)) problems.push(`${parsed.data.id}: the typed columns differ from the stored document`);
  }
  return problems;
}

/** Deep equality for JSON-like values, ignoring key order. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
