# Adding an app

1. `apps/<app>/app.json`: name, `adapter`, url, SLO target, `release.critical`.
2. Write `adapters/<name>/adapter.py`:
   ```python
   from lodestar.model import Result
   from lodestar.checks import probe, staging, generic
   # probe:   http_check, redirect_check, tls_check, dns_check, form_check
   # staging: instance(cmd, cwd) starts the real server on a free port with an empty data dir; call(), wait_for()
   # generic: crawl_page, wiring, proof, not_built

   def crawl(ctx):                            # optional: build the registry from the app itself
       return {"app": ctx["app"], "journeys": [...], "checks": [...]}

   def my_check(ctx, c):                      # ctx: app, cfg, reg, root, args; c: the registry check
       return Result(c["id"], "pass", "what was proven", {"evidence": "..."}, subject="what exactly")

   CHECKS = {"my_check": my_check}
   ```
3. Write the journeys from the user's side in `apps/<app>/curated.json`: what do they press, what must happen, where
   do they see it. Then one check per link in the chain that can break. Prefer the real path; mock only effects that
   leave the building (posting, sending, charging).
4. `bin/lodestar crawl <app>` (or hand-write `registry.json`), `bin/lodestar validate <app>`, `bin/lodestar run <app>`.
5. Embed the report-broken snippet if the app has a page:
   `<script src="http://localhost:4677/snippet.js" data-app="<app>"></script>`.
6. Route the app's publishes through `bin/lodestar release <app> --who <you> --note "<line>" -- <deploy command>`.

`adapters/harborbikes/adapter.py` is the short example; `adapters/ledgerleaf/adapter.py` shows a journey whose result
comes from a background worker.

## An app in its own repository

A real app does not move into `reliability/apps`. It keeps its Lodestar files in its own repository and points
Lodestar at them. No adapter code is needed when every check is a command the repository already has (an end-to-end
test, a smoke script, a typecheck).

**Layout** (the folder name is the app name; any directory name works for `lodestar/`):
```
your-app-repo/
  lodestar/
    yourapp/
      app.json         required
      registry.json    journeys + checks
      curated.json     optional: hand-written journeys, validated too
      MAP.md           optional: the Map strips
      adapter.py       optional: CHECKS = {...} for checks that are not a command
  src/ ...
```

**Register it** with `LODESTAR_APPS_PATH`: one or more directories (separated by `:`; `;` on Windows), each holding
`<app>/app.json`. Built-in apps come first; a name registered twice is an error, never a silent shadow.
```bash
export LODESTAR_APPS_PATH="$PWD/lodestar"       # run from your-app-repo
/path/to/lodestar/reliability/bin/lodestar apps   # yourapp is listed, with its folder
```
`validate`, `run`, `health`, `report`, `map` and `release` then work as they do for the samples.

**app.json**. `source` is resolved from the folder holding app.json (an absolute path stays as it is; left out, it is
that folder). `adapter` may be left out or `null`.
```json
{"name": "Your App", "url": "https://app.example.com", "source": "../..", "slo": 99.0,
 "release": {"critical": ["j.sign-in", "j.checkout"],
             "verify": "curl -fsS https://app.example.com/api/health",
             "rollback": "./scripts/rollback.sh",
             "timeouts": {"publish": 1800, "verify": 120, "rollback": 600}}}
```
`release.timeouts` is optional: seconds for the publish, for each verify attempt and for the rollback (defaults 3600,
600 and 900; see "Timeouts" below).

**Command checks**. `"run": "command"` is a built-in runner. It runs `args.cmd` with the app's `source` directory
as the working directory and passes only on exit code 0. A non-zero exit, a timeout (`args.timeout` seconds, default
600; the whole process group is killed) or a command that cannot start is a fail. The tail of the combined output is
stored as the evidence. `cmd` is a list (no shell) or a string (run through the shell); `args.env` adds variables
and wins over the caller's environment and the built-in `LODESTAR_APP`. The check ends when the command itself exits;
a background child it left running is not waited for.
```json
{"app": "yourapp",
 "journeys": [{"id": "j.checkout", "title": "A customer can pay for a basket", "criticality": "critical",
               "owner": "payments", "trigger": {"route": "/basket", "element": "Pay", "action": "click"},
               "chain": [{"step": "POST /api/orders", "actor": "page", "consumer": "server"}],
               "result": {"where": "the order confirmation page"}, "checks": ["e2e.checkout"]}],
 "checks": [{"id": "e2e.checkout", "kind": "journey", "journey": "j.checkout", "run": "command",
             "args": {"cmd": ["pnpm", "exec", "playwright", "test", "e2e/checkout.spec.ts"], "timeout": 900,
                      "env": {"CI": "1"}},
             "title": "Checkout end to end"}]}
```

