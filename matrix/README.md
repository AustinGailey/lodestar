# Opportunity Matrix

One YAML file per opportunity in `opportunities/`, named `<id>.yaml`. Schema: `src/matrix/schema.ts`.
`npx lodestar validate` checks every file and the dependency graph; CI will run it on every PR.

## Lifecycle
`candidate` → `scored` → `selected` (a human picks it for the PI) → `done` (set in the PR that
completes it, with `actuals`). Also `rejected`. *In progress* is derived from bus claims.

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
| `rationale` | one line per score explaining it (the Buddy fills this in) |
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
open item is overdue or due after its own milestone, so a schedule or CI can watch it. A date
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

## GitHub Issues mirror
`.github/workflows/issues-sync.yml` runs `lodestar issues sync` whenever the matrix changes on
`main`. Every `scored`/`selected` item gets an issue labelled `lodestar`, `pillar:*` and `mode:*`;
when an item leaves those statuses its issue is closed (`completed` for `done`, `not planned`
otherwise). It is one-way: the matrix is
canonical, hand edits to a mirrored issue are overwritten, and closing one by hand changes
nothing here (the sync won't reopen it either). Labels humans add are kept. Issues are matched by a hidden marker in the body, not the label. The sync talks to a
small `Tracker` interface (`src/sync/tracker.ts`) so other planners can be added beside GitHub.
Preview locally: `GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=<owner>/<repo> npx lodestar issues sync --dry-run`.
