# 0029: PI proposals chain an item behind a blocker in the same proposal

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0084
- **Decided by:** the builder (builder-d084) proposed the design as the item's plan; the plan check
  passed with six binding conditions from the reviewer agent (reviewer-5a7d), which this record
  includes, and the reviewer answered the plan's five open questions (below).
- **Amends:** decision 0022, the bullet "Only ready items are proposed", for blockers inside the
  proposal. Everything else in 0022 stands.

## Context
Decision 0022 kept PI proposals simple: an item with any open dependency went to `not_fitting`
with reason `dependency`, even when its only blocker was proposed in the same file. The human then
had to add the second item by hand, or wait a PI. Chaining was left as a candidate item.

## Decision
- **An item blocked only by items of this proposal is proposed.** The WSJF walk is unchanged. An
  item whose open dependencies are all local `scored` or `selected`, not `human-led` items is held
  back. Each time an item is taken into `items`, held items whose blockers are now all taken are
  placed, in WSJF order, with the usual checks (feasibility, acceptance, capacity). This cascades,
  so a chain lands right after its last blocker (question 2). A second pass at the end was not
  chosen: unrelated, lower-ranked items would take the dependent's capacity first. Pulling a
  blocker forward past higher-ranked items was not chosen either: the blocker keeps its own rank.
- **Committed items count as blockers in the proposal** (question 1). They are in `items` first,
  so a dependent of a committed item is placeable at once.
- **`after: [ids]`** on a newly proposed item names the items of the proposal it waits on; every one
  comes earlier in `items`. It is absent when there is none and never written on a committed item,
  so a proposal with no chain renders the same bytes as before this decision (a golden test holds
  that) and old PI files stay valid.
- **Capacity:** each chained item pays its own calibrated cost. A dependent never takes capacity
  when its blocker was not taken.
- **Still blocked:** a dependency in another project (not resolved here), a blocker that cannot be
  proposed (candidate, infeasible, without acceptance criteria, `human-led`, missing
  from the matrix), a blocker that did not fit, and items that wait on each other. They are listed
  as `dependency` with the full `blocked_by` list, as before. `not_fitting` stays in WSJF order.
- **No depth cap** (question 5). Cycles are never taken and capacity bounds the rest; a five-deep
  chain is tested to end and to render the same bytes twice.
- **`validate`** (`checkPis`) fails when an `after` id is not in `items`, is the item itself, or comes
  later in `items` than the item naming it.
- **`pi select` refuses, it does not warn** (question 3). Choosing an item while leaving out (with
  `--only` or `--drop`) an item it is `after` is refused unless that blocker is `done` or `selected`
  in the matrix by now. The message names both ids and both ways out: keep the blocker, or drop the
  dependent too. A selected dependent whose blocker is not selected would only stall in `next`.
- **This record plus a one-line pointer in 0022** (question 4); 0022 is otherwise unchanged.

## Not done here
- Resolving dependencies in another project (needs the portfolio index and a fetch).
- Any change to `next`, claims, sprints, reports, the Observatory, the database, the Issues mirror,
  the heading or any automation setting.
- Optimising beyond the greedy WSJF walk: a large dependent can still leave capacity unused, and
  `not_fitting` says `capacity`.

## Consequences
- Proposals hold short chains instead of leaving the second link out.
- A PI file can now carry an order constraint the human must respect when selecting; `select`
  enforces it and `validate` checks the file's structure.
