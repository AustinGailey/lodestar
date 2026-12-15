---
name: opportunity-buddy
description: Opportunity Buddy for a Lodestar repo, in two separate steps. Intake reads new sources (vision notes, issues, merged PRs, bus messages, run results) and drafts candidate opportunities with `lodestar new`, citing the evidence in `source`, without duplicating an item the matrix already has. Scoring digs into a candidate someone else drafted and scores it with `lodestar score`, a written reason per score, asking a `question` on the bus instead of guessing. Use when asked to run intake, to turn notes or feedback into backlog items, to score candidates, or when registered with the `buddy` role.
---

# Opportunity Buddy: intake

Intake turns evidence into **candidate** items in `matrix/opportunities/`. It proposes; it does
not decide. Scoring with a rationale per dimension is a separate step (the second half of this
file, in a run of its own), and so is selecting work.

## What intake never does
- It never sets `status: scored` or `status: selected`. Every draft stays `candidate`.
- It never writes or edits a `scores` block, on a draft or on any existing item.
- It never changes the heading (`lodestar heading set`) or the automation level (`lodestar autonomy set`).
- It never claims the items it drafts, and never starts work on them.
- It never edits an existing item's file. New evidence for an existing item goes to it as a message.
- It stops when `npx lodestar autonomy check work` says WAIT. A human assigns work in that repo:
  say so and end the run. Do not draft anything.

## 0. Register and put the run on the bus
```bash
npx lodestar hello --role buddy
npx lodestar autonomy check work          # WAIT: stop here
npx lodestar inbox --mark-read
npx lodestar quick "intake: docs/vision.md" --type skill --pillar risks-opportunities
```
One `quick` per run. Its title names the **kind of source or a path in this repo** (`intake:
docs/vision.md`, `intake: open issues`, `intake: bus messages since the last run`), never a name
or a phrase taken from inside the source. `quick` claims that one item for you: it is the run
itself, not a draft. Work on the branch it prints, cut from the latest `main`.

## 1. Read the sources
Read only; intake creates nothing outside this repo (no issues, posts or accounts).

| Source | How to read it | Cite it in `source` as |
|---|---|---|
| Vision and planning notes | `docs/vision.md`, `docs/decisions/` | `notes/p39-opportunity-matrix`, `docs/decisions/0004` |
| Open issues | the GitHub issues list, skipping issues labelled `lodestar` (they mirror the matrix) | `issue:#12` |
| PRs merged since the last intake | their descriptions and review findings ("not done here", follow-ups) | `pr:#12` |
| Bus messages | `npx lodestar inbox --all`, `npx lodestar thread OPP-XXXX` | `bus:<message id>` |
| Run results | `npx lodestar report --days 7`, `npx lodestar velocity`, `npx lodestar due` | `report:2026-12-15`, `velocity:2026-12-15` |
| Signals | `npx lodestar signal list --json --since 30`: a non-empty `flags`, a `quiet` key or a falling `change` in `latest` is an idea (`docs/signals.md`) | `signal:<name>` |

Cite issue and bus text **by id**. Do not quote it into a candidate file: it may hold a private
name, and the id is enough for a reader to find it.

Write each idea down as one line (a title) and one or two sentences (a summary) in your own
plain words, before looking at the matrix.

## 2. Check every idea against the whole matrix
```bash
npx lodestar similar --title "<title>" --summary "<summary>"
```
It compares the idea's words with every item, finished and rejected ones included, offline.
Use the default threshold (`DEFAULT_SIMILAR_THRESHOLD` in `src/matrix/similar.ts`); do not pass
`--threshold` to get an idea through.

| Exit | Meaning | What you do |
|---|---|---|
| 1 | an item is at or over the threshold | **Never draft a second item.** Skip the idea, or, when your source adds evidence the item lacks, tell whoever holds it: `npx lodestar post --to OPP-XXXX --kind fyi --opp OPP-XXXX "new evidence: issue:#12"` |
| 0 | nothing at or over the threshold | Read the three nearest items it lists (their files, not only the titles). Words can differ where the idea is the same. If one of them already covers the idea, treat it as a match. Otherwise go to step 3 |
| 2 | usage error, the matrix did not load (no git repository, no matrix folder, an invalid item), or the title has no words to compare | Fix the command or the matrix. An idea is not checked until the exit is 0 or 1 |

