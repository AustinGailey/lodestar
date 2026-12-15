# 0011: The Observatory, a 3D star chart on three.js

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0039
- **Decided by:** the human (Austin), in chat. Only the **Decision** section below is his.
  Everything after the divider is builder-8047's, with the plan approved by reviewer-c3af.
- **Supersedes:** the naming in 0007 (the War Table, battle map, theaters as war fronts) and
  OPP-0033's acceptance line "no new runtime dependencies". Everything else in 0007 stands.

## Decision
Earlier on 2026-12-14 he asked to drop the war theme: the "war master looking at a battle map" only
described the bird's-eye view he wants, not a military metaphor. The suggested name was
"Observatory", to fit "Lodestar". Then, in the project chat: *"let's focus on the UI redesign with
the 3d UI - perhaps leveraging three.js? Any other libraries we should use instead?"*

---

*builder-8047's design, adopted by the PR that implements OPP-0039:*

- **Library: plain three.js**, the only new dependency (MIT, no transitive dependencies). Orbit
  controls and DOM labels come from its own `examples/jsm` addons. Rejected:
  - *3d-force-graph*: a force layout keeps nodes drifting, and on this chart position means
    something (nearer the centre is sooner; gates sit at fixed compass points). It also adds several
    packages. The message web is a few curves, simple to draw with three.js.
  - *react-three-fiber*: the page is plain JS with no framework and no build step.
  - *Babylon.js*: a full game engine, much heavier than a chart needs.
- **Cost.** `three` is about 24 MB installed. The page loads about 2.1 MB of it
  (`three.module.js` + `three.core.js`, unminified, plus two small addons) from the local
  server, once per browser cache day. Static snapshots don't load it at all.
- **No CDN, no build.** The local server serves an allowlist of files from `node_modules/three`
  under `/vendor/three/`. The list is the closure of three root modules over their relative
  imports, built at startup; requests are exact lookups in it. The page's CSP adds exactly that
  path to `script-src` (header and `<meta>`), not `'self'`. An import map maps `three` and
  `three/addons/`.
- **The 3D chart is optional.** It is a separate nonced module (`src/warroom/sky3d.js`) that
  attaches to the page through a small bridge and reuses the page's tooltip templates, drawers and
  command sender. So Full command has exactly one code path, whichever chart is showing. If three.js
  or WebGL is missing, or the screen is phone-sized, the SVG chart is used. `--out` snapshots are
  always 2D and keep the nonce-only CSP.
- **Rename without a data migration.** The command is `lodestar observatory` (`warroom` stays an
  alias) and all visible wording changed: battle map to sky chart, theaters to constellations,
  forces to crew, couriers to comets, orders to commands. Internal names stay as they are: the
  `src/warroom/` folder, the `theater` matrix field, the `order` message kind, the `x-war-token`
  header and `window.__WAR__`. Renaming those would touch the bus format and every agent's habits
  for no gain to the human.
