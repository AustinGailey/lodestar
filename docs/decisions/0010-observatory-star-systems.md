# 0010: The Observatory's sky: a star per project, a planet per category

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0039
- **Decided by:** the human (Austin), on decision cards and in the project chat. The **Decisions**
  section is his. Everything after the divider is builder-8047's design.
- **Builds on:** 0011 (three.js, the vendor route, the 2D fallback). Replaces 0011's layout of
  items as stars in four fixed sectors.

## Decisions
After the first 3D draft he asked to plan the redesign with him, and chose:

1. **A star stands for a project.** ("Each project is a star system.")
2. **The sky is divided by business:** one constellation per venture.
3. **Inside a system, the AI is the star and each category of the project's work is a planet.**
   ("maybe AI as the star and planets for each category for the project?")
4. **Each project names its own planets.**
5. After clicking through wireframes: build it fully, at much higher quality, with more in it, so it
   works as an operating view and not a picture. ("Go ALL Out. increase the quality - this looked
   very basic but seems like it could work once we add more features.") He also asked the builder
   to bring its own ideas.

6. After trying it: the gates were "in odd places" and the planets needed "some cohesive flow".
   From three sketched layouts he chose **gate rings**: every planet has the same four rings and
   items cross them inward.

Standing constraints from earlier decisions: no war theme; Full command stays, through the gates;
the public repository never contains his real project or venture names.

---

*builder-8047's design:*

- **Three depths, one scene.** Sky (you at the centre, ventures, projects), system (one project),
  close (one planet or thing). The camera flies between them; scrolling out far enough steps back a
  depth. Systems far from the camera draw as a beacon and a label, and build detail only when near.
- **What each body means** was chosen so the picture can be read without a legend after a minute:
  the star's colour is the crew's health; planets are categories; moons are items and sit closer
  as they progress; a shipped item lands and becomes a city light, so a busy, successful planet
  literally lights up.
- **Gate rings (his choice 6).** Plan, review, release and publish ring every planet in that
  order, outermost first. An item waiting at a gate sits on that gate's ring, backlog sits outside
  plan, and work in progress sits between plan and review, so position alone says which gate an
  item is at and every planet reads the same way. Rejected sketches: one spiral path through all
  planets (implies categories happen in sequence, which they don't) and a single lane of gates
  from the star to the human (keeps the gates away from the work they guard).
- **The star's score is explained, not just shown.** It starts at 100 and loses points for stale
  claims, incidents, a blocked release, asks waiting on a person, unreviewed PRs and idle builders
  next to ready work. The drawer lists each deduction. A number nobody can audit would be decoration.
- **Asks wait for you.** A decision-request, question or blocker addressed to the human circles the
  Lodestar's light until it is answered. A message that only flies past is easy to miss; the human
  checks in a few times a day.
- **"Fly to what needs me"** walks every open need in order of severity and opens each one's
  actions. This is the check-in loop: open the page, press `n` until it stops.
- **Drag an agent onto a moon to dispatch it.** The drop only *starts* the existing dispatch
  command: the page validates it and shows the same confirmation dialog. The 3D module has no way
  to send a command itself, so the gates and the token check stay on one path.
- **Categories are data, with defaults.** `project.categories` in `lodestar.yaml` and `category`
  on an item. With neither, the four theaters map to Product, Business, Community and Social, so
  existing repositories need no change. The `theater` field keeps its meaning for events, posts and
  the 2D chart.
- **Other projects come from a file, not from this repository.** `--portfolio FILE` lists ventures
  and per-project totals; `observatory --entry` prints a project's own line for it. Lodestar stays
  adoptable by anyone, and a private headquarters repository can hold the real list. Only totals
  cross over: another project's items, agents and gates are commanded from its own Observatory.
  Considered and rejected for now: reading sibling repositories' buses directly (needs credentials
  for every repository in one place, and makes one page able to command all of them).
- **Rendering.** Planet surfaces and night lights are painted on a canvas from the category colour
  and a seed, so there are no image assets. The star, atmospheres and nebula are small shaders.
  Bloom (three's own `UnrealBloomPass`) makes lit things glow; it is dropped automatically on
  machines that can't hold the frame rate. No new dependency beyond three.
- **The 2D chart did not change shape.** It still shows this project by area. The new **Sky** tab
  carries ventures, projects and planets as tables, which is what phones and screen readers get.

## Consequences
- `Snapshot` gained `project` (categories, star) and `sky` (ventures); items gained `category` and
  `stage`; gate entries and needs gained `opp`.
- The vendor allowlist grew by the post-processing modules and the shaders they import.
- Not done here: a hosted or aggregated portfolio service, per-project drill-down into another
  repository's items, and hold-window countdowns on the chart.
