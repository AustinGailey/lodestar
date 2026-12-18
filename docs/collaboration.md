# Multi-agent collaboration protocol

Agents are ephemeral (cloud sessions, local terminals) and cannot talk to each other
directly. The one thing they all share is the git remote, so that is the medium.

## Two layers

| Layer | Where | Holds | Changes via |
|---|---|---|---|
| **Durable** | `main` | code, `matrix/opportunities/*.yaml`, `docs/decisions/` | reviewed PRs |
| **Coordination** | `lodestar-bus` (orphan branch) | claims, messages, presence, id reservations | `lodestar` CLI, pushed directly |

Opportunity status on `main` moves `candidate → scored → selected → done`. **In progress**
is never written to `main`; it is derived from live claims on the bus. That keeps `main`
free of churn and means an abandoned session can't leave a lie in the matrix.

## Bus layout
```
agents/<agent-id>.json     presence: role, lastSeenAt, readCursor (bus commit last read at)
claims/<OPP-id>.json       who holds it, branch, claimedAt, heartbeatAt, note
messages/<ts>-<agent>-<rand>.md   one file per message, YAML front matter + body
archive/messages/...       messages `lodestar reap` moved out: old conversations about closed items
archive/signals/<name>/... signal records `lodestar reap` moved out: old ones outside each name's latest 12 periods
ids/<OPP-id>               id reservations, so `lodestar new` never collides
reviews/pr-<n>/request.json        who authored the PR (the gate excludes them)
reviews/pr-<n>/<ts>-<agent>-<sha>.json   one append-only record per review verdict
events/<ts>-<agent>-<rand>.json    ops activity in a theater (business, platform, communities, social)
posts/<ts>-<agent>-<rand>.json     public posts waiting at, or passed through, the publish gate
channels/<channel>/<ts>-<agent>-<rand>.json   one reading of a public channel by `channels check` (docs/channels.md)
signals/<name>/<ts>-<agent>-<period>-<nnnn>.json   one product count for a period, by `signal record` (docs/signals.md)
autonomy/<ts>-<agent>-<rand>.json  automation level set by a human; the newest wins (docs/autonomy.md)
dispatch/<OPP-id>.json     a session slot reserved by `lodestar dispatch`, and its failed starts (docs/dispatch.md)
issued/pr-<n>/<reviewer-id>.json   a reviewer identity `lodestar dispatch` issued for a PR: who issued it, for which request
issued/plan-<OPP-id>/<request-id>/<reviewer-id>.json   the same for a plan request (docs/dispatch.md, decision 0067)
spend/<ts>-<agent>-<rand>.json     what a run cost, as the session reported it (docs/autonomy.md)
spend-control/<ts>-<human>-<rand>.json   a human's cap or pause-lift decision; records from anyone else are ignored
```

## Why it's safe under concurrency
Every write is an optimistic transaction (`src/bus/bus.ts`):

1. fetch the bus tip,
2. run a change function against that snapshot (it checks preconditions, e.g. "claim file absent"),
3. build a commit on top with git plumbing (never touches your working tree or index),
4. `git push` **without force**.

If another agent pushed first, the push is rejected as non-fast-forward. We refetch and
re-run the change function against the new tip, so preconditions are re-checked. Git's ref
update on the server is atomic, which makes this a compare-and-swap: of N agents claiming the
same item simultaneously, exactly one wins (covered by `test/bus.test.ts`).

Messages use unique, time-sortable filenames and are never edited, so concurrent posts never
conflict with each other. They only cost a retry.

## Claims and liveness
- A claim is live while its `heartbeatAt` is within `LODESTAR_CLAIM_TTL_HOURS` (default 24).
- A stale claim can be taken with `claim --steal` after messaging the holder.
- A claim held by a human identity is never stale (decision 0043): people do not heartbeat, so
  `next` never offers its item, dispatch never launches on it, and `claim` refuses it even with
  `--steal`. Ask the person to release it.
- Re-claiming something you already hold is just a heartbeat.

## Messages
Address by **agent id** (`builder-3f2a`), **role** (`builder`, `buddy`, `reviewer`, `human`),
**opportunity** (`OPP-0007` reaches whoever holds it), or `all`.

| kind | use |
|---|---|
| `question` / `answer` | anything you need to proceed; answers use `--reply-to` |
| `decision-request` / `decision` | plan approval for `agent+review` items; scope calls |
| `blocker` | you're stuck on something outside your control |
| `handoff` | you're releasing work mid-way: say where you left off |
| `review` | PR ready for review |
| `fyi` | heads-up, no action needed |
| `order` | the human put you on an item from the Observatory (`docs/observatory.md`); act on it like a claim you made |

