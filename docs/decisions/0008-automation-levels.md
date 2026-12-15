# 0008: Automation levels replace fixed human gates

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0034
- **Decided by:** the human (Austin), in chat. Only the **Decision** section below is his.
  Everything after the divider is builder-4545's.

## Decision
Asked in chat on 2026-12-14: *"how do we make this so we are steering a ship - meaning agents always
have momentum and humans aren't gating anything, but I can check in, get reports and give direction
as I see fit while visualizing the entire operation?"* and then: *"let's give toggles for just how
automated the project can be, from entirely agentically driven to human in the loop at every step.
I'd like to try running [my first product] on autopilot to test this feature."*

---

*builder-4545's design, adopted by the PR that implements OPP-0034:*

- Five checks (work, plan, merge, release, publish), each `human`, `hold` or `auto`, and five
  levels as presets (manual, assisted, guided, autopilot, full). `guided` is exactly how
  Lodestar worked before this decision, and it is the default, so no existing repo changes behaviour.
- The default lives in `lodestar.yaml`; a human turns the dial on the bus without a PR. The
  newest human override wins.
- The review gate (0002), a human veto, the release gate's journeys, "never approve your own
  work" and `human-led` items hold at every level. Automation only decides whether a human is
  needed on top of them.
- `CLAUDE.md`'s "wait for a decision" and "merge only after the gate" steps now go through
  `lodestar autonomy check`, so the same manual works at every level.

## Not done here
- Showing and turning the dial on the War Table.
- Automatic rollback after a release, a budget cap and self-starting agents: they make autopilot
  safer and keep momentum, and are separate items.
