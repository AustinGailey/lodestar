/**
 * Verified mode: lodestar.yaml provenance before the policy counts (OPP-0120, decision 0071).
 *
 * With verified mode on, the automation level (`autonomy:`) and the humans list (`humans:`) come
 * from lodestar.yaml on main, never from the working checkout, and they count only when the newest
 * commit touching lodestar.yaml on main is proven to come from a listed login:
 *  - route A: a valid signature that GitHub did not make itself (a squash merge is signed by GitHub,
 *    which proves nothing), whose signer is a listed login (GraphQL, since REST doesn't name the signer);
 *  - route B: exactly one merged PR whose merge commit is that commit, approved by a listed login at
 *    its head with no objection (`mergeEvidence`, decision 0068 rules included).
 * Git author and committer fields and the API's author.login are never read. Shared credentials,
 * missing access and any failed read are not proof: the check waits and says why (fail closed).
 *
 * The policy text and the provenance are read from one origin/main commit (`mainSnapshot`), and the
 * proof is cached per process by the commit that last touched lodestar.yaml.
 */
import YAML from 'yaml';
import { git } from '../git.ts';
import { DEFAULT_LEVEL, parseAutonomy, resolve, type Policy } from './policy.ts';
import { mergeEvidence, oneLineText, parseHumans, type Access, type MainConfig, type VerifiedConfig } from './verified.ts';

const CONFIG = 'lodestar.yaml';
const SHA = /^[0-9a-f]{40}$/;
const short = (sha: string) => (SHA.test(sha) ? sha.slice(0, 12) : 'an unexpected value');

/** lodestar.yaml on one origin/main commit: its text and the newest commit that touched it. */
export type MainSnapshot =
  | { mainSha: string; text: string | null; pathSha: string | null; stale?: string }
  | { error: string };

/**
 * Read main once: fetch it (unless `fetch` is false), resolve `refs/remotes/<remote>/main` to one
 * commit, and read lodestar.yaml and the newest commit touching it from that commit only. A failed
 * fetch reads main as last fetched (as `readMainConfig`); no such ref is an error. Never throws.
 */
export function mainSnapshot(repo: string, opts: { fetch?: boolean } = {}): MainSnapshot {
  const remote = process.env.LODESTAR_REMOTE ?? 'origin';
  const ref = `refs/remotes/${remote}/main`;
  let stale: string | undefined;
  if (opts.fetch !== false) {
    try {
      git(repo, ['fetch', '--quiet', remote, `+refs/heads/main:${ref}`]);
    } catch (e) {
      stale = oneLineText((e as Error).message);
    }
  }
  let mainSha: string;
  try {
    mainSha = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
  } catch {
    return { error: stale ? `main could not be fetched (${stale}) and it was never fetched before (no ${ref})` : `${ref} does not resolve` };
  }
  try {
    const listed = git(repo, ['ls-tree', '--name-only', mainSha, '--', CONFIG]);
    if (!listed) return { mainSha, text: null, pathSha: null, ...(stale ? { stale } : {}) };
    const text = git(repo, ['show', `${mainSha}:${CONFIG}`], { raw: true });
    const pathSha = git(repo, ['log', '-1', '--format=%H', mainSha, '--', CONFIG]).trim() || null;
    return { mainSha, text, pathSha, ...(stale ? { stale } : {}) };
  } catch (e) {
    return { error: oneLineText((e as Error).message) };
  }
}

/** The snapshot as `effectiveVerified` reads main. */
export function asMainConfig(s: MainSnapshot): MainConfig {
  return 'error' in s ? { error: s.error } : { text: s.text, ...(s.stale ? { stale: s.stale } : {}) };
}

/**
 * Whether verified mode might be on, without reaching the network: on in this checkout, or on in
 * main as last fetched. Unreadable counts as on (the full read then refuses, saying why). When this
 * is false, nothing about the checks changes and no fetch or GitHub call is made.
 */