**Release with verify and automatic rollback**:
```bash
lodestar release yourapp --who "$USER" --note "1.8.0: faster checkout" --version 1.8.0 \
  --verify "curl -fsS https://app.example.com/api/health" --verify-attempts 5 --verify-wait 15 \
  --rollback "./scripts/rollback.sh" \
  -- ./scripts/deploy.sh
```
0. Check the settings. A flag with no value, a verify or rollback command that is not a string,
   `--verify-attempts` below 1, a `--verify-wait` that is negative or not finite, a timeout that is not a finite
   number above 0, or a NUL byte in `--who`, `--note` or `--version`: a usage error, exit 1, before the lock is
   taken and nothing is published.
1. Lock, then run the release-critical journeys. Red: `REFUSED`, exit 2, nothing is published.
2. Run the publish command (everything after `--`). Non-zero: `PUBLISH FAILED`, its exit code, no rollback. It cannot
   start (not found, not executable): `PUBLISH FAILED`, exit 127. It runs longer than `--publish-timeout`: it is
   killed, `PUBLISH FAILED`, exit 124, no rollback (it may be partly live: check).
3. Run the verify command, up to `--verify-attempts` times (default 1), `--verify-wait` seconds apart (default 10).
   Passes: `PUBLISHED`, exit 0. An attempt that runs longer than `--verify-timeout` is killed and counts as failed.
4. Verify still failing: run the rollback command. It exits 0: `ROLLED BACK`, exit 3. It fails, runs longer than
   `--rollback-timeout`, or there is none: `ROLLBACK FAILED`, exit 4, and the release shows up under Needs you until
   a later release is published or rolled back (a later release whose publish command failed put nothing new live,
   so it does not clear the item).
5. If the gate itself is stopped or hits an error after the publish exited 0 (Ctrl-C, SIGTERM from a cancelled CI
   job, SIGHUP, an exception), it still records `verify-failed`, or `rollback-failed` once the rollback had started,
   with the reason, frees the lock, ends the command that was running, and only then stops. The release shows up
   under Needs you. See "When the gate is told to stop" below.

**A pipeline that publishes itself: `GO <token>`, then `--done <token>`.** Leave out the publish command when the
publish happens outside this process (another CI job, a manual step). The gate checks, keeps the lock and prints
`GO <token>` as its last line. The caller publishes, then finishes with `--done`, which verifies and rolls back
exactly like step 3 to 5, with the same verdicts and exit codes 0, 3 and 4:
```bash
out=$(lodestar release yourapp --who "$USER" --note "1.8.0: faster checkout") || exit   # 2: refused, nothing to publish
token=$(printf '%s\n' "$out" | awk '/^GO /{print $2}')
if ./scripts/deploy.sh; then
  lodestar release yourapp --who "$USER" --done "$token" --version 1.8.0     # verify; roll back if it fails; exit 0, 3 or 4
else
  lodestar release yourapp --who "$USER" --abort "$token"                     # the publish did not happen: free the lane
fi
```
- `--done` uses `--verify`/`--rollback` from its own flags, else from app.json. A command given as a flag on the
  first call is **not** stored (the gate never executes a string read back from the lock file): the lock only notes
  that the flag was given, and `--done` exits 1, with the lock kept, until you repeat the flag. Prefer app.json.
