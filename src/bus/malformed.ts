/**
 * Malformed records. Only the CLI writes to the bus, but one file that does not parse, or parses
 * into the wrong shape, used to throw in every list function and so stop `status`, `next`, `claim`
 * and the review gate for every agent. The list functions now skip such a file and say so here:
 * each skipped path is remembered once per process, and the CLI prints them when it exits.
 */
import type { BusView } from './bus.ts';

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
