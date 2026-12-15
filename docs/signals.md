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
| `value` | yes | The number: 0 or more, written in plain decimal digits with at most 2 decimal places. At most 999999 unless the declaration raises the limit with `max_value` (see below), and never above 9999999. A value above 999999 must be a whole number. |
| `unit` | no | One of `count` (the default), `seconds`, `minutes`, `hours`, `days`, `percent`. |

That is the whole format. A batch file is a JSON array of such records:

```json
[
  { "name": "weekly-signups", "period": "2026-W50", "value": 120 },
  { "name": "checkout-wait", "period": "2026-W50", "value": 4.5, "unit": "minutes" }
]
```

A batch holds at most 200 records; a larger backfill is split into several calls. A batch is all
or nothing: one refused record and none is written. Recording the same name and
period again is a correction, and the latest write wins. Each record is one immutable file on the
bus, `signals/<name>/<stamp>-<agent>-<period>-<nnnn>.json`, holding the signal plus who recorded it
and when. `nnnn` counts the earlier writes of that name and period (`0000` for the first, `0001`
for its first correction), so two records never share a file, in one batch or across runs. A write
that would land on a file that already exists fails, with nothing written: a record is never
replaced or dropped quietly.

## What is refused, and why

The bus is a public branch and it is permanent. So the rules are strict, and they fail closed.

| Refused | Why |
|---|---|
| A name that is not declared in `lodestar.yaml` | The realistic leak is a job that loops over customers and mints one name per customer. A declared list puts every name through a reviewed pull request and the privacy check first. |
| Any key other than `name`, `period`, `value`, `unit` | There is no note, label, detail or dimension field, so free text has nothing to ride in. The CLI takes no other flag and no trailing text either. |
| A name with an `@`, a space or a capital | It is an email address or a sentence, not a slug. |
| A name shaped like an id: a UUID, four or more digits in a row, eight or more hex characters in a row | An id points at one person or one record. The check also runs with the hyphens removed, so `user-123-456` and a hex id split into groups are refused too. |
| A value that is a JSON string, has text after the digits (`12abc`), a sign, an exponent (`1e3`) or hex (`0x1F`) | Values are parsed strictly and never coerced. A "number" that carries text is text. |
| A value above the signal's limit: 999999 by default, or the name's `max_value` | A long number can be a phone number or a record id. No count needs that many digits unless its declaration says so, in a reviewed pull request. |
| A value above 9999999, whatever the declaration says | Seven digits is the most any signal can carry. A nine-digit national id or account number and a ten-digit phone number never fit. |
| A value with more than 2 decimal places, a value above 999999 with any decimals, or one written `-0` | Digits after the point can carry an id as well as digits before it. |
| A period that is not a real day, ISO week or month | So "the previous period" always means something. |
| A second granularity for a name | A name recorded by week stays by week. The change is only ever between like periods. |

No refusal repeats what it refused. The message says which record (by position) and which rule,
never the name, key or value, so a public job log does not become the leak. Malformed files on the
bus are counted and skipped when read, never quoted, and never take the report down.

These rules are the same on every way in: the flags, a `--file` batch, and the code path under
both.

**The value is the one place a number can still carry an id.** It has to be a number, and a short
id is a number too: nothing can tell a count of 48213 from a record id of 48213. So the validation
bounds the value and promises nothing more. Exactly what it does:

- By default a value is at most 999999 with at most two decimal places: six digits, or eight when
  both decimal places are used (`86753.09` is accepted).
- A name with a raised `max_value` takes whole numbers up to that limit, and no declaration can
  raise it past 9999999: seven digits. Above 999999 no decimals are allowed, so a raised limit
  never holds more than seven digits.
- So no signal can carry a number of nine digits or more: a full phone number, a card number, a
  nine-digit national id or account number is refused on every path, whatever `lodestar.yaml` says.

What it does not do: prove that a number inside those bounds is a count. An id of eight digits or
fewer fits (a short customer number, a seven-digit local phone number on a raised limit, a longer
id cut into pieces across several records). The control for that is the review of `lodestar.yaml`:
whoever reviews a new name or a higher `max_value` checks that the name counts many things and
that the count really reaches that size. Raise `max_value` only as far as the count needs.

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
  page-views: { max_value: 5000000 }
