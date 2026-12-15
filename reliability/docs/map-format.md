# Map format

The Map is one living picture of an app: `bin/lodestar map <app>` joins four sources and the dashboard's **Map** tab
renders it. Lodestar owns the join and the checks; the app's owner owns the prose. This file is the contract between
them.

| Source | Owner | Read by |
|---|---|---|
| `apps/<app>/MAP.md` (or any path in `app.json` `paths.map`) | the app's owner | `lodestar map` |
| `apps/<app>/curated.json` (intent journeys) | Lodestar (intake drafts are filed here too) | health, scoreboard, parking lot |
| `$LODESTAR_HOME/lodestar.db` (results) | Lodestar | health rows |
| `$LODESTAR_HOME/changelog/<app>.md` | release lane | last 10 lines |

## 1. MAP.md

Plain markdown. Lodestar finds strips by **H2 heading text** (case-insensitive, first match). Required: `## Goal`,
`## System`, `## Lanes`, `## Plan`, `## Parking lot`. Optional: a leading YAML front matter with `version:` (the
live version it describes) and `updated: YYYY-MM-DD`; `## Scoreboard` (free text; Lodestar appends the generated
table under it either way).

- **Goal** and **System**: prose plus diagrams. A diagram is a fenced block tagged `mermaid` (rendered in the
  dashboard when mermaid loads from cdnjs; shown as text otherwise) or any other fence (shown as-is).
- **Scoreboard**: the owner leaves an empty marker pair `<!-- scoreboard:begin -->` / `<!-- scoreboard:end -->`;
  `bin/lodestar map <app> --write` splices the generated table between them (the dashboard always renders the
  live table, so the splice is for readers of the file).
- **Lanes**: one line right under the heading, fields separated by ` · `:
  `Feature in flight: <journey id or none> · Parking lot: <N> · Lock: <who>`.
  The dashboard shows that line and, next to it, the live values Lodestar computes (in-flight and parked counts from
  `curated.json` `status`, holder of `$LODESTAR_HOME/locks/<app>.owner.json`). A mismatch is shown, not failed.
- **Plan**: `### Phase <n>: <title>` sections with `- [ ]` / `- [x]` checkboxes. Exit criteria are journey ids in
  backticks on the line (`` `j.book-a-bike` ``); Lodestar colours each id from its health and marks the line met only
  when every listed journey is green. A box the owner ticked whose journey is red shows as "not yet".
- **Parking lot**: a markdown table with exactly these columns, one row per parked ask:
  `| journey id | asked on | touches | unblocks when |`. Every `journey id` must exist in `curated.json` with
  `status: parked`; Lodestar shows rows that are in one place and not the other.
- **Log** (optional): the owner's decisions, newest first; the dashboard shows the first lines.

## 2. curated.json intent journeys

Each journey keeps the registry fields (`id, title, criticality, owner, surface, trigger, chain, result, checks`,
see `docs/registry-format.md`) and adds:

```json
{"id": "j.confirmation-delivered",
 "capability": "Booking",                               // scoreboard row (several journeys may share one)
 "intent": "The confirmation actually shows up in my inbox, not only in a queue.",   // the owner's words
 "criticality": "daily",
 "touches": {"model": ["outbox/"], "modules": ["server.py"]},
 "status": "queued",                                    // parked | queued | in-flight | done; absent = baseline journey
 "run": "real",                                         // staging = provable on a staging instance; real = only for real (--real); static = a source check
 "proof": null,                                         // or {"project": "prod", "at": "2026-11-12T18:02:11Z", "run": "run-…", "by": "owner", "note": "…"}
 "askedOn": "2026-11-02", "unblocksWhen": "a payment provider is chosen",   // parking lot only
 ...}
```

Scoreboard columns, computed by `lodestar/health.py`:
- **Intended** = the journey exists (`status` shown).
- **Built** = every journey of the capability is green. A `run: real` journey stays grey until it is proven, so its
  capability reads "2/3 green", not "green": built on staging is not the same claim as proven.
- **Proven** = any journey of the capability carries `proof`. Record it with
  `bin/lodestar proof <app> <journey id> --project <where> --run <lodestar run id or "live"> [--note "…"]`
  (writes `proof`, sets `status: done`, updates the registry).
- **Owner** = `owner`.

Headline SLO = % green over journeys that have an `intent`. The crawled `btn.*` journeys stay a dead-button check and
do not drive the headline.

Intake rule: a new ask is a journey here first (`status: queued`, or `parked` with `askedOn` and `unblocksWhen`), with
`capability`, `intent`, `touches`. Ids: `j.<area>-<verb-object>`; `cadence.*` for scheduled work; `backend.*` for
server-only paths.

## 3. Owner lock

`$LODESTAR_HOME/locks/<app>.owner.json` `{app, who, role, at, rule, notes}` names the one session that may publish.
`lodestar release <app> --who W` refuses when the file exists and `W != who` (it prints the holder). The per-release
`<app>.lock` is separate: it stops two releases of one app overlapping.
