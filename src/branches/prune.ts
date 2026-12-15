/**
 * `lodestar branches prune`: delete remote branches whose pull request has merged. Sessions that
 * open a branch often cannot delete it, so merged branches pile up; a weekly workflow runs this.
 *
 * It only ever deletes a branch that has a merged PR, and keeps it when anything says it may
 * still be in use: it is the default or bus branch, it is protected, it has an open PR, a claim on
 * the bus names it, or it has moved since the merge (deleting would lose those commits).
 */
import { api, paginate } from '../github.ts';

export interface BranchInfo {
  name: string;
  sha: string;
  protected?: boolean;
}

export interface PullInfo {
  number: number;
  /** The head branch, in this repository (PRs from forks are left out by the client). */
  branch: string;
  /** The head commit the PR ended on. */
  sha: string;
  open: boolean;
  merged: boolean;
}

export interface PruneInput {
  branches: BranchInfo[];
  pulls: PullInfo[];
  defaultBranch: string;
  busBranch: string;
  /** Branches named by a claim on the bus. */
  claimed: Iterable<string>;
}

export interface PrunePlan {
  delete: { branch: string; pr: number }[];
  /** Branches with a merged PR that stay, and why. */
  keep: { branch: string; pr: number; reason: string }[];
}

/** Which branches to delete. Pure: the same input always gives the same plan. */
export function planPrune({ branches, pulls, defaultBranch, busBranch, claimed }: PruneInput): PrunePlan {
  const claims = new Set(claimed);
  const plan: PrunePlan = { delete: [], keep: [] };
  for (const b of [...branches].sort((x, y) => x.name.localeCompare(y.name))) {
    const mine = pulls.filter((p) => p.branch === b.name);
    // Newest merged PR: a branch reused for a second PR is judged by the later one.
    const merged = mine.filter((p) => p.merged).sort((x, y) => y.number - x.number)[0];
    if (!merged) continue;
    const open = mine.find((p) => p.open);
    const reason =
      b.name === defaultBranch
        ? 'it is the default branch'
        : b.name === busBranch
          ? 'it is the bus branch'
          : b.protected
            ? 'it is protected'
            : open
              ? `PR #${open.number} is open`
              : claims.has(b.name)
                ? 'a claim on the bus names it'
                : b.sha !== merged.sha
                  ? `it has moved since PR #${merged.number} merged`
                  : null;
    if (reason) plan.keep.push({ branch: b.name, pr: merged.number, reason });
    else plan.delete.push({ branch: b.name, pr: merged.number });
  }
  return plan;
}

/** What prune needs from the host: GitHub in production, a fake in tests. */
export interface BranchHost {
  defaultBranch(): Promise<string>;
  branches(): Promise<BranchInfo[]>;
  pulls(): Promise<PullInfo[]>;
  deleteBranch(name: string): Promise<void>;
}

export interface PruneResult extends PrunePlan {
  /** Deletions that the host refused; the others still went ahead. */
  failed: { branch: string; error: string }[];
}

export async function prune(host: BranchHost, opts: { busBranch: string; claimed: Iterable<string>; dryRun?: boolean }): Promise<PruneResult> {
  const [defaultBranch, branches, pulls] = await Promise.all([host.defaultBranch(), host.branches(), host.pulls()]);
  const plan = planPrune({ branches, pulls, defaultBranch, busBranch: opts.busBranch, claimed: opts.claimed });
  const failed: PruneResult['failed'] = [];
  if (!opts.dryRun) {
    for (const d of plan.delete) {
      try {
        await host.deleteBranch(d.branch);
      } catch (e) {
        failed.push({ branch: d.branch, error: (e as Error).message.split('\n')[0]! });
      }
    }
  }
  return { ...plan, delete: plan.delete.filter((d) => !failed.some((f) => f.branch === d.branch)), failed };
}

interface RawPull {
  number: number;
  state: string;
  merged_at: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

export function githubBranches(token: string, slug: string): BranchHost {
  return {
    async defaultBranch() {
      return ((await api(token, `/repos/${slug}`)) as { default_branch: string }).default_branch;
    },
    async branches() {
      const raw = await paginate<{ name: string; commit: { sha: string }; protected?: boolean }>(token, `/repos/${slug}/branches`);
      return raw.map((b) => ({ name: b.name, sha: b.commit.sha, protected: b.protected ?? false }));
    },
    async pulls() {
      const raw = await paginate<RawPull>(token, `/repos/${slug}/pulls?state=all`);
      return raw
        .filter((p) => p.head.repo?.full_name.toLowerCase() === slug.toLowerCase())
        .map((p) => ({ number: p.number, branch: p.head.ref, sha: p.head.sha, open: p.state === 'open', merged: p.merged_at !== null }));
    },
    async deleteBranch(name) {
      await api(token, `/repos/${slug}/git/refs/heads/${name.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' });
    },
  };
}
