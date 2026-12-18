# 0077: With steering on, a bus human and a shared read's silence pass nothing, whatever the checkout says

- **Status:** accepted
- **Date:** 2026-12-18
- **Opportunity:** OPP-0158
- **Amends:** [0050](0050-reply-to-steer.md) (its "Posts" bullet: `shared` waits whatever the
  checkout says, and the actor is judged as an agent) and
  [0075](0075-a-missing-steering-read-keeps-a-hold-window-shut.md) (closes its two "left open"
  cases; a post with no hold now also needs the agent rules in `missing`)
- **Decided by:** the builder (builder-0158) proposed the plan on the bus with two rulings asked;
  the reviewer (reviewer-5a7d) ruled both in and approved it with twelve binding conditions. The
  plan check was `auto` at the autopilot level, so no human decided this. A human can veto it.

## Context
Whether steering is on comes from `lodestar.yaml` on main (0050). Everything else the publish check
reads comes from the working checkout: `publishInVerified` looks at the checkout's
`humans.verified`, and `posts approve` builds the actor (`deciderOf`) and the human set
(`decidingHumans`) from it. A checkout with verified mode off while main has it on (a worktree cut
before main turned it on) therefore reached `steeredPublish` with steering on and a base that
behaves as if verified mode were off. Decision 0075 closed that for a `missing` read. OPP-0158
paired `steeredPublish` with the real base for the other reads, fixtures only, and reproduced:

1. **`shared`, nothing counted, a hold.** `steeredPublish` returned `base()`. An elapsed window
   passed ("no human objection within the 2h hold window"), and a bus identity with the human role
   got "a human is deciding" inside the window and under `publish: human`. A checkout with verified
   mode on refuses all of these.
2. **`ok`, nothing counted, a bus human as the actor.** `approveVerdict` answered "a human is
   deciding" at once, inside the window and under `publish: human`, with or without a human set.
3. **The same cause, at the legal gate.** A human skips the author's-peer rules in
   `approveVerdict`, so the bus human also skipped a pending legal gate: on silence in `ok`, on a
   post with no hold in `shared` and `missing`, and next to an unedited `post ID: Approved` (0050
   says the author and legal rules still apply to an approval). And a legal pass recorded by a bus
   human satisfied `legal.gate: human`, because the human set given was the checkout's bus humans.

In verified mode a bus identity with the human role passes no check (0049). Steering being on (or
`unknown`) already means main has verified mode on, or the checkout has.

## Decision
All inside `steeredPublish`, after its two guards (steering `on` or `unknown`, a queued post with a
read):

- **The actor is judged as an agent.** An actor that declares the human role is treated as a
  builder, from its role alone: the rule `deciderOf` applies on a verified checkout. On such a
  checkout the CLI has demoted the actor already, so this changes nothing there.
- **No bus identity counts as a human.** Every `approveVerdict` call `steeredPublish` makes gets an
  empty human set, which is what `decidingHumans` gives a verified checkout. The `humans` field
  stays in the input type (the two call sites in `src/cli.ts` pass it) and is no longer read.
- **`shared` waits.** After the counted-hold refusal, for a `shared` read:
  - `base()` refuses: that refusal is returned as it is, the same object, in its own words.
  - `base()` allows and the post waits for a human (`waitsForHuman`, the rule 0075 named): refused,
    whoever `base()` says is deciding. The refusal starts with the read's reason ("agents share a
    listed account" when it has none), says that while agents share a listed account a
    `post ID: Approved` line on issue #N can't count and a hold window can't pass on silence, and
    that it ends when agents have their own account or verified mode is turned off on main.
  - `base()` allows and the post has no hold: see the next point.
- **A post with no hold, in `shared` and `missing`, also needs the agent rules.** `base()`'s GO
  stands only when `approveVerdict` for the actor as an agent, with the empty human set, passes
  too. If it refuses, that reason is returned with the verified note. If it passes and the actor
  was not demoted, the verdict is `base()`'s own object, as before. If the actor was demoted, the
  agent rules' verdict is returned instead: `base()` said "a human is deciding", which is false
  when main has verified mode on.
- **`ok`.** The approved branch and the silence branch use the same actor and the same empty human
  set. Otherwise unchanged: an unedited approval passes the window and the publish check, and a
  successful silent read lets an elapsed window pass.
- **Nothing is decided by matching a reason's text**, and `steeredPublish` still makes no call.

## Consequences
- From a stale checkout, `ok` answers exactly what a checkout with verified mode on answers, words
  included. In `shared` and `missing` it answers the same GO or WAIT, with one exception that is
  stricter and left alone: an id that declares the human role without being registered, on a post
  with no hold, is refused by `base()` from the stale checkout (returned as it is) and passes, as
  an agent, from the verified one.
- **What a demoted actor's GO says.** In `shared` and `missing` a bus human that passes the agent
  rules on a post with no hold gets the agent rules' reason ("publish check is auto"), never "a
  human is deciding".
- **The one verdict that turns from WAIT to GO.** An id that declares the human role without being
  registered as a human was refused from a stale checkout in `ok` ("declares the human role but is
  not registered ... it is treated as an agent"). It is now judged as the agent those words say it
  is, so it passes when the agent rules pass: an elapsed hold window on a successful silent read,
  or an unedited `post ID: Approved`. It is still refused as the post's author and at a pending
  legal gate. A checkout with verified mode on already answered this way.
- **A caller that gives no human set.** On a checkout with verified mode on, every verdict is
  deep-equal to what it was when the caller passes a human set, as both CLI call sites do. A caller
  that passes none, under a human legal gate, is now refused where it passed ("the legal pass is
  from X, not a human"): in `ok` (silent and approved), and for a post with no hold in `shared` and
  `missing` (setup `unknown` included). That is right, since with steering on nobody on the bus is
  a deciding human, but it is a change.
- With verified mode on and a human legal gate, no bus identity can record a legal pass that
  counts, and the `ok` refusal still ends with the "a listed login can pass it" hint, which the
  legal rule then refuses. That was already so on a checkout with verified mode on; it is filed as
  OPP-0172 and belongs with the legal route (OPP-0119).
- `test/steer-stale-checkout.test.ts` pairs `steeredPublish` with the real `publishInVerified` from
  both checkouts for reads built by the real `readSteering`. Fixtures only, no network (0050).

## Unchanged
Steering off or inert, a post that is not queued, and a setup with no read return `base()`'s own
object, for an agent and for a bus human: with verified mode off everywhere a human still decides
at once. A counted hold still refuses first in `ok` and `shared`. The `missing` refusal for a post
that waits keeps 0075's rule and wording. The send step is unchanged (0069): `sendHold` is not
touched. `steerSetup`, `readSteering`, `postSay` and `waitsForHuman` are unchanged, and
`src/autonomy/verified.ts`, `src/cli.ts` and `src/publish` are not touched.

## What this leaves open
- **Policy and publish config still come from the checkout** (OPP-0150). A checkout whose
  `lodestar.yaml` says `publish: auto` with no hold, while main says `hold`, passes:
  `steeredPublish` is not given main's policy and must not read it.
- **The Observatory approve path** calls `approveVerdict` without `steeredPublish` at all (OPP-0150
  or its own item).
- **`posts legal` and `posts reject` still read the checkout** for who is a human (OPP-0150).
- **Steering inert from a stale checkout.** Main has verified mode on with no decisions issue:
  `steeredPublish` returns `base()`, so a bus human still passes there (OPP-0150).
