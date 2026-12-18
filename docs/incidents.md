# Incidents

A failed uptime or journey check used to email whoever watches the repo and nothing else. Now the
failing job tells the bus, so agents hear of it at once, the fix jumps the queue, the human gets
one message, and the write-up has an owner and a due date (decision
[0013](decisions/0013-incidents-jump-the-queue.md)).

## What happens

```
check fails ──► lodestar incident open ──► bus: incident record + fix item + ops event + ONE message to the human
                                           │
agents ◄── lodestar next (fix item first) ─┘
   │  lodestar claim OPP-XXXX   (writes the fix item's yaml on the claimant's checkout)
   │  fix, PR, review gate, merge
   └► lodestar incident close INC-... --resolution "..."  ──► docs/incidents/<date>-<check>.md (owner, due date)
```

## Opening one

```bash
npx lodestar incident open --check uptime --url https://github.com/acme/app/actions/runs/123 "homepage returned 503"
```

In one bus transaction this writes:

- the **incident record** (`incidents/INC-<date>-<check>.json` on the bus);
- a **scored fix item**, with its id reserved in the same transaction. The whole item lives in the
  incident record, because `main` only changes by PR: `lodestar next` offers it first straight
  from the bus, and `lodestar claim` writes its yaml on the claimant's checkout to commit on their
  branch;
- an **ops event** with severity `incident`, for the Observatory;
- **one `blocker` message to the human** saying what failed and the single action open to them.
  Where agents pick their own work that action is calling off a false alarm; where a human assigns
  work it is sending the `order` that puts an agent on the fix.

It is safe to call again. While an incident for the same check is open, a repeat call attaches to
it: a new run url is added to the record, and no second item, event or message is written. The
record keeps the first run and the nine most recent ones, and counts them all (`runs`). The same
check failing after its incident was closed opens a new incident.

**What it accepts.** The text a caller passes ends up in front of a human and in a matrix item, so
it is held tight, and anything else is refused before the bus is touched:

- `--check` is a slug: letters, digits, `.`, `_` and `-`, starting with a letter or a digit, at
  most 64 characters (`uptime`, `journey-checkout`). No spaces, quotes or shell characters.
- `--url` is an http(s) address of at most 500 characters, with no spaces, quotes, backticks,
  backslashes or any of `< > $ ( ) { } | ;`.
- The detail is at most 1000 characters; the run url carries the rest.

Every command the message suggests is built from the tool's own ids (the item id and the incident
id). The check name, the url and the detail are never part of a command, and the detail is quoted
as the reporter's words: paste the commands, read the rest.

**Who may call it.** A CI job has no session, so an identity the bus has not seen is registered on
the first call, as a `builder` only. With `LODESTAR_ROLE=human` or `reviewer` on an unregistered
id the command refuses: those roles register themselves with `lodestar hello`.

The command only talks to the bus. It sends no email and posts nothing publicly.

## From a workflow

Add a step that runs when the check fails. The job needs to push to the `lodestar-bus` branch, so
it needs `contents: write`, and an identity for the bus:

```yaml
name: uptime
on:
  schedule:
    - cron: '*/10 * * * *'
permissions:
  contents: write   # the incident step writes to the lodestar-bus branch
jobs:
  uptime:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: main
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - name: Check the site answers
        run: curl --fail --silent --show-error --max-time 20 "$SITE_URL" > /dev/null
        env:
          SITE_URL: ${{ vars.SITE_URL }}
      - name: Tell the bus
        if: failure()
        env:
          LODESTAR_AGENT: ci-uptime
          LODESTAR_ROLE: builder
        run: >
          npx lodestar incident open --check uptime
          --url "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
```

A journey job is the same with its own name, for example `--check journey-checkout`. Every run
that fails while the incident is open adds its url to the one incident.

## Working it

`lodestar next` lists the fix item of every open incident ahead of everything else, marked
`incident`, until the incident is closed. What does not change: the `work` check still decides
whether an agent may claim on its own (where a human assigns work, wait for the `order`), the item
must be unclaimed, and a human can keep it from jumping the queue by listing it under the
heading's `exclude`, or close it for good with `status: rejected`.

