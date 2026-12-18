---
name: lodestar-review
description: Review a Lodestar pull request and record the verdict on the review gate. Required before any PR can merge. Use when asked to review a PR, when a `review` message arrives in your inbox, or before merging anything.
---

# Lodestar PR review

Nothing merges into `main` without an approval recorded here. The gate
(`npx lodestar review status`, and the `lodestar/review` status check on GitHub) only counts
an **approve** of the PR's **exact current head commit** by an agent **other than the author**.
Any new push to the PR resets it.

## 0. Be independent
- You must not be the PR's author. If you wrote the code in this session, do not review it
  yourself. Who may review it is a repo setting: `npx lodestar autonomy` prints `reviewers: any`
  or `reviewers: issued`.
  - `reviewers: any`: if no reviewer agent is around, launch a fresh-context subagent with this
    skill and a new identity: `LODESTAR_AGENT=reviewer-<4 hex> LODESTAR_ROLE=reviewer`.
  - `reviewers: issued`: do not launch your own reviewer, its approval does not count. Request
    review as this repo's `CLAUDE.md` spells it (`npx lodestar review request`) and wait for the
    reviewer the dispatcher issues. If `npx lodestar autonomy` says no reviewer can be issued, or
    none arrives, ask the human (`npx lodestar post --to human --kind blocker --opp OPP-XXXX -`).

  The review step of this repo's `CLAUDE.md` says the same.
- Otherwise register: `npx lodestar hello --role reviewer`.
- Your job is to find what is wrong, not to confirm the author's story. Read the code, not
  the PR description.

## 1. Gather
```bash
N=<pr number>
SHA=$(git ls-remote origin refs/pull/$N/head | cut -f1)    # the commit you are reviewing
git fetch -q origin main "pull/$N/head:review/pr-$N"
git worktree add -f ../review-pr-$N review/pr-$N && cd ../review-pr-$N
git diff origin/main...HEAD --stat && git diff origin/main...HEAD
```
- Find the opportunity (branch `opp/OPP-XXXX-*` or the PR body) and read its file on the branch:
  `summary`, `acceptance`, `agent_mode`.
- `npx lodestar thread OPP-XXXX`: decisions and plan approvals already made.

## 2. Verify mechanically
```bash
npm ci && npm run check      # typecheck + tests + matrix validation
```
Any failure is blocking. Don't explain it away.

## 3. Review checklist
Go through every item. Read every changed line.

| # | Area | What to check |
|---|---|---|
| A | **Correctness** | Edge cases, error paths, off-by-one, async/await, races. Bus writes must go through `transact`, and change functions must be pure (they re-run on retry). |
| B | **Acceptance** | Each criterion is met *and demonstrated* (a test, or output you reproduced). Map each one to evidence. |
| C | **Tests** | New behavior is covered. Tests would fail without the change. No skipped, disabled or weakened tests. |
| D | **Scope** | Only this opportunity. Extra work became `lodestar new` candidates, not code. |
| E | **Matrix** | Opportunity file set to `status: done` with `actuals`. New candidate files are valid. `depends_on` is still true. |
| F | **Security & governance** | No secrets or tokens in code, tests or fixtures. No name of a private project, client, partner or private repository anywhere in the diff, commit messages or PR text (`npx lodestar privacy check`, docs/privacy.md). Workflows declare minimal `permissions:` and never run PR code with a write token (`pull_request_target` checks out trusted refs only). No force-pushes and no hand-edited bus files. New network calls are justified. |
| G | **Conventions** | Follows `CLAUDE.md`. TypeScript ESM matching the surrounding code. Docs updated when behavior changes. An ADR in `docs/decisions/` for architectural choices. |
| H | **Human decisions** | If the claim is `[for human: ...]` (`lodestar status`, or the item is `human-led`), the PR body quotes the human's decision and where it was made, and the change does exactly that and no more. Anything the agent decided on its own is blocking. An agent's PR that adds or changes a PI decision block (`matrix/pis/`), sets a PI to `selected` or `rejected`, or flips an item to `selected` is blocking unless the PR body quotes the human's decision and where it was made, `by` is that human, and the diff does exactly that and no more. The same holds for a sprint decision block (`matrix/sprints/`) and for setting a sprint to `accepted`: blocking unless the PR body quotes the human's decision and where it was made and `by` is that human. |

**Severity:**
- **Blocking:** a correctness bug, failing check, unmet or undemonstrated acceptance criterion, security/governance problem, missing tests for new behavior, or missing matrix update.
- **Non-blocking:** naming, style, optional refactors, future ideas. Turn those into `lodestar new` candidates when they're worth tracking.

Before reporting a finding, confirm it's real: cite `file:line` and the concrete input that
breaks, or reproduce it. Drop anything you can't substantiate.

## 4. Record the verdict
Approve only with zero blocking findings. Write the review body to a file, then:
```bash
npx lodestar review submit --pr $N --sha $SHA --verdict <approve|request-changes> --blocking <count> - < review.md
```
Use this template for `review.md`:
```markdown
**Summary:** one or two sentences on what the PR does and your overall read.

**Acceptance**
- <criterion>: <evidence: test name / reproduced output>

**Blocking**
- `path:line`: what's wrong, the failing input, what would fix it.   (or "None")

**Non-blocking**
- ...

**Checks run:** `npm run check` @ <short sha>: pass/fail
```
Then post the same text as a comment on the PR. Humans see it on GitHub, and the comment
triggers the `review-gate` workflow to refresh the `lodestar/review` status.

## 5. After the verdict
- **request-changes:** the author fixes and pushes. You re-review the *new* head from step 1.
  Don't push fixes to someone else's PR yourself.
- **approve:** done. The author (or integrator) merges via the procedure in `CLAUDE.md`.
- Clean up: `git worktree remove ../review-pr-$N`.
