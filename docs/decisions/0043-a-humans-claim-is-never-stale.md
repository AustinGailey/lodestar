# 0043: A human's claim is never stale

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0090
- **Decided by:** the builder (builder-3090) proposed the rule as the item's plan; the plan check
  passed with seven conditions from the reviewer agent (reviewer-5a7d), which this record includes.

## Context
The reaper never treated a claim held by a human identity as stale: people do not heartbeat
(`planClaims` in `src/bus/reaper.ts`). Every other reader used `isStale` alone. So a person's quiet
claim was offered again by `lodestar next`, could be taken over with `claim --steal`, freed a
dispatch slot and let dispatch launch a session on the item, and showed as stale in the report,
`status`, `rank` and `graph`, while the reaper left it alone.

## Decision
- **One rule.** A claim held by a human identity (`humansOf`: every identity registered with the
  role `human`, plus the bare id `human` unless something registered it with another role) is
  never stale. It holds its item until its holder releases it. An agent's claim is stale once its
  last heartbeat is older than `LODESTAR_CLAIM_TTL_HOURS`, as before.
- **One helper.** `isStaleFor(claim, humans, now)` in `src/bus/claims.ts` decides it, with the human
  set as a required argument so that no new reader can forget it. `next`, `claim`, dispatch (its
  plan and its slot sweep), the report (the incident line, the stale-claim warning and the in-progress
  list), the CLI's `status`, `rank` and `graph` markers, the question holder of `score`, the Course
  panel's "what agents pick next" preview and the reaper all use it. `nextReady` and `buildGraph`
  take the humans as an option whose empty default is only for callers that have no bus.
- **`claim` never takes a person's claim**, with or without `--steal`. It reads `humansOf` from the
  same bus state its transaction writes to, refuses, exits non-zero and writes nothing. The refusal
  says the item is held by a person and to ask them, or another human, to release it; it does not
  suggest `--steal` or `release --force`. No flag overrides it.

## Consequences
- A person who walks away leaves an item held until they or another human release it. `status` and
  the report still show how long the claim has had no heartbeat.
- **Known gap:** `lodestar release OPP-X --force` by an agent can still drop a human's claim. It is
  left unchanged here and filed as OPP-0104 ("release --force of a human's claim needs a human").
  Closed by decision 0052.
- **The dispatch sweep fails closed on an unreadable presence record.** Its plan and its slot sweep
  (`src/dispatch/dispatch.ts`) now call `humansOf`, so a presence record whose role cannot be read
  makes the sweep throw `RoleUnknown`, naming the file, where before it ran without reading
  presence records at all: always for a record that does not parse or names no id, and for a
  record with an unreadable role when it may be about a claim holder the sweep asks about
  (decision 0048). This is intended: the sweep cannot tell a person's quiet claim from a stale
  agent's, so it frees no slot and launches nothing until a human repairs or removes the record.
  It is not a bug to work around.
- Bus identities are declared, not authenticated (decision 0002): an agent that registers itself
  as a human makes its claims unstealable. That is no worse than before, when such an agent already
  escaped the reaper.
- Readers outside the CLI, amended 2026-12-15:
  - **The Observatory follows the rule** since OPP-0105 (`buildSnapshot` in `src/warroom/model.ts`
    uses `isStaleFor` with `humansOf`, read as `input.humans`). A person's quiet claim gets no stale
    ring, stale crew state, stale-claim Oracle card, burning area, "will go stale" prophecy or score
    penalty. When the human set can't be read, the page falls back to the identities it can see
    with the role `human`, for display only; no action is decided by that set, and the item
    detail's release and recall actions are unchanged. The item asked Austin to decide; he wrote in
    the project chat on 2026-12-15 that Observatory display changes no longer wait for him and
    "I approve everything that's waiting." (2026-12-15 22:59 UTC), and the plan went to him as well.
  - **The static Matrix dashboard** (`src/dashboard/model.ts`) still marks a human's quiet claim
    stale; following the rule there is OPP-0106, in progress.
