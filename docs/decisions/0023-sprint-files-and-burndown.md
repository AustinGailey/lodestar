# 0023: Sprint files are plans; the burndown is read from git history

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0010
- **Decided by:** the builder (the item is `autonomous`), following the rules decision 0022 set for
  PI files. An independent review checks it at the gate.

## Context
The matrix measures velocity and offers PI proposals, but nothing showed how a short, fixed scope
is going day by day. A burndown usually needs someone to keep a tally. Here the repo already holds
the facts: an item file says `status: done` from the commit that finished it, and `main` moves
only by merging reviewed PRs.

## Decision
- **A sprint file is a plan and nothing else.** `matrix/sprints/SPRINT-NN.yaml` holds `start`,
  `end`, an optional `goal`, `items`, a `status` (`draft` or `accepted`) and, once accepted, a
  `decision` block. It holds no points and no record of what is finished, and the schema is
  strict, so a tally cannot be added to it.
- **Three commands.** `lodestar sprint draft` writes exactly one new file, opened exclusively.
  `lodestar sprint accept` records a human's acceptance. `lodestar sprint burndown` reads.
- **Only a registered human accepts, and the check fails closed** (as for `pi select`):
  `isHumanActor` against the humans on the bus, refused when the bus cannot be read. Accepting
  changes one status line in the sprint file and adds the decision block. It flips no item: a
  sprint is a time box over items, and selecting work stays with PIs and the heading. There is no
  `reject`: a draft nobody accepts is deleted or left as a draft.
- **`validate` checks structure only** and works with no `matrix/sprints/` directory. It cannot
  prove who accepted. One sentence was added to the review skill's Human decisions row: an agent's
  PR that adds a sprint decision block or sets a sprint to `accepted` is blocking unless the PR
  body quotes the human's decision and `by` is that human.
- **The burndown is computed from one commit and the sprint file.**
  - Points: `scores.effort` of each item in its file at the commit (`--ref`, default `HEAD`). The
    raw estimate, not the calibrated cost: a burndown shows the plan as it was estimated.
  - Finish day: among the commits on the commit's first-parent history that changed the item's
    file, going back from the newest while the file says `done`, the oldest of that run. Its
    committer date, as a UTC day, is the finish day. On `main` this is the merge of the PR. A
    reopened item counts from its later finish. `actuals.completed_at` is typed by hand, so it is
    not read.
  - Remaining points for a day are the points of the items not finished by the end of that day.
    Days after `--date` (default today, UTC) have no value. The ideal line runs from the whole
    scope before the first day to zero at the end of the last.
- **Read-only, deterministic, offline.** No bus, network or model, and no write. The same sprint
  file, commit and `--date` give the same output; the output names the commit.
- **The read cannot be redirected.** Git runs through the `git()` helper (no shell) with
  `readerEnv`, the repository named by `GIT_DIR`, and replace refs off. `--ref` must pass
  `refProblem` and is resolved to a commit id before use; item and sprint ids are checked against
  their patterns before any path is built. Error messages do not repeat caller text.
- **Fail closed on what cannot be read.** An item that is not a valid item file at the commit
  stops the burndown with an error. A shallow clone is reported in the output, because a finish
  day can then be later than the real one.
- **No real sprint file in this change.** Fixtures live in tests, and a test holds that.

## Consequences
- A committer date can be set by whoever makes the commit. On `main` the commits are GitHub's
  squash merges, so the day is the merge day; on any other ref the burndown is as honest as that
  ref's commits. Use `--ref origin/main` for what has merged.
- Scope change inside a sprint (an item added to the file later, an estimate changed) is not
  drawn: the scope is what the file and the commit say now.
- Reports, the Observatory and the database do not show sprints yet. Proposing a sprint's scope
  from velocity is not part of this.
