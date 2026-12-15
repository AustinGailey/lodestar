# Lodestar reliability: architecture

## The problem it answers
"Working" had no shared definition. Tests mocked the database and every outside call, so they passed while the real
click failed. Buttons filed requests that nothing consumed. Several agent sessions published the same app at once.
Lodestar makes "working" a registry of journeys, proves each one on the real path, and puts a release lane in front
of every publish.

## Concepts (app-agnostic)

**App** = `apps/<app>/app.json` (adapter, url, SLO target, release-critical journeys) + `registry.json`. The two
samples live in `apps/`. A real app keeps the same files in its own repository and registers through
`LODESTAR_APPS_PATH` (directories holding `<app>/app.json`; built-in apps first; a duplicate name is an error). Its
`source` resolves from its own folder and its `adapter.py`, if it needs one, sits next to its app.json
(`docs/adding-an-app.md`).

**Journey** = one thing a person expects to work: `trigger` (route, element, action) → `chain` (each step's actor and
consumer) → `result.where` (where they see it), `owner`, `criticality` (critical · daily · weekly · rare), `checks`.
A journey is **green** only when every check it lists passed in its latest run; **red** on any fail or error; **amber**
on warn; **grey** when a check never ran or only skipped. Grey never counts as green, and the SLO leaves grey out of
both sides of the fraction instead of hiding it.

**Checks**, three kinds:
1. **static wiring**: the code says the chain exists. For the sample apps: every `data-a` control has a handler, and
   every server call that handler makes is a route the server declares (`lodestar/checks/wiring.py`, source only,
   nothing is run).
2. **real-path journeys**: run the real code and mock only effects that leave the building. The check starts the
   app's real server as its own process on a free port with an empty data directory
   (`lodestar/checks/staging.py`), sends the requests the page sends, and asserts on what a person would see next:
   the stored record, the next page's data, the file a worker wrote. The one stand-in is the mailer, which writes
   to an outbox directory instead of calling an email provider.
3. **synthetic probes**: is it up, with the right content, inside its time budget. `lodestar/checks/probe.py` has HTTP
   (status, redirect target, content markers, timing), TLS expiry, DNS and form-present checks; it never submits a
   form. The sample apps are not deployed anywhere, so their probes hit a staging instance.

A check can also be a **command** (`"run": "command"`, `lodestar/checks/command.py`, built in, no adapter): it runs in
the app's source directory, is green only on exit code 0, red on a non-zero exit or a timeout, and keeps the tail of
its output as evidence. It is as strong as the command behind it: an end-to-end browser test is tier 2, a linter is tier 1.

A check function that raises is recorded as an `error` (red). An exception is never a silent pass.

**Results store**: SQLite at `$LODESTAR_HOME/lodestar.db` (default `~/.lodestar`): `runs`, `results` (one row per
check per subject), `incidents`, `releases`. Health and trend are computed from it on every read, never cached.

**Health view**: `bin/lodestar serve` → http://localhost:4677, bound to 127.0.0.1. Per app: SLO (% journeys green:
intent journeys, all, and daily-use), counts, trend sparkline, Run now; Needs you (red critical/daily); per journey:
trigger, chain, where the result shows, and every failure with its evidence.

