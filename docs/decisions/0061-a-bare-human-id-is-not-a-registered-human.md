# 0061: A bare `human` id is not a registered human

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0123
- **Decided by:** the builder (builder-e5a2), carrying a finding from a reviewer agent
  (reviewer-a917) on an earlier PR.
- **Amends:** decision 0043 (its description of `humansOf`) and decision 0046 (the default
  Observatory id).

## Context
`humansOf` in `src/bus/agents.ts` is the one answer to "who is a human?". It returned every
identity registered with the human role, plus the bare id `human` unless something had registered
under it with another role. So `LODESTAR_AGENT=human LODESTAR_ROLE=human lodestar pi select` passed
without anyone registering, and the same pass reached the heading, the spend cap and its lift, the
automation level, plan approvals, orders, PI and sprint decisions, merges and the publish and legal
checks. The writers of the heading, spend-control and automation records (and assign, recall and
the dispatch slot reset) checked only the declared role, so an unregistered id could write a
record that the readers then ignored without a word.

## Decision
- **No bare pass.** `humansOf` is exactly the identities registered on the bus with the human
  role. The id `human` counts once something registers it as a human
  (`lodestar hello --role human --id human`), like any other id.
- **`human` stays an address.** `--to human` still reaches every human, and an ask addressed to
  `human` still shows as open to the human in the Observatory and the report. Only the
  authorisation changed.
- **Writers refuse.** `requireHuman(view, agent, what)` in `src/bus/agents.ts` runs inside the
  transaction of every human-only write: `heading set|clear`, `spend cap`, `spend resume`,
  `autonomy set`, assign, recall and the dispatch slot reset. An identity that declares the role
  but is not registered is refused with the command to register, and nothing is written.

## Consequences
- A human who used the bare id `human` without registering it must run
  `lodestar hello --role human --id human` once (or use their own registered id). The bus this
  repo runs on had no record or message from a bare `human` when this changed.
- The Observatory's default identity is still `human`; it gives commands only once that id is
  registered (decision 0046's rule, now without the exception).
- Identities are still declared, not authenticated (decision 0002): this guards against mistakes
  and borrowed roles, not against an agent that registers a false identity.
- Role-only passes that do not read `humansOf` (a human may always claim, release, or pass the
  pickup pause) are left as they were and filed as a follow-up item.
