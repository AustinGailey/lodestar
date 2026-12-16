# The Observatory

![The Observatory in demo mode: one project as a star system. The star is its AI crew, each planet is a category of its work with items orbiting as moons, the four gates ring every planet, and the Oracle lists what needs the human.](observatory.jpg)

*Demo mode (`--demo`): every venture, project, channel and agent in it is fictional.*

A live 3D sky of everything the agents are doing, at three depths: every venture and project you
run, one project as a star system, and one category of its work up close. It shows which agent
holds which item, what is waiting at each gate and every message between them, and it lets the
human give commands. It used to be called the War Table (decision 0007); decision 0011 renamed it
and moved it to three.js, and decision 0010 gave it the star-system structure.

```bash
npx lodestar observatory                  # live: this repo's matrix + the bus + the reliability platform
npx lodestar observatory --demo           # a simulated quarter across all four constellations (fictional data)
npx lodestar observatory --out sky.html   # a static, read-only snapshot page (2D, works on a phone)
npx lodestar observatory --2d             # serve without the 3D chart
npx lodestar observatory --portfolio sky.json   # add your other projects to the sky (see below)
npx lodestar observatory --entry          # print this project's entry for a portfolio file
npx lodestar observatory --no-reliability # live, without reading the reliability platform's apps
```

