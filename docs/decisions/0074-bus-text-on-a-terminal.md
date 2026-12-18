# 0074: Bus text on a terminal: a field, a foreign line, an error line

- **Status:** accepted
- **Date:** 2026-12-18
- **Opportunity:** OPP-0128
- **Decided by:** the builder (builder-0128) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with a cut scope and five binding conditions, which this record
  includes. The plan check was `auto` at the autopilot level, so no human decided this. A human can
  veto it.
- **Relates to:** decision 0072, which stays accepted. Its rule for a post's first line over a HELD
  or SENDING note is kept; the first line with no note under it changes (below).

## Context
The bus readers check shape only: a claim, a presence record, a review or an incident is accepted
when its fields are strings (plus `role`, `verdict` and a post's `state` and `theater` against
their lists). The id patterns run when the CLI writes, not when it reads. So a record written to
the bus branch by hand can hold anything in an agent id, a claim's agent, branch or note, a
review's reviewer, time or commit, an incident's id or check. Bus file names are git paths and can
hold control characters too. `inbox` and `thread` already showed a message safely (OPP-0126) and a
post's body sits behind a gutter (decision 0072); `status`, `rank`, `review status`, the report and
the warning and refusal lines printed such fields as written.

## Decision
Every string read from the bus counts as someone else's bytes. Display code prints it by one of
three rules, all built on the one `hidden()` predicate of `src/untrusted.ts`:

1. **A field** (one value from a record, inside a line this code words): `fieldText(value, max)`
   from `src/bus/render.ts`. One line, at most `max` characters (80 unless said, ending in `…` when
   cut), every hidden character as a visible token (`␛`, `<U+202E>`), a line feed as `␊`.
2. **A line or block built in another module** (a gate description, a reason) printed by display
   code: `visible(line)` for one line, `visible(block, '\n')` for a block whose line breaks are
   this code's. The module keeps the text as written for its other readers (the commit status sent
   to GitHub, `--json`).
3. **An error or warning line on stderr**: `safeLine`, as `validate` and the skipped-record warning
   already did. `fail` and `usage` print each line of their message through `safeLine(line, 4000)`,
   so the caller's own line breaks (a list of problems, the help text) stay, and a line `validate`
   already cut at 1000 is not cut twice. A refusal from the bus (`BusConflict`) is collapsed to one
   `safeLine` line first, because it names record fields and words no line break of its own: a line
   break inside a holder id cannot start a line.

`table()` in `src/cli.ts` shows every cell with `visible` and measures column widths on the cells
as shown, so no table prints a raw cell and the columns stay in line.

Only what is printed changes. No rule, verdict, record or `--json` output changes.

### A post's first line
On the first line of a post (`posts list`, `due`, `legal`, `approve`, `reject`, `published`), every
record field, the last send error included, is shown with `fieldText(v, 200)` when no note is
printed under it. This replaces `oneLine` there, for two reasons: `oneLine` is not the `hidden()`
predicate (it lets U+061C, U+2060 to U+2065, U+00AD, tag characters and variation selectors
through), and stripping hides that a record was tampered with, where a person looking at a failed
send should see `␛[2K` as they do in `inbox`.

When a HELD or SENDING note is printed under the line, the fields stay on `recordText` exactly as
decision 0072 set: the line sits over a command the person is about to run, tokens would keep
backticks, and "no record text can fake that command" is the stronger need. There the rule is
"never the raw bytes", not "as tokens".

### The report
Every line `renderReport` builds from a report goes through `visible` once, per line, before the
lines are joined. A line break inside a field shows as `␊`, so no field starts a line or a section.
This covers `--out FILE` too.

## Audit: every place that prints text read from the bus
Line numbers are `src/cli.ts` at commit 1d0ec54 unless a file is named. State: SAFE (helper
named), CHECKED (the check on read named), RAW (printed as written; the item that carries it is
named). **A RAW row is not fixed by this change.**

