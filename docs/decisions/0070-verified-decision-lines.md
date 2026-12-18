# 0070: Verified mode decision lines for work orders, releases, PIs, sprints and post rejection

- **Status:** accepted
- **Date:** 2026-12-16
- **Opportunity:** OPP-0119
- **Decided by:** the builder (builder-3119) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved the smaller split with binding conditions (bus decision
  20261216T033838564Z-reviewer-5a7d-60c5). The plan check was `auto` at the autopilot level, so no
  human decided this. A human can veto it.
- **Follow-up:** OPP-0149 (the legal gate, the spend cap and its lift, Observatory refusal text).

## Context
Verified mode (decision 0049) counts a human decision only from a listed GitHub login. Decision 0050
gave the post, pickup and heading decisions a comment-line route on the decisions issue; every other
human decision refused its bus path in verified mode and pointed at OPP-0119.

## Decision
Extend the shared grammar in `src/autonomy/routes.ts` with four line kinds, and turn the newest
counted line into the decision each check already understands (`src/autonomy/github-decisions.ts`).
Which lines count is decision 0050's `counted`: a listed login, start of the raw line, at most 200
characters, control and bidi characters stripped, strict ids, "Approved" as a word; a line that
widens counts only from an unedited comment while evidence is `ok`.

- `order OPP-XXXX: Approved` orders the work; any other text withdraws it. In verified mode the
  work check (`autonomy check work`, `claim`) reads only a synthetic `github:<login>` order built
  from the newest counted line for that item, and only when it approves; bus orders never count
  there and the only human is that login.
- `release <full 40-hex sha>: Approved` passes the release check only when the sha equals
  `git rev-parse HEAD` of the checkout running the check and the working tree is clean. No
  abbreviated sha; any failed read waits; a newer line for the same sha that is not an approval wins.
- `pi PI-NN: Approved` selects (any other text rejects) and `sprint SPRINT-NN: Approved` accepts,
  only when written after the commit time of the newest commit on main touching the file
  (`GET /repos/{slug}/commits?path=...&sha=main&per_page=1`). If that read fails or returns
  nothing, no line counts. The file records `by: github:<login>` and the comment URL in its note.
  In verified mode `pi select` takes no `--only`/`--drop` (the line selects the whole PI).
- `lodestar posts reject` in verified mode is allowed to any agent only when the newest counted
  line for that post, written after it was queued, is a hold (`post <id|handle>: hold`, decision
  0050). The bus act then records a no a listed login already gave, so it can only narrow.

Refusals and receipts use fixed words (`REFUSALS`, `routeName`); no id, sha or login from a comment
is echoed beyond decision 0050's rules. Verified mode off: every changed site calls exactly what it
called before, and GitHub is never called.

## Narrowed acceptance and accepted deviations
- **Scope narrowed:** this item covers the five routes above. The legal gate, the spend cap and its
  lift, and the Observatory refusal text moved to OPP-0149; those sites keep refusing exactly as
  before, naming OPP-0149.
- **Release names a sha, not an item.** The summary proposed `release OPP-XXXX: Approved`. The
  release check takes no item id and runs on a checkout, so the commit is the only thing it can
  verify and the only anchor that can't be replayed.
- **An order has no anchor beyond newest-wins**, the same as a bus order. That deviates from
  acceptance 1's "after the thing it answers": there is nothing an order answers.
- **The PI and sprint anchor is forgeable** by anyone who can put a commit on main, since the
  committer date is set by the committer. A commit on main passes the review gate, so this is
  accepted.

## Consequences
A project can keep verified mode on and still order work, release, decide PIs and sprints, and
record a post rejection. Every route fails closed. The merge order with OPP-0120 (shared files)
is: OPP-0120 first, then this branch merges main and is reviewed again.
