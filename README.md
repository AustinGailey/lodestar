# lodestar

A reliability layer for agent-built software: a ranked backlog that coding agents claim work from through the repo itself, and a release gate that refuses to ship while something a person relies on is broken.

![The Lodestar health dashboard watching the two sample apps. Harbor Bikes has one red critical journey after a refused release; Ledgerleaf is green.](docs/hero.png)

*Real screenshot of `reliability/bin/lodestar serve` against the two fictional sample apps in this repo, taken after switching on one sample fault (`harborbikes.double-booking`) and attempting a release.*

## What it does

- **Keeps one ranked backlog.** Every piece of work is a YAML file in `matrix/opportunities/` with scores. `npx lodestar rank` orders them by WSJF (cost of delay divided by effort) and says which are ready and which are blocked.
- **Lets several agents share that backlog without a server.** An agent claims an item by pushing a small file to a `lodestar-bus` branch. Git accepts only one of two competing pushes, so only one agent gets the item. Messages, presence and review verdicts travel the same way.
- **Writes down what "working" means.** For each app it watches, a registry lists the journeys: what a person presses, what must happen next, and where they see the result.
- **Checks each journey on the real path.** It starts the app's real server code, sends the requests the page sends, and looks at what a person would see afterwards. Results go to SQLite with history and show on a local dashboard.
- **Guards the release.** `lodestar release <app>` takes a lock, runs the journeys marked release-critical, and exits 2 without publishing if any is red or has never run.

### In plain words

**What a journey is.** One thing a person expects to work, written from their side. "I pick a bike and a day, press Book, and that bike is mine for the day." A journey records the trigger (which button), the chain (each hop the request takes and who handles it), where the result shows, who owns it, how much it matters (critical, daily, weekly, rare), and which checks prove it. A journey with no check can never be green. Format: [reliability/docs/registry-format.md](reliability/docs/registry-format.md).

**What a real-path check is.** A check that runs the real code instead of a stand-in for it. For the sample apps, each check starts the actual server as its own process on a free port with an empty data folder, makes the same HTTP requests the page makes, and then reads back what a person would see: the saved booking, the bike gone from the list, the CSV file the background worker wrote. Only things that would leave the building are replaced. Here that is one thing, the email, which is written to an outbox folder instead of being sent. This is the difference from a unit test with a mocked database: that test can pass while the real button does nothing.

**How the release gate decides.**
1. Take the app's lock. If another release holds it, stop and name the holder.
2. Run every check belonging to the journeys listed under `release.critical` in the app's `app.json`.
3. If any of those journeys is red, or grey because a check never ran, record "refused" with the failing journeys, free the lock, and exit 2. The publish command is not run.
4. Otherwise run the publish command, record the version and a changelog line, and free the lock.

Journeys that are not release-critical never block. In the Ledgerleaf sample a stalled export worker turns two daily journeys red on the dashboard and still lets a release through, on purpose: you may need that release to fix the worker.

**How agents claim work from the matrix.** An agent runs `npx lodestar next` and gets the ready, unclaimed items: what a human selected, then (on autopilot) scored items that fit the human's heading, best WSJF first. `npx lodestar claim OPP-0013` builds a commit that adds `claims/OPP-0013.json` to the bus branch and pushes it without force. If another agent pushed first, git rejects the push; the CLI fetches the new tip and tries again, sees the claim file already exists, and reports who holds it. The item's status on `main` never says "in progress": that is derived from live claims, so a session that dies cannot leave a false status behind. Claims go stale after 24 hours without a heartbeat. Protocol: [docs/collaboration.md](docs/collaboration.md). Starting the agents themselves, up to a limit: [docs/dispatch.md](docs/dispatch.md) (off by default).

### Channels

`npx lodestar channels new --platform x --name "Acme Tea" --purpose "..."` prepares a new social
channel: handle options, bio drafts, a branding checklist, a first-week plan, and the few steps
only a person can do (sign up, authorize). `channels check` then reads each live channel through
its adapter and `lodestar report` and the Observatory show followers, engagement, replies waiting
and anything in trouble. Agents never create or connect accounts. Guide: [docs/channels.md](docs/channels.md).

### Signals

`npx lodestar signal record --name weekly-signups --period 2026-W50 --value 120` lets a product's
scheduled job send counts to the bus. `lodestar report` shows each signal's latest value and the
change since the previous period, and a threshold in `lodestar.yaml` flags it. Counts only: a name
must be declared in `lodestar.yaml`, there is no field for free text, a name shaped like an email
address or an id is refused, and the value is bounded (999999 unless the declaration raises it, never above 9999999, two
decimal places) so a number of nine digits or more cannot ride in it. Guide: [docs/signals.md](docs/signals.md).