**The spend cap still applies.** An incident's fix is a pickup like any other, so while the weekly
spend cap has paused pickup ([docs/autonomy.md](autonomy.md#spend-and-the-weekly-cap)) `lodestar
next` offers nothing, the fix included, and `lodestar claim` refuses it. Jumping the queue changes
the order of what is offered, not whether anything is. Only a human lifts the pause, so an
incident opened while it is in force says so in its one message, and names `lodestar spend resume`
as the one action open to the human; the log shows the fix as unclaimed because pickup is paused.
A claim already held continues, and a human may claim the fix themselves.

```bash
npx lodestar incident list            # open incidents (--all: closed too, --json)
npx lodestar next                     # the fix item is first
npx lodestar claim OPP-0061           # writes matrix/opportunities/OPP-0061.yaml: commit it on your branch
```

**What you may see.** Two answers look like trouble for a fix item and are not:

- `lodestar autonomy check plan --opp OPP-XXXX` prints
  `WAIT (plan: human, level guided): no plan yet: …` (with this repo's own mode and level), with
  how to post one, at every automation level. That check reads the item's thread for a plan and
  never looks at the item itself. A fix item is `autonomous`, so it needs no plan: ignore the
  answer. The checks that apply to it are `work` and `select`.
- `lodestar heading set --include OPP-XXXX` or `--exclude OPP-XXXX`, and `lodestar heading show`
  after it, print `warning: not in the matrix on this checkout: OPP-XXXX` while the fix item
  lives only on the bus. The heading is recorded all the same and `--exclude` applies: `lodestar
  next` stops offering the fix. `--include` changes nothing, since the fix is first already. The
  warning goes away on a checkout that has the item's yaml, which the claimant's PR adds.

## Closing one

```bash
npx lodestar incident close INC-20261215-uptime --resolution "Rolled back the bad deploy" --owner ops --due 2026-12-20
```

This records the resolution on the bus and writes the write-up, `docs/incidents/<date>-<check>.md`,
from [`docs/incidents/TEMPLATE.md`](incidents/TEMPLATE.md) (a built-in copy is used where a repo
has none). The owner defaults to whoever closes it and the due date to five days later. Commit the
file in a PR, usually the one that carries the fix; the owner fills in what happened, the cause
and the follow-ups. `--check uptime` closes the open incident for that check without its id.
Closing an incident that is already closed changes nothing. The write-up location always comes from
the incident id, and a record whose id is not a plain incident id is refused.

Closing also closes what the incident asked of the human: the same bus transaction answers the
`blocker` message with the resolution, and the log and the Observatory stop listing that blocker
whoever closed it. This holds for a false alarm too, whose fix item never reaches `main`.

**A false alarm's thread.** `lodestar reap` archives a conversation once the item it is about is
closed on `main`, and a false alarm's fix item never gets there. So the fix item of a closed
incident also counts as closed for the archive when it has no file on `main` and nobody holds a
claim on it, live or stale. The rest of the rule is unchanged: the whole conversation is older
than `--archive-days` (30 days after the closing answer at the earliest) and holds no ask a human
still has open. A conversation with a plan, a decision or an order about the fix item stays, as
those are what `lodestar autonomy check` reads. When `main` cannot be read, none of this applies.

## The morning log

`lodestar report` lists every open incident once under **To watch**, first, with how long it has
been open and who holds the fix. It says "held by" only while the claim is live or a human holds
it (a human's claim is never stale, decision 0043). A stale agent claim is reported as stale, with the command that takes it over (`lodestar
claim OPP-XXXX --steal`); one that carries a human decision is shown as held for that decision,
with how long it has had no heartbeat. It reads the incident records, so nobody posts an event by
hand, and an incident stays on the log for as long as it is open, however old.

Once closed, an incident is neither under **Needs you** nor under **To watch**. The log covering
the time it was closed lists it once under **Incidents closed**, with the resolution and who owes
the write-up by when.

## Out of scope

Rollback tokens and production log access are each product's own call.
