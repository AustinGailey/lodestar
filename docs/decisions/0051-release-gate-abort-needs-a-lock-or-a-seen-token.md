# 0051: Release gate `--abort` with no lock records nothing

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0103
- **Decided by:** the builder (builder-3103) proposed it as the item's plan, answering the scoring question; the
  plan check passed with conditions from the reviewer agent (reviewer-5a7d), which this record includes.
- **Amends:** decision 0041, "Consequences and limits", the bullet "`--abort <token>` with no lock and a token
  never seen still writes an `aborted` row". Everything else in 0041 stands.

## Context
`lodestar release <app> --abort <token>` with no lock wrote an `aborted` row and exited 0 whatever the token was:
a typo, or another app's token, left an `aborted` row (and changelog line) for a release nobody started. A repeat
`--abort` after `--done` wrote a second row for the same token, so `token_verdict` (and the `--done` "already
finished" message) then reported `aborted` for a token that was `published`.

## Decision
- **With no lock, `--abort` records nothing.** "No lock" is decided exactly as `--done` decides it (the lock file
  is absent: `read_lock(app) is None`), after the owner check, which runs first and is unchanged.
- **A token with no verdict for this app** (a typo, another app's token: `token_verdict` filters by app) exits 1
  with one line: "release --abort refused: no release in progress for <app> (no lock, and this token has no
  verdict). Nothing was recorded. Check the token."
- **A token that already has a verdict** (a cleanup step that runs twice, or `--abort` after `--done`) exits 0
  and prints "nothing to abort: this token already finished: <verdict> at <time>. Nothing was recorded." The
  verdict it already has is never overwritten. This differs from `--done`, which exits 1 there: a repeated
  cleanup is harmless and should not fail a pipeline, a repeated "it went out" is not.
- With a lock held, `--abort` is unchanged: a matching token frees the lock, clears a `.finishing` marker and
  records `aborted`; another token is refused with "lock token mismatch".

## Consequences and limits
- A pipeline that called `--abort` with a mistyped token and no lock now fails that step (exit 1), as `--done`
  does. The backward-compatibility list in `reliability/docs/adding-an-app.md` has a line for it.
- A pipeline whose `--abort` runs after a successful `--done` now gets exit 0 and no row, where it used to write
  a misleading `aborted` row.
- `release: human` and every other gate are untouched; this only narrows what an agent can record.