```

`name: {}` declares a signal with no thresholds. All four thresholds are optional:

| Threshold | Flags the signal when |
|---|---|
| `min` | the latest value is below it |
| `max` | the latest value is above it |
| `drop_pct` | the value fell by at least this percentage since the previous period (above 0, at most 100) |
| `rise_pct` | the value rose by at least this percentage since the previous period |

One more key is not a threshold but a limit on the value itself:

| Limit | What it does |
|---|---|
| `max_value` | The most a recorded value may be for this name: a whole number from 1 to 9999999 (seven digits; `validate` refuses more). Without it the limit is 999999. Values above 999999 must be whole numbers. A higher value is refused, not flagged, and a record above the limit that is already on the bus is never shown. `min` and `max` cannot be above it. |

`lodestar validate` fails on a bad block: an unknown key, a limit out of range, a name that would
be refused, or more than 100 names. Names are public the moment they are declared. Use generic ones
(`weekly-signups`), never the name of a private product, a client or a person
([privacy.md](privacy.md)).

## In the report

`lodestar report` gets a **Signals** section, flagged or quiet signals first:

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
- A signal whose job has gone quiet says so on its line and under **To watch** (next section).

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
3. **The names declared** in `lodestar.yaml` on the branch it checks out. Check out `main`: the
   declared list and its limits are only as reviewed as the branch the job reads them from.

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

## A signal whose job has gone quiet

A declared signal that stops being recorded would keep showing its last value as if it were
current. So the report and `signal list` mark it:

```
- weekly-signups: 120 for 2026-W49, -30 (-20.0%) since 2026-W48 · QUIET: no period since 2026-W49, 2026-W50 is overdue (1 missed)
```

and the report adds one line under **To watch**: `signal weekly-signups: quiet, no period since 2026-W49`.

The rule, all in UTC: take the signal's latest period. The job owes the next one. The signal is
quiet from the end of that next period plus a grace, and not before:

| Granularity | Grace | Latest period | Quiet from |
|---|---|---|---|
| day | 1 day | `2026-12-10` | 2026-12-13 00:00 UTC |
| week | 2 days | `2026-W49` (week 50 ends on Sunday 13 December) | 2026-12-16 00:00 UTC |
| month | 3 days | `2026-10` | 2026-12-04 00:00 UTC |

- The grace covers a job that records a finished period shortly after it ends. It is fixed per
  granularity; there is no setting for it.
- `missed` is the number of periods after the latest one whose end has passed. The grace is not
  counted in it.
- A latest period that is current or in the future is never quiet. A declared signal with no
  record at all is not quiet either: it stays under `not recorded yet`.
- A job that skips periods by design, such as one that records on weekdays only, reads as quiet
  over the gap (from Monday 00:00 UTC until Monday's count arrives). Record a 0 for the days it
  skips, or use a weekly signal.
- Quiet is worked out when the report or the list is read. It writes nothing: no event, no
  message, no backlog item. It is not a flag either, so `flags` and the warning event that
  `signal record` logs never depend on the clock.
- In `signal list --json`, a quiet signal carries `"quiet": { "expected": "2026-W50", "missed": 1 }`
  in `latest`; a signal that is not quiet has no `quiet` key.

## Old records

Records are never deleted, but `lodestar reap` moves old ones out of the way, to
`archive/signals/<name>/<id>.json` on the bus, byte for byte. A record moves only when both hold:

- it was recorded more than `--signal-days` ago (default 180; a whole number, at least 30, so the
  30 days intake reads by default are never cut), and
- its period is not among its name's latest 12 periods.

So for a daily signal the age decides, and for a monthly one the 12 periods do. The periods are
counted in the granularity the name keeps, and a kept period keeps every write of it, corrections
included. A reap never changes what a name shows: its latest value, previous period, change and
granularity are the same before and after. Where a move would change one of them, the record
stays: a name's first record stays when the oldest record left would otherwise be of another
granularity, and nothing of a name moves when its view would differ (possible only when records
above the name's limit sit among its latest periods).

- It applies to every well-formed record, whether or not the name is still declared. A malformed
  file is never moved; it stays where it is and stays counted as skipped.
- Archived records leave the report, `signal list` and intake: `signal list --json --since N`
  returns only what is still under `signals/`.
- A correction of a period that was already archived is taken as a first write of that period.
- `lodestar reap --dry-run` prints how many records would move and writes nothing. The signal
  step is its own commit on the bus, after the claims and the messages; if it fails, those two
  are already done and stay.
- If the `signals:` block cannot be read, reap leaves the signal records alone and says so.

## Reading signals (intake)

The intake skill (`.claude/skills/opportunity-buddy/SKILL.md`) reads recent signals as one of its
sources, with:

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
    { "id": "20261214T053002114Z-signals-bot-2026-W50-0000", "name": "weekly-signups", "period": "2026-W50", "value": 120,
      "by": "signals-bot", "at": "2026-12-14T05:30:02.114Z" }
  ],
  "skipped": 0
}
```

- `latest`: one entry per declared signal that has a value, flagged or quiet first. A non-empty
  `flags`, a `quiet` key or a falling `change` is what an intake turns into a candidate item.
- `records`: every record written in the last `--since` days (default 30), oldest first, declared
  names only.
- `skipped`: how many malformed files were left out.

In code, the same data comes from `readSignals`, `recentSignals` and `assessSignals` in
`src/signals/signals.ts`.

## What it does not do

- Count anything. The product computes its own aggregates.
- Create backlog items by itself. A flagged signal is shown; turning it into an item is intake's job.
- Draw charts, or delete old records (`lodestar reap` archives them, see above).
- Let a name set its own grace or cadence for the quiet rule.
- Recognise personal data in general. It refuses a name shaped like an email address or an id, it
  bounds the value (it cannot tell a small id from a count), and it has no field for anything else.

Design choices are in [decision 0014](decisions/0014-signals-counts-only.md).
