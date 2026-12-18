# 0070: Verified mode decision lines for work orders, releases, PIs, sprints and post rejection

- **Status:** accepted
- **Date:** 2026-12-18
- **Opportunity:** OPP-0119
- **Decided by:** two plans, both approved by the reviewer (reviewer-5a7d) with binding conditions.
  The first builder (builder-3119) proposed the smaller split on 2026-12-16 (plan
  20261216T032730320Z-builder-3119-997e, approval 20261216T033838564Z-reviewer-5a7d-60c5) and built
  it on a branch that was never reviewed. That builder stopped; a second builder (builder-0119)
  took the item over on 2026-12-18, proposed how to bring the branch onto current main and what to
  fix (plan 20261218T173644504Z-builder-0119-7fad), and the reviewer approved it with sixteen
  conditions and one part refused (20261218T175101801Z-reviewer-5a7d-f908). This record includes
  both. The plan check was `auto` at the autopilot level, so no human decided this. A human can
  veto it.
- **Amends:** decision 0075 (two sentences of wording, below), decisions 0050 and 0069 (who may
  record a post's rejection, below). No verdict of decisions 0075 and 0077 changes.
- **Follow-up:** OPP-0149 (the legal gate, the spend cap and its lift, Observatory refusal text),
  OPP-0173 (a field of its own for the authority behind a post decision), OPP-0174 (a fixture seam
  so a spawned CLI can run the passing side of each route), OPP-0150 (the remaining checkout reads).

## Context
Verified mode (decision 0049) counts a human decision only from a listed GitHub login. Decision 0050
gave the post, pickup and heading decisions a comment-line route on the decisions issue; every other
human decision refused its bus path in verified mode and pointed at OPP-0119. Since the first plan,
main gained the policy read from main with provenance (decision 0071), the text rules for record and
GitHub text (decisions 0072 and 0074), and the publish rules for a missing read, a stale checkout
and a shared read (decisions 0075 and 0077).

## Decision
Extend the shared grammar in `src/autonomy/routes.ts` with four line kinds, and turn the newest
counted line into the decision each check already understands (`src/autonomy/github-decisions.ts`).
Which lines count is decision 0050's `counted`: a listed login, start of the raw line, at most 200
characters, control and bidi characters stripped, strict ids, "Approved" as a word; a line that
widens counts only from an unedited comment while evidence is `ok`.

- `order OPP-XXXX: Approved` orders the work; any other text withdraws it. In verified mode the
  work check (`autonomy check work`, `claim`) reads only the newest counted `order` line for that
  item, and only when it approves; bus orders never count there. `claim --for-human` never used the
  work verdict and does not read the line. `quick` creates a new item, which no order can name: it
  reads no order line, its verdict is unchanged, and only its refusal now names the comment line.
- `release <full 40-hex sha>: Approved` passes the release check only when the sha equals
  `git rev-parse HEAD` of the checkout running the check and the working tree is clean. No
  abbreviated sha; any failed read waits; a newer line for the same sha that is not an approval wins.
- `pi PI-NN: Approved` selects (any other text rejects) and `sprint SPRINT-NN: Approved` accepts,
  only when written after the commit time of the newest commit on main touching the file
  (`GET /repos/{slug}/commits?path=...&sha=main&per_page=1`). If that read fails or returns
  nothing, no line counts. The file records `by: github:<login>` and the comment link in its note.
  On the GitHub path `pi select` takes no `--only`/`--drop` (the line selects the whole PI).
- `lodestar posts reject` on the GitHub path records a rejection only when all of these hold:
  main's setup is on, the decisions issue was read with an account agents do not share (`ok`), and
  the newest counted line naming that post since it was queued is a hold (`post <id|handle>: hold`,
  decision 0050). The bus act then records a no a listed login already gave, so it can only narrow.
  Every other case refuses in fixed words and writes nothing.

Refusals and receipts use fixed words (`REFUSALS`, `routeName`); no id, sha or login from a comment
is echoed beyond decision 0050's rules. Verified mode off: every changed site prints what it printed
before, and GitHub is never called.

### A record is written only from an `ok` read
A hold counts from a shared read (agents use a listed login's account), because a hold only narrows
and ends when verified mode is turned off. A rejection on the bus, a PI decision and a sprint
acceptance are records: they outlive verified mode and name a listed login as the one who decided.
While agents share that login's account nobody can tell who wrote the line, so none of the three is
recorded from a shared read. The first plan let an agent record a post's rejection from a shared
hold; the reviewer refused that part of the second plan and it is not built. `sendHold`'s words
("rejecting on the bus is refused in verified mode" under shared credentials) therefore stay true
and unchanged. The second plan did not spell out PI rejection under a shared read (a `pi PI-NN: no`
line is not an approval, so the edit rule lets it count); it is refused by the same reasoning.

### A line in an edited comment is never recorded
A comment keeps its author's login when it is edited, and anyone with write access can edit one
(decision 0049), so a line in an edited comment cannot be attributed to the listed login. Decision
0049 still lets such a line stop (a hold, a no, a pause), because a stop can only stop more. A
record lasts and names the login. So a post's rejection, a PI selection or rejection and a sprint
acceptance are recorded only when the newest counted line comes from a comment that was never
edited (`unedited` in `src/autonomy/github-decisions.ts` looks the comment up in the read by the
counted line's comment id). Otherwise the command refuses in fixed words and writes nothing; for a
post, the hold itself still stops it. An approving line in an edited comment is not counted at all
(`editRule` and `counted` in `src/autonomy/steer.ts`), so an edited `order`, `release`, `pi` or
`sprint` approval passes nothing on any route; a test pins that for each of the five routes. The
first review of this change found that a hold or a `pi PI-NN: no` in an edited comment was
recorded; it no longer is.

### A handle two posts share
A hold written by a short handle that two queued posts share holds both (decision 0067), and
`posts reject` can then record a rejection for each of them, one command per post. A hold is
lifted by a newer approval; a rejection is not. A login that means one post writes the full id.

### Actor and authority
The agent that runs `posts reject` is the actor: the record's `decidedBy` is its id. The listed
login is the authority. `posts reject` prints both, each on its side of one line (`recorded by
<agent>; decided on GitHub by <login> (<comment link>)`), from the counted line it read in that
run. The record's `reason` starts with the same words in fixed form, followed by any typed reason,
for a later reader; no code reads `reason` to decide or to print the authority line, so a typed
reason that imitates it gains nothing. A field of its own is OPP-0173.

A post's rejection is a human's act in the bus rule (`decideTransition`). The role is raised in one
place, inside `rejectOnHold`, for one call whose verdict is always `reject`, reached only after the
hold verdict passed. `src/cli.ts` raises no role, and `src/bus/posts.ts` is unchanged.

### One printer for a decided post
Both paths of `posts approve` and `posts reject` print through one helper (`decidedNotes`): the
authority line when the decision came from GitHub, and exactly one line saying the post may already
be out when a run had taken a post that is now rejected. On the first builder's branch the GitHub
path returned before that line.

### Which path runs is not this checkout's choice
`pi select`, `pi reject`, `sprint accept` and `posts reject` choose their path with one helper
(`verifiedMaybe`): verified mode on in this checkout, or on in main as last fetched, read without a
fetch; an unreadable lodestar.yaml counts as on. False: the command runs as it did before, with no
fetch and no GitHub call. True: the GitHub path only, which refuses unless main's setup is on and
the read is usable; a registered bus human decides nothing there. So a checkout cut before main
turned verified mode on cannot select a PI, accept a sprint or reject a post on the bus. `claim`
and the two checks take verified mode from the policy gate (decision 0071). Every other checkout
read (`posts approve`, `posts legal`, setting and clearing the heading, the spend cap and its lift,
the Observatory) is not touched here: OPP-0150, and OPP-0149 for the ones with no route.

### Text
A post id in a comment line shown to a person is the id only when it is a plain post id
(`commentId`, decisions 0072 and 0074). A login and a comment link are GitHub's text: each is shown
as a field (`fieldText`). A read's reason is worded where the read was made and may quote GitHub:
it is shown as a foreign line (`visible`).

### Amendment to decision 0075's wording
Decision 0075 says the verified publish verdict (`publishInVerified`) "keeps its wording". Its two
sentences named this item as the missing route, which is no longer true. They are reworded, and
nothing else in the function changes:

- after a refusal: "the only human say on a post that can count is a listed login's comment line on
  the decisions issue (humans.decisions_issue, decision 0050)";
- for a hold window: "a human's objection to a post can't be read from GitHub yet in a way that
  makes silence count: that takes a decisions issue (humans.decisions_issue, decision 0050) read
  with an account agents don't share, and no bus identity counts as a human".

Both are fixed words, name no item, and hold in every branch that returns them: steering inert (no
decisions issue), main off with the checkout on, and a read that is missing or shared. The three
constants that pin them in the tests of decisions 0075 and 0077 changed with them; every verdict
there is still compared whole.

### Amendment to decisions 0050 and 0069
Both say that in verified mode nobody rejects a post on the bus. Now an agent may record a
rejection after a counted hold when the read is `ok`. Nothing else in them changes.

## Narrowed acceptance and accepted deviations
- **Scope narrowed:** this item covers the five routes above. The legal gate, the spend cap and its
  lift, and the Observatory refusal text moved to OPP-0149; those sites keep refusing exactly as
  before, naming OPP-0149.
- **Release names a sha, not an item.** The summary proposed `release OPP-XXXX: Approved`. The
  release check takes no item id and runs on a checkout, so the commit is the only thing it can
  verify and the only anchor that can't be replayed.
- **An order has no anchor beyond newest-wins**, the same as a bus order. That deviates from
  the original acceptance's "after the thing it answers": there is nothing an order answers.
- **The PI and sprint anchor is forgeable** by anyone who can put a commit on main, since the
  committer date is set by the committer. A commit on main passes the review gate, so this is
  accepted.

## Consequences
- A project can keep verified mode on and still order work, release, decide PIs and sprints, and
  record a post rejection. Every route fails closed.
- While agents share a listed login's account, a held post stays held and cannot be rejected on the
  bus until agents have their own account or verified mode is turned off.
- One command reads the decisions issue once (`autonomy check work` and `claim` reuse the read for
  the order and for the pickup pause).
- The passing side of each route cannot be run in a spawned process without GitHub's answers
  (OPP-0174). Every choice is made in exported functions that take the verified setting, the
  steering and the fetcher, and those are tested; `src/cli.ts` keeps one call per site.
- The first builder's draft pull request for this item is replaced by a new one that names it. The
  policy read from main (OPP-0120, decision 0071) landed before this, so no merge order is left
  to settle.