| Command | Field(s) | Where | State after this change |
| -- | -- | -- | -- |
| inbox, thread | whole message | 338 `printMessage` | SAFE: `renderMessage` (its header fields now through `fieldText`, same output) |
| inbox | own presence record's `why` (a parser error quotes the file) | 1771 | SAFE: `safeLine` on the warning line (this change) |
| inbox | unreadable count | 1779 | CHECKED: a number |
| every command, at exit | skipped record path, why | 2310 | SAFE: `safeLine`, `nameText` |
| validate, validate --bus | error lines, bus paths | 1025, 1064, 1068 | SAFE: `safeLine`, `nameText`; printed by `fail`, which keeps the list form |
| every command | a refusal from the bus (`BusConflict`: holder id, heartbeat time, bus paths, review author) | the catch at 2316 | SAFE: the whole message is one `safeLine` line, then `fail` (this change) |
| every command | any other `fail()` or `usage()` message | 256, 793 | SAFE for bytes: each line through `safeLine(line, 4000)` (this change). A line break inside a reason handed straight to `fail` (`work.reason`, `pickup.reason`) still breaks the line: RAW for that, OPP-0159 |
| rank, graph, status | the stale-marks warning (bus paths in `RoleUnknown`) | 322 | SAFE: `safeLine` (this change) |
| rank, status, next, dashboard, report, posts queue | the could-not-reach-the-bus warning (git's error text; not bus text) | 331 | SAFE: `safeLine` (this change) |
| status | agent id, note | 1620 | SAFE: `fieldText` (id 80, note 200) (this change); role CHECKED (`ROLES`); last seen is a number |
| status | claim opp, agent, branch, for-human text, note | 1623 | SAFE: `fieldText` (opp, agent 80; branch 120; for-human text and note 200 each) (this change) |
| status | unread count; REVIEWERS block (settings only) | 1624, 1627 | CHECKED |
| rank | claim agent in CLAIM | 1121 | SAFE: `fieldText` (80) and `table()` (this change) |
| rank, next, status, incident list | every table cell | `table()` | SAFE: `visible` per cell, widths measured on the cells as shown (this change) |
| incident list | id, check, opp, writeup, owner, due, url | 2007, 2063 | SAFE: `table()` (this change); state CHECKED |
| review status | review at, reviewer, sha | 384 | SAFE: `fieldText` (this change); verdict CHECKED (`VERDICTS`) |
| review status, gate-all | gate description (reviewer ids, unreadable record paths) | 388, 408 | SAFE: `visible(line)` (this change). The commit status sent to GitHub by `setStatus` is not terminal output and is unchanged (OPP-0161) |
| review request, submit | own id, own flags | 354, 367 | own input |
| posts list, due, legal, approve, reject, published | body | 2098 `show` | SAFE: `bodyLines` (decision 0072) |
| same | first line: id, kind, channel, author, opp, ref, schedule, last send error | 2094 to 2098 `show`, `field` | SAFE: `fieldText(v, 200)` with no note under the line (this change); `recordText` under a HELD or SENDING note (decision 0072). State and theater are CHECKED on read (`POST_STATES`, `POST_THEATERS`) |
| same | HELD and SENDING notes | 2082 `lockShown` | SAFE: this code's words, `heldSince`, `publishedCommand` |
| posts queue | existing post's id and author on a repeated ref | 2110 | SAFE: `fieldText` (this change); its state is CHECKED (`POST_STATES`); the ref is the caller's own flag |
| posts due | stuck line | 2199 | SAFE: `recordText` |
| report (text, and `--out FILE`) | message kind, opp, from, first body line; post id, channel, url; event title, link; claim opp, agent; incident fields; heading note, setBy, setAt; spend lift and pause reason; warnings | src/report/report.ts `renderReport` | SAFE: every line built from a report goes through `visible` once, before lines are joined (this change). `--json` unchanged |
| report --index | project warnings | `indexSafeWarnings` | SAFE: fixed forms only |
| autonomy show, autonomy set | policy setBy, setAt in `describe(policy)` | 571, 597 | RAW: OPP-0159 |
| autonomy check (all six) | reasons naming message senders, claim holders, post fields | about 596 to 740 | RAW in part: OPP-0159 |
| dispatch | blocked reason, freed slot opp and agent, WAIT reasons, the summary line | 1708, 1713, 1721, 1732, 1735 | RAW: OPP-0159 |
| dispatch | launched ids, session refs | 1722, 1729 | this run's own values |
| posts run | result lines, held summary; reject's lock note | 2218, 2220, 2185 | record fields SAFE (`recordText`, decision 0072); error text on `oneLine`, which lets some hidden characters through: RAW for those, OPP-0159 |
| next | spend reason, unnamed-claim refusal, heading line (note, milestones, setBy, setAt) | 1188, 1189, 1194, 1196 | RAW: OPP-0163 |
| next | pause reason from GitHub | 1190 | cleaned by `oneLineText` at its source; not bus text. With the lines above: OPP-0163 |
| next | `WAIT:` from the policy gate | 1176 | not bus text |
| next | table (matrix fields only) | 1205 | not bus text; SAFE through `table()` all the same |
| heading show, set, clear | note, milestones, setBy, setAt | 750 | RAW: OPP-0163 (unknown ids at 757 are CHECKED, `OPP_ID`) |
| autonomy show | provenance lines | 578 to 580 | not bus text |
| spend show, cap, resume | capSetBy, capSetAt, lift.by, lift.at, reason | 798 to 807 | RAW: OPP-0163 |
| spend record | own id, own amount; PAUSED reason | 833, 836 | own input; the reason RAW: OPP-0163 |
| claim | claim opp, branch as returned; incident id, url | 1660, 1663, 1664 | RAW: OPP-0163 |
| heartbeat | claim opps | 1742 | RAW: OPP-0163 |
| release | unreadable claim path | 1750 | CHECKED: built from the OPP id typed |
| hello | replaced path (own id, `ID_PATTERN`) | 1605 | CHECKED |
| quick | own claim | 1577 | own write |
| score | question recipient (the claim holder's id) | 1510 | RAW: OPP-0163 |
| reap | claim agent, opp (warn, release, kept); unreadable message paths | 1827 to 1829, 1834 | RAW: OPP-0163 |
| reap | held post id, channel | 1832 | SAFE: `recordText` |
| reap | held note, posts-unreadable note | 1832, 1833 | `oneLine`, which lets some hidden characters through: RAW for those, OPP-0163 |
| incident open | id, check, opp of an existing record | 2033, 2034 | RAW: OPP-0163 |
| incident close | id, writeup, owner, due | 2055 | RAW: OPP-0163 |
| graph | claim agent in a node label | src/matrix/graph.ts 40, 117 `labelText` | RAW for ESC, C1 and bidi: OPP-0163 |
| channels status, check | snapshot `error`; the channels could-not-reach-the-bus warning | src/channels/cli.ts 100, 212; 206 | RAW: OPP-0163 (id and platform CHECKED) |
| signal show, record | name, period, unit, value | src/signals/cli.ts 66, 84 | CHECKED on read (`readSignals`); the test that a hostile record is skipped: OPP-0163 |
| privacy check --bus | bus path of a finding | src/privacy/cli.ts 114 | RAW: OPP-0163 |
| dashboard | agents, claims | writes an HTML file | not terminal output: OPP-0160 |
| observatory | everything | src/warroom | not audited here: OPP-0160 |
| steer pull, branches prune, issues sync | GitHub text | 1870, 1593, 2296 | not bus text, RAW: OPP-0161 |
| rank, next and others | the cross-repo dependency warning (`externalOf`; portfolio index text) | 283 | not bus text, RAW: OPP-0161 |
| any command | an uncaught error that is not a bus conflict, printed by Node | the `throw e` at 2316 | not bus text as far as found, RAW: OPP-0161 |
| new, event, whoami, pi, sprint, similar, velocity, due, init | own input, the matrix or config on this checkout | | not bus text (OPP-0141 covered the config readers) |

Limits of this audit: it was made by reading `src/cli.ts` end to end and the modules it calls for
output; the `autonomy check` block was not read line by line (other open work edits it), and the
Observatory was not read at all.

## Consequences
- `status` cuts a long note at 200 characters and a long branch name at 120, with `…`.
- A title or note that uses U+FE0F (emoji style) shows `<U+FE0F>` in a table cell and in the
  report: the cost decision 0072's helpers already accept.
- An error line shows a hidden character as an escape (`\u001b`), and a refusal from the bus is
  always one line.
- Scripts that read the text of `status`, `rank` or the report see tokens only when a record holds
  hidden characters. `--json` is unchanged everywhere.
- A later print site follows one of the three rules; a reviewer can ask which.

## Not in scope
Every RAW row above. They are carried by OPP-0159 (reasons and refusals worded in other modules,
`autonomy show` and `set`, `dispatch`, `posts run`), OPP-0163 (the remaining single-field print
sites), OPP-0160 (the Observatory and the dashboard file) and OPP-0161 (text that is not from the
bus). OPP-0128's second acceptance criterion asks for every command; it is met only together with
those items.