export function verifiedMaybeOn(local: () => VerifiedConfig | null, lastMain: MainSnapshot): boolean {
  try {
    if (local()) return true;
  } catch {
    return true;
  }
  if ('error' in lastMain || lastMain.text === null) return false;
  try {
    const doc = YAML.parse(lastMain.text) as { humans?: unknown } | null;
    return doc?.humans !== undefined && parseHumans(doc.humans).verified;
  } catch {
    return true;
  }
}

/** The automation policy set by lodestar.yaml on main (its `autonomy:` key), else the default. Throws when it is invalid. */
export function policyFromMain(text: string | null): Policy {
  let doc: { autonomy?: unknown } | null = null;
  if (text !== null) {
    try {
      doc = YAML.parse(text) as { autonomy?: unknown } | null;
    } catch (e) {
      throw new Error(`${CONFIG} on main can't be parsed (${oneLineText((e as Error).message)}), so the automation level is unknown`);
    }
  }
  const s = doc?.autonomy ? parseAutonomy(doc.autonomy, `${CONFIG} on main`) : null;
  return s ? resolve(s, 'main') : resolve({ level: DEFAULT_LEVEL }, 'default');
}

export interface Proof {
  ok: boolean;
  reason: string;
}

export const SIGNATURE_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) { ... on Commit { signature { isValid wasSignedByGitHub signer { login } } } }
  }
}`;

const unproven = (why: string): { ok: false; reason: string } => ({
  ok: false,
  reason: `${why}; so ${CONFIG} on main is not proven to come from a listed login, the policy it sets does not count, and every check waits (OPP-0120). Enable or change it with a commit a listed login signs, or a squash-merged PR a listed login approves`,
});

/** Route A: the commit's signature names a listed login, and GitHub did not sign it itself. Null when it proves nothing. */
async function signedByListed(access: Extract<Access, { state: 'ok' }>, sha: string): Promise<string | null> {
  const [owner, name] = access.slug.split('/');
  try {
    const got = (await access.graphql(SIGNATURE_QUERY, { owner, name, oid: sha })) as {
      data?: { repository?: { object?: { signature?: { isValid?: unknown; wasSignedByGitHub?: unknown; signer?: { login?: unknown } | null } | null } | null } | null };
      errors?: unknown;
    } | null;
    if (!got || (got.errors !== undefined && got.errors !== null)) return null;
    const sig = got.data?.repository?.object?.signature;
    if (!sig || sig.isValid !== true || sig.wasSignedByGitHub !== false) return null;
    const login = sig.signer?.login;
    return typeof login === 'string' && access.logins.has(login.toLowerCase()) ? login.toLowerCase() : null;
  } catch {
    // GraphQL may be blocked (cloud sessions): not proof, but route B may still prove it.
    return null;
  }
}

/**
 * Whether the newest commit touching lodestar.yaml on main (`pathSha`, as this checkout's
 * origin/main has it) comes from a listed login. Pure over `access`'s fetchers; never throws.
 */
export async function configProvenance(access: Access, pathSha: string): Promise<Proof> {
  if (access.state !== 'ok') return unproven(access.reason);
  if (!SHA.test(pathSha)) return unproven(`the commit that last changed ${CONFIG} on main is not a commit id`);
  let newest: unknown;
  try {
    const got = await access.fetch(`/repos/${access.slug}/commits?path=${CONFIG}&sha=main&per_page=1`);
    newest = Array.isArray(got) ? (got[0] as { sha?: unknown } | undefined)?.sha : undefined;
  } catch (e) {
    return unproven(`GitHub could not say which commit last changed ${CONFIG} on main (${oneLineText((e as Error).message)})`);
  }
  if (typeof newest !== 'string') return unproven(`GitHub names no commit that changed ${CONFIG} on main`);
  if (newest !== pathSha) {
    return unproven(`GitHub's newest commit changing ${CONFIG} on main (${short(newest)}) is not the one this checkout's main has (${short(pathSha)}), so what was read is stale: fetch main and run it again`);
  }
  const signer = await signedByListed(access, pathSha);
  if (signer) return { ok: true, reason: `${CONFIG} on main (${short(pathSha)}) is signed by the listed login ${signer}` };

  let pulls: unknown;
  try {
    pulls = await access.fetch(`/repos/${access.slug}/commits/${pathSha}/pulls`);
  } catch (e) {
    return unproven(`it is not signed by a listed login, and GitHub could not list the PRs of ${short(pathSha)} (${oneLineText((e as Error).message)})`);
  }
  const merged = (Array.isArray(pulls) ? pulls : []).filter(
    (p): p is { number: number; merged_at: string; merge_commit_sha: string; head: { sha: string } } =>
      !!p && typeof p === 'object' && typeof (p as { merged_at?: unknown }).merged_at === 'string' && (p as { merge_commit_sha?: unknown }).merge_commit_sha === pathSha,
  );
  if (merged.length !== 1) {
    return unproven(
      merged.length
        ? `more than one merged PR claims ${short(pathSha)} as its merge commit`
        : `${short(pathSha)} is neither signed by a listed login nor the merge commit of a merged PR (a commit inside a non-squash merge counts as neither: squash-merge, or sign the commit)`,
    );
  }
  const pr = merged[0]!;
  const head = pr.head?.sha;
  if (!Number.isInteger(pr.number) || pr.number <= 0 || typeof head !== 'string' || !SHA.test(head)) return unproven(`GitHub's answer for the PR that merged ${short(pathSha)} has no number or head`);
  let got: Awaited<ReturnType<typeof mergeEvidence>>;
  try {
    got = await mergeEvidence(access, pr.number, head);
  } catch (e) {
    return unproven(`GitHub could not be read for PR #${pr.number} (${oneLineText((e as Error).message)})`);
  }
  if (got.humans.objectedBy) return unproven(`a listed login objected to PR #${pr.number}, which merged ${short(pathSha)}`);
  if (!got.humans.approvedBy) return unproven(`no listed login approved PR #${pr.number} at its head, and it merged ${short(pathSha)}`);
  return { ok: true, reason: `${CONFIG} on main (${short(pathSha)}) came from PR #${pr.number}, which a listed login approved` };
}

