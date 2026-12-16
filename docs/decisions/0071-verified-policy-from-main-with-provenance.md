# 0071: In verified mode the policy comes from main, and counts only once its provenance is proven

- **Status:** accepted
- **Date:** 2026-12-16
- **Opportunity:** OPP-0120
- **Decided by:** the builder (builder-3120) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with a staged scope and binding conditions (bus decision
  20261216T033851978Z-reviewer-5a7d-ae55). The plan check was `auto` at the autopilot level, so no
  human decided this. A human can veto it.
- **Follow-up:** OPP-0150 (the sites this slice leaves out).

## Context
Verified mode (decision 0049) reads the human's say from GitHub, but the automation level
(`autonomy:`) came from the working checkout, and only the plan and merge checks read whether
verified mode is on from main. A branch could raise the level for itself, and a `lodestar.yaml` on
main that no listed login signed or approved still counted.

## Decision
- **One main commit.** With verified mode on (at main, or in the checkout), the policy (`autonomy:`
  and `humans:`) is read from `lodestar.yaml` on one fetched `origin/main` commit, and provenance is
  checked for the newest commit touching `lodestar.yaml` in that commit's history. If GitHub's newest
  such commit on main is a different one, the check waits (stale). The proof is cached per process
  by that commit.
- **Route A, a signature.** It counts only when GraphQL says `isValid`, not `wasSignedByGitHub` (a
  squash merge is signed by GitHub, which proves nothing), and `signer.login` is listed. A GraphQL
  failure is not proof, and falls through to route B.
- **Route B, an approved PR.** Exactly one PR with `merged_at` set and `merge_commit_sha` equal to
  that commit, approved at its head by a listed login under the merge check's own rules
  (`mergeEvidence`: a review of the head or an unedited `merge #N <sha>: Approved`, no objection,
  decision 0068's deletion and dismissal rules). A commit inside a non-squash merge is neither the
  merge commit nor signed by GitHub, so it waits: squash-merge `lodestar.yaml` changes, or sign them.
- **Never evidence:** git author and committer fields, and the API's `author.login`. Shared
  credentials, a missing token, an unpinned or mismatched repository and any failed read fail
  closed, with the reason in fixed words (GitHub's text is not echoed beyond decisions 0049/0050).
- **Main unknown** in verified mode: wait. A checkout whose `lodestar.yaml` sets another level or
  `verified: false` changes no check.
- **Verified mode off** (in the checkout, and in main as last fetched, read without a fetch): every
  check behaves exactly as before, with no fetch and no GitHub call (tested). The plan and merge
  checks keep fetching main, as before.

## Scope: acceptance 1 and 4 narrowed
This slice enforces the proven policy in every `lodestar autonomy check <check>` (work, select,
plan, merge, release, publish), in the work check inside `next`, `claim` and `quick`, and shows a
`provenance:` line in `lodestar autonomy`. Acceptance 1 ("every check waits") and 4 ("every check
reads from main") are narrowed to those sites. The dispatch planner, `posts approve`/`publish`, the
score command's work check, `heading show` and the Observatory settings view still read the
checkout's policy synchronously; they are OPP-0150. Acceptance 4 applies with verified mode on (at
main or in the checkout): with it off, bus human identities set the level anyway with
`autonomy set`, so main is no stronger boundary.

## Consequences
- **Setup step:** enabling verified mode now needs a provable `lodestar.yaml` commit (signed by a
  listed login, or a squash-merged PR a listed login approved). Otherwise every check waits, saying
  why (docs/autonomy.md).
- A direct push to main turning verified mode off still turns it off: that is decision 0049's way
  out. Branch protection is the guard for it, out of scope here.
- With verified mode on only in the checkout and no `lodestar.yaml` on main, there is nothing to
  prove, and every check waits.
