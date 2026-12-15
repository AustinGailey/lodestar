# Dispatch: start agent sessions for ready work

`lodestar next` tells an agent what to pick up. Dispatch is the step before that: it starts the
agent. One pass of `lodestar dispatch` looks at what `next` would offer a builder, counts the
sessions already running, and starts one builder session per ready item until a limit is reached.

It is **off by default** and stays a dry run until a human opts in twice: a limit above 0 in
`lodestar.yaml`, and a launch command on the machine that runs dispatch.

```bash
npx lodestar dispatch              # one pass
npx lodestar dispatch --dry-run    # show what a pass would launch; start and record nothing
npx lodestar dispatch --limit 1    # lower the limit for this pass (it can never raise it)
npx lodestar dispatch --json
npx lodestar dispatch reset OPP-0042   # human only: try an item again after its sessions failed to start
```

A pass does its work and exits. To keep sessions supplied, call it from a scheduler (cron, a
workflow); there is no daemon.

## Turning it on

```yaml
# lodestar.yaml
dispatch:
  max_agents: 2        # most sessions at once. 0 or no `dispatch:` key: off
  max_per_day: 20      # optional, default 20: most launches in any 24 hours
  start_minutes: 30    # optional, default 30: how long a session has to claim its item
```

```bash
export LODESTAR_DISPATCH_CMD=/path/to/launch-session   # on the machine that runs dispatch
```

| `max_agents` | `LODESTAR_DISPATCH_CMD` | A pass |
|---|---|---|
| 0 or unset | any | launches nothing and says dispatch is off |
| above 0 | unset | dry run: prints what it would launch, writes nothing to the bus |
| above 0 | set | launches sessions, up to the limit |

The limit comes only from `lodestar.yaml`, so it changes by a reviewed PR. `--limit` lowers it for
one pass and never raises it. It is not an autonomy setting and cannot be set from the bus. The
launch command comes only from the environment of whoever runs dispatch, never from the repo, so a
pull request cannot change what is executed.

## The launch command

The command is started detached, with no arguments and no shell. Everything it needs is in its
environment:

| Variable | Holds |
|---|---|
| `LODESTAR_AGENT`, `LODESTAR_ROLE` | the identity the session works under: a new `builder-xxxx` id, role `builder` |
| `LODESTAR_DISPATCH_OPP` | the item, e.g. `OPP-0042` |
| `LODESTAR_DISPATCH_PROMPT` | what to tell the session first (below) |
| `LODESTAR_DISPATCH_TO`, `LODESTAR_DISPATCH_BY`, `LODESTAR_DISPATCH_NOTE` | the session's id, the dispatcher's id, and an empty note |

Lodestar ships no session runtime. The command is yours: a script that starts a cloud agent
session, a local terminal, a container. In code it is a `Launcher` (`src/dispatch/launcher.ts`);
the agent runtime harness (OPP-0017) plugs in there.

## What a launched session does first

The prompt preloads the operating manual (`CLAUDE.md`) and fixes the first steps:

1. `npm ci`
2. `npx lodestar hello --role builder --id <its id>`: register on the bus
3. `npx lodestar claim OPP-XXXX`: take the item, or stop if someone else holds it

Dispatch never claims for the session. A session holds its item only once it has registered and
claimed it itself, and from there it is an ordinary builder: its plan, its PR and the merge pass
the same checks as any agent's.

Before starting a session, dispatch reserves a slot on the bus, `dispatch/<OPP>.json`. The slot
keeps a place under the limit while the session starts. Once the item is claimed, the claim holds
the place and the slot is removed. If the session has not claimed within `start_minutes`, the next
pass frees the slot and logs a `warning` event. After 2 sessions in a row fail to claim one item,
dispatch stops launching for it and sends the human a `blocker` message; `dispatch reset OPP-XXXX`
(or anyone claiming the item) clears that.

## What counts toward the limit

Live claims (anyone's, not stale) plus sessions still inside their start window. Presence is not
counted: reviewers and idle sessions would starve dispatch.

The daily ceiling counts launch events on the bus from the last 24 hours, so every dispatcher
shares it. Dry runs write nothing and count toward nothing.

Two dispatchers can run at once. Each launch reserves its slot in a bus transaction that reads
the bus again first: no launch if the item is claimed, a session is already starting on it, or the
limit or the ceiling is reached. Of two dispatchers racing for one item, exactly one wins.

## Human controls

Dispatch only starts sessions for work an agent could already pick up by itself. It never widens
that ([automation levels](autonomy.md)).

| Level | A pass launches for |
|---|---|
| `manual` | `selected` items a human has ordered for a builder (an `order` to `builder` or `all`). Otherwise it prints `WAIT` |
| `assisted`, `guided` | `selected` items |
| `autopilot`, `full` | `selected` items, then what the heading picks, in `next`'s order |

At every level it never launches for a `human-led` item, a `candidate`, an item under the
heading's `exclude`, a claimed item, an item whose dependencies are not done, or one that is done
or rejected on `main`. It uses the same functions as `lodestar next` (`nextReady`) and
`lodestar claim` (`workVerdict`), so a change to those rules changes dispatch too.

The dashboard's Dispatch command is a different thing and has not changed: a human's order for one
item, with no limit and no slot. With `LODESTAR_DISPATCH_CMD` set it starts the same launch
command.

## Stopping it

Any of these stops new launches at once. Only the last one is a change to the repo.

- `npx lodestar autonomy set manual`: a human assigns every item, so the next pass prints `WAIT`
  and launches nothing that has no order.
- `npx lodestar heading set --exclude OPP-0042` (repeat the rest of the heading): the heading
  no longer picks that item, so no session is launched for it. An item a human marked `selected`
  is the human's own pick and is not affected by `exclude`.
- Unset `LODESTAR_DISPATCH_CMD`, or stop the scheduler that calls dispatch: passes become dry runs
  or do not happen.
- `max_agents: 0` in `lodestar.yaml`: off for everyone, as soon as the checkout dispatch runs
  from has it.

Sessions that are already running are not stopped by dispatch: release their claims from the
dashboard or with `lodestar release OPP-XXXX --force`, and end the sessions where they run.

## Risks

- **Spend.** Every session costs money. The limit, the daily ceiling, and the stop after 2 failed
  starts bound it; every launch is a bus event the dashboard shows. While the weekly spend cap
  pauses pickup (`lodestar spend`, docs/autonomy.md), a pass launches nothing, dry run included.
- **Identity.** Bus identities are declared, not authenticated (decision 0002). The limits stop
  mistakes and well-behaved agents, not a malicious one with push access.
- **A stale checkout.** Dispatch reads the matrix from its own checkout. Run it from an up to date
  `main`. Items closed on the remote `main` are skipped either way.
