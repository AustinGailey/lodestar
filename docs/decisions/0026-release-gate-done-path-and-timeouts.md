# 0026: The release gate verifies on the `--done` path, limits each command, and ends with a verdict on SIGTERM

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0057
- **Decided by:** the builder (builder-e1f3) proposed the design as the item's plan; the plan check passed with nine
  binding conditions from the reviewer agent (reviewer-5a7d), which this record includes. The reviewer also answered
  the plan's five open questions; those answers are defaults a human may change (see "Open to the human").
- **Amends:** decision 0012 (release gate), item 7 and "Not done here".

## Context
Decision 0012 left two gaps. When the publish happens outside the gate's process (`lodestar release <app>` prints
`GO <token>`, the caller publishes and finishes with `--done <token>`), verify and rollback were not run: `--done`
recorded `published` unchecked. And the publish, verify and rollback commands had no timeout, so a hung command held
the release lane until the caller's CI limit killed the job, and a job killed that way (SIGTERM) could end with no
verdict and the lock still held. The gate is Python (`reliability/lodestar/gate.py`, standard library only).

## Decision
1. **One function finishes a release on both paths.** `gate.finish` owns verify, rollback, the record, the unlock,
   the last line and the exit code. The in-process path calls it when the publish command exited 0; `--done` calls
   it when the caller says the publish went out. Verdicts (`published`, `rolled-back`, `rollback-failed`,
   `verify-failed`), exit codes (0, 3, 4), the detail shape and so the Needs-you item are the same on both paths.
