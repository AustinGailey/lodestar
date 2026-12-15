# 0006: The reliability platform lives in this repo, under reliability/

- **Status:** accepted (placement); language left open
- **Date:** 2026-10-21
- **Opportunity:** OPP-0032
- **Decided by:** the human (Austin), in chat. Only the **Decision** section below is his, quoted exactly.
  Everything after the divider is the building agent's and is not part of his decision.

## Context
He asked for "a system to ensure everything we expect to work, works" across all his apps. It was first built as a
standalone local repo; GitHub could not take a second repo with the same name next to this one (names are
case-insensitive), so the agent asked where it should live.

## Decision
| Question | His answer, verbatim | What that selects |
|---|---|---|
| Where should the work go? | "Do [the first app's] reliability but build it into Lodestar" | It is part of Lodestar. |
| Which repo name should Lodestar reliability use? | "Put it in the existing [...] Lodestar repo as a reliability/ folder instead of a new repo." | This repo, folder `reliability/`. No new repo. |

---

*Everything below is the building agent's. It adopts nothing.*

## Notes for agents (agent's)
- **Language is an exception, not a new rule.** 0005 says "TypeScript for now; definitely open to using several
  languages". reliability/ is stdlib Python 3 (core, adapters, CLI). It
  shares no code with `src/` and is outside `tsconfig.json`, so `npm run check` is unaffected. Whether to port it to
  TypeScript is an open question for the human; until he answers, keep reliability/ self-contained and stdlib-only.
- **Two different "release" commands.** `npx lodestar release OPP-XXXX` releases a matrix claim. The reliability
  gate is `reliability/bin/lodestar release <app>`: an app-publish lane (lock + journeys + changelog) for the human's
  apps. They don't interact.
- **Runtime state stays outside the repo**: `$LODESTAR_HOME`, default `~/.lodestar/` (SQLite results, locks, changelog).
- *Public copy:* the private version also had Node scripts that drove a browser against the first app. They were
  tied to that app and are not here; the sample apps are checked over HTTP instead (see `reliability/ARCHITECTURE.md`).
