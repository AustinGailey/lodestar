# 0013: Dispatch starts sessions behind a launcher, off by default

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0012
- **Decided by:** builder-f712's plan, approved with conditions by reviewer-5a7d on the bus
  (the plan check was `auto` at automation level autopilot). No human decision is recorded here:
  turning dispatch on is left to the human.

## Context
Agents pick their own work with `lodestar next` and `claim`, but something has to start the
agent. Decision 0007 left a hook for it (`LODESTAR_DISPATCH_CMD`, run by the dashboard's Dispatch
command) and named this item as the place for a real launcher. The acceptance asks for two
things: a max-concurrent-agents setting that is respected, and every launched session registering
with `lodestar hello` and claiming before it works.

## Decision
- **One pass, not a daemon.** `lodestar dispatch` plans, launches and exits. A scheduler calls it.
- **A `Launcher` seam** (`src/dispatch/launcher.ts`). The decision of what to launch is a pure
  function (`planDispatch`); starting a session sits behind `launch({opp, agentId, role, prompt,
  env})`. A dry-run launcher is the default. The command launcher runs `LODESTAR_DISPATCH_CMD`
  detached, with values in its environment and no shell: the hook from 0007, generalised. The
  dashboard's Dispatch uses the same class and is otherwise unchanged.
- **Two opt-ins.** `dispatch.max_agents` in `lodestar.yaml` (default 0, off) and a launch command
  in the environment of the machine that runs dispatch. The limit has its own schema in
  `src/dispatch/config.ts`; it is not part of the autonomy settings, which bus overrides also
  parse, so nothing on the bus can raise it. `--limit` only lowers it. The command is never read
  from the repo, so a PR cannot change what runs.
- **What counts toward the limit:** live claims plus launches still inside a start window. Not
  presence, which includes reviewers and idle sessions.
- **A slot before a session.** Each launch first writes `dispatch/<OPP>.json` and a launch event in
  one bus transaction that plans again from the bus tip it writes on. Racing dispatchers cannot
  start two sessions for one item or pass the limit. The claim is the second lock.
- **Dispatch never claims.** The session is given an identity and a prompt whose first steps are
  `hello`, then `claim`. A slot whose session does not claim within the start window is freed and
  logged as a warning. After 2 failed starts for an item, dispatch stops for it and asks the human.
- **A daily ceiling**, finite by default (20), counted from launch events on the bus so all
  dispatchers share it. Dry runs write nothing.
- **No human control is bypassed.** Dispatch launches only what `nextReady` offers and only where
  `workVerdict` lets a builder take the item, so the `select` and `work` checks, the heading and
  the human-led exclusion hold at every level. Launched sessions pass plan, review and merge
  themselves.

## Consequences
- With this merged nothing launches: the repo's `lodestar.yaml` sets `max_agents: 0` and no
  command is configured anywhere.
- On autopilot with dispatch on, the backlog can be worked without anyone starting a session.
  The spend that follows is bounded by the limit and the daily ceiling, which are the human's.
- Events gained an optional `kind`, used to count launches.

## Not done here
- The session runtime itself (OPP-0017). This item defines the seam it plugs into.
- A scheduler or daemon, reviewer or buddy sessions, and cost accounting.
- Stopping sessions that are already running.