2. **What `--done <token>` does, in order.** Load the app (it needs the app's `release` settings); owner check;
   with no lock at all, refuse (exit 1, nothing run or recorded, one line naming the earlier verdict and its time) a
   token that already has a `releases` row for this app, and record `published` as before for a token never seen;
   compare the token with the lock without removing it; refuse a lock that has not printed `GO`; check the settings;
   with no verify command, record `published` and exit 0 exactly as before (amended in part by 0073: ended by
   SIGTERM or SIGHUP, that call still records `published` once and exits 128 + the signal); otherwise take the
   marker, compare the token again, and finish. Any refusal is exit 1 with nothing run and the lock kept.
3. **The `--done` guard.**
   - *GO mark.* The lock is written with `stage: gate` and rewritten (temp file, rename) to `stage: go` when the `GO`
     line is printed. `--done` is accepted only for `stage: go`; a lock without `stage` (written by the older
     version) counts as a GO lock. So a token read from `--status` during an in-process publish cannot be used to
     run verify and rollback a second time.
   - *Marker.* `--done` takes `locks/<app>.<token>.finishing` with `O_EXCL` before verify, then reads the lock again
     and compares the token under the marker. The token is part of the marker's name, so a marker left by a killed
     process can only stand in the way of that same token; markers of other tokens never block and are swept when the
     lane is next taken. A second `--done` exits 1 with "already finishing", the pid, the start time and how to clear
     it; `--status` shows it. The lock is removed before the marker.
   - *`--abort` while a `--done` is finishing.* `--abort <token>` removes the lock and then the marker and records
     `aborted`, at once. This is also how a marker left by a killed `--done` is cleared, so `--abort` cannot wait for
     the other process. If that `--done` is in fact still running, it ends with its own verdict for the same token,
     because what it found out about the live release must not be lost. So there can be two rows for one token, and
     both say so: the `aborted` row carries `detail.finishing` (pid, start time) and the changelog text "aborted
     while --done was finishing"; the later row carries `detail.aborted` and "the lock was aborted while --done was
     finishing". The `--done` never removes a lock that is no longer its token's.
4. **No command string is ever executed from the lock file.** The lock records only that `--verify` or `--rollback`
   was given as a flag on the first call (`flags`). If `--done` then has no such command from its own flag or from
   app.json, it exits 1, keeps the lock and tells the caller to repeat the flag.
5. **Timeouts.** `--publish-timeout`, `--verify-timeout` (per attempt) and `--rollback-timeout`, else app.json
   `release.timeouts.{publish,verify,rollback}`, else 3600, 600 and 900 seconds. A value must be a finite number
   above 0; there is no "no limit". One runner (`run_cmd`) starts each command in its own session, so it leads its
   own process group (Python's `start_new_session=True`, what `detached: true` plus a negative-pid kill is in Node).
   Over the limit: SIGTERM to the group, up to 5 seconds, then SIGKILL to the group every time, also when the command
   itself already exited. The command counts as failed: `publish-failed` with exit 124 (no rollback, as for any
   failed publish; the text says it may be partly live), a failed verify attempt (rc recorded as 124), or
   `rollback-failed`. `timedOut` and `timeout` are in the detail of all three; the limit in force is printed when a
   command starts and passed to it as `LODESTAR_RELEASE_TIMEOUT`. Verify and rollback write to a private temp file
   (`mkstemp`), not a pipe, so a background child cannot hang the gate; the file is removed on every path. A command
   that ends in time is not group-killed. A group is never signalled once its leader's status was collected or the
   group was found empty, and never if it is the gate's own; where the platform allows (`os.waitid` with `WNOWAIT`)
   the gate waits without collecting, so the group id stays reserved until the last signal is sent.
6. **SIGTERM and SIGHUP.** The handler sets a flag and passes SIGTERM to the running command's group. It does no
   other I/O, and it does not raise while a command runs or a record is written. The code that waits sees the flag:
   the command runner, the sliced wait between verify attempts, and a check before each command starts. The only
   place the handler raises is while the release-critical checks run, where nothing is published and nothing is
   being recorded. The verdict is decided from what happened, not from where the signal landed:
   - a publish command that exited 0 went out, whatever signal arrived, including one that reached the command
     itself. For this the gate waits up to 2 seconds for a signalled publish command to exit before it records;
   - a verify or rollback that exited 0 has passed;
   - otherwise, after the publish went out: `verify-failed`, or `rollback-failed` once the rollback had started,
     with `detail.error = "terminated by SIGTERM during verify"`. The record and the unlock come first; then the
     command's group is ended (SIGKILL after at most 2 seconds), because CI runners send SIGKILL a few seconds after
     SIGTERM. Exit code 128 + the signal number (143, 129);
   - during the publish: `publish-failed` with the reason, lock freed, same exit code. Before it: lock freed, no row;
   - a signal during a record or the unlock changes nothing: one row, the verdict already decided, its exit code
     (amended in part by 0073: on a `--done` with no verify command the row is the same and the exit code is 128 +
     the signal).
   Handlers are installed only in the main thread, never over a signal that is set to ignore (nohup), and the
   previous ones are restored on every way out. Ctrl-C behaves as before (verdict recorded, `KeyboardInterrupt`
   re-raised) and now also ends the running command's group after the record.
7. **Caller text.** Version, note, holder, token and app name never become part of a command string; they reach the
   commands only as environment variables. A value with a NUL byte is a usage error before the lock is taken. The
   token is used in a file name or printed only after it equalled the lock's hex token.
8. **Text for people.** `one_line` turns control characters (C0, DEL, C1), Unicode line separators and bidi controls
   into spaces, collapses whitespace and cuts the length. It is applied to every line the gate prints that carries
   caller text or text read back from a lock or owner file, to the stored who, version and note, to the changelog
   line and to the Needs-you title, reason and subject. A command's live output is passed through unchanged. The
   paste-ready `--done` line prints the note through `one_line` and `shlex.quote`.
9. **The GO-path warning is replaced** by an `INFO:` line saying that verify (and rollback) will run at
   `--done <token>` and which flags have to be repeated.

## Why this shape
- **Verify whoever published.** `docs/autonomy.md` applies verify-then-roll-back to every release. An opt-out on
  `--done` would let any caller skip it, so there is none; `--abort` covers a publish that did not happen.
- **A flag, then a look, instead of an exception from the handler.** An exception raised at an arbitrary instruction
  can land between a child exiting and the next line, or halfway through a record. A flag cannot.
- **Own session per command.** A group kill must not hit the gate or the caller's pipeline, and the command's
  children must die with it.
- **Record first, kill second** on the way out: the two seconds a CI runner gives are spent on the verdict and the
  lock, which only the gate can write.

## Backward compatibility
- `--done` now needs the app to load: `LODESTAR_APPS_PATH` must be set in the step that calls it. On failure it
  exits 1, keeps the lock, runs nothing, and says so.
- With a verify command configured, `--done` runs it: it can exit 3 or 4 where it always exited 0, and takes as long
  as verify and rollback take. With none configured anywhere, its output, verdict and exit code are byte for byte
  as before (tested).
- When the outside publish failed, the caller uses `--abort <token>`, not `--done`.
- A `--verify` or `--rollback` flag given on the first call must be repeated on `--done`, or live in app.json.
- New default limits: a publish over 3600 s, a verify attempt over 600 s, a rollback over 900 s is killed and fails.
- Commands run in their own session: no terminal prompts (the publish command still inherits standard input, so
  piped input works), and the gate, not the terminal, passes an interrupt on to them.
- New exit codes 124, 129 and 143, and new lines before the last line (the limit when a command starts; `INFO:`
  instead of `WARNING:` on the GO path). The last line still starts with one of the five known words.
- Stored who, version and note are one line each; a note that already was one line is unchanged.

## Consequences and limits
- A child that starts its own session escapes the group kill.
- SIGKILL of the gate cannot be handled: no verdict, the lock stays until `--abort`, and the running command carries
  on in its own session.
- On a platform without process groups only the command itself is killed. Without `os.waitid` the gate has to collect
  the leader's status to see it exit, so the last SIGKILL to a group that still has members follows a moment later.
- A publish command may itself exit 124, 129 or 143 (as with 2, 3, 4): the last line and the recorded verdict tell
  them apart.
- A `--done` killed with SIGKILL mid-verify leaves its marker and the lock; `--abort <token>` clears both, and the
  release then has an `aborted` row and no verdict. Someone has to check what is live.
- A repeated `--done` (a CI step re-run after exit 3 or 4, say) finds no lock and a row for its token, and is refused
  with exit 1 and nothing recorded. Without this, it recorded `published` and so cleared the Needs-you item of a
  release that was still live. Found in review; the plan's "no lock: as today" still holds for a token never seen
  (amended in part by 0041: with no lock, `--done` now refuses every token).
- `--done` for an app with no lock and a token never seen (one typed after an `--abort` is not one of these: the
  `aborted` row has the token) still records `published` without running anything, as before. Refusing that too, and
  making `--done` / `--abort` without a token a usage error, is filed as OPP-0096.

## Open to the human
The reviewer's defaults, used here: verify limit 600 s per attempt (the command check runner's default); no
`--no-verify`; a publish that timed out is `publish-failed` with no Needs-you item (whether it should raise one
changes decision 0012 item 5 and is filed as OPP-0095); exit codes 124 and 128 + signal; publish in its own
session with standard input inherited.

## Not done here
Staged rollouts, a budget cap, cross-machine locks, a process-tree kill on Windows, rolling back a publish that
failed or timed out, any change to the checks runner.
