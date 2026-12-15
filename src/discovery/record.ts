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
 * Running it again updates the same rows. A repository's connections that the new inventory no
 * longer shows are removed; a repository that is gone from the tool keeps its row with an old
 * `last_seen_at`. Everything is written in one transaction.
 */
import type { Db } from '../db/engine.ts';
import type { ConnectionKind, Detected, OrgInventory, SystemKind } from './vcs.ts';

export interface RecordSummary {
  repos: number;
  /** Systems written (inserted or updated). */
  systems: number;
  /** Connections written (inserted or updated). */
  connections: number;
  /** Connections of inventoried repositories that were removed because they no longer hold. */
  removed: number;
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
  const summary: RecordSummary = { repos: inv.repos.length, systems: 0, connections: 0, removed: 0 };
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
    const connection = async (systemId: string, name: string, kind: ConnectionKind, targetId: string | null, attrs: Record<string, unknown>): Promise<void> => {
      await tx.query(
        `INSERT INTO connections (system_id, name, kind, target_system_id, source, attrs, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (system_id, name) DO UPDATE SET kind = EXCLUDED.kind, target_system_id = EXCLUDED.target_system_id, source = EXCLUDED.source,
           attrs = EXCLUDED.attrs, last_seen_at = EXCLUDED.last_seen_at, updated_at = now()`,
        [systemId, name, kind, targetId, inv.tool, JSON.stringify(attrs), inv.at],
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
      const repoId = await system({
        name: systemName.repo(inv.tool, repo.fullName),
        kind: 'repository',
        externalId: repo.fullName,
        url: repo.url,
        attrs: {
          default_branch: repo.defaultBranch ?? null,
          visibility: repo.visibility,
          archived: repo.archived,
          fork: repo.fork,
          description: repo.description ?? null,
          pushed_at: repo.pushedAt ?? null,
          languages: repo.languages,
          primary_language: repo.primaryLanguage ?? null,
          ci: repo.ci.map((d) => d.id),
          deploy: repo.deploy.map((d) => d.id),
          codeowners: repo.codeowners,
          tree_truncated: repo.treeTruncated,
          notes: repo.notes,
        },
      });
      const kept: string[] = [];
      const link = async (name: string, kind: ConnectionKind, targetId: string, attrs: Record<string, unknown>) => {
        await connection(repoId, name, kind, targetId, attrs);
        kept.push(name);
      };
      await link(`hosted-on:${orgName}`, 'hosted-on', orgId, {});
      for (const d of repo.ci) {
        const target = await sharedSystem('ci', d);
        await link(`built-by:${target.name}`, 'built-by', target.id, { files: d.files, file_count: d.fileCount });
      }
      for (const d of repo.deploy) {
        const target = await sharedSystem('deploy', d);
        await link(`deployed-with:${target.name}`, 'deployed-with', target.id, { files: d.files, file_count: d.fileCount });
      }
      const gone = await tx.query<{ id: string }>('DELETE FROM connections WHERE system_id = $1 AND source = $2 AND NOT (name = ANY($3::text[])) RETURNING id', [repoId, inv.tool, kept]);
      summary.removed += gone.rows.length;
    }
  });
  return summary;
}
