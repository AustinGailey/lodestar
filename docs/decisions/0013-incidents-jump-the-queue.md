# 0013: An open incident's fix comes first in `lodestar next`

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0044
- **Decided by:** the human approved the builder's plan for OPP-0044 on the bus (`lodestar thread
  OPP-0044`). The design below is builder-e1f3's, with the conditions the plan review set.

## Context
A journey simulation on 2026-12-14 (gap G6) found that a failed uptime or journey check reached
nobody but the repo's watchers by email. The bus never heard of it, so the fix did not jump the
queue and the write-up had no owner.

## Decision
- `lodestar incident open --check <name> --url <run url>` records an incident on the bus. One
  transaction writes the record, the reserved id of a scored fix item, an ops event and one
  `blocker` message to the human. A repeat call for a check whose incident is open attaches to
  that incident and writes nothing else, so the id is never reserved twice.
- **The fix item lives in the incident record**, whole. `main` changes only by PR, and an outage
  cannot wait for one, so `next` reads the item from the bus and `claim` writes its yaml on the
  claimant's checkout to commit on their branch. Once the item is in the matrix, the matrix's copy
  is the one used.
- **Ordering change:** `lodestar next` offers the fix items of open incidents ahead of everything
  else, including a human's `selected` items, at every automation level, until the incident is
  closed. This is the one case where something outranks a human's selection (decision 0009): a
  check guarding real users is failing now.
- The fix item is `autonomous`: no plan step stands between the outage and the fix. The review
  gate and the merge check apply to its PR as to any other. **This one is the builder's call, not
  the human's:** the approved plan says nothing about the fix item's `agent_mode`, so the approval
  above does not cover it (precedent: `lodestar quick` items are `autonomous` too). A human who
  wants a plan step on incident fixes can veto it here.
- `lodestar incident close` records the resolution and writes the write-up from a template, with
  an owner and a due date.

- **Closing an incident closes its blocker.** `incident close` answers the message to the human in
  the same transaction, and readers (the log, the Observatory) treat the blocker of a closed
  incident as closed from the record itself, so a false alarm whose fix item never reaches `main`
  does not stay under Needs you.
- **Caller text is held to a slug and kept out of commands.** `--check` is letters, digits, `.`,
  `_`, `-` (at most 64); the url and the detail are capped. The commands the message suggests are
  built from the tool's own ids only, because a human pastes them.

## What stays as it was
- **The weekly spend cap** (docs/autonomy.md, OPP-0050). An incident's fix is a pickup like any
  other: while pickup is paused, `next` offers nothing and `claim` refuses the fix. The queue jump
  changes the order, not the brake; only a human lifts the pause, and the incident's message
  names that as the one action open to them.
- `incident open` registers an unseen identity as a `builder` only, never a human or a reviewer.
- The `work` check: where a human assigns work, `claim` still waits for an `order`, and the
  message to the human names sending it as the one action open to them.
- A human can keep the fix item from jumping the queue with the heading's `exclude`, and
  `status: rejected` closes it for good. Readiness, `human-led` and live claims apply as always.
- The review gate, the merge check and the release gate.

## Consequences
- Anything that can run the CLI with `contents: write` can put an item at the top of the queue.
  That is the point for CI checks; it also means a noisy check costs agent time. A repeat failure
  attaches to the open incident, which bounds it to one item per check at a time.
- Write-ups collect under `docs/incidents/`, each with an owner and a due date.

## Not done here
- Rollback tokens and production log access: each product's own call.
- Closing an incident automatically when the check recovers, and paging outside the bus.
- Showing incidents as their own object on the Observatory (they appear there as ops events).
