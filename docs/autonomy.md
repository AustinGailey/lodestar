# Automation levels

How much of a project runs without a human is a setting, not a convention. Every piece of work
passes six checks, and the automation level says who passes each one.

| Check | What it covers |
|---|---|
| `work` | picking up work: agents claim the next item themselves, or a human assigns it |
| `select` | choosing which scored items agents may pick: a human marks them `selected`, or the [heading](#the-heading) does |
| `plan` | plan approval for `agent+review` items |
| `merge` | merging a PR, on top of the review gate (which always applies) |
| `release` | releasing to users through the release gate |
| `publish` | anything public: posts, announcements, client-facing messages |

Each check is in one of three modes:

- **human**: a human identity must act.
- **hold**: an agent may act once a hold window (default 4 hours) has passed with no human
  objection. Only `plan`, `merge` and `publish` can be on hold.
- **auto**: an agent may act as soon as the evidence is there. For `select`, the heading selects.

## The dial

| Level | work | select | plan | merge | release | publish | In short |
|---|---|---|---|---|---|---|---|
| `manual` | human | human | human | human | human | human | A human assigns every item and passes every check. |
| `assisted` | auto | human | human | human | human | human | Agents claim what a human selected; a human approves the rest. |
| `guided` | auto | human | human | auto | human | human | How Lodestar has worked so far. **The default.** |
| `autopilot` | auto | auto | auto | auto | auto | hold | Agents run every check and the heading selects their work; public posts wait out the hold window. |
| `full` | auto | auto | auto | auto | auto | auto | Agents run every check, posts included. |

Any check can be overridden on top of a level, for example autopilot with `publish: human`, or
guided with `select: auto` to keep plan approval while the backlog feeds itself.

## What never changes, at any level

- **The review gate.** A PR merges only when a different agent approved its current head
  (decision 0002). Automation decides whether a *human* is needed on top of that, never whether
  the review is.
- **A human veto wins.** A human `request-changes` on the current head blocks a merge, and a
  human "Not yet" decision stops a plan, whatever the level.
- **The release gate's journeys.** `release: auto` lets an agent run the release; the gate still
  refuses while a critical journey is red.
- **Verify, then roll back.** When the release has a verify command, the gate runs it after
  publishing and runs the rollback command if it fails, whoever started the release. A rollback
  that fails is never settled by an agent: it becomes a Needs-you item for a human.
- **Agents never approve their own work.** Not their own plan, PR or post.
- **`human-led` items stay human.** `next` never offers them, the heading never selects them, and
  agents carry them only with `--for-human`.
- **An open incident comes first.** The fix item of an open incident is offered ahead of
  everything else, a human's `selected` items included, until the incident is closed
  ([docs/incidents.md](incidents.md), decision 0013). The `work` check still decides whether an
  agent may claim it, and a human's `exclude` or `status: rejected` still keeps it away.
- **A human's selection outranks the heading.** Items a human marked `selected` are offered first,
  whatever the heading says. A human can keep any item away from agents by listing it under the
  heading's `exclude`, or close it for good with `status: rejected`.
- **Scoring and readiness.** The heading only picks `scored` items whose dependencies are done and
  whose feasibility is at least 5. It never picks a `candidate`.
- **Agents never reject a post on a human's behalf.** They may approve when the level allows;
  stopping a post is a human's call.

## Setting it

The repo's default lives in `lodestar.yaml`, committed like any other change:

```yaml
autonomy:
  level: autopilot
  hold_hours: 4          # optional, default 4: one window for plan, merge and publish
  checks:                # optional per-check overrides
    publish: human
```

Each check can be toggled on or off hold with `checks:`, and the holding period can differ per
check. Give `hold_hours` a map instead of a number; checks you leave out use 4 hours:

```yaml
autonomy:
  level: full
  checks: { merge: hold, publish: hold }
  hold_hours: { merge: 1, publish: 8 }   # merges wait 1h for an objection, posts 8h
```

A window only matters for a check whose mode is `hold`; `lodestar autonomy` lists every
window and marks the ones not in use.

With no file the level is `guided`. A human can turn the dial at any time without a PR:

```bash
npx lodestar autonomy                                  # what applies now, and why
npx lodestar autonomy set autopilot                    # human identities only
npx lodestar autonomy set full --check publish=hold --hold-hours 2
npx lodestar autonomy set full --check merge=hold,publish=hold --hold-hours merge=1,publish=8
```

`set` records an override on the bus (`autonomy/` records). The newest one written by a human
identity wins over the file until the next one. Records from any other identity are ignored.

The same can be done in the dashboard: the [Course panel](course-panel.md) sets the level, the
per-check modes and the hold windows, and writes the same records.

## The heading

Agents should never run out of work because nobody ran a selection step (decision 0009). The
heading is the direction a human sets for the project. Where `select` is **auto**, `lodestar next`
offers, in this order (after the fix items of any open incidents, which come first at every
level: [docs/incidents.md](incidents.md)):

1. items a human marked `selected`, best WSJF first;
2. the heading's `include` list, in the order written (pinned);
3. `scored` items that fit the heading, best WSJF first.

An item fits when it matches every filter the heading gives (any listed value within a filter) and
is not under `exclude`. With no heading at all, every ready scored item fits, so agents simply
work down the ranking. Where `select` is **human** the heading is ignored and only `selected`
items are offered, as before.

```yaml
heading:
  note: "Keep agents supplied: intake first, then dispatch"   # shown by `next` and in the reports
  pillars: [risks-opportunities, governance]   # also: theaters, types, milestones
  max_effort: 8                 # nothing bigger than 8 points without a human selecting it
  include: [OPP-0013, OPP-0007] # picked first, in this order
  exclude: [OPP-0015]           # never picked by the heading
```

A human can change course at any time without a PR; the newest heading from a human identity wins
over the file, and `clear` goes back to it:

```bash
npx lodestar heading                                   # the effective heading, and whether it is in play
npx lodestar heading set --note "Scans this week" --pillar golden-path --include OPP-0013
npx lodestar heading set --exclude OPP-0015 --max-effort 8
npx lodestar heading clear
npx lodestar next                                      # VIA says why each item is offered: selected, pinned or heading
```

`set` replaces the whole heading, so repeat what you want to keep. `lodestar validate` fails on an
invalid `heading:` in `lodestar.yaml` or on `include`/`exclude` ids that are not in the matrix, and
`lodestar report` opens each project with a Heading section: the heading as written, where it came
from and when it was set, what shipped in the period on and off it, and what it picks next (from
the function `lodestar next` uses). `--json` carries the same under `course`. With no heading it is
one line saying so and how to set one.

The [Course panel](course-panel.md) in the dashboard edits the heading too, with a live preview of
what agents would pick next.

## Using it as an agent

Ask before each step; the command exits 0 only when you may go ahead:

```bash
npx lodestar autonomy check work                 # may I claim work myself?
npx lodestar autonomy check select --opp OPP-0042 # may I pick this item (an incident's fix, selected, pinned, or it fits the heading)?
npx lodestar autonomy check plan --opp OPP-0042  # is my plan approved (by a human, another agent, or the hold window)?
npx lodestar autonomy check merge --pr 17        # review gate passed, and a human approved if the level needs one?
npx lodestar autonomy check release              # may I run the release?
npx lodestar autonomy check publish --post ID    # may I approve this queued post?
```

Under `plan: auto`, post the plan as a `decision-request` to `reviewer,human`. A reviewer-role
agent (never the requester) answers with a `decision` whose body starts "Approved" to pass it.
Under `plan: hold`, the plan passes once the window goes by with no human decision. A human's
newest decision always settles a plan, at any level: it approves only if it starts "Approved", and
anything else ("Not yet", "No", "Hold off") stops it. `claim` refuses self-claims when `work` is
human, unless a human sent an `order` for that item to the agent, its role, or `all`. `quick` runs
the same check before it writes anything, and its item is new, so no order can name it yet: where
`work` is human, `quick` always refuses. The human creates the item and orders it, and the agent
claims it with `claim`.

## Risks, check by check

Turning a check over to agents is reasonable when its mistakes can be undone. Where they can't,
prefer `hold` or `human`.

- **select**: agents work on what scores best, which is only as good as the scores. Review the
  ranking now and then, pin what matters with `include`, and cap job size with `max_effort`.
- **merge** to a branch that deploys to production: a bug can reach users. Keep the release gate's
  journeys meaningful and keep a rollback path before going above `guided`. Deploy through
  `lodestar release <app> --verify CMD --rollback CMD -- <deploy>` (the reliability CLI,
  `reliability/docs/adding-an-app.md`) instead of deploying straight from the merge: the gate
  checks the release after it goes out and rolls it back by itself when the check fails.
- **release**: same, with real users. Give the app a verify command that proves a user-facing
  path (not only "the server answers") and a rollback command you have run at least once. With
  both, a bad release ends as `rolled-back` (exit 3) without a human. Without a rollback command,
  or when the rollback fails, it stays live (exit 4) and waits for a person, so `release: auto`
  is only as safe as that pair of commands. Verify catches what its command checks, nothing more. Projects that handle personal or financial data should
  test autopilot before they have real users.
- **publish**: a public post can be copied before it is deleted. `hold` gives a human the window
  to stop it without having to approve every one.
  [publishing.md](publishing.md) covers the rest of the pipeline: a legal gate, per-kind hold
  windows, the schedule and the adapters that send posts.
- **Legal and partner commitments** are not a check at all: make them `human-led` items.
- **Identity.** Bus identities are declared, not authenticated (decision 0002), so "a human
  identity" stops mistakes and well-behaved agents, not a malicious one.
