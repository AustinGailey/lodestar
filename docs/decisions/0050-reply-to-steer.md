# 0050: Steering by reply: a listed login's comment line on the decisions issue holds a post, pauses pickup or sets the heading

- **Status:** accepted
- **Date:** 2026-12-16
- **Opportunity:** OPP-0052 (and the first slice of OPP-0119)
- **Decided by:** the claim holder (builder-e1f3) proposed it as the item's plan; the standing plan
  reviewer (reviewer-5a7d) approved it with fourteen binding conditions. The human can veto it.
- **Builds on:** decision 0049 (verified mode).

## Context
The human steers from a workstation (the CLI, the Observatory) and otherwise only by asking a
session to act. The daily check-in happens on a phone, reading the morning log. A reply that can
turn the dial must really come from the human, so it can only count as GitHub evidence under
verified mode (decision 0049): a comment by a listed login.

## Decision
- **One channel: the decisions issue.** The comments go on `humans.decisions_issue`, the issue the
  plan check already reads. No per-day issue, email or Slack, and the log itself is never posted to
  GitHub: it carries spend, warnings and project names that decision 0021 keeps out of shared
  places. The log's footer holds only commands, ids and the issue number.
- **Grammar** (src/autonomy/routes.ts). A comment is split into lines; a line is a command only when
  its raw text starts with `post`, `pickup`, `heading` or `plan`, so quotes and mid-sentence mentions
  never match. Each line is bounded (200 characters; longer is refused whole) and stripped of
  control and bidi characters before anything is read. `post <ID>: <say>` ("Approved" approves,
  anything else holds; the id must match the bus's post id pattern exactly), `pickup: pause|resume`,
  `heading: k=v ...` with the keys `pillar`, `type`, `theater`, `milestone` (strict charset) and
  `max-effort` (one of the effort points) only, through the matrix enums and the `Heading` schema,
  or `heading: clear`. No `note`, `include` or `exclude`. An unknown key or value refuses the line.
  `plan OPP-XXXX: <say>` is decision 0049's, and `planDecisions` reads it byte for byte as before.
- **Which lines count** (src/autonomy/steer.ts). Only a listed login's. A widening line (`post ...:
  Approved`, `pickup: resume`, a heading, `plan ...: Approved`) counts only from an unedited comment
  while evidence is `ok`. A narrowing line (a hold, a pause, a plan no) counts from an edited comment
  and under shared credentials too. The newest counted line wins. A post line counts only when it
  was written after the post was queued and the post is still queued.
- **The checks read GitHub; receipts are never evidence.** Every deciding site reads the issue
  itself: `pickupVerdict`'s callers (`next`, `claim`, `quick`, the `work` check, the dispatch
  planner), the heading (`next`, the `select` check, `heading show`, dispatch, `report`) and the
  publish check (`autonomy check publish`, `posts approve`). Nothing that allows, pauses, selects or
  publishes reads the `steer/` receipts.
- **The pickup pause is its own state** beside the spend pause, through the same `pickupVerdict`
  with the same carve-outs (held claims, `--for-human`, reviews and merges continue). Neither lifts
  the other, and no bus or CLI command sets or lifts it. It is the one new kind of decision here,
  and it can only narrow.
- **Fail closed.** Whether steering is on comes from `lodestar.yaml` on main (`verifiedAtMain`).
  With verified mode and a decisions issue, an issue that can't be read pauses pickup, keeps every
  hold window shut, and leaves the heading unknown: it selects nothing (human-selected items keep
  their place) and never falls back to a wider heading. When main was never fetched, a checkout
  with verified mode on fails closed too; one with it off stays off (the other checks still read the
  checkout there, OPP-0120). Verified mode on without a decisions issue: steering is inert, says
  why, and pickup and the heading behave as before.
- **Posts.** A hold stops a queued post at the publish check. `post ID: Approved` passes the hold
  window and the publish check, and the author and legal rules still apply. In `ok` state, after a
  successful read, a hold window may pass on silence again. In `shared` or `missing` state it waits,
  as before. Rejecting a post on the bus stays refused in verified mode.
- **`lodestar steer pull`** answers each comment that has a command-shaped line once. It writes a
  receipt per comment (`steer/<stamp>-<comment id>.json`, through the bus transaction; at most 50 a
  run), before posting any reply, so a rerun never answers twice and a failed reply is recorded and
  not retried. A non-listed login's receipt keeps the comment id and outcome only. Replies go out
  only in `ok` state, start `lodestar:`, use fixed words plus the comment number (no logins, ids,
  project names, paths or log text; a test asserts every template), at most ten a run and one per
  outside login. A comment with no command-shaped line gets neither. Verified mode off: it refuses
  and writes nothing.
- **The log** ends with "Reply on #N to steer": the lines that apply that day (a hold per queued
  post, an approval per waiting plan, `pickup: pause` or `resume`, the heading filled in; at most
  eight, the rest summarized), after "Steered since the last log", built from GitHub with links, or
  "unconfirmed (why)" when GitHub can't be read. One line instead when steering is inert, `shared`
  or `missing`; nothing when verified mode is off.

## Consequences
- This repo can't use it yet: agents push with the human's GitHub account, so evidence is `shared`
  and only holds and pauses count (a pause then stands until verified mode is turned off). Agents
  need their own GitHub account (a bot user or an App token) first.
- It inherits the gap OPP-0132 tracks: deleting a human's hold or pause comment widens again.
  Locking the decisions issue to collaborators cuts the noise outsiders can add.
- In verified mode with a decisions issue, every pickup reads GitHub once, and an unreadable issue
  stops all agent pickup in that project.
- OPP-0119 keeps the remaining routes (orders, release, PI and sprint, the spend cap and its lift,
  legal, rejecting a post, Observatory commands) and reuses src/autonomy/routes.ts.
- Out of scope: per-day issues, email, Slack, posting the log, short post handles (a follow-up
  candidate), portfolio-wide steering (each project reads its own issue), holding an already
  approved post, the Observatory's heading display, and verified-mode provenance for the other
  checks (OPP-0120).
