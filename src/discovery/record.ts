/**
 * Writes an inventory to the database as Systems and Connections (decision 0017). Tool-neutral: it
 * reads an `OrgInventory` and never asks which tool produced it.
 *
 * - one `version-control` system for the organisation, with a `data-feed` connection (the read-only
 *   feed Discovery holds on it);
 * - one `repository` system per repository, `hosted-on` the organisation;
 * - one `ci` or `deploy` system per CI service or deploy tool found, shared by every repository
 *   that uses it, with a `built-by` or `deployed-with` connection from each of those repositories.
 *
 * Running it again updates the same rows, in one transaction. Unknown is not empty: for a part of a
 * repository that was not read this time (`RepoInventory.unknown`), what was stored before stays as
 * it is. Nothing of it is deleted or overwritten; only what was positively seen is added. A
 * connection is removed only when the repository's file list was read whole and no longer shows
 * it. The same holds for what the listing says about a repository: a field it did not give in a
 * form that was understood (`VcsRepo.unread`) keeps its stored value. A repository that is gone
 * from the tool keeps its row with an old `last_seen_at`.
 */
import type { Db } from '../db/engine.ts';
import { LISTING_FIELDS, type ConnectionKind, type Detected, type Facet, type ListingField, type OrgInventory, type SystemKind } from './vcs.ts';

export interface RecordSummary {
  repos: number;
  /** Systems written (inserted or updated). */
  systems: number;
  /** Connections written (inserted or updated). */
  connections: number;
  /** Connections removed because a complete read of the repository's files no longer shows them. */
  removed: number;
  /** The repositories with a part that was not read this time, and which parts. What was stored before for those parts was kept. */
  partial: { repo: string; unknown: Facet[] }[];
}

interface SystemRow {
  name: string;
  kind: SystemKind;
  externalId: string;
  url?: string;
  attrs: Record<string, unknown>;
}

export const systemName = {
  org: (tool: string, org: string) => `${tool}:${org}`,
  repo: (tool: string, fullName: string) => `${tool}:${fullName}`,
  ci: (id: string) => `ci:${id}`,
  deploy: (id: string) => `deploy:${id}`,
};

