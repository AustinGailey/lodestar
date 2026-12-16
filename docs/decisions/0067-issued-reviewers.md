# 0067: Reviewers can be issued by the dispatcher, behind a setting that only narrows who counts

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0045
- **Decided by:** builder-b045's plan, approved with ten conditions by reviewer-5a7d on the bus
  (the plan check was `auto` at automation level autopilot). No human decision is recorded here:
  turning reviewer dispatch on, and turning `issued` on, are left to the human. This PR turns
  neither on.

## Context
The review gate (decision 0002) needs a different agent than the author. Until now the author
launched that reviewer and handed it an identity. The reviewer had a fresh context, but the party
being checked chose it, and registering a reviewer from inside an author's session has been
refused by a session safety layer at least once, which left a plan waiting for a human. Dispatch
(decision 0013) can start sessions, so it can start the reviewer.

## Decision
- **The dispatcher issues reviewers.** A dispatch pass looks for open review requests and plan
  requests. For each one with no live issuance it mints a new `reviewer-xxxx` id, writes an
  issuance record, and starts a reviewer session through the existing `Launcher`. The author does
  nothing.
- **The record.** `issued/pr-<n>/<reviewer-id>.json` or
  `issued/plan-<OPP>/<request-message-id>/<reviewer-id>.json`, holding
  `{ reviewer, by, for: { pr | opp, request }, at }`. It goes to the bus in the same commit as the
  launch event, before anything starts. `request` is the review request's `at` or the plan
  message's id, so a re-request or a revised plan needs a new reviewer.
- **A setting, off by default.** `review.reviewers: any | issued` in `lodestar.yaml`. With `any`
  (the default, and the value when the key is missing) the gate and the plan check behave exactly
  as before, and an author-launched reviewer still works. With `issued` an agent's approval counts
  only when a valid issuance record stands behind it.
- **It only narrows whose approval counts, never whose objection counts.** `issued` removes
  approvals from the count. It never adds one and never drops an objection: human reviews and
  decisions count as before, a human veto still wins, a `request-changes` from anyone still blocks
  the gate, and a "not yet" from any reviewer, issued or self-declared, still blocks the plan. Both
  checks are built as "passes as `any` judges it, and an issued reviewer or a human approved", so
  `issued` can never pass what `any` would not.
- **No main, no trust.** The mode is the stricter of the checkout and `main`. When `main` can be
  neither fetched nor read from an earlier fetch, the settings read as `issued` with nobody able
  to issue, rather than the branch deciding its own mode. A cached `main` from an earlier fetch is
  used when the remote cannot be reached; only the remote answering "no such ref" means no main.
- **Who may issue: only ids a human listed** in `dispatch.issuers`. A missing or empty list means
  nobody can issue and, under `issued`, no agent review counts. There is no fallback to "any
  dispatcher that is not the author".
- **Reviewers have their own cap,** `dispatch.max_reviewers`, default 0: a third opt-in next to
  `max_agents` and the launch command. They are not counted in `max_agents`, because the builder
  limit counts live claims and an author's claim stays live while it waits for review: with one
  shared limit the reviewer would never fit. They still need `max_agents` above 0 and a launch
  command, share the daily ceiling, stop while the spend cap pauses pickup, and stop after 2 failed
  starts for one request, with one `blocker` to the human.
- **A record counts only if every rule holds:** the issuer is listed; the issuer is not an author
  of the target (requester or claim holder) and not the reviewer itself; the reviewer is not an
  author; the reviewer id had no registration, message or review on the bus before the record's
  date (so any counted verdict is dated after its issuance); the id has no earlier record anywhere
  (one id, one target); the path matches the content; the record names this PR or plan and its
  current request; and the file was written once and never changed. Anything unreadable is "not
  issued".
- **The mode is not read from the branch under judgement.** The effective settings are the
  stricter of the working tree and the remote `main`, key by key: `issued` if either says so, only
  issuers both list, the lower cap. A PR that loosens any of the three is therefore judged under
  what `main` says. The CI mirror runs from a checkout of `main`.
- **Built on the gate as it stands.** Under `issued` the gate starts from the ordinary gate
  (`gateOf`), so an unreadable review record of the PR, an unreadable claim whose holder might be
  the reviewer, or an unreadable request holds it exactly as under `any` (OPP-0025, decision
  0047), and keeps its own reason. Only then are approvals narrowed to humans and issued
  reviewers. On the plan side an unreadable claim means the authors are unknown, so no issued
  approval counts; an unreadable message holds the plan as it does under `any`. Issued reviewers
  are ordinary reviewer-role agents once registered: they still have to be on the bus as
  reviewers to settle a plan, and a human's claim, which never goes stale (decision 0043), keeps
  its review requests open for dispatch.
- **Fail closed.** A `review:` key that does not parse is a `lodestar validate` error and is read
  as `issued` with no issuers everywhere else. It is never read as `any`.
- **No deadlock without a way out.** Under `issued` with dispatch off, no issuers, or
  `max_reviewers` 0, `review status`, `autonomy check plan|merge`, `autonomy` and `status` say why
  and name what a human can do: approve the head as a human, answer the plan with "Approved", or
  merge a PR that sets the mode back to `any`. `validate` warns.
  In verified mode (decision 0049) the human is a listed GitHub login, not a bus identity: their
  approval of the head on GitHub (a review, or `merge #N <head sha>: Approved`) is the human
  approval at the gate and in the merge check, their `plan OPP-XXXX: Approved` line answers the
  plan, and the exits text says so. Both gate computations read verified mode from main and the
  same deciding humans, so `review status` and `autonomy check merge` never disagree about a head.

## What this is not
Bus identities are declared, not authenticated (decision 0002). Anyone with push access to the bus
can post as a listed issuer, write a record under that name, or edit a record by hand. Write-once
is enforced by the CLI: its transaction never rewrites a record, and the gate refuses a file with
more than one commit in the bus history. The bus branch itself does not enforce it, and someone
who rewrites that history defeats the check. So this stops mistakes and well-behaved agents: an
author that follows the manual can no longer pick or pose as its own reviewer. It does not stop a
malicious one. It is not authentication, and it is not proof of independence.

The record's date comes from the dispatcher's clock and a reviewer's first registration from its
own. A reviewer whose clock runs behind the dispatcher's is refused. That errs on the strict side.

## Consequences
- A repo on `issued` needs a running dispatcher with a listed identity, or a human, to pass any
  review. That is the point, and the stall is visible.
- Reviewer sessions cost money. They are bounded by `max_reviewers`, the shared daily ceiling and
  the spend pause.
- A PR that changes `review.reviewers`, `dispatch.issuers` or `dispatch.max_reviewers` towards
  looser follows the spend-cap rule: no reviewer approves it unless it quotes the human's decision
  and says where it was made (docs/autonomy.md).
- The Observatory's gate list and the report still show the `any` verdict; its Merge command uses
  the real gate and refuses. Showing the issued gate there is a follow-up item.

## Not decided here
Authenticated identities, a scheduler, the session runtime, buddy sessions, and whether this repo
turns any of it on.
