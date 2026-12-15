# Opportunity Matrix

One YAML file per opportunity in `opportunities/`, named `<id>.yaml`. Schema: `src/matrix/schema.ts`.
`npx lodestar validate` checks every file and the dependency graph; CI will run it on every PR.

## Lifecycle
`candidate` → `scored` → `selected` (a human picks it for the PI, see "PI proposals") → `done`
(set in the PR that completes it, with `actuals`). Also `rejected`. *In progress* is derived from
bus claims.

Selection is optional where the heading selects. At automation level `autopilot` or `full` (the
`select` check is auto, see `docs/autonomy.md`), `lodestar next` offers `selected` items first and
then `scored` items that fit the project's heading, so a `scored` item can go straight to `done`.
Up to `guided`, agents are offered only `selected` items.

## Intake
New items come from evidence: vision notes, issues, merged PRs, bus messages, run results. The
Opportunity Buddy's intake skill (`.claude/skills/opportunity-buddy/SKILL.md`) reads them and
drafts `candidate` items with `npx lodestar new`, citing the evidence in `source`. Before each
draft it runs `npx lodestar similar --title "..." --summary "..."`, which compares the idea's
words with every item, finished and rejected ones included, and exits 1 when one is at or over
the threshold (0 none, 2 usage error). A match means skip the idea or send the new evidence to
the item, never a second item. The check is words only, offline, so a reworded duplicate can
slip under it: intake also reads the nearest items it lists. Intake does not score: a draft may
carry a first, calibrated effort guess in `rationale.effort`, and no `scores` block.

## Fields
| field | notes |
|---|---|
| `type` | `build`, `automation`, `skill`, `data-feed`, `access-request` |
| `pillar` | `existing-systems`, `agility-accessibility`, `risks-opportunities`, `golden-path`, `security-stability`, `governance` |
| `scores` | `value`, `time_criticality`, `risk_reduction`, `feasibility`: 1–10. `effort`: 1,2,3,5,8,13,20. `toil_hours_per_week`: optional |
| `rationale` | one line per score explaining it. Required for all five scores once an item is `scored` or `selected` (`lodestar score` writes them) |
| `agent_mode` | `autonomous` (implement, then PR) · `agent+review` (post a plan, wait for a decision) · `human-led` |
| `acceptance` | what "done" means; required once selected |
| `milestone` | optional label grouping items (`launch`). Give it a date under `milestones:` in `lodestar.yaml` to get a countdown |
| `due` | optional day it must be finished by, `YYYY-MM-DD` (a real date). On time through the end of that day, UTC |
| `owner` | optional: who is answerable for it. A role or label (`human`, `counsel`, `ops`), not an agent id and not a person's name |
| `actuals` | `effort`, `completed_at`, `pr`, `notes`; required when done. Feeds estimate calibration |

## Due dates and the countdown
`due` and `owner` matter most on `human-led` items: agents can't pick those up, so without a date
nothing ever says they are late. Setting or moving a date is a human's call; agents record it.

```yaml
# matrix/opportunities/OPP-0123.yaml
agent_mode: human-led
milestone: launch
due: '2026-12-22'
owner: counsel
```
```yaml
# lodestar.yaml: optional, name -> day
milestones:
  launch: '2027-01-04'
```
`npx lodestar due` prints each dated milestone (days left, open and done items, items due after
it, items with no date), then every open item with a due date, soonest first, then selected
human-led items with no date. An item is `overdue` once its day has ended, `due-soon` within 3
days (`--soon N`), otherwise `on-track`. `--json` prints the same data; `--check` exits 1 when an
open item is overdue or due after its own milestone, or when a milestone's day has passed and it
still has an open item with no date, so a schedule or CI can watch it. Until its milestone passes,
an undated item is shown and not failed. A date
after the milestone is not a validation error: record a slip honestly and let the countdown flag
it. `lodestar validate` does reject a `milestones` block that is not a map of names to real dates.
The log (`lodestar report`) and the Observatory show the same dates and flags.

## Scoring (WSJF)
```
cost_of_delay = value + time_criticality + risk_reduction + min(10, toil_hours_per_week / 2)
wsjf          = cost_of_delay / effort
```
An item is **ready** when its status is `scored`/`selected`, every dependency is `done`, and
`feasibility ≥ 5`. Below that floor, raise an `access-request` or `skill` opportunity instead.
Agents judge the inputs; the CLI does the arithmetic.

## Scoring a candidate, with a reason per score
`npx lodestar score OPP-XXXX --from proposal.yaml` is how a candidate becomes `scored`. The
proposal gives, for each of the five scores, the score, one line of `why`, a `confidence` (`high`,
`medium`, `low`) and the `evidence` it rests on; `effort` also carries the `raw` guess. The scoring
half of the Buddy skill (`.claude/skills/opportunity-buddy/SKILL.md`) says how to dig for it.

