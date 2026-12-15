/**
 * Item references (decision 0021). An item's own id is always `OPP-NNNN`. A reference to an item
 * in another project of the portfolio index is `project/OPP-NNNN`; only `depends_on` accepts it.
 */

/** A project's id in the portfolio index: the slug rule used for categories. */
export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** `project/OPP-NNNN`: an item in another project. */
export const QUALIFIED_ID = /^([a-z0-9][a-z0-9-]{0,39})\/(OPP-\d{4})$/;
/** What `depends_on` accepts: an id in this repo, or a qualified one. */
export const DEP_REF = /^(?:[a-z0-9][a-z0-9-]{0,39}\/)?OPP-\d{4}$/;

export interface Ref {
  /** Absent: this repo. */
  project?: string;
  id: string;
}

/** Splits a reference into project and id. Null when it is neither form. */
export function parseRef(s: string): Ref | null {
  const q = QUALIFIED_ID.exec(s);
  if (q) return { project: q[1]!, id: q[2]! };
  return /^OPP-\d{4}$/.test(s) ? { id: s } : null;
}

export const isQualified = (s: string): boolean => QUALIFIED_ID.test(s);

/**
 * What a cross-repo dependency resolved to. Only `done` meets it. `open`: the item exists and is
 * not finished. `invalid`: its file does not parse as an item, carries another id, or is too large or unreadable.
 * `unreachable`: the project could not be read. `no-index`: there is no portfolio index.
 * `bad-index`: an index was named or found and could not be used.
 */
export const EXTERNAL_STATUSES = ['done', 'open', 'unknown-project', 'unknown-item', 'invalid', 'unreachable', 'no-index', 'bad-index'] as const;
export type ExternalStatus = (typeof EXTERNAL_STATUSES)[number];
/** Qualified reference to what it resolved to. A reference that is absent was not resolved, and blocks. */
export type ExternalDeps = ReadonlyMap<string, ExternalStatus>;

/** A blocking dependency as shown to a reader: a cross-repo one carries why it blocks. */
export function blockLabel(dep: string, external?: ExternalDeps): string {
  if (!isQualified(dep)) return dep;
  const status = external?.get(dep) ?? 'not resolved';
  return `${dep} (${status === 'open' ? 'not done' : status})`;
}