`lodestar warroom` still works as an alias. It serves on `http://127.0.0.1:4680` (`--port` to
change). There is no build step: the page is `src/warroom/page.html`, the 3D chart is
`src/warroom/sky3d.js`, and the model is `src/warroom/model.ts`. The one dependency is
[three.js](https://threejs.org), served by the local server from `node_modules` (never a CDN).

## What you see

The sky has three depths. A breadcrumb in the top-left corner says where you are and takes you back.

### The sky: every venture and project

**You are the Lodestar**, the compass star at the centre. Around you, **each venture is a
constellation and each project is a star**. A star's colour is how its AI crew is running:

| Star | Meaning |
|---|---|
| gold | steady: 80 or more out of 100 |
| blue-white | busy: 55 to 79 |
| red | strained: under 55 |
| dim violet | dormant: no agent seen for two days |

A red ring pulses around any project with something waiting on you, and its label says how many.
The small dots circling a star are its planets. Click a star to fly into it.

Without a portfolio file the sky holds one star: this project. See
[Your other projects](#your-other-projects-the-portfolio-file) for how to add the rest.

### A star system: one project

- **The star is the project's AI crew.** Click it for the score out of 100 and exactly what is
  taking points off: claims gone quiet, incidents, a blocked release, asks waiting on a person, PRs
  with no reviewer, idle builders next to ready work. A strained star flares.
- **Each planet is a category of the project's work** (product, business, community and social by
  default; a project can [name its own](#naming-a-projects-planets)). A planet grows with the work
  on it. Its **city lights are shipped items**: one cluster per item done. A planet with an
  incident or a stale claim glows red.
- **The four gates are rings around every planet**, the same on each, in the order work crosses
  them on its way in: **plan** (outermost, amber), **review** (violet), **release** (green) and
  **publish** (pink, just above the surface). A ring is faint when nothing waits at it, bright and
  pulsing when something does, and red when something is blocked or refused. Click a ring for that
  gate's queue. Release-gate apps and queued posts ride their ring as small motes. What each gate
  lists is in [The four gates](#the-four-gates).
- **Items are moons, and where one orbits says where it is.** Outside the plan ring is the
  backlog: candidates furthest out, then scored, then selected. An item whose plan is waiting for a
  decision sits **on** the plan ring. Work in progress orbits between plan and review. An item with
  a PR open sits **on** the review ring. When it ships it lands, flares once, and becomes a city
  light (*show completed* marks where each landed).

  | Phase | Moon |
  |---|---|
  | candidate | dim grey |
  | scored / selected | pale blue |
  | ready (scored, unblocked, unclaimed) | bright white |
  | in progress / in review | gold, pulsing |
  | blocked by a dependency | red |

  Size is WSJF. A flashing red ring marks a stale claim (an agent's claim with no heartbeat for
  longer than the claim TTL; a person's claim never goes stale, decision 0043). Thin lines between
  moons are dependencies.
- **Agents are satellites** orbiting the moon they hold (B builder, R reviewer, O buddy). Agents
  with no claim circle the star. A stale agent blinks red; an offline one is faint. A person who
  holds a claim is never stale: no red ring, no stale-claim card, no "will go stale" line and no
  points off the star for it, however long since they were last seen (decision 0043). The item's
  detail still shows its holder, and a human can still release or recall it there.
- **You are the guiding light** above the system, towards the centre of the sky. **Comets** are
  messages: each new bus message flies from its sender to its recipient, coloured by kind, and
  ripples where it lands. **An ask addressed to you keeps circling your light until someone answers
  it**, so open decisions, questions and blockers stay visible instead of flying past. Click one to
  answer it. Faint gold arcs show who talked to whom in the last 24 hours (*comm lines*).

Projects that come from the portfolio file show the same way, from their totals: a star, their
planets with their rings, and anonymous moons. Their items, agents and gate queues live in their own Observatory.

### Up close

Click a planet to fly to it and open its drawer: every item on it by stage. Item numbers appear on
the moons when you are near. Double-click a moon, satellite or gate to fly to it; the drawer's
**Show on chart** button does the same from anywhere on the page.

### Moving around

| Do this | To |
|---|---|
| drag, scroll | turn and zoom. Scrolling far enough out pulls back one depth. |
| click | open a thing's drawer (a project star or a planet also flies you there) |
| double-click | fly to a moon, satellite or gate and stay with it |
| **◎ Fly to what needs me**, or `n` | visit the next thing waiting on you and open it. It walks this project's asks, gates and stale claims first, then other projects that need you. |
| **drag an agent onto a moon** | dispatch that agent to that item. It opens the same confirmation as the Dispatch button, and nothing is sent until you confirm. |
| `h`, `0` | home system, whole sky |

The page opens on the sky and flies into this project (straight into the system when it is the only
one, or with reduced motion). The sky turns slowly on its own until you touch it.

**Performance.** The glow is a bloom pass. If frames run long the chart drops bloom first, then
resolution, and pauses entirely while the tab is hidden.

**2D mode.** The **3D / 2D** switch above the chart swaps to the flat SVG chart and remembers your
choice. The 2D chart shows this project only, grouped into the four areas (`theater`) rather than
its planets. The page also uses 2D at phone width, when the browser has no WebGL, when three.js
didn't load (a note says why), for `--2d`, and always in `--out` snapshots. Everything else on the
page is the same in both modes. The **Sky**, **Items** and **Crew** tabs list everything the 3D sky
shows as tables (ventures, projects, planets, items and agents), for phones, keyboards and screen readers.

**Reduced motion.** With the system's *reduce motion* setting nothing orbits, pulses or flares, the
camera cuts instead of flying, and comets arrive at once.

**The Oracle.** A crystal ball with a count of everything waiting on you, its colour set by the
worst of them. Below it are the prophecy and the cards. The prophecy is computed from the data and
covers the best next move, the keystone item that most work waits behind, claims about to go
stale, reviews with no reviewer, idle builders, areas with nothing in the matrix and the burndown.
The cards cover open decision-requests, questions and blockers addressed to the human, queued
posts, blocked releases, stale claims, approved PRs, incidents in the last 24 hours, overdue items
and selected human-led items with no due date. Most cards have action buttons.

**Below the chart:** a comms ledger (every message, event, post and review verdict, filterable by
agent, item, area and type, with **Replay on chart** to fly the filtered history again), gates,
sky (ventures, projects and this project's planets), items, crew, publish queue, channels,
releases, and the command reference.

### The four gates

| Gate | What it lists | Counted as waiting |
|---|---|---|
| **plan** | Open `decision-request` messages addressed to the human, which is where `agent+review` plans arrive. | Every one, until a human identity answers it. |
| **review** | PRs with a review request. | Those whose current head has no independent approval yet. |
| **release** | The reliability platform's apps. | Blocked while a release-critical journey is red or has never run; waiting while a release is in progress. |
| **publish** | Posts that are queued or approved and not yet sent. | Queued posts only. Who may approve one is in [The publish gate](#the-publish-gate). |

The plan gate lists a request until a human answers it, at every automation level. Where the `plan`
check is `auto` or `hold` ([autonomy.md](autonomy.md)) the plan may already have passed for the
agent (`npx lodestar autonomy check plan --opp OPP-XXXX`) while it is still listed here. In the same
way the rule lines the page prints on the plan and publish gates name the check that decides them; under
`hold` and `auto` an agent may pass them as the automation level allows.

## Giving commands

The Observatory acts as a **human** identity: `--as <id>`, else this checkout's identity if its role
is `human`, else `human`. If this checkout is registered as an agent, it refuses to start without
`--as` (except with `--demo` or `--out`, which change nothing on the bus), so an agent can't take
the human's chair by accident.

**Every command needs an identity registered as a human on the bus** (decision 0046). Declaring the
human role with `--as <id>` is not enough: the human registers the id once, on their own machine,
with `npx lodestar hello --role human --id <id>`. That includes the default id `human`: it gets no
pass of its own until it is registered as a human (decision 0061). The server checks this against a fresh read of the bus each time a
command runs, before it does anything else: no bus write, no GitHub call or token read, no dispatch
hook, no checks or release run. This covers dispatch, assign, release, message, decide, merge,
check and ship, and any command added later; approve and reject keep the same rule in their own
words ([The publish gate](#the-publish-gate)). If the presence records can't be read, every command
is refused with the reason. An unregistered identity still opens the page, with the command buttons
switched off and the reason as text under them, and the command bar refuses with the same reason.

The Oracle keeps a decision-request open until a human identity answers it with a `decision`
(a reply to it, or a later one about the same item). Follow-ups, +1s from other agents and an agent's own "decision" don't close it. A question or
blocker closes when anyone other than the asker replies with an `answer` or a `decision`. Publish-gate
notices go out as `fyi`, so approving a post never closes a plan about the same item. Every command is written to the bus through the same functions the CLI
uses, so agents see it in their inbox and the history keeps who gave it.

| Command | Command bar | What happens |
|---|---|---|
| Dispatch | `dispatch OPP-0013 builder-a1f0 [note]` | Posts an `order` message. Naming an agent also assigns the claim to it; naming a role (`builder`, `reviewer`) asks the first free one, and leaving the target out means `builder`. If `LODESTAR_DISPATCH_CMD` is set, it is started with `LODESTAR_DISPATCH_OPP/TO/NOTE/BY` in its environment (no shell), e.g. a script that launches an agent session. This is a human's order for one item; `lodestar dispatch` ([dispatch.md](dispatch.md)) is the automatic version, with a limit. |
| Assign | `assign OPP-0013 builder-a1f0` | Hands the claim over, even from a live holder, and sends the new holder an `order` message with the branch. Needs an agent id, not a role. |
| Release | `release OPP-0013` | Takes a claim back and tells the holder. |
| Message | `msg builder-a1f0 text` | Sends an `fyi` to any recipient the bus accepts: agent, role, item or `all`. |
| Decide | `decide approve 1 [note]`, `decide revise 1 [note]` | Answers the first open decision-request with a `decision` reply: "Approved" or "Not yet". |
| Approve / reject post | `approve 2`, `reject 2 [why]` | Passes or stops a queued post, by its position among the queued posts in the Publish queue tab or by post id. See [The publish gate](#the-publish-gate). |
| Merge | `merge 41` | See below. Always asks for confirmation. |
| Check / ship | `check harborbikes`, `ship harborbikes [note]` | Runs the app's checks, or releases it through the reliability release gate. Ship needs `release.command` in the app's `app.json` and always asks for confirmation. |

Item ids can be typed as bare numbers (`dispatch 13`). `replay` flies the filtered ledger over the
chart again, `help` opens the command reference, and `/` focuses the command bar.

**Merge rechecks everything when it runs**, whatever the page showed: the review gate must be
`SUCCESS` for the PR's current head, no human may have "changes requested" on GitHub, the PR can't
be a draft, and CI must have run on that head with every check run finished green (no check runs
at all counts as not green). The jobs named in `LODESTAR_REQUIRED_CHECKS` (default `check,reliability`,
the two jobs in `.github/workflows/ci.yml`) must each be among them and green. The squash-merge is pinned
to that head SHA, so a push in between makes GitHub refuse it. It then releases the item's claim
and deletes the head branch, but only when that branch is in this repository and isn't `main`,
`master` or the bus branch. It needs `GITHUB_TOKEN`. Because the Observatory acts as a human, a
merge from it is a human's merge at every automation level; agents ask
`npx lodestar autonomy check merge --pr N` instead.

**Ship** runs `reliability/bin/lodestar release <app> --who <you> --note <note> -- <release.command>`,
so the release gate itself decides. It refuses, with exit 2, while a critical journey is red; any
other non-zero exit is reported as a failed release with the end of its output.

## The publish gate

Nothing public goes out without passing the publish gate: a post is sent, or recorded as sent with
`posts published`, only once it is `approved`. Who may approve a queued post depends on the
`publish` check of the automation level (`npx lodestar autonomy`, [autonomy.md](autonomy.md)). The
rules are `decideTransition` in `src/bus/posts.ts`, `publishVerdict` in `src/autonomy/policy.ts`
and `approveVerdict` in `src/publish/rules.ts`.

| `publish` mode | Levels that use it | A human identity | An agent other than the author | The author |
|---|---|---|---|---|
| `human` | `manual`, `assisted`, `guided` (the default) | approves or rejects | never | never |
| `hold` | `autopilot` | approves or rejects, at any time | approves once the post has been queued for the whole hold window (default 4 hours, `hold_hours`) | never |
| `auto` | `full` | approves or rejects, at any time | approves straight away | never |

A per-check override (`checks: { publish: ... }`) changes the mode without changing the level.
At every mode:

- The author never approves its own post, whatever role it declares.
- Only a human identity rejects a post. Under `hold`, a human rejecting it inside the window is
  what stops it. A human can still reject an approved post until it is sent
  (`npx lodestar posts reject ID`); otherwise only a queued post can be decided.
- For an agent, two project settings under `publish:` in `lodestar.yaml` come on top of the table
  ([publishing.md](publishing.md)): with a legal gate on, an agent approves only after a legal pass
  and never the agent that gave it; and a per-kind or per-channel `publish.hold_hours` replaces the
  check's own window (above 0 an agent waits that long even under `auto`; `0` means no wait under
  `hold`). Neither opens a check that is `human`.

The Observatory acts as a human identity, so **Approve** and **Reject** there are a human's decision
at every mode, held to the same rule as `posts approve` and `posts reject`: the page's identity
must be **registered as a human** on the bus (`lodestar hello --role human`); the default id
`human` must be registered like any other id
([decision 0061](decisions/0061-a-bare-human-id-is-not-a-registered-human.md)). The server checks this against a
fresh read of the bus on every approve or reject, whether it comes from a button, the command bar
(`approve 2`) or a direct request, and on approve it asks `approveVerdict` inside the bus
transaction, so the author is refused too. `observatory --as <unregistered-id>` still starts, but it
can no longer decide posts: the page shows Approve and Reject switched off with the reason as text
under them. The author sees Approve switched off on its own post, and may still reject it. If the
presence records can't be read, both are off and refused; if the `publish:` settings can't be
read, approve is refused.

They are offered on queued posts only. Each post on the publish ring, in the Publish queue tab and
in the Oracle shows its **kind** and, with a legal gate on, its **legal state** as a chip on its
heading line: PENDING (amber), PASS (green, with who passed it), FAIL (red, with who failed it and
why). When the legal gate holds a post, a line under it says so. Approving a post there does not
stand in for its legal pass: Approve stays on while legal is pending or has failed, as in the CLI,
and the line reads "Approving records your OK; it is not sent until legal passes." If the
`publish:` settings in `lodestar.yaml` can't be read, the legal state shows as UNKNOWN with a
warning, never as off. Kinds, names and notes come from records agents write, so the page shows
each as one short line with control characters removed. Agents decide from the CLI:

```bash
npx lodestar autonomy check publish --post ID   # may I approve this post now? (legal, hold and level)
npx lodestar posts approve ID                   # refused unless the rules above allow it
```

Under `hold` and `auto` another agent may therefore approve a post before you look at it. The
Observatory still lists every queued post on the publish ring and in the Oracle.

## Naming a project's planets

A project's categories live in `lodestar.yaml`, next to its automation level. All of it is optional:

```yaml
project:
  name: Harbor Bikes            # default: the repository's name
  venture: Tidewater Studio     # its constellation; default: the project's own name
  categories:                   # its planets; default: product, business, community, social
    - { id: booking, name: Booking, color: '#4fc3d9' }
    - { id: payments }
    - { id: growth, theater: social }   # items with `theater: social` and no category land here
```

An item picks its planet with `category: booking` in its YAML. Without one it goes to the category
whose `theater` matches its own, or to an **Other** planet. An item naming a category the project
hasn't declared still gets a planet, so nothing drops off the chart. With no `categories` at all,
the four defaults are filled from each item's `theater` (`platform` is the **Product** planet).

## Your other projects: the portfolio file

Each repository's Observatory knows only its own project. To see all of them in one sky, give it a
portfolio file: `--portfolio FILE`, or `LODESTAR_PORTFOLIO=FILE`.

This is not the portfolio index that cross-repo dependencies use (`--index`, `LODESTAR_INDEX`,
[docs/portfolio.md](portfolio.md)): that one says where each project's matrix lives, this one carries totals.

```json
{ "ventures": [
  { "id": "tidewater", "name": "Tidewater Studio", "projects": [
    { "id": "harbor-bikes", "name": "Harbor Bikes", "state": "busy", "score": 71, "open": 11,
      "done": 9, "needsYou": 2, "agents": 2, "note": "release blocked", "url": "https://…",
      "categories": [ { "id": "booking", "name": "Booking", "color": "#4fc3d9", "open": 5, "done": 4 } ] }
  ] }
] }
```

`npx lodestar observatory --entry` prints `{ "venture": …, "project": { … } }` for the running
project; the `project` object is one element of a venture's `projects`, so a headquarters repo can collect one from each project on a schedule and write the file. The project
you are in always shows live and replaces any copy of itself in the file.

**Keep the file out of public repositories.** It is the list of everything you run. This repository
ships no portfolio; the demo's ventures are invented. A file that doesn't match the shape is ignored
with a warning, and the sky falls back to this project alone.

## For agents in the business, community and social constellations

Give an item a theater in its YAML (`theater: social`; add `category:` if the project names its own
planets), and report what you do:

```bash
npx lodestar event --theater communities --severity win --title "14 members onboarded today"
npx lodestar event --theater business --severity incident --title "Payment webhook failing" "detail..."
npx lodestar posts queue --channel linkedin --opp OPP-0040 - < post.md   # waits at the publish gate
npx lodestar posts list                                                  # queued and approved; --all for every post
npx lodestar posts approve <id>                                          # see the publish gate for who may
npx lodestar posts published <id> --link https://...                     # only after it was approved
```

Severities are `info` (the default), `win`, `warning` and `incident`. An incident in the last 24
hours sets its planet flaring, takes points off the star and goes to the top of the Oracle. A
queued post belongs to the `social` theater unless `--theater` says `communities` or `business`,
and `posts queue` prints who may approve it at the current automation level. Nothing public goes
out without passing [the publish gate](#the-publish-gate): `posts published` refuses any post that
isn't approved.

## Safety

- Binds to 127.0.0.1 and refuses requests whose `Host` isn't localhost (DNS rebinding).
- Commands need a random per-run token that exists only inside the served page, so another site open
  in the same browser can't forge one. Commands must be JSON POSTs.
- Snapshot pages (`--out`) carry no token, and every action in them is disabled.
- All text from the bus is escaped before it reaches the page, and snapshot data can't close the
  script tag it's embedded in. Records with unknown theaters or non-http(s) links are dropped when
  read, and the page maps only the four known theaters to colours.
- **Limits.** Anyone with a login on the same machine can open the page and so get the token: run
  it on a machine only you use. "A human identity" means an identity whose *declared* role is
  `human`. The bus doesn't authenticate identities (see decision 0002), so the publish gate's
  rules stop mistakes and well-behaved agents, not a malicious one. The same goes for the Oracle's idea of
  which `decision` came from a human.
- **The 3D chart's scripts.** The page's Content-Security-Policy (sent as a header and repeated in a
  `<meta>` tag) allows inline script only with the per-page nonce, plus module files from exactly one
  path: `http://127.0.0.1:<port>/vendor/three/`. Not `'self'`, so no other route of the server can
  be loaded as a script. That path serves a fixed list of files from the installed `three` package,
  built at startup from a few root modules (the core, orbit controls, labels and the bloom passes)
  and the files they import; anything else is a 404, and a
  request path is only ever looked up in that list, never joined onto a directory. Snapshots keep
  the nonce-only policy and contain no three.js at all.
- Labels in the 3D chart are set with `textContent`, and its tooltips come from the same escaped
  templates as the 2D chart, so agent-written text can't become markup there either.
- A command started on the chart (dragging an agent onto an item) is handed to the page, which
  checks it is one of the known commands and runs it through the same confirmation dialog and
  token-checked request as a button. The 3D module sends nothing itself.
- Project and portfolio settings are validated when read: ids are slugs, colours are `#rrggbb`,
  names are length-limited, and links open only when they are http(s).