- The commands get the version from `--done --version`, the note from `--done --note` (else the first call's) and
  the holder as `LODESTAR_RELEASE_WHO`.
- `--done` needs the app to load, so `LODESTAR_APPS_PATH` must be set in that step too. A wrong token, an app that
  does not load, a bad setting or a missing flag: exit 1, nothing runs, the lock is kept. With no lock at all
  (no `GO` was taken, or the release already finished) `--done` exits 1 and records nothing.
- `--done` is refused while the lock belongs to a release that runs its own publish command (that process finishes
  itself); it is accepted only once `GO` was printed (`--status` shows `"stage": "go"`).
- Two `--done` calls with one token cannot both verify: the first takes `locks/<app>.<token>.finishing`; the second
  exits 1 and names the pid and start time (`--status` shows it under `finishing`). If that first process was killed,
  `--abort <token>` clears the lock and the marker. A marker for an older token never blocks anything.
- `--abort <token>` with no lock records nothing: a token with no verdict for this app (a typo, another app's
  token) exits 1; a token that already finished (a cleanup step that runs twice) exits 0 and names its verdict.
- `--abort <token>` while a `--done` is still verifying frees the lane at once and records `aborted`. The `--done`
  still ends with its own verdict for the same token; both changelog lines and both rows say that this happened.
- With no verify command anywhere, `--done` does what it always did: records `published`, exits 0. Ended by SIGTERM
  or SIGHUP before it returns, it still frees the lock and records `published` once, then exits 143 or 129 with one
  line on stderr (decision 0073).

| Exit | Last line starts | Verdict recorded | Meaning |
|---|---|---|---|
| 0 | `PUBLISHED` | `published` | live, and verified when a verify command is set |
| 2 | `REFUSED` | `refused` | a release-critical journey is red; nothing was published |
| 3 | `ROLLED BACK` | `rolled-back` | published, failed verify, rollback succeeded |
| 4 | `ROLLBACK FAILED` | `rollback-failed`, or `verify-failed` when no rollback command is set | published, failed verify, still live: a person has to act |
| 124 | `PUBLISH FAILED` | `publish-failed` | the publish command ran over its timeout and was killed; not rolled back, may be partly live |
| 127 | `PUBLISH FAILED` | `publish-failed` | the publish command could not start |
| 129, 143 | `ROLLBACK FAILED`, or `PUBLISH FAILED`; no verdict line from a `--done` with no verify command | `verify-failed` or `rollback-failed`; `publish-failed` during the publish; none before it; `published` from a `--done` with no verify command | the gate was ended by SIGHUP (129) or SIGTERM (143) |
| other | `PUBLISH FAILED` | `publish-failed` | the publish command's own exit code |
| 1 | a `release: ...` usage message | none | a bad or missing value for a flag or in app.json, or a `--done` that was refused; nothing ran |

`--verify` and `--rollback` are shell command strings; without the flags, app.json `release.verify` and
`release.rollback` are used. The publish, verify and rollback commands get `LODESTAR_APP`,
`LODESTAR_RELEASE_VERSION`, `LODESTAR_RELEASE_NOTE`, `LODESTAR_RELEASE_WHO` and `LODESTAR_RELEASE_TIMEOUT` (the
seconds that command has) in their environment and run in the directory `lodestar release` was called from. Version,
note and holder reach a command only through those variables, never inside a command string, so quote them when you
use them (`"$LODESTAR_RELEASE_NOTE"`). Every verdict is written to the releases table (with the verify output
tail and the rollback exit code) and to `$LODESTAR_HOME/changelog/<app>.md`, and the lock is always released. What the
gate prints or stores for people (changelog line, Needs-you text, its own messages) is one line with control
characters removed; a command's own output is passed through as it is. Pick a publish command with exit codes other
than 2, 3, 4, 124, 129 and 143 if a script needs to tell them apart: a publish command may exit with any of them
itself, and then only the last line and the recorded verdict say which it was.

**Timeouts.** Each command has a limit in seconds: `--publish-timeout` (default 3600), `--verify-timeout` (default
600, per attempt) and `--rollback-timeout` (default 900); without a flag, app.json `release.timeouts.publish`,
`.verify` and `.rollback`. A value must be a finite number above 0. There is no "no limit": a long deploy sets a
larger number. The limit in force is printed when a command starts. Each command runs in its own session, so it leads
its own process group. Over the limit the group gets SIGTERM, then SIGKILL 5 seconds later (every time, so a child
that ignores SIGTERM dies too), and the command counts as failed: `publish-failed` (exit 124), a failed verify
attempt, or `rollback-failed`. The record says `timedOut` and the limit, and the changelog and the Needs-you item say
"timed out after Ns". A command that ends in time is left alone, including anything it started in the background.
Limits of this:
- a child that starts its own session (`setsid`, a daemon) is outside the group and survives the kill;
- because of the own session, a command cannot prompt on the terminal. The publish command still inherits standard
  input, so piped input works; verify and rollback get no input;
- on a platform without process groups only the command itself is killed, not its children (the reliability half
  targets Linux and macOS).

**When the gate is told to stop.** SIGTERM and SIGHUP (unless SIGHUP is ignored, as under `nohup`) are handled:
- during the gate checks, or before the publish command started: the lock is freed, nothing is recorded, exit
  128 + the signal number (143 for SIGTERM, 129 for SIGHUP);
- while the publish command runs: its group gets SIGTERM and up to 2 seconds. If it still exits 0 it went out and the
  gate carries on as below; otherwise `publish-failed` is recorded, not rolled back, exit 143 or 129;
- after the publish went out (the `--done` path included): a verify or rollback that has already exited 0 counts.
  Otherwise the gate records `verify-failed`, or `rollback-failed` once the rollback had started, frees the lock,
  then ends the running command's group (SIGTERM at once, SIGKILL after at most 2 seconds) and exits 143 or 129.
  The release is still live and shows under Needs you;
- a signal that arrives while a verdict is being written or the lock freed changes nothing when a verify command is
  set (either path): one row, the verdict already decided, its exit code;
- a `--done` with no verify command is only that unlock and that record. A signal that arrives before it returns
  changes neither: the lock is freed and `published` is recorded once, as without a signal. The exit code is 143 or
  129 and stderr has one line, `release: terminated by SIGTERM while --done was finishing: published is recorded and
  the lock is free`. So 143 here does not mean the release failed: read the history (`--status`). A second `--done`
  with that token is refused as already finished (decision 0073).

Ctrl-C does the same as before (the verdict is recorded, the interrupt is passed on) and now also ends the running
command's group. SIGKILL cannot be handled: the lock stays (`--status`, then `--abort <token>`), no verdict is
recorded, and the command that was running carries on in its own session.

**If you already use `--done`, or upgrade a pipeline** (everything that behaves differently, in one list):
- `--done` now needs the app to load: set `LODESTAR_APPS_PATH` in the step that calls it. If the app does not load,
  `--done` exits 1, keeps the lock and runs nothing, and the message says so.
- With a verify command configured (flag or app.json), `--done` runs it, so it can now exit 3 or 4 where it always
  exited 0, and it takes as long as verify and rollback take. With none configured, its output, verdict and exit
  code are unchanged, unless it is ended by SIGTERM or SIGHUP: the verdict is still `published`, the exit code is now
  143 or 129 where it was 0 (decision 0073).
- When the outside publish failed, call `--abort <token>`, not `--done`: `--done` says "it went out".
- A `--done <token>` whose token already has a verdict (a re-run CI step, say) now exits 1 and records nothing; it
  used to record `published` again, which hid a still-live failed release from Needs you. Take a new `GO` instead.
- `--done` with no lock now always exits 1 and records nothing (a token never seen used to be recorded as `published`
  without verify); `--done` / `--abort` with no token value are usage errors.
- `--abort` with no lock now records nothing: a token never seen for this app exits 1 (it used to write an `aborted`
  row and exit 0); a token that already has a verdict exits 0 without a second row (decision 0051).
- A `--verify` or `--rollback` flag given on the first call must be repeated on `--done` (or moved to app.json).
- New default limits: a publish over 3600 s, a verify attempt over 600 s or a rollback over 900 s is now killed and
  counts as failed. Raise the limit for a slower command.
- Commands run in their own session: no terminal prompts, and a kill of the gate's own process group (Ctrl-C in a
  terminal) no longer reaches them directly; the gate ends them itself.
