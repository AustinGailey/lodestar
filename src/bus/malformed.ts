/**
 * Malformed records. Only the CLI writes to the bus, but one file that does not parse, or parses
 * into the wrong shape, used to throw in every list function and so stop `status`, `next`, `claim`
 * and the review gate for every agent. The list functions now skip such a file and say so here:
 * each skipped path is remembered once per process, and the CLI prints them when it exits.
 */
import { BusConflict, type BusView } from './bus.ts';

export interface Skipped {
  path: string;
  why: string;
  /** What the file parsed into, when it parsed and only its shape is wrong. */
  value?: unknown;
}

const seen = new Map<string, string>();

/** Every record skipped so far in this process, by path. */
export function skippedRecords(): Skipped[] {
  return [...seen].sort(([a], [b]) => a.localeCompare(b)).map(([path, why]) => ({ path, why }));
}

export function clearSkipped(): void {
  seen.clear();
}

export const isStr = (x: unknown): x is string => typeof x === 'string';

/** One line, short: the reason is printed in a terminal and may quote a parser. */
const brief = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 120);

/**
 * Read the records at `paths`. `parse` turns a file's text into a record and `problem` names what
 * is wrong with its shape (null: nothing). A file that fails either is left out of the result,
 * added to `skipped` when the caller wants to know, and remembered for `skippedRecords`.
 */
export function readRecords<T>(
  view: BusView,
  paths: string[],
  parse: (path: string, text: string) => T,
  problem: (record: T) => string | null,
  skipped?: Skipped[],
): T[] {
  const out: T[] = [];
  for (const path of paths) {
    let why: string | null;
    let value: unknown;
    try {
      const text = view.read(path);
      // The view's commit is fixed, so a listed path was not "gone" when it reads null: git cannot
      // open it (a gitlink whose object is missing, say). It may hold any record, so it is skipped
      // and reported like a damaged one, and every rule that refuses on a skipped record applies.
      if (text === null) throw new Error('cannot be read');
      const record = parse(path, text);
      value = record;
      why = record !== null && typeof record === 'object' && !Array.isArray(record) ? problem(record) : 'not an object';
      if (why === null) out.push(record);
    } catch (e) {
      why = brief(e);
    }
    if (why !== null) {
      seen.set(path, why);
      skipped?.push({ path, why, ...(value !== undefined ? { value } : {}) });
    }
  }
  return out;
}

export const parseJson = <T>(_: string, text: string) => JSON.parse(text) as T;

/** The first of `fields` that is not a string on `record`, as a reason; null when all are. */
export function missingString(record: object, fields: readonly string[]): string | null {
  const bad = fields.find((f) => !isStr((record as Record<string, unknown>)[f]));
  return bad ? `"${bad}" is missing or not a string` : null;
}

/**
 * A record read by path (one claim, one presence record) that does not parse, cannot be read or
 * has the wrong shape. It names the file and the repair, so nobody gets a bare JSON SyntaxError.
 * It is a BusConflict: the transaction it is thrown in writes nothing.
 */
export class MalformedRecord extends BusConflict {
  constructor(
    readonly path: string,
    readonly why: string,
  ) {
    super(`malformed bus record ${path}: ${why}. A human repairs or removes it on the bus (\`lodestar validate --bus\` lists every malformed record)`);
    this.name = 'MalformedRecord';
  }
}

/**
 * Read one record by path, with the same shape check its list function uses (`problem`). Null when
 * the file is absent; a file that does not parse, cannot be read or has the wrong shape throws
 * `MalformedRecord` and is remembered for `skippedRecords`, like a skipped list entry.
 */
export function readOne<T>(view: BusView, path: string, parse: (path: string, text: string) => T, problem: (record: T) => string | null): T | null {
  // `read` gives null both for an absent file and for one git cannot open; only a listed path exists.
  const text = view.read(path);
  if (text === null) {
    if (!view.commit || !view.list(path.slice(0, path.lastIndexOf('/'))).includes(path)) return null;
  }
  let why: string | null;
  let record: T | undefined;
  try {
    if (text === null) throw new Error('cannot be read');
    record = parse(path, text);
    why = record !== null && typeof record === 'object' && !Array.isArray(record) ? problem(record) : 'not an object';
  } catch (e) {
    why = brief(e);
  }
  if (why !== null) {
    seen.set(path, why);
    throw new MalformedRecord(path, why);
  }
  return record!;
}
