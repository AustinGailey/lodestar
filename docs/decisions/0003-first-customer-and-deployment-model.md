# 0003: Hosted control plane with an in-network runner

- **Status:** accepted, "for now"
- **Date:** 2026-10-03
- **Opportunity:** OPP-0023
- **Decided by:** the human (Austin), in chat. Only the **Decision** section below is his.
  Everything after it was written by builder-c22e and is not part of his decision.

*Public copy: this record also settled who the first users would be. That half is a business decision, not a
design one, and is left out here. The file keeps its original name so links from other records still work.*

## Context
Planning left these questions open (OPP-0023): hosted control plane + in-network runner vs self-hosted; first
connector stacks; the Oracle's default autonomy.

## Decision
**Hosted control plane with an in-network runner** (rather than self-hosted), "for now"; no revisit trigger was
set. The other two questions (first connector stacks, the Oracle's default autonomy) were **not** decided and move
to OPP-0026.

---

*The sections below are builder-c22e's analysis, recorded for context. They are not part of
the human's decision and adopt nothing; each item they mention decides its own scope.*

## Alternatives (agent's analysis)
- **Fully self-hosted:** every installation becomes an upgrade and support burden early.
- **Fully hosted, no runner:** the control plane would need to reach into other organisations' networks and
  hold their credentials, the hardest thing to get approved.

## Implications to consider (agent's analysis)
- Where the line between control plane and runner falls (which one holds credentials and
  raw data, which one executes Discovery passes and automations) is still open. It is
  likely to come up in OPP-0015 (Source of Truth model) and OPP-0016 (credential vault).
- Discovery connectors (OPP-0018, OPP-0020, OPP-0021) may need to run in the runner, and
  OPP-0017 (agent runtime harness) may need to run in both places.
- OPP-0019 (sandbox account) could stand in for a network a runner is deployed into.
