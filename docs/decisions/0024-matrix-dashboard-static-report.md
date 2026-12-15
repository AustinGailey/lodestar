# 0024: The Matrix dashboard is a static report, separate from the Observatory

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0014
- **Decided by:** the builder, on a plan the plan reviewer approved with twelve binding conditions
  (the item is `agent+review`). An independent review checks it at the gate, and the human looks at
  the page before it merges.

## Context
The matrix can be read in the terminal (`rank`, `graph`, `velocity`, `sprint burndown`) and watched
live in the Observatory. Neither is something to hand to a person who has no checkout: the terminal
output is text for one command at a time, and the Observatory is a local server for giving orders.
OPP-0014 asks for a shareable view: one page with the ranked matrix, the dependency map, the
burndown, the velocity trend, and agents and claims, that works at phone width.

Other docs already call the Observatory "the dashboard", so the name needed care, and a page that
is passed around must not carry what the repo keeps to itself.

## Decision
1. **A second page, not a section of the Observatory.** `lodestar dashboard --out FILE` writes the
   static Matrix dashboard, a planning report. It imports nothing from `src/warroom` and changes
   nothing there. The help line and `docs/dashboard.md` say which page is which. The Observatory's
   `--out` snapshot stays what it is: an operations snapshot with no ranking, map, burndown or trend.
2. **One self-contained file with no script.** Inline CSS, HTML and SVG only. No script, no event
   handler, no `style=` attribute, no link other than `#anchors`, no request. A
   Content-Security-Policy meta tag (`default-src 'none'; style-src 'unsafe-inline'; base-uri
   'none'; form-action 'none'`) makes the browser enforce it. So sorting, filters and hover
   tooltips are out; each chart has a table under it instead.
3. **Hand-drawn SVG, not Mermaid.** Mermaid needs a script and a renderer; `lodestar graph` keeps
   emitting it for documents that have one. The dashboard draws the same data itself:
   `buildGraph()` was extracted from `renderGraph` (a golden test, committed first, holds the
   Mermaid output byte-identical) and both draw from it, with one shared pillar color map. The
   layout is a small deterministic layered one with boxes of one size: waypoints for arrows that
   span several layers, barycenter ordering to cut crossings, and right-angled arrows that run
   only in the gutters between layers, so none passes behind a box. It picks the first of left to
   right or top to bottom, and of three box widths, that fits the card on a 1280px screen. The map
   draws only items that have a dependency arrow and states how many open items it leaves to the
   table.
4. **Charts in percentages across, pixels down.** Without script a chart cannot measure itself, and
   a scaled `viewBox` shrinks its text on a phone. So the burndown and velocity charts place marks
   by percentage of the width and keep text at a fixed size; the map keeps its natural size, in a
   scroll region for when it is wider than the screen. The ranked matrix folds its rows past the
   fifteenth into a `<details>` element, which needs no script; on a screen wider than a phone the
   stylesheet opens that fold where the browser lets CSS do so (`::details-content`), and elsewhere
   the reader opens it with one tap.
5. **One path for every string.** The page is built with a template tag that cleans and escapes
   every value (`clean()` then `esc()`), in HTML text, attributes and SVG alike. Ids used in `id=`
   and anchors are reduced to `[A-Za-z0-9_-]`. The stylesheet is a constant.
6. **What may leave the repo is decided in the model.** Only item id, title, pillar, type, status,
   estimate, WSJF, dependencies and milestone; the sprint's id, days, goal and points; and agent
   label, role, holdings and coarse ages. Never notes, a human decision, the sprint's decision
   block, summaries, sources, branches, paths, commits or addresses. A human is shown as "human",
   an id with an `@` by its role. With a private-names list, titles, goals, milestones and agent
   ids are masked; if the list cannot be read, that text is left out (fail closed).
7. **One `now`.** Every time-relative value (claim age, stale, last seen, live) comes from one
   instant: the end of the `--date` day, or the wall clock without it. Ages are coarse and only the
   day is printed, so `--date` gives a byte-identical file. "Live" means seen within the claim TTL.
8. **Missing inputs give a note, not a failure.** Bus unreachable or `--no-bus`, no sprint, a
   shallow clone or unreadable history: the page is still written, exit 0, with one line in place
   of the part that could not be made.
9. **No new dependency.** The screenshots a human reviews are made with a browser outside the repo;
   no browser package and no screenshot script is committed.

## Consequences
- A person without a checkout can be sent one file that opens anywhere, offline, and cannot run
  anything or call out.
- There are now two things a reader might call "the dashboard". The docs for this one say so in
  their first paragraph; rewording the older docs is left to its own item.
- No interactivity: no sorting, filtering, search or tooltips. If they are wanted, they are new
  items and would need this decision revisited, since each needs script.
- A dependency map too deep and too wide to fit either way scrolls sideways inside its frame, and
  on a phone the map nearly always does. Arrows out of one item share a trunk, so where trunks
  meet at a box the reader follows a line rather than seeing each arrow apart.
- Text is never measured (no script, no font metrics): a title on the map is wrapped by counting
  characters against a cautious width, so a line can end early, and is cut after two lines.
- A link from the map to a folded row opens the fold only in browsers that open `<details>` for a
  link target; in others the reader opens it first.
- The page is a snapshot. Hosting it, refreshing it or publishing it on a schedule is not built.