**Report-broken intake**: `snippet/report-broken.js` keeps the last 20 clicks and console errors; Alt+Shift+B or the
"Broken?" tab → one line → `POST /intake` → an incident plus `apps/<app>/drafts/<incident>.json` (a journey stub with
the reported trigger, the click trail as chain, the reporter's words as the expected result). Moving the draft into
`curated.json` with a check makes it a regression check.

**Release gate**: `lodestar release <app>` takes `$LODESTAR_HOME/locks/<app>.lock` (exclusive; busy → it names the
holder), runs the checks of the release-critical journeys, refuses (exit 2, recorded) if any is red or never ran,
otherwise runs the publish command, or prints `GO <token>` for a publish that happens outside the process and waits
for `--done <token>`. Either way it records the version and a changelog line. A crash mid-gate always frees the lock.
Once the release went out (the publish command exited 0, or the caller says so with `--done`) one function,
`gate.finish`, runs the **verify** command (`--verify`, or app.json `release.verify`), up
to `--verify-attempts` times, `--verify-wait` seconds apart. Verify passes → `published`, exit 0. Verify keeps failing
→ it runs the **rollback** command (`--rollback`, or `release.rollback`): exit 0 → `rolled-back`, exit 3; non-zero →
`rollback-failed`, exit 4; none configured → `verify-failed`, exit 4. Each verdict lands in `releases` and the changelog
with the verify output tail and the rollback exit code. A release that failed verify and is still live is a Needs-you
item until a later release is published or rolled back (a later `publish-failed` one put nothing new live, so it
does not clear the item). The verify settings are checked before the lock is taken: a non-string verify or rollback
command, `--verify-attempts` below 1 or a `--verify-wait` that is negative or not finite is a usage error (exit 1) and
nothing is published. A publish command that cannot start is `publish-failed`, exit 127. An exception or an interrupt
after the publish exited 0 still records `verify-failed` (or `rollback-failed` once the rollback had started) with the
error, before the lock is released. `--done <token>` is accepted only for a lock that printed `GO` (`stage: go`), needs
the app to load, takes `locks/<app>.<token>.finishing` so two calls cannot both verify, and never executes a command
read back from the lock file: a verify or rollback given as a flag on the first call has to be repeated.
**Timeouts**: the publish, verify and rollback commands each run in their own session with a limit
(`--publish-timeout` 3600 s, `--verify-timeout` 600 s per attempt, `--rollback-timeout` 900 s, or app.json
`release.timeouts`). Over the limit the process group gets SIGTERM, then SIGKILL 5 s later, and the command counts
as failed: `publish-failed` (exit 124), a failed verify attempt, `rollback-failed`. **Signals**: SIGTERM and SIGHUP
set a flag and pass SIGTERM to the running command's group; once the release went out the gate records the verdict,
frees the lock, ends the command and exits 128 + the signal number. Version, note and holder reach the commands only
as environment variables, and every line the gate writes for people is one line without control characters
(decision 0026).
`LODESTAR_CANDIDATE=<dir>` makes the adapters judge a candidate copy instead of the working copy. An owner file
`$LODESTAR_HOME/locks/<app>.owner.json` makes one named session the only publisher.

**The Map**: `curated.json` journeys are written from intent (`capability`, `intent` in the owner's words, `touches`,
`status` parked|queued|in-flight|done, `run` staging|real|static, `proof`), not crawled from buttons. The headline SLO
is % green over those intent journeys; the crawled `btn.*` journeys stay a dead-button check. `lodestar/map.py` joins
the owner-written `MAP.md` (Goal, System, Lanes, Plan, Parking lot, Log) with the scoreboard by capability (Built =
every journey green on staging; Proven = `proof` recorded by `lodestar proof` after it ran for real), live lane values,
health and the changelog. The dashboard's Map tab renders it and `--write` splices the scoreboard into MAP.md.

## Data flow
```
samples/<app>/ (source) ── wiring.scan ──────────────────────────┐
staging instance (real server.py, empty data dir, free port) ────┼─> adapter checks ─> results (SQLite)
  └ HTTP the way the page sends it; outbox/ and exports/ read back ┘                         │
                                                health ─> dashboard / report / needs-you ─> decision cards
                                                gate   ─> release lane (lock, refuse on red, publish, verify,
                                                           roll back on a failed verify, changelog)
<your repo>/lodestar/<app>/ ── LODESTAR_APPS_PATH ──> same flow; command checks run in the app's source directory
```

## Tiers and what each proves
| Tier | Runs | Proves | Doesn't prove |
|---|---|---|---|
| 1 static | every run + gate | every control has a handler and a route that exists | that the handler or the route works |
| 2 real-path staging | every run + gate | request → server → store → next read; worker picks up a job and finishes it; one email queued | the browser itself (rendering, clicks), the real email provider, production data |
| 3 real (`--real`, `lodestar proof`) | on demand | a person saw it work for real and recorded where and when | that it still works; proof is a dated fact |

## Repo layout
```
bin/lodestar              CLI
lodestar/                 core: model, store, run, health, gate, intake, needsyou, map, server
lodestar/checks/          probe (HTTP/TLS/DNS), staging (real server per check), wiring (static), generic (shared checks),
                          command (built-in runner: a check that is a command)
adapters/<app>/adapter.py CHECKS map + crawl()
apps/<app>/               app.json, registry.json (generated), curated.json (hand-written), MAP.md
$LODESTAR_APPS_PATH/<app>/ the same files (+ optional adapter.py) for an app that lives in its own repository
samples/<app>/            the two fictional apps under test: server.py + static/
dashboard/index.html      health view       snippet/report-broken.js   intake snippet
tests/                    core tests + sample apps end to end + an external app (command checks, verify, rollback)
```