const proofs = new Map<string, Promise<Proof>>();

/** `configProvenance`, once per process for each repository and commit. */
export function cachedProvenance(access: Access, pathSha: string): Promise<Proof> {
  if (access.state !== 'ok') return configProvenance(access, pathSha);
  const key = `${access.slug.toLowerCase()} ${pathSha}`;
  let p = proofs.get(key);
  if (!p) {
    p = configProvenance(access, pathSha);
    proofs.set(key, p);
  }
  return p;
}

/** Tests only: forget cached proofs. */
export function clearProvenanceCache(): void {
  proofs.clear();
}

export type TrustedPolicy = { ok: true; policy: Policy; reason: string } | { ok: false; reason: string };

/**
 * Verified mode's policy for a check: from lodestar.yaml on main (the snapshot), counted only when
 * its provenance is proven. `open` opens GitHub for the evidence (called only here, with verified on).
 */
export async function trustedPolicy(snap: MainSnapshot, open: () => Promise<Access>): Promise<TrustedPolicy> {
  if ('error' in snap) return { ok: false, reason: `${CONFIG} on main can't be read (${oneLineText(snap.error, 400)}), so the policy is unknown and the check waits. Fetch main (git fetch) and run it again` };
  if (snap.text === null || snap.pathSha === null) {
    return unproven(`main has no ${CONFIG}, so there is no policy on main to prove (verified mode is on in this checkout only)`);
  }
  let policy: Policy;
  try {
    policy = policyFromMain(snap.text);
  } catch (e) {
    return { ok: false, reason: `${oneLineText((e as Error).message, 400)}; the check waits` };
  }
  const proof = await cachedProvenance(await open(), snap.pathSha);
  return proof.ok ? { ok: true, policy, reason: proof.reason } : { ok: false, reason: proof.reason };
}
