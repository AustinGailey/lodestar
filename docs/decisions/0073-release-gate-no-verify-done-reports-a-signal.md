# 0073: A `--done` with no verify command that is ended by SIGTERM or SIGHUP exits 128 + the signal

- **Status:** accepted
- **Date:** 2026-12-18
- **Opportunity:** OPP-0127
- **Decided by:** the builder (builder-0127) proposed it as the item's plan; the plan check passed with seven
  binding conditions from the reviewer agent (reviewer-5a7d), which this record includes. The reviewer also ruled
  on the plan's open question (rule 1 below, "wherever it landed"). The plan check was `auto` at the autopilot
  level, so no human decided this. A human can veto it.
- **Amends:** decision 0026, items 2 and 6. Item 2: "with no verify command, record `published` and exit 0 exactly
  as before". Item 6, last bullet: "a signal during a record or the unlock changes nothing: ... its exit code".
  Everything else in 0026 stands.

## Context
`lodestar release <app> --done <token>` with no verify command (no flag, none in app.json) frees the lock, records
`published` and refreshes the Map snapshot (`reliability/lodestar/gate.py`, `_done`, the `if not verify` branch).
The SIGTERM/SIGHUP handler is installed for that call and only sets a flag there. Nothing on the branch read the
flag, so a call that was told to stop returned 0. With a verify command, `finish` returns 128 + the signal when it
was stopped. A CI job that was cancelled while it ran `--done` therefore ended with a step that read as a clean
finish. The verdict was right; only the exit code was not. Two reviewers raised it as non-blocking in the review
of an earlier change to the gate (PR 28).

## Decision
1. **A `--done` with no verify command.** A handled SIGTERM or SIGHUP that the call sees before it returns gives
   exit code 128 + the signal number (143, 129), wherever it landed: before the unlock, between the unlock and the
   record, after the record, or after the snapshot. The flag is read once, as the last step of the branch, after
   the unlock, the record and the snapshot. There is no early way out and still one `record` call, so:
   - the lock is freed and `published` is recorded exactly once;
   - the row (`{"token": <token>}`, no `error`) and the changelog line are the ones written without a signal. The
     verdict comes from what happened (the caller says the publish went out), never from where the signal landed,
     as in 0026 item 6;
   - stdout is unchanged (the Map snapshot line);
   - stderr gets one line: `release: terminated by SIGTERM while --done was finishing: published is recorded and
     the lock is free`.
   The branch returns the code. It does not raise `Terminated`: `release()` reports that as "nothing was published
   and the lock is free", which would be false here. Without a signal the call exits 0 with empty stderr, byte for
   byte as before.
2. **With a verify command nothing changes**, on either path. `finish` returns 128 + the signal only when it was
   stopped (the signal arrived before or during verify or rollback, and the command did not exit 0). A signal that
   lands only while `finish` records the verdict or frees the lock keeps that verdict's exit code (0, 3 or 4).
   Why the two differ: with a verify command the exit code carries the verdict of the check (0, 3, 4), and that is
   what the caller needs most, so a signal that arrives after the check ended does not replace it. With no verify
   command there is no check and no code other than 0 to protect: the unlock and the record are the whole call, so
   0026's "a signal during a record or the unlock changes nothing" would leave no call that reports a signal. Both
   paths already agree for a signal that arrives before the work starts (128 + the signal).
3. **What 143 or 129 means to a caller of a `--done` with no verify command:** the gate was told to stop, and the
   release is recorded as `published` with the lock free. It does not mean the release failed or that anything is
   half done. Read the history (`lodestar release <app> --status`, or the changelog) rather than the code. A second
   `--done` with the same token is refused (exit 1, "this token already finished: published"), as for any finished
   token.

## Limits
- A signal that arrives after the flag is read (the last few instructions before the process exits) still ends as
  exit 0. No check can close that window.
- A signal before the handler is installed (the start of `release()`), or SIGKILL at any time, ends the process the
  default way: the GO lock is kept and there is no row. `--status`, then `--done` again or `--abort <token>`.
- A `--done` that is refused (wrong token, owner check, a lock that did not print GO, a bad setting: exit 1, nothing
  run, lock kept) stays exit 1 even if a signal arrived. The refusal is what the caller has to act on.
- A signal that is set to ignore (SIGHUP under `nohup`) gets no handler, sets no flag, and the exit code is 0.
- SIGINT (Ctrl-C) is out of scope: on this branch it raises `KeyboardInterrupt` as before.
- A caller that treats any non-zero `--done` as "the release failed" now sees 143 or 129 for a cancelled job whose
  release is recorded as published. That is the intent (a cancelled job must not read as a clean finish); the
  upgrade list in `reliability/docs/adding-an-app.md` has a line for it.

## How it is tested
`reliability/tests/test_external.py` runs `--done` in a child process that sends itself the real signal from a hook
at a fixed line (no sleep) and checks that the handler has run before it carries on: inside `release_lock` before
the lock is removed (the existing `_in_lane` seam), before and after the `record` call, and after `snapshot`. For
SIGTERM and SIGHUP at each of the four points: the exit code, the exact stderr and stdout, one row and one changelog
line equal to the ones without a signal, no lock, and a second `--done` refused. Also: an ignored SIGHUP is exit 0,
and a refused `--done` stays exit 1. No test seam was added to the gate for this.

## Rollback
Revert the commit. The no-verify `--done` then exits 0 again when it is told to stop; no stored data changes shape.