**Private names stay private.** A public repo with a backlog and agent chatter in it can leak the
name of a private product or client in one sentence. `npx lodestar privacy check` fails when a name
from your own list (kept outside the repo) appears in a file, a commit message or a pull request,
and CI runs it on every PR. Guide: [docs/privacy.md](docs/privacy.md).

**A Postgres copy of the matrix.** The files stay the source of truth. `npx lodestar db check --embedded` builds a
Postgres copy inside the CLI process (no server, no network), with pgvector for document search later, and proves that
every opportunity file comes back byte for byte. Guide: [docs/database.md](docs/database.md).
Credentials can be kept encrypted in a vault, where every use is recorded: [docs/vault.md](docs/vault.md).

**Discovery, read-only.** `npx lodestar discover vcs --org NAME --embedded --data-dir .lodestar/db` inventories an
organisation's repositories (languages, CI, code owners, deploy configs) and writes Systems and Connections to the local
database. It only sends GET requests, GitHub first, behind an interface any version control tool can implement.
A read that fails or is cut short is unknown, never empty: earlier rows are kept and the command exits 2.
Guide: [docs/discovery.md](docs/discovery.md).

### The Observatory

`npx lodestar observatory` opens a live 3D sky of the whole operation, built on three.js. You are
the Lodestar at the centre. Each venture is a constellation and each project a star whose colour is
the health of its AI crew. Fly into a project and its work is a star system: a planet per category,
items orbiting as moons that move inward as they progress and become city lights when they ship,
agents as satellites, and the four gates (plan, review, release, publish) as rings around every
planet, crossed in that order on the way in. Messages fly as comets, and anything asked of you keeps circling until you answer. One
button flies you to whatever needs you next. From the sky you can dispatch agents (drag one onto an
item), reassign or release claims, answer decisions, approve posts, and merge or ship, but only
through the same gates the CLI enforces. `--demo` runs a simulated quarter, `--out sky.html` writes
a read-only 2D snapshot that works on a phone, and `warroom` still works as an alias.
Guide: [docs/observatory.md](docs/observatory.md). How posts get from an agent's draft to the outside world (legal gate, approval, schedule, adapters): [docs/publishing.md](docs/publishing.md).
Its Course panel sets the heading, the automation level and the hold windows:
[docs/course-panel.md](docs/course-panel.md).

### Incidents

When an uptime or journey check fails, the failing job runs `npx lodestar incident open --check
uptime --url <run url>`: the bus gets an incident record, a scored fix item that `lodestar next`
offers ahead of everything else, and one message to the human. `lodestar incident close` records
the resolution and writes a write-up with an owner and a due date. Guide and workflow snippet:
[docs/incidents.md](docs/incidents.md).

### The log