- The gate now exits 143 or 129 with a verdict on SIGTERM or SIGHUP, and 124 for a publish that timed out.
- The first call prints two more kinds of line before its last line: the limit when a command starts, and an `INFO:`
  line on the `GO` path when verify is configured (it replaces the old `WARNING:`). The paste-ready `--done` line now
  quotes the note for the shell, and its version placeholder is `VERSION`.

**A GitHub Actions sketch** (generic; put your own deploy, health and rollback commands in):
```yaml
name: release
on: { workflow_dispatch: { inputs: { version: { required: true }, note: { required: true } } } }
concurrency: release            # one release at a time across runners; the lock covers one machine
jobs:
  release:
    runs-on: ubuntu-latest
    env:
      LODESTAR_HOME: ${{ github.workspace }}/.lodestar
      LODESTAR_APPS_PATH: ${{ github.workspace }}/lodestar
      RELEASE_VERSION: ${{ inputs.version }}
      RELEASE_NOTE: ${{ inputs.note }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/checkout@v4
        with: { repository: <owner>/lodestar, path: .lodestar-src }
      # install your app's dependencies here, so the command checks can run
      - name: Gate, publish, verify, roll back on failure
        run: |
          .lodestar-src/reliability/bin/lodestar release yourapp --who "ci:${{ github.actor }}" \
            --note "$RELEASE_NOTE" --version "$RELEASE_VERSION" \
            --verify "./scripts/verify-release.sh" --verify-attempts 5 --verify-wait 15 \
            --rollback "./scripts/rollback.sh" \
            -- ./scripts/deploy.sh
      - if: always()
        uses: actions/upload-artifact@v4
        with: { name: lodestar-release, path: .lodestar/changelog }
```
A non-zero exit fails the job: 2 means nothing went out, 3 means it went out and came back, 4 means someone must
look now. Give the job a `timeout-minutes` above the three limits added up, so the gate's own timeouts act first; if
the job is cancelled anyway, the gate gets SIGTERM and still records a verdict and frees the lock. `$LODESTAR_HOME` on a fresh runner starts empty, so keep it (cache or artifact) if you want the history,
the dashboard and Needs you to carry across runs.
