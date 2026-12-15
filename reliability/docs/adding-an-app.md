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
             "rollback": "./scripts/rollback.sh"}}
```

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
0. Check the verify settings. A flag with no value, a verify or rollback command that is not a string,
   `--verify-attempts` below 1, or a `--verify-wait` that is negative or not finite: a usage error, exit 1, before
   the lock is taken and nothing is published.
1. Lock, then run the release-critical journeys. Red: `REFUSED`, exit 2, nothing is published.
2. Run the publish command (everything after `--`). Non-zero: `PUBLISH FAILED`, its exit code, no rollback. It cannot
   start (not found, not executable): `PUBLISH FAILED`, exit 127.
3. Run the verify command, up to `--verify-attempts` times (default 1), `--verify-wait` seconds apart (default 10).
   Passes: `PUBLISHED`, exit 0.
4. Verify still failing: run the rollback command. It exits 0: `ROLLED BACK`, exit 3. It fails, or there is none:
   `ROLLBACK FAILED`, exit 4, and the release shows up under Needs you until a later release is published or rolled back
   (a later release whose publish command failed put nothing new live, so it does not clear the item).
5. If the gate itself is interrupted or hits an error after the publish exited 0 (Ctrl-C during verify, for
   example), it still records `verify-failed`, or `rollback-failed` once the rollback had started, with the error,
   frees the lock and then stops with that error. The release shows up under Needs you.

Without a publish command (the `GO <token>` path, finished with `--done`), the verify and rollback commands are not
run; the gate prints a warning when they are configured.

| Exit | Last line starts | Verdict recorded | Meaning |
|---|---|---|---|
| 0 | `PUBLISHED` | `published` | live, and verified when a verify command is set |
| 2 | `REFUSED` | `refused` | a release-critical journey is red; nothing was published |
| 3 | `ROLLED BACK` | `rolled-back` | published, failed verify, rollback succeeded |
| 4 | `ROLLBACK FAILED` | `rollback-failed`, or `verify-failed` when no rollback command is set | published, failed verify, still live: a person has to act |
| other | `PUBLISH FAILED` | `publish-failed` | the publish command's own exit code; 127 when it could not start |
| 1 | a `release: ...` usage message | none | a bad or missing value for a verify flag or in app.json; nothing ran |

`--verify` and `--rollback` are shell command strings; without the flags, app.json `release.verify` and
`release.rollback` are used. The publish, verify and rollback commands get `LODESTAR_APP`,
`LODESTAR_RELEASE_VERSION`, `LODESTAR_RELEASE_NOTE` and `LODESTAR_RELEASE_WHO` in their environment and run in the
directory `lodestar release` was called from. Every verdict is written to the releases table (with the verify output
tail and the rollback exit code) and to `$LODESTAR_HOME/changelog/<app>.md`, and the lock is always released. Pick a
publish command with exit codes other than 2, 3 and 4 if a script needs to tell them apart.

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
look now. `$LODESTAR_HOME` on a fresh runner starts empty, so keep it (cache or artifact) if you want the history,
the dashboard and Needs you to carry across runs.
