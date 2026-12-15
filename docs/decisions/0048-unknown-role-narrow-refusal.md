# 0048: A presence record with an unreadable role makes one id's role unknown, not every role

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0093
- **Decided by:** the builder (builder-3093) proposed the rule as the item's plan; the plan check
  passed with seven binding conditions from the reviewer agent (reviewer-5a7d), which this record
  includes. It rejected one part of the plan (case B below). It touches human-oversight checks, so
  it went to the human on the bus when the PR opened; a human veto wins.
- **Builds on:** OPP-0025 (list reads skip malformed records and never answer more permissively than
  refusing) and decision 0047 (single records read by path name the malformed file).

## Context
After OPP-0025, one presence record whose role could not be read made `rolesOf` throw, so every
command that asks who is a human or a reviewer (`next`, `claim`, `autonomy`, `spend`, `heading`,
`reap`, the publish gate, the Observatory's human actions) refused for every agent. That is safe,
but one damaged file stops everyone until a human repairs it.

## Decision
- **One id, not every role.** A presence record that parses into an object, has a string `id`, sits
  at `agents/<name>.json`, and whose role alone cannot be read (missing, not one of the four roles)
  makes the role of its `id` unknown, and of `<name>` too when the two differ (it could be about
  either). While `agents/human.json` is such a record, the bare id `human` is unknown (the rule "the
  bare id `human` is a human unless registered with another role" depends on it).
- **Case B rejected.** A presence file that does not parse, is not an object, has no string `id`, or
  is not named `agents/<name>.json` (a sub-folder, `.json.bak`) keeps today's full refusal: every
  role question refuses. Reading a file name as the id of a record that names none assumes that only
  the CLI wrote it; the plan review did not accept that assumption, and nothing is lost by refusing
  where the record itself says nothing.
- **`RoleSet`.** `humansOf` and `reviewersOf` return a `RoleSet` (a `Set<string>`). `has(id)` answers
  exactly for every id that is not unknown and throws `RoleUnknown` (a `BusConflict` with today's
  message, naming the file) for one that is. Every whole-set read throws while any id is unknown:
  iterating, spreading, `size`, `forEach`, `keys`/`values`/`entries`, `Array.from`, `new Set(x)`, the
  set operations (`union`, `isSubsetOf`, ... on either side), and `JSON.stringify` (a Set would
  otherwise stringify to `{}`, which reads as "nobody"). `rolesOf` (the whole list) refuses as before.
- **Why this is never looser.** Every role check asks `has()` about named ids: the actor, an
  override's, heading's or spend control's `by`, a message's `from` (and an ask's `to`), a review's
  reviewer, a legal verdict's `by`, a post's `decidedBy`, a claim's holder. A record with an
  unreadable role can only change the answer for the ids it may be about. If a check asks only about
  other ids, each answer is the one a repaired bus gives whatever the record's role was, so the check
  answers the same; if it asks about an unknown id, it refuses. The property test checks exactly
  this: on 250 random buses with one such record, every check either refuses or gives the answer of
  the bus repaired to each of the four roles.
- **No catch turns a refusal into "no".** Every `try`/`catch` that encloses a role check, directly or
  through a call, was audited (below). The ones that would have read `RoleUnknown` as "ignore this
  record", "unreadable", or "failed" now rethrow it or block on it.
- **reap** refuses before writing anything while any claim holder or any message author is unknown
  (condition 5), even where its plan would not ask about them.

## Audit: every reader of roles
"has() only: narrow" means the site asks only about named ids and so answers unless one of them is
unknown. "whole set: strict" means it reads the whole set and refuses while any id is unknown.

| Site | Reads | Ids asked | Kind |
|---|---|---|---|
| `rolesOf` (src/bus/agents.ts) | the whole list | all | whole set: strict |
| `cli.ts` `policyOf` → `currentPolicy` → `listOverrides` | humans | every override's `by` | has() only: narrow |
| `cli.ts` `autonomy check work` → `workVerdict`, `spendStatus` | humans | each order's `from`; each control's `by` | has() only: narrow |
| `cli.ts` `autonomy check select` → `currentHeading` | humans | every heading record's `by` | has() only: narrow |
| `cli.ts` `autonomy check plan` → `planVerdict` | humans, reviewers | each decision's `from` | has() only: narrow |
| `cli.ts` `autonomy check merge` (`humanLatest`) | humans | every reviewer on the head | has() only: narrow |
| `cli.ts` `autonomy check publish` → `approveVerdict` | humans | actor, legal `by`, `decidedBy` | has() only: narrow |
| `cli.ts` `heading`, `spend` (show, record, resume) | humans | as above | has() only: narrow |
| `cli.ts` `next`, `claim`, `quick`, `score` | humans | override, heading, control authors; order authors; actor (`isHumanActor`) | has() only: narrow |
| `cli.ts` `pi select/reject`, `sprint accept` → `isHumanActor` | humans | the actor, when it declares the human role | has() only: narrow |
| `cli.ts` `reap` → `reap` (`claimChanges`, `planClaims`, `openAsks`) | humans | every claim holder and message author (probed first), ask recipients | has() only: narrow; refuses before writing |
| `cli.ts` `report` → `buildReport` | humans | every claim holder, message authors | has() only: narrow |
| `cli.ts` `incident open` → `spendStatus` | humans | control authors | has() only: narrow |
| `cli.ts` `posts legal` → `legalRecordVerdict` | humans | the actor | has() only: narrow |
| `cli.ts` `posts approve/reject` → `isHumanActor`, `approveVerdict` | humans | actor, legal `by` | has() only: narrow |
| `cli.ts` `posts run` → `runDue` → `sendVerdict`, `legalCleared` | humans | legal `by`, `decidedBy` per post | has() only: narrow, per post |
| `cli.ts` `posts published` → `legalCleared` | humans | legal `by` | has() only: narrow |
| `claims.ts` `claimForTakeover` (`assign`, `recall`) | humans | the human taking over | has() only: narrow |
| `dispatch/dispatch.ts` `inputFrom` → `planDispatch` | humans | as `next`, plus order authors | has() only: narrow |
| `warroom/commands.ts` `requireRegisteredHuman`, approve/reject-post | humans | the page's identity, legal `by` | has() only: narrow |
| `warroom/settings.ts` `liveWorld` | humans | the page's identity; override and heading authors | has() only: narrow |
| `warroom/sources.ts` `readLive` (`[...humansOf(view)]`) | humans | all (spread) | whole set: strict (shows `humansError`) |

OPP-0090's `isStaleFor` (planned, not on main yet) asks `humans.has(holder)`: has() only.

### Every `try`/`catch` around a role check

| Site | Before | Now |
|---|---|---|
| `listOverrides` (src/autonomy/policy.ts) | ignored the record ("a malformed record never changes the policy") | rethrows `RoleUnknown` |
| `listHeadings` (src/matrix/heading.ts) | ignored the record | rethrows `RoleUnknown` |
| `listControls` (src/bus/spend.ts) | counted the record as unreadable (a pause, liftable later) | rethrows `RoleUnknown` |
| `spendStatus` around `listControls` | a pause with a reason | rethrows `RoleUnknown` (the command refuses, as before) |
| `runDue` first verdict, adapter step (src/publish/run.ts) | would have thrown out of the run, or recorded a failed attempt | that post is `blocked`; nothing is recorded; other posts are judged as usual |
| `runDue` send lock (`takeSendLock` catch) | `BusConflict` → `blocked` | unchanged: `RoleUnknown` is a `BusConflict`, nothing is sent |
| `runDue` `recordSent` after a send | "sent, but not recorded"; the lock stays | unchanged: the post stays held for every run |
| `transact` (src/bus/bus.ts) | retries only a rejected push | unchanged: a throw in the callback writes nothing |
| cli.ts top level | `BusConflict` → `error:` and exit 1 | unchanged |
| cli.ts `report --index` per project | "could not be read", exit 1 | unchanged (a refusal) |
| cli.ts `channels`, `signal`, `posts queue` | rethrow `BusConflict` | unchanged |
| warroom/commands.ts `run`, `requireRegisteredHuman` | `{ ok: false }` / "Refused: ..." | unchanged (a refusal) |
| warroom/commands.ts merge → `recall` | "claim not released" | unchanged (the release is refused) |
| warroom/settings.ts route handler | `BusConflict` → 409 | unchanged |
| warroom/sources.ts humans | `humansError` | unchanged (whole set: strict) |
| reaper.ts `postsStep`, signal step | no role check inside | not affected |
| dispatch `listSlots`, launch catch; `listPosts`; `listSpend` | no role check inside | not affected |

A caller could still bypass `RoleSet` with `Set.prototype.has.call(set, id)` or `structuredClone`;
none does, and a new one would show up in review against this table.

## Alternatives
- **Full refusal, as before.** Safe, but one damaged file stops every agent. Kept for anything that
  does not parse or names no id.
- **Ignore the damaged record.** Fail-open: a human's settings would stop counting and a reviewer's
  "Not yet" would vanish. Rejected.
- **Case B (a file that does not parse is about the id its file name gives).** Rejected in the plan
  review; see above.

## Consequences
- With one role-only damaged record, agents keep picking up and checking work unless what they ask
  touches that id. A level, heading, spend control, order, plan decision, legal verdict, approval or
  claim by that id still refuses, naming the file, until a human repairs or removes it.
- The Observatory keeps showing who is a human as unreadable, since it lists them all.
- A record whose `id` differs from its file name, and whose role cannot be read, makes both ids unknown.
