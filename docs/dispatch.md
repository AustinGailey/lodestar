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

A pass does its work and exits; there is no daemon. To keep sessions supplied, run it on a timer:
live passes from a cron on a machine you control, and an optional dry run on GitHub
([Running it on a timer](#running-it-on-a-timer)).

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

## Reviewers

The review gate needs an agent other than the author, and the plan check needs a reviewer other
than the requester. By default the author starts that reviewer itself. Dispatch can do it instead:
a pass looks for open review requests and plan requests, and starts one reviewer session for each.
The author does nothing.

```yaml
# lodestar.yaml
dispatch:
  max_agents: 2
  issuers: [buddy-ops]   # the identities whose passes may issue reviewers. Missing or empty: nobody
  max_reviewers: 2       # most reviewer sessions at once. 0 or unset: no reviewers are started
review:
  reviewers: issued      # or any, the default
```

Starting reviewers is a **third opt-in**: `max_agents` above 0, a launch command, and
`max_reviewers` above 0. Only a dispatcher whose own identity is in `dispatch.issuers` starts any.
Reviewers have their own cap and are not counted in `max_agents`: the builder limit counts live
claims, and an author's claim stays live while it waits for review, so one shared limit would
leave no room for the reviewer. They share the daily ceiling, start nothing while the weekly spend
cap pauses pickup, and a dry run writes nothing.

**Which requests.** A review request whose author still holds the item's claim, and, where the
plan check is `auto`, the newest plan (`decision-request`) of each live claim. A request that
someone who counts has already answered gets no reviewer.

**The record.** Before the session starts, the pass writes who it issued and for what, in the
same bus commit as the launch event:

```
issued/pr-<n>/<reviewer-id>.json
issued/plan-<OPP>/<request-message-id>/<reviewer-id>.json
{ "reviewer": "reviewer-3f2a", "by": "buddy-ops", "for": { "pr": 12, "request": "<the request's at>" }, "at": "..." }
```

The session gets `LODESTAR_AGENT` (a new `reviewer-xxxx` id), `LODESTAR_ROLE=reviewer`,
`LODESTAR_DISPATCH_REVIEW` (`pr-12` or `plan-OPP-0042`) and a prompt that fixes its steps:
`npm ci`, `lodestar hello --role reviewer --id <its id>`, then that one review with the
`lodestar-review` skill, or that one plan. The prompt holds ids only: no title, no plan text.

**A live issuance** is a record for the request as it stands now whose reviewer has answered (a
review of the PR, a decision on the plan) or is still inside `start_minutes`. A reviewer that has
registered on the bus is at work rather than starting, and has four such windows (2 hours by
default) to answer. A request with a live issuance gets no second reviewer. A re-request after a push and a revised plan are new
requests: the old record no longer applies and the next pass issues a new reviewer. A reviewer
that could not be started, or did not answer inside the window, is a failed start. After 2 for one
request dispatch stops and sends the human one `blocker`; a new request starts the count again.
A review request made by someone other than the item's claim holder gets no reviewer: under
`issued` it waits for a human.

### Which reviewers count: `any` or `issued`

`review.reviewers` decides whose approval passes the review gate and the plan check.

| Mode | Counts |
|---|---|
| `any` (the default, and what a missing key means) | any identity other than the author, as before. An author-launched reviewer works, with or without a dispatcher |
| `issued` | an agent only when a valid issuance record stands behind it, for this PR or plan and its current request. Humans count as before |

`issued` only narrows, and what it narrows is whose **approval** counts, never whose
**objection** does. A human's review or decision counts in both modes and a human veto wins in
both. A `request-changes` from anyone blocks the gate in both, and a reviewer's decision that
does not start with "Approved" blocks the plan in both, whether that reviewer was issued or
declared itself. The rule the code keeps, and a test checks over generated histories: a PR or plan
that passes under `issued` would also pass under `any`.

The mode is the stricter of this checkout's `lodestar.yaml` and `main`'s. If `main` can be
neither fetched nor found from an earlier fetch, that comparison cannot be made and the check
fails closed: it reads as `issued` with nobody able to issue, so no agent approval counts until
`main` can be read again or a human approves. Only a remote that answers that it has no `main`
leaves the checkout to speak alone. To see which mode a repo is in:
`npx lodestar autonomy` prints a `reviewers:` line, and under `issued` so do `lodestar status`
and `lodestar review status`.

A record counts only if all of this holds: the issuer (`by`) is listed in `dispatch.issuers`; the
issuer is not an author of the target and not the reviewer; the reviewer id was not on the bus (no
registration, message or review) before the record's date; the id has no earlier record for
anything else; the path matches the content; and the file was written once and never changed. A
record that cannot be read does not count.

Under `issued` the gate first judges the PR exactly as under `any`: an unreadable review record of
the PR, an unreadable claim (its holder might be the reviewer) or an unreadable request holds it
there with its own reason (decision 0047), and only a gate that passes is narrowed to humans and
issued reviewers. An unreadable claim on a plan's item likewise means no issued approval counts
for that plan.

**The mode is not read from one checkout.** The settings in force are the stricter of this
checkout's `lodestar.yaml` and the one on the remote `main`: `issued` if either says so, only the
issuers both list, the lower `max_reviewers`. So a branch that deletes the key is still judged
under `issued`. A `review:` key that does not parse fails `lodestar validate` and is read as
`issued` with nobody able to issue. It is never read as `any`.

**When no reviewer comes.** Under `issued` with dispatch off, no listed issuer, or
`max_reviewers` at 0, nothing an agent does passes a review. `lodestar review status`,
`lodestar autonomy check plan|merge`, `lodestar autonomy` and `lodestar status` say why, and
`lodestar validate` warns. The ways out are a human's:

- approve the head as a human (an identity registered with `lodestar hello --role human`; the bare id `human` is not one, [decision 0061](decisions/0061-a-bare-human-id-is-not-a-registered-human.md)): `npx lodestar review submit --pr N --sha SHA --verdict approve`;
- answer the plan with a `decision` whose body starts "Approved";
- merge a PR that sets `review.reviewers` back to `any`.

In verified mode (`humans.verified: true` on main, decision 0049) a bus identity with the human
role is an agent, so the first two do nothing. There the ways out come from a listed GitHub login
(`humans.github`): a review that approves the head on GitHub, or a comment line
`merge #N <head sha>: Approved`, passes the review gate (`review status`, the public
`lodestar/review` status) and the merge check alike, as long as no listed login's newest verdict on
that head objects; a comment line `plan OPP-XXXX: Approved` on the decisions issue answers the
plan. The PR that sets `review.reviewers` back to `any` merges by the same GitHub approval, so
verified mode never leaves `issued` without a way out. The GitHub approval counts only with a token
that is not a listed login's own; when main can't be read, the gate waits.

For an author on such a repo: do not launch your own reviewer, it will not count. Request review
as usual and wait for the issued one; if `npx lodestar autonomy` says no reviewer can be issued, or
none arrives, ask the human. (The operating manual's "Finishing" step 4, the section
`lodestar init` writes into a repo's CLAUDE.md and section 0 of the `lodestar-review` skill say the
same.)

**What this does and does not give you.** Bus identities are declared, not authenticated. Anyone
with push access to the bus can post as a listed issuer or edit a record by hand; that a record is
written once is enforced by the CLI (its transaction, and a check of the bus history), not by the
bus branch. `issued` stops mistakes and well-behaved agents: an author that follows the manual
cannot pick or pose as its own reviewer. It does not stop a malicious one. It is not
authentication and not proof of independence.

## What counts toward the limit

Live claims (anyone's, not stale) plus sessions still inside their start window. Presence is not
counted: reviewers and idle sessions would starve dispatch. Reviewer sessions that dispatch itself
starts are counted against `max_reviewers` instead ([Reviewers](#reviewers)).

The daily ceiling counts launch events on the bus from the last 24 hours, so every dispatcher
shares it. Dry runs write nothing and count toward nothing.

Two dispatchers can run at once. Each launch reserves its slot in a bus transaction that reads
the bus again first: no launch if the item is claimed, a session is already starting on it, or the
limit or the ceiling is reached. Of two dispatchers racing for one item, exactly one wins.

## Running it on a timer

Live passes, the ones that start sessions, run only from a cron on a machine the human controls.
The hosted workflow only does dry runs (decision 0028). Both stay inert until a human turns them on,
and agents never turn them on: they do not install the cron line, set the repository variable or
raise `max_agents`.

Check first, from any checkout (it reads `lodestar.yaml` only: no bus, no identity, nothing
started; a missing key, 0, or a file that does not parse is `off`):

```bash
npx lodestar dispatch enabled      # e.g. "off: dispatch.max_agents is 0 or not set in lodestar.yaml"
```

### Live passes: a cron on your machine

Keep a checkout used only by dispatch, and run each pass from an up to date `main` in it. `flock -n`
skips a pass while the last one is still running. The identity comes from the environment; nothing
needs `hello`.

```cron
7,37 * * * * cd /srv/lodestar-dispatch && flock -n /tmp/lodestar-dispatch.lock sh -c 'git fetch -q origin && git checkout -q --detach origin/main && npm ci --silent && LODESTAR_AGENT=builder-dsch LODESTAR_ROLE=builder LODESTAR_DISPATCH_CMD=/path/to/launch-session npx lodestar dispatch --summary-line'
```

- **The launched command inherits the cron environment**, plus the values in
  [The launch command](#the-launch-command). Keep only what the launcher needs there: no unrelated
  tokens or keys in the crontab or the profile it loads.
- The checkout needs push access to the `lodestar-bus` branch (slots and launch events are bus
  writes). It never pushes to `main`.
- `--summary-line` ends the output with one line of counts and item ids, for example
  `dispatch: launched 1 (OPP-0042), failed 0, waiting 2, freed 0, limit 2`, and exits 1 when a launch
  failed, so cron's mail tells you. When the reviewer step ran it adds
  `; reviewers issued N (pr-12, ...), failed M`, and a failed reviewer launch exits 1 too. The launcher's own error is never printed (it may hold paths or
  names): have the launch command log its own failures. On the bus a failed start is a `warning`
  event, and after 2 a `blocker` to the human, as before.
- Two dispatchers at once (this cron and a manual pass, say) stay safe: every launch reserves its
  slot in a bus transaction ([What counts toward the limit](#what-counts-toward-the-limit)).

### Dry runs on GitHub: `.github/workflows/dispatch.yml`

Every 30 minutes (`7,37 * * * *`, off the hour; it matches the default `start_minutes: 30`) and on
demand, a workflow runs `lodestar dispatch --dry-run` from `main` and puts the summary line in the
run summary. It shows what a live pass would start. It starts nothing and writes nothing: read-only
token, no secrets, no launch command, `ubuntu-latest` only, and the bus is fetched read-only over
the public remote.

- It runs only when the repository variable `LODESTAR_DISPATCH` is `on` (Settings, Secrets and
  variables, Actions, Variables). Unset, every job is skipped and no runner starts.
- A `gate` job runs `lodestar dispatch enabled`; while it says `off` (or fails) the pass job is
  skipped.
- GitHub may delay scheduled runs under load, and turns schedules off after 60 days without
  activity in the repo. The repo is public, so its hosted minutes are free.
- Hosted live passes are not offered: a launch command or launcher secret in Actions would be one
  more place a change could run something. That needs its own item and plan.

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

The Observatory's Dispatch command is a different thing and has not changed: a human's order for one
item, with no limit and no slot. With `LODESTAR_DISPATCH_CMD` set it starts the same launch
command.

## Stopping it

Any of these stops new launches at once. Only the last one is a change to the repo.

- `npx lodestar autonomy set manual`: a human assigns every item, so the next pass prints `WAIT`
  and launches nothing that has no order.
- `npx lodestar heading set --exclude OPP-0042` (repeat the rest of the heading): the heading
  no longer picks that item, so no session is launched for it. An item a human marked `selected`
  is the human's own pick and is not affected by `exclude`.
- Unset `LODESTAR_DISPATCH_CMD`, or remove the cron line: passes become dry runs or do not happen.
- Unset the repository variable `LODESTAR_DISPATCH`: the GitHub dry runs stop.
- `max_agents: 0` in `lodestar.yaml`: off for everyone, as soon as the checkout dispatch runs
  from has it.

Sessions that are already running are not stopped by dispatch: release their claims from the
Observatory or with `lodestar release OPP-XXXX --force`, and end the sessions where they run.
An agent cannot force-release a claim held by a person (decision 0052); a human can.

## Risks

- **Spend.** Every session costs money. The limit, the daily ceiling, and the stop after 2 failed
  starts bound it; every launch is a bus event the Observatory shows. While the weekly spend cap
  pauses pickup (`lodestar spend`, docs/autonomy.md), a pass launches nothing, dry run included.
- **Identity.** Bus identities are declared, not authenticated (decision 0002). The limits stop
  mistakes and well-behaved agents, not a malicious one with push access.
- **Reviewer launches.** They cost money too, and a repo on `issued` with no dispatcher waits for
  a human. Both are by design; see [Reviewers](#reviewers) for the caps and the ways out.
- **A stale checkout.** Dispatch reads the matrix from its own checkout. Run it from an up to date
  `main`. Items closed on the remote `main` are skipped either way.