The command does one of two things, never a mix. It writes all five scores, a `rationale` entry for
each and `status: scored` to the item file (exit 0). Or, when any score is uncertain, it writes
nothing and posts one `question` per uncertain score to whoever holds the item, else to the human
(exit 3); a question still open is not posted again. A score is uncertain when its confidence is
`low`, when it is `feasibility` or `effort` with no evidence, or when `effort` is not the point
`lodestar velocity --estimate <raw>` suggests and the proposal has no `deviation_reason`. Evidence
is a path in this repo that exists, an item id, `pr:#N`, `issue:#N` or `bus:<message id>`; anything
else makes the proposal invalid (exit 1).

It refuses (exit 1) an item that is not a `candidate`, your own draft, an item you hold a claim on,
a `human-led` item unless you are a human, and any item while `lodestar autonomy check work` says
WAIT. It only writes the item file: the score reaches `main` through a PR and the review gate like
any change. It does not select or claim, and it leaves the heading, the automation level, the
feasibility floor and the spend cap alone, so what agents may pick is decided as before.

**The rule.** `lodestar validate` fails when a `scored` or `selected` item lacks a non-empty
`rationale` entry for any of `value`, `time_criticality`, `risk_reduction`, `feasibility`, `effort`.
`done`, `rejected` and `candidate` items are outside it: no reason is invented for history. Items
scored before the rule are named in `matrix/rationale-legacy.yaml`, which `validate` prints on every
run. That list only shrinks: an entry whose item is finished, rejected or has its rationale is an
error until it is removed, and nothing may be added to it.

## Velocity and estimate calibration
`npx lodestar velocity` reads every `done` item: actual points finished per week (the last 8
weeks, `--weeks N`), and estimate error, which compares `scores.effort` with `actuals.effort`
overall, by type and by pillar. `FACTOR` is actual / estimated (above 1: the work runs over),
`BIAS` the same as a signed percent, `MEAN ABS ERROR` the average miss per item, where over and
under do not cancel. `--json` prints the same data.

Scoring reads it. Before writing `scores.effort` on a new item, whoever scores (the Buddy) runs
`npx lodestar velocity --estimate 5 --type build --pillar golden-path` and uses the suggested
point: the raw guess times the factor for that type (if it has at least 3 finished items, else
the pillar, else everything finished), snapped to the effort scale. Say so in `rationale.effort`
when the correction changed the number. So record `actuals.effort` as the work felt, not as it
was estimated: an echoed estimate teaches the calibration nothing.

## PI proposals
`npx lodestar pi propose --weeks 6` offers calculated objectives for the next PI. It writes one new
file, `matrix/pis/PI-NN.yaml` (the next free number), and nothing else: no item, score, heading,
`lodestar.yaml`, claim or bus write, at any automation level, and never over an existing file.
`--dry-run` prints the file instead of writing it. It reads the matrix only (no bus, no network, no model),
so the same matrix, `--date` (default: today, UTC) and flags give the same bytes.

How it is calculated:
- **Estimated capacity** is points finished per week over the velocity window (the last 8 weeks,
  `--velocity-weeks M`) times `--weeks`. It is an estimate from past work, never a promise. The file
  records the window, the finished items and points in it and the number of weeks with no finished
  work, and carries a `warnings` list (also printed) when the window has fewer than 3 finished
  items, when half or more of its weeks are empty, or when one week holds more than half of the
  points. With no finished work in the window the estimated capacity is 0 and nothing new is proposed.
- **Cost** of an item is its `scores.effort` corrected by past estimate error (the same correction
  as `lodestar velocity --estimate`, unrounded). Each item records the raw `effort`, the `cost` and
  the `basis` of the correction; basis `none` means there was too little history and the raw
  estimate was used.
- Items already `selected` come first, marked `committed`, and use capacity first. If they cost
  more than the estimated capacity, the file says so and nothing new is proposed.
- Then `scored` items in WSJF order, each taken when its cost fits what is left. An item is
  proposed when `feasibility` is at or over the floor, acceptance criteria are written, and every
  dependency is `done` or already in this proposal's `items` (decision 0029).
- **Chains.** An item whose open dependencies are all local `scored` or `selected` items is held
  back until every one of them is taken, then placed right after the last one, and records them in
  `after: [ids]`. It pays its own cost, so it never takes capacity when its blocker was not taken.
  Chains can be any depth; items that wait on each other are never proposed. Items with no
  in-proposal blocker, and committed items, have no `after` key. `--dry-run` and the printed
  summary show each chain as `OPP-B after OPP-A`.
- **Objectives** are calculated, not written: one per pillar, naming its items, their points and
  their summed cost of delay, highest first.
- `not_fitting` lists up to 10 ranked items that were left out, in WSJF order, each with a reason:
  `capacity`, `dependency` (with every id it waits on: a blocker that was not taken, that cannot be
  proposed, or that is in another project, which is never resolved here), `feasibility`, `acceptance` (no acceptance criteria) or
  `human-led`. Human-led items are never proposed and never count against capacity.
  `not_fitting_omitted` counts the rest.

The heading and its `exclude` are not applied: a proposal is the same whoever runs it. The human
drops what is off course when selecting.

**Selecting is a human's decision.** A PI file is `proposed`, `selected` or `rejected`.
- `npx lodestar pi select PI-01 [--only OPP,OPP] [--drop OPP,OPP] [--note TEXT]` records the
  decision in the PI file (`decision: { by, on, items, note }`) and sets the chosen `scored` items
  to `selected`, changing their status line and nothing else.