export async function recordInventory(db: Db, inv: OrgInventory): Promise<RecordSummary> {
  const summary: RecordSummary = { repos: inv.repos.length, systems: 0, connections: 0, removed: 0, partial: [] };
  await db.transaction(async (tx) => {
    const system = async (row: SystemRow, keepAttrs = false): Promise<string> => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO systems (name, kind, source, external_id, url, attrs, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (name) DO UPDATE SET kind = EXCLUDED.kind, external_id = EXCLUDED.external_id, url = COALESCE(EXCLUDED.url, systems.url),
           attrs = CASE WHEN $8 THEN systems.attrs ELSE EXCLUDED.attrs END, last_seen_at = EXCLUDED.last_seen_at, updated_at = now()
         RETURNING id`,
        [row.name, row.kind, inv.tool, row.externalId, row.url ?? null, JSON.stringify(row.attrs), inv.at, keepAttrs],
      );
      summary.systems++;
      return rows[0]!.id;
    };
    /** `addOnly`: a connection that is already there keeps its kind, target and attrs; only its date moves. */
    const connection = async (systemId: string, name: string, kind: ConnectionKind, targetId: string | null, attrs: Record<string, unknown>, addOnly = false): Promise<void> => {
      await tx.query(
        `INSERT INTO connections (system_id, name, kind, target_system_id, source, attrs, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (system_id, name) DO UPDATE SET
           kind = CASE WHEN $8 THEN connections.kind ELSE EXCLUDED.kind END,
           target_system_id = CASE WHEN $8 THEN connections.target_system_id ELSE EXCLUDED.target_system_id END,
           source = CASE WHEN $8 THEN connections.source ELSE EXCLUDED.source END,
           attrs = CASE WHEN $8 THEN connections.attrs ELSE EXCLUDED.attrs END,
           last_seen_at = EXCLUDED.last_seen_at, updated_at = now()`,
        [systemId, name, kind, targetId, inv.tool, JSON.stringify(attrs), inv.at, addOnly],
      );
      summary.connections++;
    };

    const orgName = systemName.org(inv.tool, inv.org);
    const orgId = await system({ name: orgName, kind: 'version-control', externalId: inv.org, attrs: { tool: inv.tool, label: inv.label, repositories: inv.repos.length } });
    await connection(orgId, `data-feed:${inv.tool}`, 'data-feed', null, { access: 'read-only', repositories: inv.repos.length, inventoried_at: inv.at });

    // A CI service or deploy tool is one system however many repositories use it.
    const shared = new Map<string, string>();
    const sharedSystem = async (kind: 'ci' | 'deploy', d: Detected): Promise<{ id: string; name: string }> => {
      const name = systemName[kind](d.id);
      let id = shared.get(name);
      if (!id) {
        id = await system({ name, kind, externalId: d.id, attrs: { label: d.label } }, true);
        shared.set(name, id);
      }
      return { id, name };
    };

    for (const repo of inv.repos) {
      const name = systemName.repo(inv.tool, repo.fullName);
      const unknown = new Set<Facet>(repo.unknown);
      if (unknown.size) summary.partial.push({ repo: repo.fullName, unknown: [...repo.unknown] });
      // What is stored now. For a part that was not read this time it is the truth we keep.
      const stored = unknown.size ? ((await tx.query<{ attrs: Record<string, unknown> }>('SELECT attrs FROM systems WHERE name = $1', [name])).rows[0]?.attrs ?? {}) : {};
      const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      /** Complete file list: exactly what was found. Otherwise: what was stored, plus what was positively seen. */
      const found = (key: 'ci' | 'deploy'): string[] => {
        const seen = repo[key].map((d) => d.id);
        return unknown.has('files') ? [...new Set([...ids(stored[key]), ...seen])] : seen;
      };
      /** A listing field: what the listing said, or, when it was not understood, what was stored before (null when never known). */
      const unread = new Set(repo.unread ?? []);
      const detail = (field: ListingField, said: unknown): unknown => (unread.has(field) ? (stored[LISTING_FIELDS[field]] ?? null) : said);
      const repoId = await system({
        name,
        kind: 'repository',
        externalId: repo.fullName,
        url: repo.url,
        attrs: {
          default_branch: detail('defaultBranch', repo.defaultBranch ?? null),
          visibility: detail('visibility', repo.visibility) ?? 'unknown',
          archived: detail('archived', repo.archived ?? null),
          fork: detail('fork', repo.fork ?? null),
          description: detail('description', repo.description ?? null),
          pushed_at: detail('pushedAt', repo.pushedAt ?? null),
          // Never read: null (unknown), not an empty report.
          languages: unknown.has('languages') ? (stored.languages ?? null) : repo.languages,
          primary_language: unknown.has('languages') ? (stored.primary_language ?? null) : (repo.primaryLanguage ?? null),
          ci: found('ci'),
          deploy: found('deploy'),
          codeowners: unknown.has('codeowners') ? (stored.codeowners ?? null) : repo.codeowners,
          tree_truncated: repo.treeTruncated,
          // The parts above that are kept from an earlier run (or never read), and why.
          unknown: repo.unknown,
          notes: repo.notes,
        },
      });
      const kept: string[] = [];
      const link = async (linkName: string, kind: ConnectionKind, targetId: string, attrs: Record<string, unknown>, addOnly = false) => {
        await connection(repoId, linkName, kind, targetId, attrs, addOnly);
        kept.push(linkName);
      };
      await link(`hosted-on:${orgName}`, 'hosted-on', orgId, {});
      // With an incomplete file list a finding is still a fact (the file is there), so it is added,
      // but its evidence may be partial: a connection that is already stored is not rewritten.
      const partialFiles = unknown.has('files');
      for (const d of repo.ci) {
        const target = await sharedSystem('ci', d);
        await link(`built-by:${target.name}`, 'built-by', target.id, { files: d.files, file_count: d.fileCount }, partialFiles);
      }
      for (const d of repo.deploy) {
        const target = await sharedSystem('deploy', d);
        await link(`deployed-with:${target.name}`, 'deployed-with', target.id, { files: d.files, file_count: d.fileCount }, partialFiles);
      }
      // Only a complete file list can say a connection no longer holds.
      if (partialFiles) continue;
      const gone = await tx.query<{ id: string }>('DELETE FROM connections WHERE system_id = $1 AND source = $2 AND NOT (name = ANY($3::text[])) RETURNING id', [repoId, inv.tool, kept]);
      summary.removed += gone.rows.length;
    }
  });
  return summary;
}
