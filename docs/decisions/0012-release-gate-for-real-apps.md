# 0012: The release gate works for real apps: own-repo registration, command checks, verify then roll back

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0043
- **Decided by:** the human asked for the gap to be closed (in the project chat on 2026-12-14, about the
  journey-simulation gap list: *"fix these"*). The design below is the builder's (builder-0300), adopted by the PR
  that implements OPP-0043.

## Context
The reliability half (decision 0006) had a release gate that only knew the two sample apps in `reliability/apps`,
and each app needed a Python adapter inside this repository. A project run with Lodestar could not put its own
releases behind the gate. The gate also stopped at "the publish command exited 0": nothing checked the release once
it was live and nothing undid a bad one. Decision 0008 listed automatic rollback as the missing piece that makes
`release: auto` safer.

## Decision
1. **Apps register from their own repository.** `LODESTAR_APPS_PATH` is an `os.pathsep`-separated list of
   directories, each holding `<app>/app.json` (plus `registry.json`, optional `curated.json`, `MAP.md`, and an
   optional `adapter.py` in that same folder). Built-in apps come first. A name registered twice, against a built-in
   app or another external one, is an error. For an external app, `source` resolves from the folder holding app.json.
   The app's files stay in the app's repository; nothing about a private app has to be committed here.
2. **A check can be a command.** `"run": "command"` is a built-in runner available to every app, with
   `args: {cmd, timeout, env}`. It runs in the app's source directory, passes only on exit code 0, fails on a non-zero
   exit, a timeout or a command that cannot start, and stores the tail of the output as evidence. With it, `adapter`
   may be left out. An adapter function of the same name wins, so existing adapters are unaffected. `args.env` is
   applied last, so it wins over the caller's environment and the built-in `LODESTAR_APP`. The check waits for the
   command itself, not for a background child that still holds its output.
3. **Verify, then roll back.** After a publish command that exits 0, `lodestar release` runs a verify command
   (`--verify`, else app.json `release.verify`), retrying `--verify-attempts` times (default 1) with `--verify-wait`
   seconds between (default 10). If it still fails, the gate runs the rollback command (`--rollback`, else
   `release.rollback`). Both are shell command strings and get `LODESTAR_APP`, `LODESTAR_RELEASE_VERSION`,
   `LODESTAR_RELEASE_NOTE` and `LODESTAR_RELEASE_WHO`, as does the publish command. The settings are checked before
   the lock is taken: a verify flag with no value, a verify or rollback command that is not a string (flag or
   app.json), attempts below 1, or a wait that is negative or not finite is a usage error (exit 1) and nothing is
   published.
4. **Exit codes and verdicts** (each verdict is written to the releases table and the changelog, with the verify
   output tail and the rollback exit code; the lock is always released):

   | Exit | Last line starts | Verdict |
   |---|---|---|
   | 0 | `PUBLISHED` | `published` |
   | 2 | `REFUSED` | `refused` (a release-critical journey is red; nothing published) |
   | 3 | `ROLLED BACK` | `rolled-back` (verify failed, rollback exited 0) |
   | 4 | `ROLLBACK FAILED` | `rollback-failed` (rollback exited non-zero) or `verify-failed` (no rollback command) |
   | the publish command's own | `PUBLISH FAILED` | `publish-failed` (no rollback: nothing is assumed to be live) |
   | 127 | `PUBLISH FAILED` | `publish-failed` (the publish command could not start) |

5. A release that failed verify and is still live (`rollback-failed`, `verify-failed`) is a Needs-you item until a
   later release of that app is published or rolled back. A later `publish-failed` release does not clear it: nothing
   new went live. The one-lane check counts the new verdicts, `publish-failed` included, as releases.
6. **Nothing after a successful publish goes unrecorded.** If verify or rollback raises, or the gate is interrupted
   (Ctrl-C), it records `verify-failed`, or `rollback-failed` once the rollback had started, with the error text in
   `detail.error`, releases the lock and re-raises. The release shows under Needs you.
7. On the `GO <token>` path (no publish command) verify and rollback are not run; the gate prints a warning when
   they are configured. *Amended by decision 0026 (OPP-0057): `--done <token>` now runs verify and rollback, and the
   warning is replaced by an information line.*

## Why this shape
- **Commands, not plugins.** A real app already has its end-to-end tests, a health URL and a deploy script. Wrapping
  them as commands needs no Python and no change to this repository, and the same contract works from a laptop or CI.
- **An environment variable, not a config file.** CI sets it in one line, and a private app's path never has to be
  committed anywhere public.
- **Lodestar runs the rollback but does not know how to roll back.** The app owns that command. Lodestar owns the
  order of events, the record and the exit code.
- **Distinct exit codes** let CI tell "nothing went out" (2) from "went out and came back" (3) from "someone must look
  now" (4) without parsing output.

## Consequences
- A publish command that itself exits 2, 3 or 4 is indistinguishable from those gate outcomes by exit code alone; the
  last output line and the recorded verdict still tell them apart.
- Verify is only as good as its command. A health URL that answers 200 while checkout is broken passes.
- Command checks run whatever the registry says, with the caller's permissions. The registry is code: review it like code.
- The lock and the results store are per machine (`$LODESTAR_HOME`). CI on fresh runners needs its own concurrency
  limit and has to keep `$LODESTAR_HOME` if history should carry over.

- A signal that Python does not turn into an exception (SIGTERM by default, SIGKILL always) still ends the gate
  without a verdict after the publish. Ctrl-C and errors are covered. *Closed for SIGTERM and SIGHUP by decision
  0026; SIGKILL cannot be handled.*

## Not done here
- Verify on the `GO <token>` / `--done` path (a publish that happens outside the process), and timeouts for the
  publish, verify and rollback commands (the caller's CI limit applies). Both are filed as OPP-0057. *Both are
  done: see decision 0026.*
- Staged or percentage rollouts, and a budget cap for agents.
