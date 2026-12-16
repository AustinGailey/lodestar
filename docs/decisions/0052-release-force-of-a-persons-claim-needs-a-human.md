# 0052: `release --force` of a person's claim needs a human

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0104
- **Decided by:** the builder (builder-3104) proposed the rule as the item's plan; the plan check
  passed with five conditions from the reviewer agent (reviewer-5a7d), which this record includes.
  It tightens a human-protection rule, so it went to the human on the bus when the plan was posted;
  a human veto wins.
- **Builds on:** decision 0043 (a human's claim is never stale) and decision 0048 (an unreadable
  presence record makes a role unknown and refuses).

## Context
Decision 0043 made a claim held by a human identity unstealable: `claim --steal` refuses it and the
reaper never releases it. Its "Known gap" was that `lodestar release OPP-X --force` by any agent
still deleted it (`release` in `src/bus/claims.ts`), so an agent could drop a person's hold and then
claim the item.

## Decision
- **Only a registered human removes another person's claim.** When `release --force` names a claim
  held by someone else, `release` reads `humansOf` from the same bus state its transaction writes
  to. If the holder is a human identity and the caller is not a registered human
  (`isHumanActor(agent, humans)`, as the publish commands check it), it refuses with `BusConflict`,
  exits non-zero and deletes nothing.
- **The refusal** (`humanReleaseRefusal`) says the item is a person's claim, gives its last
  heartbeat, and says to ask them or another human (`lodestar release OPP-X --force` run by a human,
  or Release in the Observatory). It never suggests `--steal`.
- **Read only where it matters.** Presence records are read only on the path "held by someone else
  and `--force`". Releasing your own claim never depends on them, so an unreadable record never
  stops an agent from releasing its own claim after a merge.
- **Fail closed.** When a presence record that may be about the holder (or about a caller who
  declares the human role) cannot be read, `RoleUnknown` (decision 0048) propagates: release refuses,
  names the file and keeps the claim.
- **No "human's order" exception.** Orders mean "work on this item" (dispatch and the Observatory
  send them); reading any human order as leave to drop a person's claim would turn every dispatch
  into a release permission. A human releases the claim directly in one step instead.

## Unchanged
- Releasing your own claim (agent or human); a registered human's `--force` of anyone's claim; an
  agent's `--force` of another agent's claim; releasing a claim that does not exist (a no-op).
- The malformed-claim `--force` path: its holder cannot be read, so any agent can still remove it.
  Filed as a follow-up candidate (see the PR); decision 0047 already lets only a human clear one via
  assign or recall.

## Consequences
- An agent pipeline that force-released a person's claim to unblock itself now stops and has to ask
  a human. That is the intent of decision 0043.
- Bus identities are declared, not authenticated (decision 0002): an agent that registers itself as
  a human can still do this. No worse than before.
