# The Matrix dashboard

`lodestar dashboard --out FILE` writes the static Matrix dashboard: one self-contained HTML page
you can open, print or send to someone. It is a planning report, a picture of the Opportunity
Matrix on one day, and it is not the [Observatory](observatory.md). The Observatory is the live
operations view that a human gives commands from; this page is read-only, has no script, never
updates itself and shares no code with it.

```bash
npx lodestar dashboard --out dashboard.html                     # today, from this checkout and the bus
npx lodestar dashboard --out dashboard.html --date 2027-01-04   # a fixed day: same inputs, same file
npx lodestar dashboard --out dashboard.html --sprint SPRINT-02 --weeks 12 --no-bus
```

| Flag | Meaning |
|---|---|
| `--out FILE` | Required. The HTML file to write. Nothing else is written. An existing file is overwritten without asking (a symlink is followed); a folder, or a path whose folder does not exist, is an `error:` and nothing is written. |
| `--date YYYY-MM-DD` | The day the page is for (UTC). Default: today. |
| `--sprint SPRINT-NN` | Which sprint's burndown to show. Default: the highest-numbered one. |
| `--weeks N` | How many weeks the velocity trend covers, 1 to 104. Default: 8. |
| `--no-bus` | Do not read the bus. Claims and agents are then not shown. |

## Which page to use

| You want to | Use |
|---|---|
| See what is going on right now and give orders | `lodestar observatory` ([docs](observatory.md)) |
| Share or print where the backlog stands: ranking, dependencies, burndown, pace | `lodestar dashboard --out FILE` |
| Paste the dependency map into a document that renders Mermaid | `lodestar graph` |

## What is on the page

In this order:

- **Key numbers**: open items, ready items, claimed items, estimated velocity (one decimal), sprint
  points remaining.
- **Ranked matrix**: every open item by WSJF, with status, estimate, readiness and holder, under a
  legend of the pillars and statuses. The first 15 rows are always shown. With 19 rows or more the
  rest sit in a fold ("Show the other 12 items, ranks 16 to 27"), a plain `<details>` element: on a
  phone the reader taps it open; on a wider screen, and in print, the stylesheet opens it where the
  browser allows, and the two parts read as one table.
- **Dependency map**: the same items as `lodestar graph`, but only those with at least one dependency
  arrow. The page says how many open items have none and points to the table. The pillar colors are
  the ones `graph` uses. An arrow runs from a dependency to the item that needs it (A → B: B depends
  on A); it is thick and colored while A is not done. Arrows are drawn with right angles in the
  gutters between the boxes and never behind a box; arrows out of one item leave as one trunk.
  Finished items are muted boxes. A claimed item has the accent border and a "claimed" tag ("stale"
  once an agent's claim has gone stale; a person's claim never does), and still shows its status,
  its WSJF and "blocked". A title takes up to two lines. The map is laid out left to right, or top
  to bottom when that is what fits the card on a 1280px screen; one that fits neither way keeps its
  size and scrolls inside its frame.
- **Sprint burndown**: points remaining at the end of each day against the ideal line, read from git
  history exactly as `lodestar sprint burndown` reads it. The sprint's goal is shown. With no sprint
  to chart there is one line saying why instead of an empty chart.
- **Velocity trend**: actual points finished per week, with the average named at the right edge. An
  estimate of pace, never a promise. When one week towers over the rest (more than twice the
  average and twice the next-tallest week), the axis stops there and that bar is drawn cut off with
  its value written above it, so the other weeks stay readable. A value is written above a bar only
  where it has room: on a narrow phone, or past 12 weeks, some bars carry no number so that two
  values never run together. The table has every number.
- **Agents and claims**: who is registered, who is live, and what each one holds.

Status is never shown by color alone: every status has its word and its own border style, and the
legends sit with the table and the map they explain. Each chart has a table with the same numbers.

## What the words mean

- **Live** means seen within the claim TTL: the agent's last sign of life on the bus is no older than
  the time after which a claim goes stale (24 hours unless `LODESTAR_CLAIM_TTL_HOURS` says otherwise).
- **Stale** is an agent's claim whose last heartbeat is older than that. A claim held by a person
  (a human identity, as `humansOf` reads them) is never stale: people do not heartbeat, so their
  claim holds until they release it (decision 0043). When a holder's role cannot be read, its claim
  is not marked stale either, since it may be a person's; the page still builds.
- **Ages** are coarse on purpose: "under 1 hour", then whole hours up to two days, then whole days.
- One instant drives all of them. With `--date` it is the end of that day (UTC) and nothing else, so
  running the command twice on the same checkout and bus gives a byte-identical file. Without
  `--date` the wall clock is used. Either way the page prints the day and never a time of day.

## When something cannot be read

The command still exits 0 and writes the page, with one line in place of what is missing:

- The bus is unreachable, or `--no-bus`: "Bus not read; claims and agents not shown".
- No sprint file, an invalid one, a clone that is shallow, or history that cannot be read: a note
  instead of the burndown chart. (A shallow clone would give wrong finish days, so no chart is drawn.)

## What the page never holds

The page is made to be passed around, so it holds only: item id, title, pillar, type, status,
estimate, WSJF, dependencies and milestone; the sprint's id, days, goal and points; and for each
agent a label, a role, what it holds and coarse ages.

It never holds: summaries, sources, acceptance text, rationale or actuals notes; claim notes or a
recorded human decision; agent notes; a sprint's decision block (who accepted it and their note);
message bodies; repository or file paths, remote URLs, branch names, commit hashes, the portfolio
index or anything from the environment. A dependency on another project's item is counted ("1 item
in another project") and that project is not named.

People: an agent whose role is `human` is shown as "human" ("human 1", "human 2" when there are
several), never by id. Any id with an `@` in it is shown by its role. Other agent ids are shown as
they are.

Private names ([privacy.md](privacy.md)): when a private-names list is configured, titles, goals,
milestones and agent ids pass through the same masking the privacy guard uses. When the list is
configured but cannot be read, the command fails closed: that text is left out of the page
altogether (titles read "(title withheld)") and a warning goes to stderr.

## How it is built to be safe to open

- No script at all, no event handlers, no `style=` attributes, and no links other than `#anchors`
  within the page.
- A Content-Security-Policy in the page allows inline CSS and nothing else:
  `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`.
- No request of any kind: no CDN, font, image or stylesheet is fetched.
- Every matrix, sprint and bus string goes through one path, `clean()` then `esc()`
  (`src/dashboard/text.ts`), whether it lands in HTML text, an attribute or SVG text.

## Phone and accessibility

At 320px and up the page is a single column and never scrolls sideways: numbers with their units,
titles, goals, milestones and agent ids wrap, even one long unbroken word. The table keeps its key
columns and repeats the rest in a line under each item; the dependency map keeps its natural size
and scrolls inside its own labelled, keyboard-focusable region. Body text is 16px at every width.
Light and dark follow the system setting, and both palettes meet WCAG AA contrast (a test computes
the ratios). Each chart and the map is an image with a title and a description for screen readers.

## Not part of it

Serving or hosting the page, live refresh, sorting, filters or search, a portfolio view across
projects, a message feed and PDF export are all out of scope. See
[decision 0024](decisions/0024-matrix-dashboard-static-report.md).
