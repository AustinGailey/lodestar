# 0049: Verified mode: a human decision counts only when GitHub shows a listed login made it

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0049
- **Decided by:** the claim holder (builder-e1f3) proposed it as the item's plan; the reviewer agent
  (reviewer-5a7d) approved it with ten binding conditions, after the human approved "everything
  that's waiting" in the project's chat on 2026-12-15 at 22:59Z.
- **Supersedes:** the identity limit in decision 0002's trust model ("Agent ids aren't
  authenticated"), for projects that switch verified mode on.

## Context
Bus identities are declared, not proven (decision 0002). Any agent that registers with the human
role can turn the automation dial, approve a plan or pass a post. That was acceptable while agents
only wrote code behind a review gate. At the higher automation levels, where a human decision is
the only thing between an agent and a merge or a public post, it is the weakest point.

## Decision
- **Opt-in, default off.** `lodestar.yaml` gets a strict `humans:` key: `github` (the logins that
  count as the human), `verified` (default false) and `decisions_issue`. Off, nothing changes and no
  GitHub call is made; a test runs the existing verdict fixtures both ways. `verified: true` with no
  login is invalid. This repo does not switch it on.
- **On, the bus speaks for no human where a check is decided.** Those call sites read
  `decidingHumans` (empty) instead of `humansOf`, and `deciderOf` judges a human-role caller as an
  agent. Staleness (decision 0043), presence and displays keep `humansOf`. `humansOf` itself is
  unchanged.
- **GitHub evidence for plan and merge.** Plan: a comment line `plan OPP-XXXX: Approved` by a
  listed login, created after the plan, on the decisions issue (or `--issue N`); any other text
  after the colon is a no; the newest line settles it, exactly as a bus decision did. Merge: a
  review on the current head by a listed login, or a comment line `merge #N <sha>: Approved` naming
  the head (GitHub won't let an account review its own PR). Lines match at their start; GitHub
  text shown to a person is one line, stripped of control and bidi characters, and bounded. Both
  lines are stripped the same way before "Approved" is tested, and "Approved" must stand as a word
  (end of line, a space, `.`, `,`, `:` or `!`), so "Approved? not yet" is a no, as on the bus.
- **An edited comment never approves.** GitHub lets anyone with write access edit any comment
  while it keeps its author's login, so a comment whose `updated_at` differs from its `created_at`
  (or that lacks one) approves nothing; the human posts a fresh one. A "no" in it still stops, since
  a forged veto can only stop more. Reviews count by state, which an edit can't change.
- **Verified-ness comes from main.** The plan and merge checks read `humans:` from `lodestar.yaml`
  on main (fetched), not the checkout, so a PR that sets `verified: false` can't switch the check
  off for itself. Main on: main's settings win. Main off: the checkout may only make it stricter.
  Fetch of main fails: main as last fetched decides (a stale main is still main). Never fetched:
  the check refuses and says why. The checkout never decides in main's place, since a branch
  could switch verified mode off for itself that way. An invalid `humans:` on main refuses.
- **Missing evidence is never consent.** No token, no repo, or a failed fetch: the evidence is
  missing, the check waits and names the failure, it never falls back to bus identities, and no hold
  window passes. The merge check reads GitHub at every mode.
- **Shared credentials fail closed.** The token's own login is looked up (`GET /user`). If it is
  listed, every approval it could have written is refused, hold windows can't pass, and
  `lodestar autonomy` says so with the fix: a separate bot account or GitHub App token for agents,
  or `verified: false`. **Verified mode protects nothing while agents push as the human.** In this
  repo, today, they do.
- **Turning it off is a human act.** While on, the merge check refuses a PR that changes the
  `humans:` or `autonomy:` keys of `lodestar.yaml` without a listed login's approval of its head.
  `autonomy set` refuses: the level is `lodestar.yaml` on main. The documented way out is editing
  `lodestar.yaml` on main to `verified: false`, on GitHub.
- **All GitHub reads go through an injectable fetcher**; the evidence functions are pure, and the
  tests use fixtures only. `src/review` (the review gate) is unchanged.

## Scoped out, with follow-ups
- **OPP-0119**: GitHub comment routes for the other human decisions: work orders, release, post
  decisions and the post stop (which would let a publish hold window pass again), PI and sprint
  decisions, the heading, the spend cap and its lift, and Observatory commands. Until then each
  refuses its bus path in verified mode and its refusal says so; no surface is silently left open.
- **OPP-0120**: provenance of `lodestar.yaml` itself (a GitHub-verified signature from a listed
  account, or a merged PR a listed login approved) before the policy it sets is trusted. Until
  then, main changes only through merges, and the merge check guards the two keys. OPP-0120 also
  makes every other check read the policy from main rather than the checkout (this slice does that
  only for verified-ness in the plan and merge checks).

## Consequences
A project that gives its agents their own GitHub account can make "a human approved" mean it for
plans and merges. A project that switches it on before OPP-0119 trades convenience for safety:
the decisions without a GitHub route can only be made by turning verified mode off again.