- `npx lodestar pi reject PI-01 [--note TEXT]` records the same block with no items. It touches no item.

Both are refused unless the caller is a human registered on the bus, and refused when the bus
cannot be read. They refuse a PI that is not `proposed`, an id that is not in the proposal's
`items`, a chosen item that is no longer `scored`, has no acceptance criteria or is
`human-led`, and a chosen item whose `after` names an item left out (`--only`, `--drop`) unless
that item is `done` or `selected` in the matrix by now: keep the blocker, or drop its dependent too. The note is stored as one line. The files reach `main` through a PR and the review
gate like any matrix change.

`lodestar validate` checks structure only: the file is named after its id, no id is used twice,
status and decision block agree, objectives and the decision name only items of the proposal
that exist in the matrix, and every `after` names an item earlier in `items`, never the item itself. It cannot prove who decided: a decision block is text in a file.
Authority is checked in review. An agent's PR that adds or changes a PI decision block, sets a PI
to `selected` or `rejected`, or flips an item to `selected` is blocking unless the PR body
quotes the human's decision and where it was made, `by` is that human, and the diff does exactly
that and no more. That is the only way an agent carries a selection; an agent never runs
`pi select` under a human identity.

## Sprints and burndown
A sprint file, `matrix/sprints/SPRINT-NN.yaml`, is a plan: a `start` day, an `end` day (both UTC,
both included, at most 92 days), an optional one-line `goal` and the `items` in scope. It holds no
points and no record of what is finished. A sprint is `draft` or `accepted`.

- `npx lodestar sprint draft --start 2027-03-01 --end 2027-03-12 --items OPP-0101,OPP-0102 [--goal TEXT]`
  writes one new file (the next free number) and nothing else, never over an existing file.
  `--dry-run` prints it. It refuses an item that is not in the matrix, has no estimate, or is
  already `done` or `rejected`. A draft decides nothing and changes no item.
- `npx lodestar sprint accept SPRINT-01 [--note TEXT] [--date YYYY-MM-DD]` records a human's
  acceptance in the file (`decision: { by, on, note }`). It touches no item: a sprint does not
  select work (that is a PI's job, see "PI proposals"). It is refused unless the caller is a human
  registered on the bus, and refused when the bus cannot be read. The goal and the note are stored
  as one line.
- `npx lodestar sprint burndown [SPRINT-01] [--date YYYY-MM-DD] [--ref REF] [--json]` renders the
  points remaining at the end of each day of the sprint (default: the highest-numbered sprint),
  next to the straight "ideal" line. Days after `--date` (default: today, UTC) show `-`.

**The burndown is read from git history, never tallied by hand.** Everything comes from one commit,
`--ref` (a branch, a tag or a commit id; default `HEAD`), and the sprint file:
- An item's **points** are its `scores.effort` in the item file at that commit. The scope is their sum.
- An item's **finish day** is the UTC day (committer date) of the commit that set its file to
  `status: done`, looking only at that commit's first-parent history. On `main` that is the merge
  of the PR that finished it, not the day the work was committed on a branch. An item reopened and
  finished again counts from the later day. `actuals.completed_at` is not read.
- The working tree's item files are not read, only the sprint file. An item that is not a valid
  item file at the commit is an error, not a guess.

It is read-only and offline (no bus, no network, no model), so the same sprint file, commit and
`--date` give the same output. Use `--ref origin/main` for what has merged; on a work branch
`HEAD` also counts that branch's own commits. In a shallow clone the older commits are missing, so
a finish day can be later than the real one: the output says so, and `git fetch --unshallow` fixes it.
Notes under the table also name items with no estimate (counted as 0), items finished before the
sprint started or after it ended, and a sprint that is still a draft.

`lodestar validate` checks structure only: the file is named after its id, no id is used twice,
dates make a sprint, status and decision block agree, and every item exists in the matrix. It
works with no `matrix/sprints/` directory. It cannot prove who accepted: a decision block is text
in a file. Authority is checked in review. An agent's PR that adds or changes a sprint decision
block or sets a sprint to `accepted` is blocking unless the PR body quotes the human's decision and where it was made
and `by` is that human. An agent never runs `sprint accept` under a human identity.

## GitHub Issues mirror
`.github/workflows/issues-sync.yml` runs `lodestar issues sync` whenever the matrix changes on
`main`. Every `scored`/`selected` item gets an issue labelled `lodestar`, `pillar:*` and `mode:*`;
when an item leaves those statuses its issue is closed (`completed` for `done`, `not planned`
otherwise). It is one-way: the matrix is
canonical, hand edits to a mirrored issue are overwritten, and closing one by hand changes
nothing here (the sync won't reopen it either). Labels humans add are kept. Issues are matched by a hidden marker in the body, not the label. The sync talks to a
small `Tracker` interface (`src/sync/tracker.ts`) so other planners can be added beside GitHub.
Preview locally: `GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=<owner>/<repo> npx lodestar issues sync --dry-run`.
