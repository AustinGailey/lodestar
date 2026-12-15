# 0022: PI proposals: calculated from the matrix, decided by a human

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0009
- **Decided by:** the builder's plan, approved with twelve binding conditions by a reviewer agent
  on the bus (the plan check is `auto` at the autopilot level). The six open questions in the plan
  were the reviewer's to settle; each answer is below.

## Context
The matrix ranks work and measures velocity, but nothing turned the two into an offer a human
could accept: "here is what fits the next PI". Selection (`scored` to `selected`) was a hand edit.
At autopilot the heading already lets agents pick `scored` items, so a proposal is not what starts
work. It is how a human commits to a set of objectives, and `selected` items go first in `next`.

## Decision
- **Three commands, and no more.** `lodestar pi propose` calculates, `lodestar pi select` records a
  human's selection, `lodestar pi reject` records a rejection and touches no item. There is no
  `pi show`: the YAML is readable and `--dry-run` prints it.
- **`propose` writes exactly one new file**, `matrix/pis/PI-NN.yaml`, at every automation level. No
  item file, score, heading, `lodestar.yaml`, claim or bus write. It opens the file exclusively, so
  it never overwrites one. A test holds this.
- **Only a registered human decides, and the check fails closed.** `select` and `reject` test
  `isHumanActor` against the humans registered on the bus. If the bus cannot be read they refuse.
  They refuse a PI that is not `proposed`, ids outside the proposal's `items`, and chosen items that
  are not `scored`, lack acceptance criteria or are `human-led`. `select` changes one line, the
  status line, in each chosen item file: no score, heading or automation-level change. The
  decision block (`by`, `on`, `items`, `note`) is required for `rejected` as well as `selected`.
- **`validate` checks structure only** (plan question 1). Status and decision block agree, decided
  items and objective items are a subset of `items`, the file is named after its id, no id twice,
  every named item exists. It cannot prove who decided: a decision block is text, and identities
  are declared, not authenticated (decision 0002). Authority is checked in review. One line was
  added to the review skill's Human decisions row and to `matrix/README.md`: an agent's PR that
  adds or changes a PI decision block, sets a PI to `selected` or `rejected`, or flips an item to
  `selected` is blocking unless the PR body quotes the human's decision and where it was made, `by`
  is that human, and the diff does exactly that and no more. That carrying path is the only agent
  path. An agent never runs `pi select` under a human identity.
- **Heading-blind** (question 2). `propose` reads no bus, so it is deterministic and works offline.
  The heading and its `exclude` are not applied; the file header and the README say so, and the
  human drops items with `--drop`.
- **Human-led items are listed, never proposed** (question 3). They never enter `items` and never
  count against capacity, selected or not. They appear in `not_fitting` with reason `human-led`,
  under the same limit as the rest.
- **Cost is calibrated effort** (question 4): `calibrate().calibrated`, not the snapped
  `suggested` point, so cost and capacity are both in actual points. Each item records the raw
  `effort`, the `cost` and the `basis`; basis `none` means the raw estimate was used.
- **No reservation of PI numbers** (question 5). The filename is the id, so two drafts of the same
  number collide in git, and `validate` fails on a duplicate id. An id has one spelling per number
  (`PI-01` to `PI-99`, then `PI-100`).
- **No real PI file in this change** (question 6). Fixtures live in tests. `validate` and `propose`
  work with no `matrix/pis/` directory.
- **Only ready items are proposed.** The plan's "dependency inside the proposal" rule was cut. An
  item blocked only by a proposed item goes to `not_fitting` with reason `dependency` and the
  blocking id. A dependency in another project is not resolved (that needs the portfolio index and
  a fetch), so it blocks too. Chaining is a candidate item, not part of this.
  *Superseded for blockers inside the proposal by decision 0029 (chains, OPP-0084).*
- **Capacity is an estimate, never a promise.** The window defaults to `DEFAULT_WEEKS` (8). The
  file records the window, the finished items and points in it and the weeks with no finished
  work. A `warnings` list is written and printed when the window has fewer than `MIN_SAMPLES`
  finished items, when half or more of its weeks are empty, or when one week holds more than half
  of the points. Zero velocity gives a proposal with nothing new in it and a warning that says
  why. When committed (already selected) items cost more than the estimated capacity, the file
  says so and nothing new is proposed. The wording everywhere is "estimated capacity".
- **No network and no model call.** The same matrix, date and flags give identical bytes: the day
  comes from `--date` (default today, UTC), the whole of that day counts, and the file holds no
  timestamp or random id.

## Choices the builder made inside those conditions
- Committed items are listed even when velocity is zero or they exceed capacity: they are
  commitments already made, not something the proposal offers.
- A ready item with no acceptance criteria is not proposed (reason `acceptance`), because `select`
  would refuse it and the human would have to drop it by hand every time.
- Every blocked item is listed with reason `dependency`, not only one blocked by a proposed item.
- `not_fitting` stops at 10 entries, and `not_fitting_omitted` counts the rest so the cut is visible.
- A chosen item that was `committed` in the proposal may still be `selected` at decision time; it
  is recorded in the decision and its file is not touched. Any other status is refused.
- The decision's `note` is the caller's text: it is stored as one line with control and
  direction-changing characters removed, at most 300 characters, checked against the private name
  list, and never printed back or put inside a command.

## Consequences
- A PI decision is as trustworthy as the review of the PR that carries it. OPP-0049 (decisions
  signed by the human on GitHub) would make that stronger.
- Reports, the Observatory, the database and the Issues mirror do not know about PIs yet. PI dates,
  burndown, closing a PI, per-role capacity and cross-project proposals are out of scope.
