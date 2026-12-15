# Signals: product counts that reach the backlog

A report that only counts code shipped cannot say whether customers are being served. A signal is
the smallest thing that can: **a named count for a period**. "120 sign-ups in week 50." "4.5
minutes median wait on 14 December." A product's scheduled job or CI step records it, the report
shows the latest value and the change, a threshold flags it, and intake can turn a falling count
into a scored item.

A signal is always an aggregate. It is never a record about a person, and the format gives a
person nowhere to appear.

```bash
npx lodestar signal record --name weekly-signups --period 2026-W50 --value 120
npx lodestar signal record --file counts.json      # a batch; "-" reads stdin
npx lodestar signal list                           # latest value, change and flags per signal
npx lodestar signal list --json --since 30         # the read path for intake
```

## The format

| Field | Required | What it holds |
|---|---|---|
| `name` | yes | Which count this is. A lowercase slug (`weekly-signups`), at most 48 characters, letters and digits in up to five groups joined by hyphens, starting with a letter. It must be declared under `signals:` in `lodestar.yaml`. |
| `period` | yes | The period the number covers: a day `2026-12-14`, an ISO week `2026-W50` or a month `2026-12`. It must exist: `2026-02-30` and `2026-W54` are refused. |
| `value` | yes | The number: 0 or more, at most 1e15, written in plain decimal digits. |
| `unit` | no | One of `count` (the default), `seconds`, `minutes`, `hours`, `days`, `percent`. |

That is the whole format. A batch file is a JSON array of such records:

```json
[
  { "name": "weekly-signups", "period": "2026-W50", "value": 120 },
  { "name": "checkout-wait", "period": "2026-W50", "value": 4.5, "unit": "minutes" }
]
```

A batch is all or nothing: one refused record and none is written. Recording the same name and
period again is a correction, and the latest write wins. Each record is one immutable file on the
bus, `signals/<name>/<stamp>-<agent>-<hex>.json`, holding the signal plus who recorded it and when.

## What is refused, and why

The bus is a public branch and it is permanent. So the rules are strict, and they fail closed.

| Refused | Why |
|---|---|
| A name that is not declared in `lodestar.yaml` | The realistic leak is a job that loops over customers and mints one name per customer. A declared list puts every name through a reviewed pull request and the privacy check first. |
| Any key other than `name`, `period`, `value`, `unit` | There is no note, label, detail or dimension field, so free text has nothing to ride in. The CLI takes no other flag and no trailing text either. |
| A name with an `@`, a space or a capital | It is an email address or a sentence, not a slug. |
| A name shaped like an id: a UUID, four or more digits in a row, eight or more hex characters in a row | An id points at one person or one record. The check also runs with the hyphens removed, so `user-123-456` and a hex id split into groups are refused too. |
| A value that is a JSON string, has text after the digits (`12abc`), a sign, an exponent (`1e3`) or hex (`0x1F`) | Values are parsed strictly and never coerced. A "number" that carries text is text. |
| A period that is not a real day, ISO week or month | So "the previous period" always means something. |
| A second granularity for a name | A name recorded by week stays by week. The change is only ever between like periods. |

No refusal repeats what it refused. The message says which record (by position) and which rule,
never the name, key or value, so a public job log does not become the leak. Malformed files on the
bus are counted and skipped when read, never quoted, and never take the report down.

**The pattern checks are a backstop, not a proof.** Someone determined can still spell a person
into a slug. The real controls are the closed shape (a number and nothing else) and the declared
list, which a reviewer reads. When you declare a name, ask: does it count many things, or point at
one?

## Declaring signals and thresholds

In `lodestar.yaml`, on `main`, by pull request:

```yaml
signals:
  weekly-signups: { min: 20, drop_pct: 30 }
  checkout-wait: { max: 10, rise_pct: 50 }
  active-accounts: {}
```

`name: {}` declares a signal with no thresholds. All four thresholds are optional:

| Threshold | Flags the signal when |
|---|---|
| `min` | the latest value is below it |
| `max` | the latest value is above it |
| `drop_pct` | the value fell by at least this percentage since the previous period (above 0, at most 100) |
| `rise_pct` | the value rose by at least this percentage since the previous period |

