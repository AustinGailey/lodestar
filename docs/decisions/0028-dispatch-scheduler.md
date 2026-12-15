# 0028: Dispatch on a timer: live passes from the human's cron, dry runs only on GitHub

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0071
- **Decided by:** the builder (builder-e1f3) proposed a workflow plus a cron as the item's plan. The reviewer agent
  (reviewer-5a7d) approved it with ten binding conditions, and the human agreed on 2026-12-15 at 18:37Z in the
  project's chat app by choosing "GitHub only does dry runs, real launches only from a cron on your machine. Stays
  off until you set it on."
- **Builds on:** decision 0013 (dispatch).

## Context
`lodestar dispatch` runs one pass and exits (decision 0013); something has to call it on a timer for sessions to
stay supplied once a human turns dispatch on. Two places can: a hosted GitHub workflow, and a cron on a machine the
human controls. A live pass runs a launch command (`LODESTAR_DISPATCH_CMD`) with whatever environment it is given,
and writes slots and launch events to the bus. This repo is public, and dispatch is off (`max_agents: 0`).

## Decision
1. **Live passes run only from the documented cron** on a machine the human controls (docs/dispatch.md, "Running
   it on a timer"): `flock -n` so passes never overlap, each pass from an up to date `main`
   (`git fetch && git checkout --detach origin/main`), identity `builder-dsch` from the environment, the launch
   command from the crontab's environment, never from the repo. The launched command inherits the cron
   environment, so the guide says to keep only what the launcher needs there.
2. **The hosted workflow (`.github/workflows/dispatch.yml`) is a dry run only.** It runs `lodestar dispatch
   --dry-run`, which starts nothing and writes nothing. It has `contents: read` on the workflow and every job, no
   `secrets.` reference, no launch command, `persist-credentials: false` on checkout, and `runs-on: ubuntu-latest`
   (never a runner chosen by a variable). Triggers are `schedule` (`7,37 * * * *`) and `workflow_dispatch` only.
3. **Inert until a human turns it on, three ways.** Every job needs `github.ref == 'refs/heads/main'` and the
   repository variable `LODESTAR_DISPATCH == 'on'`; a `gate` job runs the new read-only
   `lodestar dispatch enabled` (lodestar.yaml only, no bus, no identity, fail closed with a one-line reason) and the
   pass job is skipped unless it says `on`; and a pass at `max_agents: 0` returns before writing anything. Agents
   never set the variable, raise `max_agents` or install the cron line.
4. **A scheduler's report is one line of counts and item ids** (`--summary-line`, built by `passLine` and passed
   through `oneLine`), written to the run summary on GitHub and exiting 1 when a launch failed. The launcher's own
   error text is not printed by the CLI at all, in text or `--json` output, since it may hold paths or names; the
   launch command logs its own failures.

## Why the hosted workflow does dry runs only
- A launch command or launcher token in Actions secrets would be one more place a change to the repo could lead to
  something being executed with a credential. The cron keeps the exec path and its credentials on the human's own
  machine, outside anything a pull request can reach.
- A hosted runner kills leftover processes when the job ends, so a launcher that runs a session locally and
  detached would not survive there anyway.
- The dry run is still worth shipping: once the human turns it on it shows, every 30 minutes, what a live pass would
  start, and it exercises main's dispatch code against the real bus, so a break shows up before the cron's live
  passes meet it. With the variable unset it costs nothing: no runner starts.
- Hosted live passes, if ever wanted, are a new item with its own plan.

## Not done here
No launcher or session runtime, no daemon, no change to dispatch's planning, limits or slots, and no change to
`lodestar.yaml`'s `dispatch:` or any repository variable. Dispatch stays off.