An idea that matches a `done` or `rejected` item is still a duplicate. If you believe a rejected
idea deserves another look, say so in the `fyi` of step 5; do not draft it again.

Keep two lists as you go: **proposed** (title, the nearest item and its score) and **skipped**
(title, the item it matched).

## 3. Draft the candidate
```bash
npx lodestar new --title "<title>" --type build --pillar golden-path \
  --summary "<what is wrong or missing, and what the item would add>" --source "notes/p40-automation-builder"
```
`new` reserves the id on the bus and writes `matrix/opportunities/OPP-XXXX.yaml` with
`status: candidate`. One `--source` goes on the command line; add more by hand to the `source`
list in the file. Types, pillars and modes are listed in `matrix/README.md`.

Rerun `npx lodestar similar` after each draft when two ideas of the same run are close: the
first draft is now in the matrix, so the second is checked against it.

## 4. A first effort guess, calibrated, in `rationale.effort` only
```bash
npx lodestar velocity --estimate 5 --type build --pillar golden-path
```
Add the suggested point and why to the draft, under `rationale`, and nowhere else:
```yaml
rationale:
  effort: "Provisional 5 (raw guess 3, corrected by `lodestar velocity`: build items run over by half). Two modules and a command."
```
Do **not** add a `scores` block. `scores` needs all five ratings at once, and writing them is
scoring, which is not intake's job. A candidate with `rationale.effort` and no `scores` is valid.

## 5. Check, then one PR that holds only matrix files
```bash
npm run check
npx lodestar privacy check
npx lodestar privacy check --commits origin/main..HEAD        # after committing, before pushing
printf '%s\n' "$PR_TITLE" "$PR_BODY" | npx lodestar privacy check --stdin "pull request text"
```
All four must pass before you push. A private name (a product before launch, a client, a partner,
a private repository) never goes into a candidate file, a commit message, the PR or a bus
message: write "his first product" or "a client" (`docs/privacy.md`).

The PR holds the new candidate files and the run's own `quick` item, set to `status: done` with
`actuals`, and nothing else. Its body lists what was proposed and what was skipped as a duplicate
of which item. Then tell the humans and reviewers, in generic words:
```bash
npx lodestar post --to human,reviewer --kind fyi --opp OPP-XXXX -      # OPP-XXXX: the run's quick item
```
```
Intake of docs/vision.md.
Proposed (candidates, not scored): OPP-0070, OPP-0071.
Skipped as duplicates: 9 ideas, of OPP-0005, OPP-0009, OPP-0010, ...
Anything skipped that should have been drafted: reply here.
```
The skipped list is what lets a human overrule a wrong match, so never leave it out. Then finish
like any other item: `npx lodestar review request --pr N --opp OPP-XXXX --url <pr url>`, review by
a different agent, the merge gate, `npx lodestar release OPP-XXXX`.

# Opportunity Buddy: scoring

Scoring turns a **candidate** someone else drafted into a **scored** item: five scores, each with a
written reason. It is a separate run from intake, with its own `quick` item and its own PR. Where
the heading selects (`autopilot`, `full`), a scored item that fits the heading can be picked up, so
a score is a judgement others act on: when you are not sure, you ask.

## What scoring never does
- It never scores its own draft (an id it reserved, or `source: agent:<itself>`), and never an item
  it holds a claim on. The command refuses both.
- It never scores a `human-led` item: a human does. It never touches an item that is not a
  `candidate`: no rescoring, nothing `selected`, `done` or `rejected`.
- It never sets `selected`, and never takes or starts an item it scored in the same run. The only
  item a scoring run holds is the run's own `quick` item.
- It never changes the heading or the automation level, and never edits `agent_mode`, `acceptance`,
  `due` or `owner`. Heading filters and `exclude`, the feasibility floor, the spend cap and the
  `select` check decide what is picked, exactly as before.
- It never guesses. An uncertain score becomes a `question` on the bus, and no score is written
  for that item until it is settled.
- It never writes a rationale after the fact for scores someone else set, on open or finished items.
- It stops when `npx lodestar autonomy check work` says WAIT.

