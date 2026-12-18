# 0075: A missing steering read keeps a post's hold window shut, whatever the checkout says

- **Status:** accepted
- **Date:** 2026-12-18
- **Opportunity:** OPP-0142
- **Amends:** [0050](0050-reply-to-steer.md) (its "Posts" bullet, for the `missing` state only)
- **Decided by:** the builder (builder-0142) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with nine binding conditions. The plan check was `auto` at the
  autopilot level, so no human decided this. A human can veto it.

## Context
With steering on, `steeredPublish` (`src/autonomy/steer.ts`) handed a queued post straight to
`base()` whenever the read of the decisions issue was `missing` (no token, a failed read, a
repository mismatch under `humans.repository`, or setup `unknown`). `base()` is the verified
publish verdict, `publishInVerified` over `approveVerdict`. OPP-0142 paired the two for real, with
fixtures only, and found:

1. **Checkout has verified mode on: it already fails closed.** Every post with a hold is refused
   for every cause, inside its window and after it has elapsed. No test proved it: every earlier
   test gave `base()` as a stub.
2. **Main on, checkout off: a held post passed.** Whether steering is on comes from `lodestar.yaml`
   on main (0050), but `publishInVerified` reads the checkout. With verified mode on at main and
   off in the checkout (a worktree cut before main turned it on, say), a missing read and an
   elapsed window, `base()` answered "no human objection within the 2h hold window": a GO with
   nothing read. Through the same branch, a bus identity with the human role got "a human is
   deciding", inside the window too, because `posts approve` builds `humans` and `deciderOf` from
   the checkout; in verified mode a bus human passes no check (0049).
3. **By design: a post with no hold at all passes while unreadable.** It has no window to keep
   shut, and the send step refuses it (0069).

## Decision
- **In `missing`, a post that waits for a human never passes the publish check.** For a queued post
  under setup `on` or `unknown` with a `missing` read, `steeredPublish` still asks `base()`:
  - `base()` refuses: that refusal is returned as it is, the same object, in its own words.
    `publishInVerified` keeps its wording.
  - `base()` allows and the post waits for a human: refused, whoever `base()` says is deciding. The
    refusal starts with the read's reason ("the decisions issue could not be read" when it has
    none), then says that a listed login can hold the post on the decisions issue, that while that
    can't be read its hold window stays shut, and that it ends when the issue can be read again. It
    names `issue #N` only when the issue is known (setup `unknown` has none).
  - `base()` allows and the post has no hold: `base()`'s verdict, as before (finding 3).
- **"Waits for a human" is one rule, used in both places** (`waitsForHuman`): the publish check is
  `human`, or the post has no `publish.hold_hours` window of its own and the check is `hold`, or its
  own window is above 0. So a per-post window of 0 under `hold` or `auto` is no hold, and `publish:
  human` waits whatever the window. It is the expression the `ok` branch already used for its
  "a listed login can pass it" hint, with the same meaning.
- **Nothing is decided by matching a reason's text.** The rule reads the read's state, the verdict's
  `ok` and the policy.
- **Unchanged.** Steering off or inert, a post that is not queued, and the `ok` and `shared`
  branches return what they returned before; off and inert return `base()`'s own object.
  `steerSetup` is unchanged: when main was never fetched, a checkout with verified mode off stays
  off (0050). The send step is unchanged (0069): `sendHold` still refuses an approved post while
  unreadable and writes nothing. With verified mode off in the checkout and in main, setup is
  `off`, this branch is never reached, and no fetch or GitHub call is added (0071); the branch
  itself makes no call. `src/autonomy/verified.ts` and `src/cli.ts` are not touched.

## What this leaves open
Two neighbours, both with verified mode on at main and off in the checkout, reproduced with
fixtures and filed as OPP-0158:
- **`shared`, silence, window elapsed.** `steeredPublish` returns `base()`, which reads the
  checkout and passes the window, though 0050 says a window waits in `shared`.
- **`ok`, a bus human as the actor.** `approveVerdict` answers "a human is deciding" at once,
  because `posts approve` takes `humans` and `deciderOf` from the checkout. OPP-0150 (the policy
  `posts approve` reads moves to main) is the related item.

In both the send step still re-reads a hold when GitHub can be read (0069).

## Consequences
- An approval is no longer recorded for a held post on an unread issue, whatever the checkout's
  `humans.verified` says. Before, only the send step stopped that post.
- A project with `publish: hold` or a `publish.hold_hours` window and verified mode on needs a
  readable decisions issue to pass any hold window. That was already so with verified mode on in
  the checkout.
- `test/steer-missing-read.test.ts` pairs `steeredPublish` with the real `publishInVerified` for
  six missing reads built by the real `readSteering`. Fixtures only, no network (decision 0050).
