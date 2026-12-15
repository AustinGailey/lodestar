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
same check failing after its incident was closed opens a new incident.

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

```bash
npx lodestar incident list            # open incidents (--all: closed too, --json)
npx lodestar next                     # the fix item is first
npx lodestar claim OPP-0061           # writes matrix/opportunities/OPP-0061.yaml: commit it on your branch
```

## Closing one

```bash
npx lodestar incident close INC-20261215-uptime --resolution "Rolled back the bad deploy" --owner ops --due 2026-12-20
```

This records the resolution on the bus and writes the write-up, `docs/incidents/<date>-<check>.md`,
from [`docs/incidents/TEMPLATE.md`](incidents/TEMPLATE.md) (a built-in copy is used where a repo
has none). The owner defaults to whoever closes it and the due date to five days later. Commit the
file in a PR, usually the one that carries the fix; the owner fills in what happened, the cause
and the follow-ups. `--check uptime` closes the open incident for that check without its id.
Closing an incident that is already closed changes nothing.

## The morning log

`lodestar report` lists every open incident once under **To watch**, first, with how long it has
been open and who holds the fix. It reads the incident records, so nobody posts an event by hand,
and an incident stays on the log for as long as it is open, however old.

## Out of scope

Rollback tokens and production log access are each product's own call.
