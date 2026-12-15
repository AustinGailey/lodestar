# 0004: First connector is version control (GitHub first); the Oracle is set aside

- **Status:** accepted
- **Date:** 2026-10-03
- **Opportunity:** OPP-0026
- **Decided by:** the human (Austin), in chat. Only the **Decision** section below is his.
  Everything after it was written by builder-c22e and is not part of his decision.

## Context
OPP-0026 held the two questions decision 0003 left open: which stacks the first connectors
target, and how much the Oracle may do without a human by default.

## Decision
The human's words, in chat, 2026-10-03:
- *"Let's connect to github first, but make it so we can change that for any version control tool."*
- *"The Oracle can be set aside for now.  It will eventually be the monitor agent on the system
  which would review the live infrastructure and data and provide insights into improvements,
  gaps etc of the system."*
- *"We are a bit away from AWS just yet.  We need a robust project plan before we start
  touching infrastructure."*
- On the module flow: *"Skills are needed to build automations because automations are
  combinations of skills.  skills are essentially integrations and logic to complete certain
  actions."* (recorded in `docs/vision.md` p36)
- On architecture: *"merge the two"* (the SRE product and FDE Toolkit plans; OPP-0029).

So:
1. The first connector is **version control, starting with GitHub**, built so it can be
   changed for any other version control tool.
2. **The Oracle is set aside.** Its future role is a monitor agent that reviews live
   infrastructure and data and reports improvements and gaps.
3. **No infrastructure work yet.** A robust project plan comes first.

---

*The sections below are builder-c22e's analysis and bookkeeping. They are not part of the
human's decision.*

## Effect on OPP-0026 (agent's reading)
OPP-0026's second question, the Oracle's default autonomy, was not answered. With the Oracle set
aside it is not pursued for now; it would come back when the Oracle is scoped.

## Matrix changes made to reflect it
- OPP-0018 is renamed to a version-control connector, GitHub first, with an acceptance line
  for the tool-agnostic interface.
- OPP-0029 (merge the two architecture plans) and OPP-0030 (project plan before touching
  infrastructure) are new candidates. OPP-0030 depends on OPP-0029, and OPP-0019 (sandbox cloud
  account) depends on OPP-0030, so infrastructure work shows as blocked until the plan exists.

## Open questions (agent's)
- With the Oracle redefined as a monitor, what receives triggers and runs automations (the
  Automation Platform role in the original p41)?
