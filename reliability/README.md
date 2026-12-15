# Lodestar reliability

The reliability half of Lodestar ([decision 0006](../docs/decisions/0006-reliability-platform-in-reliability-folder.md),
OPP-0032). It keeps a registry of what each app is supposed to do, proves each of those things on the real path,
shows the result on a dashboard, and refuses a release that turns a critical journey red.

This public copy watches two fictional sample apps that ship in `samples/`, so everything below runs from a clean
clone. Stdlib Python 3 only: no packages, no services, no accounts.

```bash
cd reliability
export LODESTAR_HOME="$PWD/.lodestar-demo"   # where results, locks and the changelog go (default ~/.lodestar)

bin/lodestar apps                       # the two registered sample apps
bin/lodestar run all                    # every check of every app, recorded with history
bin/lodestar health                     # SLO per app (% journeys green), red / amber / not run
bin/lodestar report harborbikes         # the red/green table, one row per journey
bin/lodestar serve                      # dashboard + report-broken intake on http://localhost:4677

# the release gate: lock, run the release-critical journeys, refuse on red, write the changelog
bin/lodestar release harborbikes --who me --note "1.4.0" -- echo deployed                                  # exit 0
SAMPLE_FAULT=harborbikes.double-booking bin/lodestar release harborbikes --who me --note "1.4.1" -- echo deployed   # REFUSED, exit 2


# after a publish: verify it, and roll it back automatically when the check fails
bin/lodestar release harborbikes --who me --note "1.4.2" --version 1.4.2 \
  --verify "false" --rollback "echo back on 1.4.1" -- echo deployed                                         # ROLLED BACK, exit 3

# an app in its own repository: it registers itself, no files move in here (docs/adding-an-app.md)
LODESTAR_APPS_PATH=/path/to/your-app/lodestar bin/lodestar apps

bin/lodestar map harborbikes            # the Map: goal, system, scoreboard by capability, plan, parking lot
bin/lodestar run harborbikes --real     # journeys that can only be proven for real go red until someone records proof
bin/lodestar sample harborbikes         # run a sample app in the foreground and click through it (port 4701)
python3 -m unittest discover -s tests   # core tests + the sample apps end to end
```

Not the repo's `npx lodestar` (that is the matrix CLI). Two tools, one name, and they do not interact.

## What is in it

| Piece | Where | What it does |
|---|---|---|
| Journey registry | `apps/<app>/registry.json` (generated) + `curated.json` (hand-written) | Journeys: trigger → expected chain → where the result shows, owner, criticality, checks |
| Checks | `adapters/<app>/adapter.py`, `lodestar/checks/` | static wiring · real-path journeys · synthetic probes |
| Command checks | `lodestar/checks/command.py` (`"run": "command"`) | a check that is a command in the app's source directory: green only on exit 0, output tail kept as evidence, no adapter file |
| Apps in their own repo | `LODESTAR_APPS_PATH=<dir>[:<dir>]`, each holding `<app>/app.json` | a real app registers from its own repository and is listed, run and released like a built-in one |
| Staging instances | `lodestar/checks/staging.py` | starts the app's real server on a free port with an empty data dir, per check |
| Results store | `$LODESTAR_HOME/lodestar.db` (SQLite) | every run, every result, incidents, releases |
| Health view | `dashboard/index.html` via `bin/lodestar serve` | green/red per journey, per app, trend, failure detail, Needs you, Run now |
| Report-broken | `snippet/report-broken.js` → `POST /intake` | captures route, element, console errors, last clicks → incident + draft regression journey |
| Release gate | `lodestar/gate.py` | one publisher per app, refuses on a red critical journey, writes `$LODESTAR_HOME/changelog/<app>.md` |
| Verify and rollback | `release --verify CMD --rollback CMD` | after a publish: run the verify command; if it keeps failing, run the rollback. Exit 0 published · 2 refused · 3 rolled back · 4 rollback failed (still live, shows under Needs you) |
| Publish outside the process | `release <app>` prints `GO <token>`, then `release <app> --done <token>` | the caller publishes; `--done` runs the same verify and rollback with the same exit codes; `--abort <token>` gives up |
| Timeouts | `--publish-timeout` (3600 s) · `--verify-timeout` (600 s per attempt) · `--rollback-timeout` (900 s), or app.json `release.timeouts` | a command over its limit is killed with its process group and counts as failed (a publish: exit 124); SIGTERM to the gate still leaves a verdict and a free lane |
| Needs-you hook | `lodestar/needsyou.py` | red critical/daily journeys, and a release that failed its verify and is still live → decision cards (JSON); answers come back as fix briefs or a one-week mute |
| The Map | `lodestar/map.py`, dashboard Map tab, `apps/<app>/MAP.md` | Goal · System · Scoreboard (Intended · Built · Proven · Owner by capability) · Lanes · Plan · Parking lot |

![The Map tab for the Harbor Bikes sample: scoreboard by capability, plan with journey ids coloured by health, parking lot, changelog.](../docs/map.png)

*The Map tab (`http://localhost:4677/#/map/harborbikes`), real screenshot. The System diagram renders as a picture when the page can load mermaid; here it shows as text.*

## The sample apps

| App | What it is | Journeys worth reading |
|---|---|---|
| `harborbikes` (Harbor Bikes) | bike-rental bookings: one request, one store, one mailer | `j.no-double-booking`, `j.confirmation-queued` |
| `ledgerleaf` (Ledgerleaf) | invoices with a background export worker | `j.export-csv` (the result comes from the worker, not from the request the button makes) |

Each has named faults you switch on with `SAMPLE_FAULT=<app>.<fault>` (listed at the top of its `server.py`) to watch
the matching journey, and only that journey, go red. `tests/test_samples.py` asserts exactly that for all six.

Read next: [ARCHITECTURE.md](ARCHITECTURE.md), [docs/registry-format.md](docs/registry-format.md),
[docs/map-format.md](docs/map-format.md), [docs/adding-an-app.md](docs/adding-an-app.md).