`lodestar validate` fails on a bad block: an unknown threshold, a name that would be refused, or
more than 100 names. Names are public the moment they are declared. Use generic ones
(`weekly-signups`), never the name of a private product, a client or a person
([privacy.md](privacy.md)).

## In the report

`lodestar report` gets a **Signals** section, flagged signals first:

```
**Signals**
- checkout-wait: 12 minutes for 2026-W50, +6 minutes (+100.0%) since 2026-W49 · FLAGGED: above the maximum of 10
- weekly-signups: 120 for 2026-W50, -30 (-20.0%) since 2026-W49
- active-accounts: 40 for 2026-W50, no earlier period to compare
```

- The latest value is the one for the latest period, not the last one written.
- The change is against the previous period that has a value, and the line names that period. With
  one period there is no change to show, and the report says so instead of showing a zero.
- Periods recorded in different units are not compared.
- A flagged signal is also listed under **To watch**.

When a signal turns flagged, `signal record` logs one `warning` event in the business theater, so
the Observatory shows it. Its text is the name and the numbers, nothing else. It is logged once per
crossing: not again while the signal stays flagged, and not again when a flagged period is
corrected.

## Recording from a scheduled job

The product owns the counting. Its job computes the aggregates from its own data, then calls
`signal record` in a checkout of the repo that has the bus. The job needs three things:

1. **An identity that is not a human.** Set `LODESTAR_AGENT` to a bot id such as `signals-bot` and
   `LODESTAR_ROLE=builder`. Never give a job a human role: a human identity can approve plans and
   posts. The bot's id is public: it is in every record's file name.
2. **Push rights to the bus branch, and nothing more.** Give the job's token the narrowest write
   scope that works: contents write on this one repository. It does not need issues, pull
   requests, workflows or any other repository.
3. **The names declared** in `lodestar.yaml` on the branch it checks out.

A GitHub Actions example:

```yaml
name: signals
on:
  schedule:
    - cron: '30 5 * * 1'      # Mondays, before the morning report
permissions:
  contents: write             # push to the bus branch; nothing else
jobs:
  record:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      # The product's own step: it prints a JSON array of { name, period, value }. Counts only.
      - run: node tools/weekly-counts.mjs > counts.json
      - run: npx lodestar signal record --file counts.json
        env:
          LODESTAR_AGENT: signals-bot
          LODESTAR_ROLE: builder
```

Or from cron, in the project's checkout:

```bash
30 5 * * 1  cd /srv/acme-tea && node tools/weekly-counts.mjs | LODESTAR_AGENT=signals-bot LODESTAR_ROLE=builder npx lodestar signal record --file -
```

Building the counts step inside a product is that product's own work. Keep it to aggregates at the
source: the safest row is the one that never leaves the product.

## Reading signals (intake)

The intake skill is not built yet (OPP-0007). Its read path exists and is tested on its own:

```bash
npx lodestar signal list --json --since 30
```

```json
{
  "declared": ["active-accounts", "checkout-wait", "weekly-signups"],
  "latest": [
    { "name": "weekly-signups", "period": "2026-W50", "value": 120, "at": "2026-12-14T05:30:02.114Z",
      "previous": { "period": "2026-W49", "value": 150 }, "change": -30, "changePct": -20, "flags": [] }
  ],
  "records": [
    { "id": "20261214T053002114Z-signals-bot-4c1e", "name": "weekly-signups", "period": "2026-W50", "value": 120,
      "by": "signals-bot", "at": "2026-12-14T05:30:02.114Z" }
  ],
  "skipped": 0
}
```

- `latest`: one entry per declared signal that has a value, flagged first. A non-empty `flags`
  or a falling `change` is what an intake turns into a candidate item.
- `records`: every record written in the last `--since` days (default 30), oldest first, declared
  names only.
- `skipped`: how many malformed files were left out.

In code, the same data comes from `readSignals`, `recentSignals` and `assessSignals` in
`src/signals/signals.ts`.

## What it does not do

- Count anything. The product computes its own aggregates.
- Create backlog items by itself. A flagged signal is shown; turning it into an item is intake's job.
- Draw charts, or prune old records.
- Recognise personal data in general. It refuses what is shaped like an email address or an id,
  and it has no field for anything else.

Design choices are in [decision 0013](decisions/0013-signals-counts-only.md).
