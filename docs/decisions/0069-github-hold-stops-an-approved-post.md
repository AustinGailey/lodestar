# 0069: A GitHub hold stops an approved post at send time; the Observatory reads the steered heading

- **Status:** accepted
- **Date:** 2026-12-16
- **Opportunity:** OPP-0134
- **Amends:** [0050](0050-reply-to-steer.md) (its out-of-scope list: holding an already approved
  post, and the Observatory's heading display)
- **Decided by:** the builder (builder-e134) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with eight binding conditions. The plan check was `auto` at the
  autopilot level, so no human decided this. A human can veto it.

## Context
Decision 0050 reads a `post <ID>: hold` line only while the post is queued. Once an agent approved
the post, a human's hold was ignored, though the send is the last moment a public post can be
stopped. The Observatory's course panel also showed the checkout's heading in verified mode, not
the one `next`, dispatch and `heading show` read from GitHub.

## Decision
- **A hold stops an approved post at the send step.** `sendHold` (`src/autonomy/steer.ts`) is
  AND-ed with `sendVerdict` in `posts run` at the early check, at a dry run's re-read and inside the
  send-lock take. It applies only to posts in state `approved`, and not on the sent-marker path
  (that post is already out and is only recorded). It uses `postSay` unchanged: a listed login,
  decision 0049's edit rule, newest wins, handles per 0067 (an ambiguous handle's hold holds every
  match, its approval releases nothing).
- **The anchor is `queuedAt`, not the approval.** A hold written after the post was queued counts,
  so a hold that raced an agent's approval stops the send too. It only narrows.
- **Release.** In `ok`, a listed login's unedited `post <ID>: Approved` newer than the hold. Under
  shared credentials no approval counts and rejecting on the bus is refused in verified mode, so
  the hold stands until verified mode is turned off. The refusal says which applies.
- **An unreadable GitHub refuses but does not hold.** No token, a failed read, setup `unknown`, or a
  failure building the check (the GitHub read or the bus fetch for post ids): that post is `blocked`
  with the reason. No `held`, no exit 3, nothing written to the bus or the machine (no attempt, no
  send hold, no held marker). The other due posts are still judged, and the next run tries again.
- **No network under the lock.** The steering read and the post ids are refreshed as late as
  possible, after the adapter loads and the held-marker check, right before the take. The check
  passed into `takeSendLock` is synchronous and pure over that read and judges the record the
  transaction hands it, so it may run again on a retry. **The gap:** a hold written after that read
  and before the take (seconds) is missed, and the post-id snapshot may be stale by the same window.
  The lock is a compare-and-set on the bus and GitHub can't be part of that transaction.
- **Off and inert are unchanged.** `posts run` passes `steer` only when verified mode on main is on
  (or unknown, failing closed). Otherwise no GitHub call is made and `runDue` behaves as before.
- **The Observatory reads the steered heading.** `GET /api/settings` (`readSettingsLive`) reads the
  issue once per request and takes the heading from `steeredHeading`, the function the checks use.
  Unknown: source `none`, heading `{}`, `line` = `headingUnknownLine(reason)`, a separate
  `headingUnknown` field (not `heading.unknown`, which lists unknown item ids), and picks from human
  selections only. Preview, save and demo keep the synchronous path. The panel's front end is not
  changed: its words and layout are the human's call (a candidate item asks what the subtitle, the
  section meta and the clear button should say for `github` and unknown).

## Consequences
- A human can stop a post between approval and send from any device.
- `posts run` in verified mode makes one GitHub read per due post plus one at the start.
- Tests use fixtures only (decision 0050).
