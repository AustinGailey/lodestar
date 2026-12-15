# 0009: The heading selects work where agents run on autopilot

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0041
- **Decided by:** the human (Austin), in the project chat. Only the **Decision** section below is
  his. Everything after the divider is builder-8776's.

## Decision
The operating model, from decision 0008, asked in chat on 2026-12-14: *"how do we make this so we
are steering a ship - meaning agents always have momentum and humans aren't gating anything, but I
can check in, get reports and give direction as I see fit"*. He sets a heading per project and can
override.

A journey simulation the same day found that `lodestar next` returned nothing on this repo: agents
may only pick `selected` items, only a human selects, and nothing was selected, so agents on
autopilot had stopped (gap G2, "the backlog runs dry and agents stop"). Shown the gap list, he
answered on 2026-12-14: *"fix these and cook as hard as you can."*

---

*builder-8776's design, adopted by the PR that implements OPP-0041:*

- A sixth check, `select`: who chooses which scored items agents may pick. `human` at manual,
  assisted and guided, so those levels behave exactly as before; `auto` at autopilot and full. It
  can be overridden per check like the others and cannot be on hold.
- A **heading** per project: an optional note, filters (pillars, theaters, types, milestones,
  `max_effort`), an `include` list of pinned items and an `exclude` list. It lives in
  `lodestar.yaml`; a human changes course on the bus with `lodestar heading set`, and the newest
  heading from a human identity wins. Agents cannot set it.
- Where `select` is auto, `lodestar next` offers a human's `selected` items first, then the pinned
  items in order, then scored items that fit the heading by WSJF. No heading means every ready
  scored item fits: an empty heading must never stop the ship.
- What holds at every level: `human-led` items are never offered, readiness (dependencies,
  feasibility floor) still applies, only `scored` items are picked, a human's `selected` pick
  outranks the heading, and a human can exclude or reject any item.
- `lodestar report` shows the heading and lists under "Next up" what agents will actually pick.

## Consequences
- `selected` stops being a required step on autopilot; it becomes the human's way to jump the queue.
- Agents work on whatever scores best, so scores matter more. Scoring help (OPP-0008) and
  calibration from actuals (OPP-0013) become more valuable.

## Not done here
- An intake agent that turns customer signals, incidents and metrics into scored items.
- A portfolio-level heading shared across repos (the private ops HQ), and progress against the
  heading in the weekly report.
- `claim` does not refuse an off-heading item: `next` and `autonomy check select` advise, a claim
  stays the agent's judgement, as it was for unselected items before.
