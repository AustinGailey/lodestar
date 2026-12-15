"""Release gate: one publisher per app at a time, no release that turns a critical journey red, and a release that
fails its check after publishing is rolled back.

  lodestar release <app> --who <session> --note "<changelog line>" [--version <v>] [--verify "<shell command>"]
      [--rollback "<shell command>"] [--verify-attempts N (1)] [--verify-wait SECONDS (10)] -- <publish command...>
    0. if $LODESTAR_HOME/locks/<app>.owner.json exists, --who must equal its `who` (the single owner session)
    1. take $LODESTAR_HOME/locks/<app>.lock (O_EXCL; a lock older than 60 min is reported, never stolen silently)
    2. run the app's checks for the journeys in app.json release.critical (plus anything that was green and is
       critical) against the candidate (LODESTAR_CANDIDATE=<dir> when the candidate is not the working copy)
    3. red -> refuse, record verdict "refused" with the failing journeys, release the lock, exit 2
    4. green -> run the publish command (or, for a publish that happens outside this process, print
       "GO <token>" and keep the lock until `lodestar release <app> --done <token> --version <v>`)
    5. publish exited 0 and there is a verify command (--verify, else app.json release.verify): run it, up to
       --verify-attempts times, --verify-wait seconds apart. Exit 0 -> "published". Still failing -> run the rollback
       command (--rollback, else app.json release.rollback): exit 0 -> "rolled-back", exit 3; non-zero ->
       "rollback-failed", exit 4; no rollback command -> "verify-failed", exit 4. A publish command that exits
       non-zero is "publish-failed" with its return code and is not rolled back; one that cannot start is
       "publish-failed", exit 127. An exception or an interrupt after the publish exited 0 still records a verdict
       ("verify-failed", or "rollback-failed" once the rollback had started, with the error in detail.error) before
       the lock is released, so the release shows under Needs you.
    6. append the changelog line to $LODESTAR_HOME/changelog/<app>.md and the releases table (every verdict, with the
       verify output tail and the rollback return code), and release the lock

  Before the lock is taken the verify settings are checked: verify and rollback (flag or app.json) must be shell
  command strings, --verify-attempts a whole number >= 1, --verify-wait a finite number >= 0. A bad value is a usage
  error (exit 1) and nothing is published. On the "GO <token>" path (no publish command) verify and rollback are not
  run; the gate prints a warning when they are configured.

  Exit codes: 0 published · 2 refused · 3 rolled back · 4 verify failed and the release is still live · else the
  publish command's own. The last line printed starts PUBLISHED, REFUSED, PUBLISH FAILED, ROLLED BACK or ROLLBACK FAILED.
  The publish, verify and rollback commands get LODESTAR_APP, LODESTAR_RELEASE_VERSION, LODESTAR_RELEASE_NOTE and
  LODESTAR_RELEASE_WHO in their environment. Verify and rollback run through the shell, in the caller's directory.
"""
import json, math, os, subprocess, sys, time
from . import store, health, run as runner
from .model import load_app, now_iso

LOCKS = os.path.join(store.HOME, "locks")
LOGS = os.path.join(store.HOME, "changelog")
LIVE = ("published", "publish-failed", "rolled-back", "rollback-failed", "verify-failed")   # verdicts where the publish command ran
WENT_OUT = ("published", "rolled-back", "rollback-failed", "verify-failed")   # ... and exited 0: these say what is live now
STUCK = ("rollback-failed", "verify-failed")   # a release that failed its verify and is still live
RC = {"published": 0, "refused": 2, "rolled-back": 3, "rollback-failed": 4, "verify-failed": 4}
TAIL = 2000


def lock_path(app):
    return os.path.join(LOCKS, app + ".lock")


def status(app):
    p = lock_path(app)
    st = {"app": app}
    if os.path.exists(p):
        with open(p) as f:
            L = json.load(f)
        st.update(lockedBy=L.get("who"), lockAt=L.get("at"), token=L.get("token"), lockAgeMin=int((time.time() - os.path.getmtime(p)) / 60))
    with store.db() as c:
        r = c.execute("select * from releases where app=? order by at desc, rowid desc limit 1", (app,)).fetchone()
    st["last"] = dict(r) if r else None
    st["owner"] = owner(app)
    return st