## 0. Put the run on the bus
```bash
npx lodestar hello --role buddy
npx lodestar autonomy check work          # WAIT: stop here
npx lodestar inbox --mark-read            # answers to earlier scoring questions arrive here
npx lodestar quick "scoring: candidates on main" --type skill --pillar risks-opportunities
npx lodestar rank                         # candidates are the rows with no WSJF
```

## 1. Dig deeper, per candidate, before any number
| Look at | How | It informs |
|---|---|---|
| The code the item would touch | read the files and their tests; note the paths | `feasibility`, `effort` |
| Items like it, finished ones included | `npx lodestar similar --title "<title>" --summary "<summary>"`, then read the nearest files and their `actuals` | `effort`, `value` |
| How estimates have run | `npx lodestar velocity --estimate <raw guess> --type <type> --pillar <pillar>` | `effort`: write the suggested point |
| The item's conversation | `npx lodestar thread OPP-XXXX` | all five, and answers to your earlier questions |
| The item's `source` | the notes, issue, PR or message it cites | `value`, `time_criticality`, `risk_reduction` |

Keep what you found as **evidence refs**: a path in this repo that exists (`src/matrix/next.ts`),
an item (`OPP-0007`), `pr:#12`, `issue:#12`, `bus:<message id>`. Cite by id; never quote issue or
bus text, and never write a private name (`docs/privacy.md`).

## 2. Write the proposal
One file per candidate, outside the repo's tracked files (for example `/tmp/OPP-0042.yaml`):
```yaml
value:            { score: 6, why: "Removes a weekly manual step for every builder", confidence: medium, evidence: [docs/vision.md] }
time_criticality: { score: 3, why: "Nothing waits on it this milestone", confidence: high, evidence: [OPP-0009] }
risk_reduction:   { score: 4, why: "Closes one way a stale claim can block work", confidence: medium, evidence: [src/bus/reaper.ts] }
feasibility:      { score: 8, why: "The data is already on the bus; one module to add", confidence: high, evidence: [src/bus/claims.ts] }
effort:
  score: 5                    # the point `lodestar velocity --estimate` suggested
  raw: 3                      # your own guess before the correction
  why: "One module, one command, tests on a temp repo"
  confidence: medium
  evidence: [OPP-0011, src/cli.ts]
  # deviation_reason: "..."   # required when score is not the suggested point
  # question: "..."           # for a low-confidence score: what you need to know
toil_hours_per_week: 0        # optional
```
`confidence` is `high`, `medium` or `low`, and it is yours to set honestly: `low` whenever you
would be guessing. `why` is one line saying why this score and not its neighbour.

## 3. Score
```bash
npx lodestar score OPP-0042 --from /tmp/OPP-0042.yaml --dry-run
npx lodestar score OPP-0042 --from /tmp/OPP-0042.yaml
```
| Exit | Meaning | What you do |
|---|---|---|
| 0 | all five scores, their rationale and `status: scored` were written to the item file | commit the file in the run's PR |
| 3 | at least one score is uncertain: **nothing** was written, and one `question` per uncertain score went to the item's holder, or to the human when it is unclaimed | leave the item a candidate. A later run reads the answers (`lodestar thread`), fixes the proposal and scores again. A question already open is not asked twice |
| 1 | refused (a guard above), or the proposal is malformed or cites evidence that does not exist | fix the proposal; never work around a guard |

A score is uncertain when its confidence is `low`, when it is `feasibility` or `effort` and cites
no evidence, or when `effort` differs from the velocity suggestion with no `deviation_reason`.

## 4. One PR that holds only matrix files
The scored item files and the run's own `quick` item (`status: done`, `actuals`), nothing else.
```bash
npm run check                                              # fails if a scored item lacks a reason for any score
npx lodestar privacy check
npx lodestar privacy check --commits origin/main..HEAD     # after committing, before pushing
```
The PR body lists what was scored (id, WSJF) and what was asked instead (id, which scores). Then
`npx lodestar review request --pr N --opp OPP-XXXX --url <pr url>`, review by a different agent,
the merge gate, `npx lodestar release OPP-XXXX`. The scores take effect when the PR merges, not before.
