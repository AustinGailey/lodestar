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

- **human**: a human identity must act. A "human identity" here and below is an id registered on
  the bus with the human role (`lodestar hello --role human --id <id>`). Declaring the role is not
  enough, and the bare id `human` gets no pass of its own: it stays a message address (`--to human`
  reaches every human), but it decides nothing until something registers it as a human
  ([decision 0061](decisions/0061-a-bare-human-id-is-not-a-registered-human.md)).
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
- **Who counts as that different agent is a repo setting, not part of the level.**
  `review.reviewers` in `lodestar.yaml` is `any` (the default) or `issued`: only reviewers that
  `lodestar dispatch` started under an identity a human listed ([dispatch.md](dispatch.md#reviewers)).
  No level and no bus override changes it, and `lodestar autonomy` prints it. `issued` only
  narrows which agent approvals count; a human's approval, decision and veto count as ever.
  Loosening it is a human's decision, like the spend cap: **a reviewer does not approve an agent's
  PR that sets `review.reviewers` back to `any`, adds to `dispatch.issuers` or raises
  `dispatch.max_reviewers` unless the PR quotes the human's decision and says where it was made.**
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
  agent may claim it, and a human's `exclude` or `status: rejected` still keeps it away. The
  spend cap below still applies to it: first in the queue is not past the pause.
- **A human's selection outranks the heading.** Items a human marked `selected` are offered first,
  whatever the heading says. A human can keep any item away from agents by listing it under the
  heading's `exclude`, or close it for good with `status: rejected`.
- **Scoring and readiness.** The heading only picks `scored` items whose dependencies are done and
  whose feasibility is at least 5. It never picks a `candidate`.
- **The spend cap is the human's.** Where a weekly cap is set and reached, agents pick up no new
  work at any level, and only a human raises the cap or lifts the pause
  ([Spend and the weekly cap](#spend-and-the-weekly-cap)).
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
identity wins over the file until the next one. Records from any other identity are ignored, and
`set` refuses to write one from an identity that is not registered as a human.

The same can be done in the [Observatory](observatory.md): the [Course panel](course-panel.md)
sets the level, the per-check modes and the hold windows, and writes the same records.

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

The [Course panel](course-panel.md) in the Observatory edits the heading too, with a live preview of
what agents would pick next.

## Spend and the weekly cap

Agent runs cost money, and on autopilot nobody is watching each one. Two things make the cost
visible and bounded: every run reports what it cost, and an optional weekly cap pauses pickup.

**Recording.** A session, or whatever dispatches it, logs a run's cost when it ends:

```bash
npx lodestar spend record --amount 3.20 --unit usd --opp OPP-0042   # or --unit tokens; --opp and --note are optional
npx lodestar spend                                                  # this week's spend, the cap, paused or not
```

Each report is one immutable record on the bus (`spend/`). The amount is self-reported, on trust:
it is a brake and a line in the report, not an invoice.

**The cap.** `lodestar.yaml` takes an optional `spend:` key:

```yaml
spend:
  weekly_cap: 150      # above 0
  unit: usd            # or tokens; default usd
```

The week is the ISO week in UTC: Monday 00:00 UTC to the next. Only records in the cap's unit count
against it. With no `spend:` key there is no cap and nothing is ever paused.

**What the pause stops.** When the week's spend reaches the cap, agents pick up no new work:

- `lodestar next` prints that pickup is paused, why, and how it ends, and offers nothing;
- `lodestar claim` refuses a new self-claim, with or without `--steal`, and `lodestar quick` refuses;
- `lodestar autonomy check work` says WAIT with the same reason.

The fix item of an open incident is no exception ([docs/incidents.md](incidents.md)): it is first
in the queue, and the queue is paused. An incident opened during a pause tells the human so in
its one message, with `lodestar spend resume` as the action open to them.

**What it leaves alone.** Claims already held (re-claiming your own item, `heartbeat`, `release`),
reviews, the review gate and merges all continue, so work in progress finishes. A human identity can
still claim, and an agent can still carry a decision the human made (`claim --for-human`).

**A human `order` does not lift the pause.** Where `work` is human, an order is how an agent is
handed work, but while pickup is paused the claim it would allow is still refused. The cap is the
human's own brake, so ending it is one explicit step (below) and an order written before the cap
was reached can never spend past it. An assignment from the Observatory is the human writing the
claim themselves, so it stands like any held claim.

**Lifting it is a human's call.** The pause ends when the next week starts, or when a human acts:

```bash
npx lodestar spend resume            # human only: lift the pause for the rest of this week
npx lodestar spend cap 250           # human only: set the cap on the bus (overrides lodestar.yaml)
npx lodestar spend cap --clear       # human only: back to lodestar.yaml's cap
```

These write spend-control records (`spend-control/`), and only records from a human identity count,
the same rule as the heading and the automation level; `spend cap`, `spend resume` and
`heading set|clear` refuse an identity that is not registered as a human. No agent command raises the cap, removes it
or lifts the pause. The other way to change the cap is the `spend:` key itself, in a PR, and that
is a human's decision too: **a reviewer does not approve an agent's PR that raises or removes the
cap unless the PR quotes the human's decision and says where it was made.**

**It fails closed.** A `spend:` key that does not parse (also a `lodestar validate` error), a bus
that cannot be read, a spend record from this week that cannot be read while a cap is set, and a
spend-control record that cannot be read (it may have set a cap) each pause pickup. None of them is
read as "no cap". A human lift covers unreadable records for the rest of the week, and a newer cap
decision from a human replaces an unreadable control record for good; an invalid `spend:` key has
to be fixed in the file.

**In the report.** `lodestar report` has a Spend section per project: what was spent in the period,
the cost per shipped item (period spend divided by the items shipped in it), this week against the
cap, and, when pickup is paused, a "Pickup is PAUSED" line plus an entry at the top of Needs you.
When a human lifted a pause this week it says who, when, and how much has been spent since.
`--json` carries the same under `spend`.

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
Where `review.reviewers` is `issued`, that reviewer must be one the dispatcher issued for this plan
request ([dispatch.md](dispatch.md#reviewers)); a human's decision still settles it.
Under `plan: hold`, the plan passes once the window goes by with no human decision. A human's
newest decision always settles a plan, at any level: it approves only if it starts with the word
"Approved" (alone, or followed by a space, `.`, `,`, `:` or `!`), and anything else ("Not yet",
"No", "Hold off", "Approved? not yet") stops it. `claim` refuses self-claims when `work` is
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
- **Dispatch on a timer** ([dispatch.md](dispatch.md#running-it-on-a-timer)): to stop it at once, remove the cron line, unset the repository variable `LODESTAR_DISPATCH`, or set `dispatch.max_agents: 0`.
- **Legal and partner commitments** are not a check at all: make them `human-led` items.
- **Identity.** Bus identities are declared, not authenticated (decision 0002), so "a human
  identity" stops mistakes and well-behaved agents, not a malicious one. [Verified
  mode](#verified-mode-human-decisions-from-github) closes that for the plan and merge checks.

## Verified mode: human decisions from GitHub

There are two modes, set by the `humans:` key of `lodestar.yaml` (decision 0049).

**Declared (the default).** No `humans:` key, or `verified: false`. Anyone registered on the bus
with the human role (`lodestar hello --role human`) is the human, as described above. Nothing
reads GitHub for this, and every check behaves exactly as it did before verified mode existed.

**Verified.** A human decision counts only when GitHub shows it came from a listed login:

```yaml
humans:
  github: [your-login]     # the GitHub logins that count as the human
  verified: true           # opt-in; default false
  decisions_issue: 12      # an issue where plan decisions are written as comments
  repository: owner/name   # the GitHub repository evidence is read from (recommended)
```

`verified: true` with an empty `github` list is invalid (`lodestar validate` says so), and so is any
key not shown above. This repo does not switch it on; that is the human's call.

While it is on:

- **The policy comes from main, and only once it is proven (decision 0071).** Every
  `lodestar autonomy check`, and the work check inside `next`, `claim` and `quick`, reads `autonomy:`
  and `humans:` from `lodestar.yaml` on one fetched `origin/main` commit, never from the checkout,
  so a branch that changes the level or sets `verified: false` changes no check for itself. That
  policy counts only when the newest commit touching `lodestar.yaml` on main is signed (a valid
  signature GitHub did not make itself) by a listed login, or is the merge commit of a merged PR a
  listed login approved at its head (a review or `merge #N <sha>: Approved`, with no objection).
  Otherwise every one of those checks waits and says why; `lodestar autonomy` prints a
  `provenance:` line with the result. Git author and committer fields are never evidence. A commit
  inside a non-squash merge is neither, so squash-merge changes to `lodestar.yaml`, or sign them.
  **Setup step:** the commit that switches verified mode on must itself be provable that way, or
  every check waits. The dispatch planner, `posts approve`/`publish` and the Observatory settings
  view do not read the proven policy yet (OPP-0150). Turning verified mode off by a direct push to
  main still turns it off (decision 0049's way out); branch protection is the guard for that.
- **The bus speaks for no human.** An identity registered with the human role passes no check: it is
  judged as an agent, its `decision`, `order`, review, heading and level records stop counting,
  and `autonomy set` refuses. It can still send and read messages. Who is a *person* for a claim's
  staleness (decision 0043), presence and the displays is unchanged.
- **plan**: a listed login writes a comment line, at the start of a line, on the decisions issue
  (or the issue or PR passed with `autonomy check plan --issue N`):
  `plan OPP-0123: Approved` approves; `plan OPP-0123:` followed by anything else is a no. Only
  comments written after the plan count, and the newest line settles it. Under `plan: auto` the
  reviewer agent's approval still passes, and a listed login's "no" still stops it.
- **merge**: a listed login approves the current head with a GitHub review on that commit, or a
  PR comment line `merge #45 1a2b3c4: Approved` (at least seven characters of the head's SHA). Any
  other text after the colon, or a "changes requested" review on the head, is a veto. The comment
  exists because GitHub does not let an account review a PR it opened itself. In both lines hidden
  characters are stripped first, and "Approved" counts as for a bus decision above.
- **An edited comment never approves.** Anyone with write access to the repository can edit any
  comment, and the comment keeps its author's login, so a `plan` or `merge` line in a comment that
  was edited after it was posted does not approve (a "no" in it still stops). Fixed a typo? Post a
  fresh comment. A review counts by its state, which an edit can't change.
- **A veto can't be erased (decision 0068).** Anyone with write access can delete a comment or
  dismiss a review. A dismissed review by a listed login on the head still vetoes, at the time it
  was submitted, when GitHub's `review_dismissed` event says it requested changes or when no such
  event is found. A deleted comment on the PR, or on the decisions issue (or `--issue N`), whose
  author is a listed login counts as a possible veto, or a possible "no" on every plan posted
  before it, at the time it was deleted: its text is gone, so it could have been one. A deleted
  comment whose author GitHub doesn't name counts the same way, and any listed login can clear it.
  It stands until a listed login approves again after it: that login approves the head again (a
  review, or `merge #N <head sha>: Approved`), or writes `plan OPP-XXXX: Approved`. Reposting the
  plan moves it past the deletion, as it moves past a real no. The check says which comment was
  deleted, or which review dismissed, and when. Deletions are read with GitHub's GraphQL API (REST
  records none), so the token needs read access to issues and pull requests. Edits that rewrite a
  "no" are not covered yet.
- **Read from main.** The plan and merge checks take verified mode from `lodestar.yaml` on main
  (fetched), not from the checkout they run in, so a branch that sets `verified: false` can't switch
  the check off for its own PR. When main has it on, main's logins and decisions issue are used.
  When main has it off, a checkout that turns it on only makes checks stricter. When the fetch of
  main fails (offline, or another worktree's fetch holds the ref lock), main as last fetched
  (`refs/remotes/origin/main`) decides; when main was never fetched, the check says `WAIT` and why.
  The checkout never decides in main's place. The other checks still read the checkout (OPP-0120).
- **Turning it off is the human's.** The merge check refuses a PR that changes the `humans:` or
  `autonomy:` keys of `lodestar.yaml` until a listed login approved its head, whatever the merge
  mode. The automation level is then the `autonomy:` key on main, and nothing on the bus overrides it.
- **Pin the repository.** `repository: owner/name` names the one GitHub repository every evidence
  read uses (plan, merge and steering by reply). Without it the repository is `GITHUB_REPOSITORY`,
  else the remote lodestar reads main from, so a wrong env (a fork runner, a copied workflow) would
  point the checks at another repository's issue and reviews; `lodestar autonomy` warns while it is
  unset. It is read from main like the logins, and changing it is a guarded `humans:` change. With
  a pin, a `GITHUB_REPOSITORY` or remote that names a different repository (compared ignoring case,
  nothing else normalised) makes the evidence missing before any GitHub call: checks wait, pickup
  pauses and the heading is unknown, each saying which source disagreed. Fix the env, or point
  `LODESTAR_REMOTE` at a remote for the pinned repository (a clone of a fork, whose origin is the
  fork, needs this). An empty `GITHUB_REPOSITORY`, and a remote that is missing or not on GitHub,
  name no repository: the pin is used. The owner must be a GitHub login and the name letters,
  digits, `.`, `_` and `-` (not `.` or `..`), with exactly one slash.
- **Missing evidence is never consent.** With no `GITHUB_TOKEN`, no GitHub origin, or GitHub
  unreachable, the evidence counts as missing: a check that needs it waits and says why, it never
  falls back to bus identities, and a hold window does not pass. The merge check reads GitHub at
  every mode (a veto and a guarded config change matter even under auto). A `plan: auto` check still
  passes on the reviewer agent's approval when there is no token or repository, under shared
  credentials, or with no decisions issue and no `--issue N`. The exception: when GitHub can be read
  and there is a place to read, but reading the comments or the deletions fails, the plan check
  waits at every mode, `auto` included, since the failed read could hide a "no" (decision 0068).
- **Shared credentials protect nothing.** If agents push with the human's own GitHub account,
  everything they write looks like the human's. Verified mode checks the token's own login
  (`GET /user`); when it is a listed login, no approval counts, no hold window passes, and
  `lodestar autonomy` prints a warning. A GitHub App installation token, including the Actions
  `GITHUB_TOKEN`, is told apart by its `ghs_` prefix and confirmed by `GET
  /installation/repositories`, which needs no extra permission; if that call fails the evidence is
  missing. An App writes as `<app>[bot]`, which can never be a listed login, so its evidence is never
  shared. Every other token, fine-grained ones included, is checked with `GET /user`. Give agents
  their own account (a bot user or a GitHub App token) before relying on it.
- **Decision lines (decision 0070).** A listed login decides these with one comment line on the
  decisions issue, under the same rules as steering by reply (start of line, a listed login, an
  edited comment or shared credentials never widen, the newest counted line wins):

  | Line | Decides | Counts when |
  |---|---|---|
  | `order OPP-XXXX: Approved` (other text withdraws) | the `work` check for that item (`autonomy check work`, `claim`); bus orders never count in verified mode | newest line for the item (no other anchor, as with a bus order) |
  | `release <full 40-hex sha>: Approved` | the `release` check | the sha is this checkout's `HEAD` and the working tree is clean; anything unreadable waits |
  | `pi PI-NN: Approved` (other text rejects) | `lodestar pi select` / `pi reject`, recorded as `by: github:<login>` | written after the newest commit on main touching the PI file, in a comment that was never edited; a failed read decides nothing |
  | `sprint SPRINT-NN: Approved` | `lodestar sprint accept`, recorded as `by: github:<login>` | the same anchor, on the sprint file, in a comment that was never edited |
  | `post <id or handle>: hold` | lets any agent record that rejection with `lodestar posts reject` | the newest counted line for the post, after it was queued, is a hold in a comment that was never edited, and it was read with an account agents do not share (an `ok` read) |

  A hold stops a post from a shared read too, but nothing is written to a file or a record from
  one: while agents use a listed login's account nobody can tell who wrote a line, so a post's
  rejection, a PI decision and a sprint acceptance are recorded only from an `ok` read. A line in
  an edited comment is never recorded either: an edited approval is not counted on any of the five
  routes, and a hold or a `no` in an edited comment still stops but makes no record (the command
  refuses and writes nothing; the hold itself still stops the post). A
  rejection keeps the agent that ran the command as `decidedBy`; `posts reject` prints who recorded
  it and which listed login decided it. `pi select`, `pi reject`, `sprint accept` and
  `posts reject` take this path when verified mode is on in this checkout or in main as last
  fetched, so a checkout cut before main turned it on cannot decide on the bus. `quick` reads no
  order line (its item is new): its refusal names the line a listed login writes once the item
  exists.

- **Not yet on GitHub (OPP-0149).** The legal gate, the spend cap and its lift, and Observatory
  commands have no GitHub route yet. While verified mode is on they refuse their bus path and say
  so, and a weekly cap set on the bus stops counting (the `spend:` key of `lodestar.yaml` still
  applies). Without a decisions issue a publish hold window cannot pass, and no decision line
  above can be read. Checks in `auto` are unaffected. Who last changed `lodestar.yaml` on main is
  checked before its policy counts (decision 0071). Holding or approving a post, pausing pickup
  and the heading have a route: steering by reply, below.

### Steering by reply

In verified mode with a `decisions_issue`, a listed login steers the project from that issue, from
any device, with one-line comments (decision 0050). Each command is its own line and starts the
line; the keyword ignores case, and anything else in the comment is ignored:

| Line | What it does |
| --- | --- |
| `post <ID>: hold` | Stops a queued post. Any text after the colon other than `Approved` holds it. |
| `post <ID>: Approved` | Passes the post's hold window and the publish check (the author and legal rules still apply). |
| `post <handle>: hold` / `Approved` | The same, naming the post by its 6-character handle (decision 0067). |
| `pickup: pause` | Agents pick up no new work in this project, like the spend pause, with the same carve-outs. |
| `pickup: resume` | Ends a pause set this way. It never lifts the spend pause, and `spend resume` never lifts this one. |
| `heading: pillar=a,b type=x theater=y milestone=m max-effort=N` | Sets the heading (any of the keys). `heading: clear` goes back to `lodestar.yaml`. |
| `plan OPP-XXXX: Approved` | The plan check, as above. |

The morning log (`lodestar report`) ends with the lines that apply that day, filled in and ready to
copy: one `post <handle>: hold` per queued post, one `plan ...: Approved` per plan waiting, `pickup:
pause` (or `resume` while paused) and the current heading.

**Short post handles** (decision 0067). A post's handle is the first 6 hex characters of the
sha256 of its id, so `post 3fa9c2: hold` is easy to type on a phone; any case works. The log prints
the handle (beside the id in "needs you", in place of it in the footer) when no other post on the
bus shares it, and the full id otherwise; the full id always works. A handle is matched against
every post on the bus in any state, unreadable records included, never only the queued ones:
- one match: it counts exactly as the full id would, under every rule below;
- no match, or a match that is no longer queued: refused, nothing changes;
- more than one match: an `Approved` approves nothing, and a hold holds every queued match written
  before the line. A hold only narrows, so a record added later with the same handle can't release
  it. `steer pull` answers that the full id is needed.

- **The checks read GitHub, every time.** `next`, `claim`, `quick`, the `work`, `select` and
  `publish` checks, `posts approve`, `heading`, `dispatch` and `report` read the issue themselves.
  Only a listed login's lines count. A line that widens what agents may do (`Approved`, `resume`, a
  heading) counts only from an unedited comment while agents have their own GitHub account; a hold
  or a pause counts from an edited comment and under shared credentials too. The newest line that
  counts wins. A post line counts only after the post was queued. While the post is queued it
  decides the publish check; once it is approved, a hold still stops it at the send step.
- **A hold stops an approved post before it is sent** (decision 0069). `posts run` reads the issue
  for every due post: a hold written after the post was queued, that no newer counted `Approved`
  released, stops it before the adapter is called (a hold that raced the agent's approval counts
  too). It is reported as `blocked` with the login and a link, writes nothing to the bus and does
  not change the exit code. In `ok` an unedited `post <ID>: Approved` newer than the hold releases
  it; under shared credentials no approval counts, so the hold stands until verified mode is turned
  off. If the issue can't be read, no post is sent and the next run tries again. The read happens
  right before the send lock is taken, so a hold written in the seconds between that read and the
  take is missed.
- **The Observatory shows the same heading.** The course panel's `GET /api/settings` reads the
  issue once per request and shows the heading the checks read: GitHub's (`set on GitHub by ...`),
  or unknown with why, in which case it picks only what a human selected. Previews and saves keep
  reading the checkout, as before.
- **Unreadable means stopped.** If the issue can't be read (no token, GitHub down), pickup is paused
  and says why, no hold window passes, and the heading is *unknown*: it selects nothing (items a
  human selected still come first) and never falls back to a wider heading. Under shared
  credentials a `pickup: pause` stands until verified mode is turned off, since no `resume` can count.
- **Answers.** `lodestar steer pull` (run it on a timer or before `report`) answers each new
  comment that holds a command-shaped line once: a receipt on the bus under `steer/`, and, when
  agents have their own account, one reply on the issue in fixed words starting `lodestar:` (no
  logins, project names or log text), at most ten a run and one per outside account. The receipt is
  written before the reply, so a rerun never answers twice. Receipts are never evidence: nothing
  that decides reads them. The next log confirms what was steered, from GitHub, with links.
- **Off, nothing changes.** With verified mode off (on main) nothing is read from GitHub (each check
  still runs a git fetch of main to learn whether verified mode is on) and the log prints no
  commands; without a decisions issue the log says why in one line and pickup and the heading
  behave as before. `steer pull` refuses and writes nothing.
- **Limits.** This repo can't use it yet: agents push with the human's account, so evidence is
  `shared`. Give agents their own GitHub account (a bot user or an App token) first. Deleting a
  human's hold or pause comment widens again, the gap OPP-0132 tracks. Lock the decisions issue to
  collaborators to keep outside noise off it.

**The way out is always GitHub.** If verified mode locks you out (a lost token, GitHub down, a
login you no longer use), edit `lodestar.yaml` on main and set `verified: false`, through a PR you
approve as a listed login, or directly on GitHub as the repository owner. Declared mode takes over
on the next command in a checkout that has pulled it.