def owner(app):
    """$LODESTAR_HOME/locks/<app>.owner.json {app, who, role, at, rule, notes}: the one session that may publish."""
    p = os.path.join(LOCKS, app + ".owner.json")
    if not os.path.exists(p):
        return None
    try:
        with open(p) as f:
            return json.load(f)
    except ValueError:
        return {"who": "?", "at": None, "rule": "owner file unreadable: " + p}


def foreign_releases(app):
    """releases recorded since the owner file's `at` by anyone but the owner (release.one-lane goes red on them)."""
    o = owner(app)
    if not o:
        return []
    with store.db() as c:
        rows = c.execute("select * from releases where app=? and at>=? and verdict in (%s) order by at" % ",".join("?" * len(LIVE)), (app, o.get("at") or "") + LIVE).fetchall()
    return [dict(r) for r in rows if (r["who"] or "") != o.get("who")]


def acquire(app, who, note):
    os.makedirs(LOCKS, exist_ok=True)
    o = owner(app)
    if o and who != o.get("who"):
        raise SystemExit("release refused: %s is owned by %s since %s (%s). Only that session publishes; hand over via %s."
                         % (app, o.get("who"), o.get("at"), (o.get("rule") or "")[:120], o.get("notes") or "the shared notes folder"))
    token = "%x" % int(time.time() * 1000)
    try:
        fd = os.open(lock_path(app), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        st = status(app)
        raise SystemExit("release lane busy: %s holds %s since %s (%d min). Wait, or ask that session to finish with "
                         "`lodestar release %s --done <token>` / `--abort <token>`." % (st.get("lockedBy"), app, st.get("lockAt"), st.get("lockAgeMin", 0), app))
    with os.fdopen(fd, "w") as f:
        json.dump({"who": who, "at": now_iso(), "note": note, "token": token, "pid": os.getpid()}, f)
    return token


def release_lock(app, token=None):
    p = lock_path(app)
    if not os.path.exists(p):
        return False
    with open(p) as f:
        L = json.load(f)
    if token and L.get("token") != token:
        raise SystemExit("lock token mismatch: held by %s (%s)" % (L.get("who"), L.get("token")))
    os.remove(p)
    return True


def stuck(app):
    """the app's latest release whose publish command exited 0, when it failed verify and was not rolled back (a later
    published or rolled-back release clears it; a later publish-failed one changed nothing that is live, so it does
    not) -> releases row with detail parsed, else None."""
    with store.db() as c:
        r = c.execute("select * from releases where app=? and verdict in (%s) order by at desc, rowid desc limit 1" % ",".join("?" * len(WENT_OUT)), (app,) + WENT_OUT).fetchone()
    if not r or r["verdict"] not in STUCK:
        return None
    try:
        return dict(r, detail=json.loads(r["detail"] or "{}"))
    except ValueError:
        return dict(r, detail={})


def shell(cmd, env):
    """run a verify/rollback command through the shell, echo its output -> (rc, output tail)."""
    p = subprocess.run(cmd, shell=True, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    if p.stdout:
        print(p.stdout, end="" if p.stdout.endswith("\n") else "\n", flush=True)
    return p.returncode, p.stdout[-TAIL:]


def settings(rel, verify, rollback, attempts, wait):
    """check the verify settings before anything is locked or published -> (verify, rollback, attempts, wait).
    A flag wins over app.json release.verify / release.rollback. A bad value is a usage error (SystemExit)."""
    out = []
    for name, flag in (("verify", verify), ("rollback", rollback)):
        v, where = (flag, "--" + name) if flag is not None else (rel.get(name), "app.json release." + name)
        if v is not None and (not isinstance(v, str) or not v.strip()):
            raise SystemExit("release: %s must be a shell command string, not %s" % (where, json.dumps(v, default=str)[:80]))
        out.append(v)
    if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 1:
        raise SystemExit("release: --verify-attempts must be a whole number, 1 or more (got %r)" % (attempts,))
    if isinstance(wait, bool) or not isinstance(wait, (int, float)) or not math.isfinite(wait) or wait < 0:
        raise SystemExit("release: --verify-wait must be a number of seconds, 0 or more (got %r)" % (wait,))
    return out[0], out[1], attempts, float(wait)


def after_publish(verify, rollback, attempts, wait, env, detail):
    """verify the release that was just published; roll it back when verify keeps failing -> verdict. `detail` is
    filled in as it goes (verify before the first attempt, rollback before the rollback starts), so a caller that
    catches an exception can tell how far it got."""
    for i in range(1, attempts + 1):
        detail["verify"] = v = {"cmd": verify, "attempts": i, "rc": None, "tail": ""}
        print("verify (attempt %d of %d): %s" % (i, attempts, verify), flush=True)
        v["rc"], v["tail"] = shell(verify, env)
        if v["rc"] == 0:
            return "published"
        if i < attempts:
            time.sleep(wait)
    if not rollback:
        detail["rollback"] = None
        return "verify-failed"
    detail["rollback"] = rb = {"cmd": rollback, "rc": None, "tail": ""}
    print("verify failed (exit %d); rolling back: %s" % (v["rc"], rollback), flush=True)
    rb["rc"], rb["tail"] = shell(rollback, env)
    return "rolled-back" if rb["rc"] == 0 else "rollback-failed"


def record(app, who, version, note, verdict, detail):
    rid = store.new_id("rel")
    v, rb = (detail or {}).get("verify"), (detail or {}).get("rollback")
    more = ""
    if v and v.get("rc") != 0:
        more = " · verify exit %s after %s attempt(s)" % (v.get("rc"), v.get("attempts"))
        more += " · rollback exit %s" % rb.get("rc") if rb else " · no rollback command"
    if (detail or {}).get("error"):
        more += " · " + " ".join(str(detail["error"]).split())[:200]
    with store.db() as c:
        c.execute("insert into releases values(?,?,?,?,?,?,?,?)", (rid, app, now_iso(), who, version, note, verdict, json.dumps(detail, default=str)))
    os.makedirs(LOGS, exist_ok=True)
    with open(os.path.join(LOGS, app + ".md"), "a") as f:
        f.write("- %s · %s · %s · %s · %s%s\n" % (now_iso(), verdict, version or "-", who, note, more))
    return rid


def evaluate(app):
    """run the release-critical journeys now -> (ok, red journeys)."""
    cfg, reg = load_app(app)
    crit = set(cfg.get("release", {}).get("critical") or [j["id"] for j in reg["journeys"] if j["criticality"] == "critical"])
    ids = set()
    for j in reg["journeys"]:
        if j["id"] in crit:
            ids.update(j.get("checks", []))
    _, results = runner.run(app, only=ids, trigger="release-gate")
    h = health.app_health(app)
    red = [j for j in h["journeys"] if j["id"] in crit and j["status"] in ("red", "grey")]
    return not red, red


def release(app, who, note, version=None, cmd=None, done=None, abort=None, force_reason=None, verify=None, rollback=None,
            verify_attempts=1, verify_wait=10):
    if done or abort:
        L = status(app)
        o = owner(app)
        if o and (who or L.get("lockedBy")) != o.get("who"):
            raise SystemExit("release refused: %s is owned by %s; --done/--abort need --who %s" % (app, o.get("who"), o.get("who")))
        release_lock(app, done or abort)
        record(app, who or L.get("lockedBy"), version, note or "", "published" if done else "aborted", {"token": done or abort})
        if done:
            try:   # refresh the Map snapshot (a JSON file any status page can read)
                from . import map as mapmod
                p = mapmod.write_snapshot(app, mapmod.build(app))
                print("Map snapshot written: %s" % p)
            except Exception as e:
                print("Map snapshot not written: %s" % e)
        return 0
    verify, rollback, verify_attempts, verify_wait = settings(load_app(app)[0].get("release") or {}, verify, rollback, verify_attempts, verify_wait)
    token = acquire(app, who, note)
    try:
        ok, red = evaluate(app)
        if not ok and not force_reason:
            record(app, who, version, note, "refused", {"red": [{"id": j["id"], "failures": j["failures"][:3], "missing": j["missing"]} for j in red]})
            release_lock(app, token)
            for j in red:
                f = (j["failures"] or [{}])[0]
                print("  - %s [%s] %s" % (j["id"], j["status"], f.get("summary") or ("never ran: " + ", ".join(j["missing"]))))
            print("REFUSED: %d release-critical journey(s) not green: %s" % (len(red), ", ".join(j["id"] for j in red)))
            return 2
        if cmd:
            env = dict(os.environ, LODESTAR_APP=app, LODESTAR_RELEASE_VERSION=version or "", LODESTAR_RELEASE_NOTE=note or "", LODESTAR_RELEASE_WHO=who or "")
            detail = {"cmd": cmd, "rc": None, "forced": force_reason}
            sys.stdout.flush()
            try:
                detail["rc"] = subprocess.run(cmd, env=env).returncode
            except OSError as e:   # the publish command could not start: nothing went out
                detail.update(rc=127, error="%s: %s" % (type(e).__name__, e))
                record(app, who, version, note, "publish-failed", detail)
                release_lock(app, token)
                print("PUBLISH FAILED: the publish command could not start: %s (nothing to roll back)" % e)
                return 127
            if detail["rc"] != 0:
                record(app, who, version, note, "publish-failed", detail)
                release_lock(app, token)
                print("PUBLISH FAILED: the publish command exited %d (nothing to roll back)" % detail["rc"])
                return detail["rc"]
            # From here the release is live. Whatever happens next, a verdict is recorded before the lock goes.
            verdict = "published"
            try:
                if verify:
                    verdict = after_publish(verify, rollback, verify_attempts, verify_wait, env, detail)
            except BaseException as e:   # an exception or an interrupt during verify or rollback: still live, say so
                verdict = "rollback-failed" if detail.get("rollback") else "verify-failed"
                detail["error"] = ("%s during %s: %s" % (type(e).__name__, "rollback" if detail.get("rollback") else "verify", e)).rstrip(": ")
                detail.setdefault("rollback", None)
                record(app, who, version, note, verdict, detail)
                print("ROLLBACK FAILED: %s %s was published, then the gate stopped (%s); the release is still live" % (app, version or "(no version)", detail["error"]), flush=True)
                raise
            record(app, who, version, note, verdict, detail)
            release_lock(app, token)
            v, tag = detail.get("verify") or {}, "%s %s" % (app, version or "(no version)")
            print({"published": "PUBLISHED: %s%s" % (tag, ", verified on attempt %s" % v.get("attempts") if verify else ""),
                   "rolled-back": "ROLLED BACK: %s failed verify (exit %s after %s attempt(s)); the rollback command exited 0" % (tag, v.get("rc"), v.get("attempts")),
                   "rollback-failed": "ROLLBACK FAILED: %s failed verify (exit %s) and the rollback command exited %s; the release is still live" % (tag, v.get("rc"), (detail.get("rollback") or {}).get("rc")),
                   "verify-failed": "ROLLBACK FAILED: %s failed verify (exit %s) and no rollback command is configured; the release is still live" % (tag, v.get("rc"))}[verdict])
            return RC[verdict]
        if verify or rollback:
            print("WARNING: the %s command%s not run on this path: there is no publish command after `--`, so the publish happens "
                  "outside this process. Check the release yourself before `--done`, and roll it back yourself if it is bad."
                  % (" and ".join(n for n, x in (("verify", verify), ("rollback", rollback)) if x), "s are" if verify and rollback else " is"), flush=True)
        print("GO %s  (lock held; publish now, then: lodestar release %s --done %s --version <published version> --note \"%s\")" % (token, app, token, note))
        return 0
    except BaseException:  # a crash mid-gate never leaves the lane locked
        release_lock(app, token)
        raise