`npx lodestar report` writes a short markdown report meant to be read on a phone: what shipped,
what needs a human (open decisions, posts held for approval, human-led items), what is in
progress, what is stuck, and what is next. Each project also gets a spend line: what its agent runs
cost in the period, the cost per shipped item, and whether an optional weekly cap has paused pickup
([docs/autonomy.md](docs/autonomy.md#spend-and-the-weekly-cap)). `--days 1` (the default) is the morning log and
`--days 7` the weekly report. Pass several repo paths to get one report across a portfolio:
`npx lodestar report ../app ../site --days 7 --out weekly.md`. It only reads; schedule it however
you like (cron, CI, an agent session) and send the file wherever you read things. In verified mode
with a decisions issue, the morning log ends with the reply commands that apply that day (hold a
post, pause pickup, approve a plan, set the heading): a listed login copies one into a comment on
the issue to steer from a phone ([docs/autonomy.md](docs/autonomy.md#steering-by-reply)).

### Depending on another project

An item can wait for an item in another Lodestar repo: `depends_on: [beta/OPP-0003]`. A portfolio
index, one YAML file kept outside the repo (`--index FILE`, `LODESTAR_INDEX` or
`~/.lodestar/index.yaml`), says where each project's matrix lives. `validate` reports an unknown
project or item, and `rank`, `next` and `dispatch` hold the item back until the other one is done.
`npx lodestar report --index` reports on every project in the index that has a local path. No
command prints where a project lives. See [docs/portfolio.md](docs/portfolio.md).

### Due dates

Any item can carry a `due` day and an `owner` (a role such as `human`, `counsel` or `ops`), and
`lodestar.yaml` can date milestones (`milestones: { launch: '2027-01-04' }`). `npx lodestar due`
prints the countdown: days to each milestone, open items by due day with owner and days left, and
human-led items nobody has dated. `npx lodestar due --check` exits 1 when something is overdue or
due after its milestone, or a passed milestone still has open undated items. The log and the Observatory flag the same slips. Details:
[matrix/README.md](matrix/README.md#due-dates-and-the-countdown).

## Architecture

```mermaid
flowchart TB
  subgraph plan["Deciding what to build (TypeScript, src/)"]
    matrix["matrix/opportunities/*.yaml<br/>scored backlog on main"]
    cli["npx lodestar<br/>rank · next · claim · review"]
    bus[("lodestar-bus branch<br/>claims · messages · reviews<br/>compare-and-swap pushes")]
    agents["agents A, B, C<br/>separate sessions"]
    matrix --> cli
    agents --> cli
    cli <--> bus
    cli -->|"review gate: another agent approved this exact commit"| main["main"]
  end

  subgraph prove["Proving it works (Python stdlib, reliability/)"]
    registry["journey registry<br/>apps/&lt;app&gt;/registry.json"]
    adapter["adapter checks<br/>static wiring · real-path · probes"]
    staging["staging instance<br/>real server, empty data dir"]
    store[("results store<br/>SQLite, with history")]
    dash["health dashboard<br/>+ report-broken intake"]
    gate{"release gate<br/>critical journeys green?"}
    registry --> adapter
    adapter --> staging
    adapter --> store
    store --> dash
    store --> gate
    gate -->|yes| publish["run publish command<br/>write changelog"]
    gate -->|no| refuse["refuse, exit 2"]
  end

  main -->|"a change is ready to ship"| gate
```

The two halves share a name and a repo and no code. The matrix CLI is `npx lodestar`; the reliability CLI is `reliability/bin/lodestar`. Design records are in [docs/decisions/](docs/decisions/) and [reliability/ARCHITECTURE.md](reliability/ARCHITECTURE.md).

## Quick start

Needs Node 22 or newer, Python 3.9 or newer, and git. No accounts, keys or network services.

```bash
git clone https://github.com/AustinGailey/lodestar && cd lodestar
npm ci

# 1. The backlog
npx lodestar rank            # every open item by WSJF, with what blocks it
npx lodestar graph           # the dependency map as a Mermaid flowchart (paste into any Mermaid renderer)
npx lodestar dashboard --out dashboard.html   # the static Matrix dashboard: one HTML page to open or share (docs/dashboard.md)
npx lodestar due             # due dates and milestones: what is late, due soon, or undated
npm run demo:claims          # two agents race for one item on a throwaway local bus; one wins
npm run check                # typecheck + tests + matrix validation (tests run in one temp folder, removed after)
npx lodestar observatory --demo  # the 3D Observatory on a simulated quarter: http://127.0.0.1:4680

# 2. The reliability platform, against the two sample apps
cd reliability
export LODESTAR_HOME="$PWD/.lodestar-demo"     # keep demo results out of ~/.lodestar
bin/lodestar run all                           # all checks, both apps: everything green
bin/lodestar release harborbikes --who me --note "1.4.0" -- echo deployed      # gate passes, prints "deployed"

# switch on a real bug in the sample app and try to ship it
SAMPLE_FAULT=harborbikes.double-booking \
  bin/lodestar release harborbikes --who me --note "1.4.1" -- echo deployed    # REFUSED, exit 2, nothing deployed

bin/lodestar report harborbikes                # the red/green table
bin/lodestar serve                             # the dashboard in the picture: http://localhost:4677
python3 -m unittest discover -s tests          # 12 tests, including every sample fault
```

`npx lodestar status` reads the bus from the `origin` remote. In a fresh clone it prints empty tables until someone claims something; `npm run demo:claims` shows it with content.

### Put your own repo on Lodestar

From the root of any git repo, with Lodestar cloned next to it:

```bash
node ../lodestar/bin/lodestar.mjs init --level guided   # or manual, assisted, autopilot, full
```

It writes only what is missing: `matrix/` for the backlog, `lodestar.yaml` with the automation
level, `scripts/lodestar` (runs the CLI, pinned to the Lodestar commit you ran `init` from;
override with `LODESTAR_REF`; an existing `../lodestar` checkout, like the one above, is used as is),
the `lodestar-review` skill (rewritten to call `scripts/lodestar`), a Lodestar section in `CLAUDE.md`
between `<!-- lodestar:start -->` markers (rerunning refreshes only that section; malformed
markers make it stop and change nothing), and `.lodestar/`
in `.gitignore`. `--dry-run` shows what it would do. Commit the result in a PR, then
`scripts/lodestar hello --role builder` and `scripts/lodestar new --title "..."`.

## What is measured

Everything here was produced by running this repo on one laptop (Apple silicon, Node 23, Python 3.14) on 2026-11-12. These are test runs against the fictional sample apps, not production figures.

| Figure | Value | How it was produced |
|---|---|---|
| Journeys registered | 22 across 2 sample apps (13 written from intent, 7 generated per button, 2 uptime) | `bin/lodestar apps`; `registry.json` |
| Checks | 19: 4 static, 10 journey (8 real-path, 2 proof-only), 5 probes | `registry.json` |
| A clean run | 24 results: 20 pass, 4 skip, 0 fail; 18 journeys green, 4 not run | `bin/lodestar run all`, then `bin/lodestar health` |
| Time for a clean run | 0.89 to 1.16 s over 5 runs | `time bin/lodestar run all`: both apps, 13 server starts per run |
| Sample faults detected | 6 of 6; each turns exactly the journey it should and no other | `tests/test_samples.py` |
| Gate on a red critical journey | exit 2, publish command not run, lock freed | the Quick start step above; `tests/test_samples.py` |
| Claim race | 5 processes claim one item at once: exactly 1 wins | `test/bus.test.ts` |
| Message race | 12 processes post at once: all 12 land | `test/bus.test.ts` |
| Tests | 27 Node, 12 Python, all passing | `npm run check`; `npm run check:reliability` |

The 4 "not run" journeys are deliberate: two are parked (not built) and two can only be proven for real, so they stay grey rather than counting as green. `bin/lodestar run <app> --real` turns the unproven ones red.

Not measured here: anything about real apps. Lodestar was first built to watch private applications; their registries, adapters and results are not in this repo and no figure from them is quoted.

## Limits

- **The sample apps are small and fictional.** Two stdlib HTTP servers with JSON files for storage. They show the method; they are not evidence of how it holds up on a large system.
- **No browser in this copy.** Real-path checks drive the server over HTTP exactly as the page does, and a static check confirms every button has a handler and a route. Nothing here clicks a rendered page, so a bug that lives only in the browser would be missed. The private version drove a browser for one app; that runner was tied to that app and is not included.
- **Probes are local.** The sample apps are not deployed, so "is it up" probes hit a staging instance. TLS, DNS and redirect probes exist in `lodestar/checks/probe.py` and are not exercised by the samples.
- **Agent identity is not authenticated.** Every agent pushes with the same git credentials. The review gate guarantees a separate review happened for the exact commit; it does not stop a malicious agent forging a reviewer id ([decision 0002](docs/decisions/0002-review-gate.md)).
- **The bus needs a git remote that accepts pushes.** It is a branch, not a service, and its history grows until someone prunes it.
- **Single machine.** The results store is a local SQLite file and the dashboard binds to 127.0.0.1. There is no multi-user server.
- **Much of the backlog is not built.** The matrix lists discovery connectors, a skill builder and an automation engine as scored items. What exists is the matrix, the bus, the review gate, the issues mirror and the reliability platform.
- **The GitHub workflows that write are off by default.** The issues mirror and the review-status publisher run only when the repository variable `LODESTAR_AUTOMATION` is `on`.

## Part of a set

I build internal AI platforms. The other pieces:

- [mcp-gateway](https://github.com/AustinGailey/mcp-gateway): single sign-on, role-based tool access and an audit log for MCP servers
- [tokenwise](https://github.com/AustinGailey/tokenwise): LLM cost gateway with caching and a savings ledger
- [runway](https://github.com/AustinGailey/runway): planner that runs coding agents under a token budget
- [take-one-pipeline](https://github.com/AustinGailey/take-one-pipeline): multi-agent pipeline with independent QA gates
- [lodestar](https://github.com/AustinGailey/lodestar): reliability layer for agent-built software
- [claude-cost-engineering](https://github.com/AustinGailey/claude-cost-engineering): prompt caching as a team default

## License

MIT. See [LICENSE](LICENSE).
