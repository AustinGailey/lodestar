# 0002: Independent review gate before every merge

- **Status:** accepted
- **Date:** 2026-10-02
- **Opportunity:** OPP-0024

## Context
Agents now perform all git operations, including merging. With several agents shipping in
parallel, nothing should reach `main` on the author's say-so alone.

## Decision
- Reviews follow the `lodestar-review` skill (`.claude/skills/lodestar-review/SKILL.md`).
- Verdicts are recorded on the bus under `reviews/pr-<n>/`, append-only, each tied to the exact
  head SHA reviewed. A new push invalidates earlier approvals.
- The gate passes only when an agent other than the requesting author approves the current
  head, with no outstanding `request-changes` from any reviewer on that head.
- Enforcement, in two layers: agents must see `lodestar review status` succeed before merging
  (`CLAUDE.md`). That's the authoritative check. The `review-gate` workflow also publishes
  `lodestar/review` as a commit status, to be marked a required check on `main` when the GitHub
  plan allows branch protection.
- The status refreshes on PR comments (the skill posts every verdict as one) and every 15 minutes,
  so a new push shows no status until the next comment or scheduled run. A push to the bus can't trigger it: GitHub reads `push` workflows from the
  pushed commit, and the orphan bus branch has no workflow files.
- Every review request names its opportunity (taken from the `opp/OPP-XXXX-*` branch, or
  `--opp`), which must be claimed, and only the claim holder may file it. "Author" then means
  the requester **and** the current claim holder; neither's verdict counts.
- The workflow runs only on triggers that use the default branch's copy of the file (a comment on
  a PR, a schedule, a manual run) and checks out `main`, so a PR can't alter the gate that judges
  it. It has no pull request trigger: GitHub blocks `pull_request_target` on public repositories by
  default, and `pull_request` would run the PR's own copy of the workflow (changed 2026-12-15).

## Trust model
Agent ids aren't authenticated: every agent pushes with the same credentials. The gate guarantees
a *separate, fresh-context* review happened for the exact code being merged. It doesn't defend
against a malicious agent forging a reviewer id. A human "changes requested" on GitHub is a veto
agents must respect. Stronger identity (per-agent keys or signed commits) can come later with
the governance work (OPP-0016). Decision 0049 supersedes this limit for human decisions in
projects that switch verified mode on: there, a human's say counts only from a listed GitHub login.