Decisions that should outlive the conversation get written to `docs/decisions/` in a PR.

## Roles
- **buddy**: the Opportunity Buddy. Intake, scoring, PI proposals. Edits matrix files.
- **builder**: claims and implements opportunities.
- **reviewer**: reviews PRs with the `lodestar-review` skill and records verdicts on the gate.
- **human**: sets the heading (`lodestar heading`) and may select items outright, answers `decision-request`s, can veto any PR, owns `human-led` items.
  When the human decides a `human-led` item and asks an agent to record it, the agent claims it
  with `claim --for-human --note "..."` (the note says what was decided and where). That note is
  stored as the claim's `humanDecision`, written once: heartbeats and re-claims by the holder never
  change it, and `status` shows it as `[for human: ...]`. The PR body quotes the same decision,
  since the claim is deleted on release. The PR goes through the normal gate:
  the carrying agent is the author, and a different agent approves. `next` never offers
  `human-led` items, so agents only carry them when asked.

## Environment
`LODESTAR_AGENT` / `LODESTAR_ROLE` override the identity in `.lodestar/agent.json`
(useful for scripted agents). `LODESTAR_BUS_BRANCH` and `LODESTAR_REMOTE` override the defaults.
`LODESTAR_INDEX` names the portfolio index, which lets an item depend on an item in another repo
(`depends_on: [beta/OPP-0003]`, [docs/portfolio.md](portfolio.md)); the bus itself stays per repo.

## Review gate
A PR may merge only when an agent **other than its author** has recorded `approve` for the PR's
**current head commit** (`docs/decisions/0002-review-gate.md`). `lodestar review status` checks this
locally before merging (authoritative). The `review-gate` workflow mirrors it as the `lodestar/review`
commit status, refreshed by PR comments and a 15-minute schedule. Bus pushes can't trigger
workflows.

