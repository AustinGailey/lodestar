# 0041: Release gate `--done` needs a lock, and `--done` / `--abort` need a token

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0096
- **Decided by:** the builder (builder-3096) proposed it as the item's plan; the plan check passed with
  conditions from the reviewer agent (reviewer-5a7d), which this record includes.
- **Amends:** decision 0026, item 2, the clause "record `published` as before for a token never seen" (and
  its "no lock: as today" limit). Everything else in 0026 stands.

## Context
Decision 0026 made `lodestar release <app> --done <token>` with no lock refuse a token that already has a
`releases` row, so a repeated `--done` cannot hide a still-live failed release from Needs you. A token with no
row was still recorded as `published`, exit 0, without running verify: a typo, a token from another app's lane,
or `--done` with no value at all (the CLI read that as `True`) wrote `published` for a release nobody verified,
and an empty token (`--done ""`) fell through to a plain release that could take a GO lock.

## Decision
- **With no lock, `--done` always exits 1 and runs and records nothing.** The owner check runs first, as
  before. A token that already finished keeps its message ("this token already finished: <verdict> at <time>"),
  so the Needs-you item stays exactly as 0026 left it. Any other token gets one line: "no release in progress
  for <app> (no lock, and this token has no verdict)". No row, no changelog line, no Map snapshot.
- **`--done` and `--abort` need a non-empty token.** Given with no value, with a value that starts with `--`, or
  with an empty value, they are usage errors (exit 1, "release: --done needs a token (nothing was published)")
  before any lock, record, verify or publish command; a held lock is untouched. The CLI checks this, and so does
  `gate.release` for a Python caller (any value that is not a non-empty string).
- The lock-held `--done` paths (wrong token, verify, rollback, no verify configured) are unchanged.

## Consequences and limits
- A pipeline that published outside the gate without a `GO` and used `--done` only to record it now fails with
  exit 1. That use was never documented (adding-an-app.md always says to take a `GO` first); the
  backward-compatibility list there has a line for it.
- `--abort <token>` with no lock and a token never seen still writes an `aborted` row. Whether that should be
  refused too is filed as a separate candidate (source OPP-0096), not changed here. **Amended by 0051:** with no lock
  `--abort` now records nothing; an unseen token exits 1, a token that already has a verdict exits 0.