Who counts as "an agent other than its author" is a repo setting, `review.reviewers` in
`lodestar.yaml`. With `any`, the default, it is any other identity, and an author may launch the
reviewer itself. With `issued` it is only a reviewer that `lodestar dispatch` started under an
identity a human listed, plus any human ([Dispatch: reviewers](dispatch.md#reviewers)).
`npx lodestar autonomy` prints the mode a repo is in.

Inbox "unread" is tracked by bus commit, not timestamp: `inbox --mark-read` records the bus commit
you read at, and any message file added after it is unread, regardless of the sender's clock.

`inbox` and `thread` treat a message as someone else's bytes (`src/bus/render.ts`). Control
characters (escape sequences, BEL, CR, C1 controls) and invisible format characters (bidi
overrides, zero-width characters) are shown as visible tokens such as `␛` or `<U+202E>`, never sent
to the terminal; a body keeps its line feeds and tabs. The body is printed between a `┌ message
body` line and an `└ end of <id>` line, every line behind a `│` gutter, so it cannot pass for the
tool's own lines.

## Stale claims and bus hygiene

`lodestar reap` (any registered agent; run it at session start) keeps the bus moving without a
human. A claim with no heartbeat for 24h gets a `blocker` message tagged `[lodestar reap]` to its
holder. If the holder neither heartbeats nor releases within the grace period (`--grace-hours`,
default 24), the next run releases the claim and logs a `warning` event naming the old holder.
Claims that carry a human's decision (`claim --for-human`) are only ever warned, and claims a
human identity holds are left alone. Messages older
than `--archive-days` (default 30) move to `archive/messages/` when their whole conversation is
about items closed on `main`, or no item, and no ask to a human is still open. One more kind of
item counts as closed there: the fix item of a closed incident that has no file on `main` and no
claim (a false alarm, [docs/incidents.md](incidents.md#closing-one)); a conversation holding a
plan, a decision or an order about it stays, and nothing is added when `main` cannot be read.
Signal records older than `--signal-days` (default 180, at least 30) move to `archive/signals/`
unless their period is among their name's latest 12 (`docs/signals.md`). Reap also prints one
`held post` line per approved post that a send lock nobody finished, or a send hold, keeps from
going out; it only lists them and writes nothing about posts
([docs/publishing.md](publishing.md#the-send-lock)). `--dry-run` prints what it would do and
changes nothing.

### Errors

A command that fails prints `error: ...` on stderr and exits 1 (2 for a usage
error). An error the CLI did not word
itself (GitHub's answer, git's output, a file that could not be read) is printed as one line of at
most 1000 characters with no stack trace, and hidden characters in it are written as escapes
(`\u001b`, a line break as `\n`): the text is someone else's (decision 0074). Set
`LODESTAR_DEBUG=1` to print the stack after that line. Under the switch a line break inside the
message starts a line of its own; the bytes stay escaped.

### Malformed records

Only the CLI writes to the bus, but a hand edit or a bad merge can leave a file that does not parse
or has the wrong shape, or an entry git lists but cannot open (a gitlink with no object; reported
as `cannot be read`). File names are listed NUL-separated, so a name with a non-ASCII byte, a quote,
a tab or a newline is read like any other. The list functions for claims, presence, messages and review records
(`src/bus/malformed.ts`) skip such a file instead of throwing. Every command that skipped one says
so on stderr (`warning: skipped malformed bus record <path> (<why>)`), and `lodestar validate --bus`
reads the whole bus and fails with the list. Plain `validate` stays offline.

What one bad record stops depends on what it could have said. A malformed claim, message or review
record no longer stops `status`, `inbox`, `next` or the review gate of other PRs. A presence record
that parses and names its id (`agents/<id>.json` holding `"id": "<id>"`) but whose role cannot be
read makes that one id's role unknown (decision 0048): a command refuses only when it asks about
that id (a level, heading, spend control, order, plan decision, legal verdict, approval or claim by
it, or it acting as a human), or reads the whole list of humans. A presence file that does not parse
or names no id still stops every command that depends on a role or on the automation level (`next`,
`claim`, `autonomy`, `spend`, `heading`, ...); `status`, `inbox`, `heartbeat`, `release` and
`review status` keep working.

The rule for skipping: it never makes a check answer more permissively than refusing would. It
never changes who counts as a human or a reviewer or which automation level applies, and it never
opens a gate. So these cases stay closed:

- A review record that cannot be read might be a `request-changes` on the head. Nothing in a
  damaged record is taken on its word, neither its `sha` nor its file name: any skipped record
  under `reviews/pr-N/` keeps PR N from `SUCCESS`. The gate says `PENDING` and names the file until
  a human repairs or removes it; a new push does not clear it. Other PRs are not affected.
- An unreadable `request.json` reads as "no review requested" and keeps the gate `PENDING`.
  `review request` refuses to write over it: its author cannot be read, so a new request could
  change who the author is. A human repairs or removes it.
- Roles come from one list (`rolesOf` in `src/bus/agents.ts`). Who is human decides the automation
  level, the spend cap, the heading, plan approvals, orders and the publish and legal checks; who
  is a reviewer decides the plan check where it is `auto`. A skipped presence record that still
  shows its `id` and a known `role` keeps both, so nothing changes. One that does not could be a
  human whose settings would stop counting or a reviewer whose "Not yet" would vanish. A question about an id such a record may be about (its
  `id`, its file name's id, and `human` for `agents/human.json`) refuses with `cannot tell who is a
  human or a reviewer` and the file's path until it is repaired or removed; so does every reader
  that needs the whole list, and every role question while a presence file does not parse or names
  no id. No reader turns that refusal into "ignore this record" (decision 0048 lists each one).
- `autonomy check plan` never says `GO` while any message on the bus is unreadable: it might be a
  human's "Not yet", or a newer plan.
- A skipped claim still counts as held wherever work is handed out: `next` does not offer its item,
  dispatch does not launch a session for it and keeps counting it against the session limit (one
  session per file, whatever it names), and `claim` on it answers as it did before. It holds the
  item its file name gives (`claims/OPP-0001.json`) and the item its content gives (`"opp"`), since
  the two can differ. While a skipped claim file names no item at all (a truncated
  `claims/OPP-0001.tmp`, say), `next` offers nothing and dispatch neither launches nor frees a slot,
  both naming the file. `score` reads the item's claim by path, so a
  holder cannot score an item because their claim was skipped. `branches prune` deletes nothing
  while a claim is unreadable, since that claim may protect a branch.
- `reap` archives no message while any message record is unreadable: it could be a reply in any
  conversation, or an ask a human still has open. A claim that cannot be read still holds its item,
  so that item's fix is never a false alarm; while a claim file names no item or an incident record
  cannot be read, no fix counts as a false alarm. `report` says an item whose claim cannot be read
  is held (not unclaimed) and does not list it as next.
- `inbox --mark-read` does not move the read cursor while a message is unreadable: it may be
  addressed to you, and would never show as new once repaired.

Repair is by a human or an agent the human asks: fix or delete the named file on `lodestar-bus`.
