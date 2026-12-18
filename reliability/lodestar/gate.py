"""Release gate: one publisher per app at a time, no release that turns a critical journey red, and a release that
fails its check after publishing is rolled back, whether this process published it or the caller did.

  lodestar release <app> --who <session> --note "<changelog line>" [--version <v>] [--verify "<shell command>"]
      [--rollback "<shell command>"] [--verify-attempts N (1)] [--verify-wait SECONDS (10)]
      [--publish-timeout S (3600)] [--verify-timeout S (600, per attempt)] [--rollback-timeout S (900)]
      -- <publish command...>
    0. if $LODESTAR_HOME/locks/<app>.owner.json exists, --who must equal its `who` (the single owner session)
    1. take $LODESTAR_HOME/locks/<app>.lock (O_EXCL; a lock older than 60 min is reported, never stolen silently)
    2. run the app's checks for the journeys in app.json release.critical (plus anything that was green and is
       critical) against the candidate (LODESTAR_CANDIDATE=<dir> when the candidate is not the working copy)
    3. red -> refuse, record verdict "refused" with the failing journeys, release the lock, exit 2
    4. green -> run the publish command. Or, with no publish command (the publish happens outside this process):
       mark the lock `stage: go`, print "GO <token>" and keep the lock until the caller finishes with
       `lodestar release <app> --done <token> --version <v>` (or gives up with `--abort <token>`)
    5. the release went out (the publish command exited 0, or the caller says so with --done) and there is a verify
       command (--verify, else app.json release.verify): run it, up to --verify-attempts times, --verify-wait seconds
       apart. Exit 0 -> "published". Still failing -> run the rollback command (--rollback, else app.json
       release.rollback): exit 0 -> "rolled-back", exit 3; non-zero -> "rollback-failed", exit 4; no rollback
       command -> "verify-failed", exit 4. One function (finish) does this for both paths. A publish command that
       exits non-zero is "publish-failed" with its return code and is not rolled back; one that cannot start is
       "publish-failed", exit 127. An exception or an interrupt once the release went out still records a verdict
       ("verify-failed", or "rollback-failed" once the rollback had started, with the error in detail.error) before
       the lock is released, so the release shows under Needs you.
    6. append the changelog line to $LODESTAR_HOME/changelog/<app>.md and the releases table (every verdict, with the
       verify output tail and the rollback return code), and release the lock

  --done <token>: the app must load (LODESTAR_APPS_PATH set as for the first call) and the token must be the lock's;
  otherwise exit 1, nothing runs and the lock is kept. With no lock it always exits 1 and nothing is run or recorded: a
  token that already finished says so, any other token (a typo, another app's token) gets "no release in progress"
  (decision 0041). --done and --abort given without a token (no value, or an empty one) are usage errors, exit 1,
  before any lock, record or command. --done is refused while the lock belongs to a release that runs its own publish
  command (only a lock that printed GO is finished with --done). With no verify command (flag or app.json) it records
  "published" and exits 0 as it always did; ended by SIGTERM or SIGHUP before it returns, it still frees the lock and
  records "published" once, the same row as without a signal, says so in one line on stderr and exits 128+signal
  (decision 0073). With one, it takes $LODESTAR_HOME/locks/<app>.<token>.finishing (O_EXCL,
  so two --done calls cannot both verify), checks the lock again, then does step 5 and 6. A --verify or --rollback
  given as a flag on the first call is not stored (no command is ever read back from the lock file): the lock only
  notes that the flag was given, and --done exits 1 until the flag is repeated or app.json supplies one.
  --abort <token> removes the lock and a .finishing marker; a --done that was still running records its own verdict
  as well, and both rows say so. Every change to an existing lock (the GO mark, --abort, --done, unlock) reads, checks
  and writes it under one exclusive flock on the locks folder, so an --abort that races the GO mark either waits for it
  and then removes the GO lock, or wins and the gate exits 1 without printing GO; the lock never comes back (0064).

  Timeouts: each command has a limit in seconds (flag, else app.json release.timeouts.{publish,verify,rollback}, else
  3600 / 600 per attempt / 900). Each runs in its own session (process group). Over the limit: SIGTERM to the group,
  5 s later SIGKILL to the group, and the command counts as failed: "publish-failed" (exit 124, not rolled back, may
  be partly live) for the publish, a failed attempt for verify, "rollback-failed" for the rollback. A child that
  starts its own session escapes the kill. A command that ends in time is not group-killed.

  SIGTERM and SIGHUP (unless ignored): the handler only sets a flag and sends SIGTERM to the running command's group.
  Before the publish went out: the lock is freed, exit 128+signal ("publish-failed" is recorded when the publish
  command was running and did not exit 0). After it went out: the verdict is decided from what happened (a command
  that exited 0 counts as passed; otherwise "verify-failed", or "rollback-failed" once the rollback had started), it
  is recorded and the lock freed first, then the command's group is ended (2 s, then SIGKILL), exit 128+signal. A
  signal during a record or the unlock changes nothing: the row and the lock are the same, and so is the exit code,
  except on a --done with no verify command, where the unlock and the record are the whole call and the exit code is
  128+signal (0073). SIGKILL cannot be handled: the lock stays and the command
  keeps running in its own session.

  Before the lock is taken the settings are checked: verify and rollback (flag or app.json) must be shell command
  strings, --verify-attempts a whole number >= 1, --verify-wait a finite number >= 0, each timeout a finite number
  > 0, and --who/--note/--version free of NUL bytes. A bad value is a usage error (exit 1) and nothing is published.

  Exit codes: 0 published · 2 refused · 3 rolled back · 4 verify failed and the release is still live · 124 the
  publish command timed out · 127 it could not start · 129/143 the gate was ended by SIGHUP/SIGTERM · else the
  publish command's own. The last line printed starts PUBLISHED, REFUSED, PUBLISH FAILED, ROLLED BACK or ROLLBACK FAILED.
  The publish, verify and rollback commands get LODESTAR_APP, LODESTAR_RELEASE_VERSION, LODESTAR_RELEASE_NOTE,
  LODESTAR_RELEASE_WHO and LODESTAR_RELEASE_TIMEOUT (the seconds that command has) in their environment. Caller text
  reaches a command only through those variables, never through a command string. Verify and rollback run through
  the shell, in the caller's directory. Text the gate prints or writes for people is one line with control
  characters removed (one_line).
"""
import contextlib, fcntl, json, math, os, re, shlex, signal, subprocess, sys, tempfile, threading, time
from . import store, health, run as runner
from .model import load_app, now_iso

LOCKS = os.path.join(store.HOME, "locks")
LOGS = os.path.join(store.HOME, "changelog")
LIVE = ("published", "publish-failed", "rolled-back", "rollback-failed", "verify-failed")   # verdicts where the publish command ran
WENT_OUT = ("published", "rolled-back", "rollback-failed", "verify-failed")   # ... and exited 0: these say what is live now
STUCK = ("rollback-failed", "verify-failed")   # a release that failed its verify and is still live
RC = {"published": 0, "refused": 2, "rolled-back": 3, "rollback-failed": 4, "verify-failed": 4}
TAIL = 2000
TIMEOUTS = {"publish": 3600, "verify": 600, "rollback": 900}   # seconds; verify is per attempt
TIMED_OUT = 124          # exit code of a publish that ran over its limit; rc recorded for a verify or rollback that did
KILL_GRACE = 5           # a command over its limit: seconds between SIGTERM and SIGKILL
TERM_GRACE = 2           # the gate itself was told to stop: CI sends SIGKILL a few seconds after SIGTERM
TOKEN = re.compile(r"^[0-9a-f]{1,16}$")
# C0, DEL, C1 (ESC, CR, LF, NUL among them), line and paragraph separators, bidi controls, lone surrogates
_CONTROL = re.compile("[\x00-\x1f\x7f-\x9f؜‎‏  ‪-‮⁦-⁩\ud800-\udfff]")


def one_line(text, limit=200):
    """text for a person: control characters, line separators and bidi controls become spaces, whitespace is
    collapsed, the result is cut to `limit`. Every value the gate prints or writes into the changelog goes through
    here: version, note, who, token, app, error text, and anything read back from a lock or owner file."""
    s = " ".join(_CONTROL.sub(" ", "" if text is None else str(text)).split())
    return s if len(s) <= limit else s[:max(limit - 3, 0)] + "..."


def secs(s):
    return "%d" % s if float(s).is_integer() else "%g" % s


def sig_name(signum):
    try:
        return signal.Signals(signum).name
    except ValueError:
        return "signal %s" % signum


# ---- SIGTERM / SIGHUP: a flag, not an exception
class Terminated(BaseException):
    """the gate was told to stop. Raised by the gate's own code at points where nothing is half done; by the signal
    handler only while the gate checks run (nothing is published and nothing is being recorded then)."""

    def __init__(self, signum):
        BaseException.__init__(self, sig_name(signum))
        self.signum = signum


class _Sig:
    flag = None        # the first signal received
    group = None       # process group of the running command, while its leader has not been reaped
    sent = None        # the group the handler already sent SIGTERM to
    raise_ok = False   # True only while the gate checks run


SIG = _Sig()
PENDING = []           # commands that were told to stop and are ended after the verdict is recorded


def _on_signal(signum, frame):
    """No I/O in here other than os.killpg: no print, no file, no database. While a command runs or a record is
    written it only sets the flag (and passes SIGTERM on to the command's group); the code that waits sees the flag."""
    first = SIG.flag is None
    if first:
        SIG.flag = signum
    g = SIG.group
    if g is not None and SIG.sent != g:
        SIG.sent = g
        try:
            os.killpg(g, signal.SIGTERM)
        except OSError:
            pass
    if first and SIG.raise_ok:
        raise Terminated(signum)


def _install():
    """handlers for SIGTERM and SIGHUP -> the previous ones. Main thread only; a signal set to ignore (nohup) stays
    ignored; one whose handler was not set from Python is left alone."""
    SIG.flag = SIG.group = SIG.sent = None
    SIG.raise_ok = False
    old = {}
    if threading.current_thread() is not threading.main_thread():
        return old
    for name in ("SIGTERM", "SIGHUP"):
        s = getattr(signal, name, None)
        if s is None:
            continue
        try:
            if signal.getsignal(s) in (signal.SIG_IGN, None, _on_signal):
                continue
            old[s] = signal.signal(s, _on_signal)
        except (ValueError, OSError):
            pass
    return old


def _restore(old):
    for s, h in old.items():
        try:
            signal.signal(s, h)
        except (ValueError, OSError):
            pass
    SIG.group = SIG.sent = None
    SIG.raise_ok = False


def nap(seconds):
    """sleep in slices so a signal is seen between verify attempts."""
    end = time.monotonic() + seconds
    while True:
        if SIG.flag is not None:
            raise Terminated(SIG.flag)
        left = end - time.monotonic()
        if left <= 0:
            return
        time.sleep(min(left, 0.2))


# ---- running the publish, verify and rollback commands
class _Cmd:
    """a started command: its process, its process group (None where groups cannot be used: only the command itself
    is signalled then) and the file its output goes to."""

    def __init__(self, p, out):
        self.p, self.out, self.group = p, out, None
        self.termed = self.gone = self.reaped = False
        if hasattr(os, "killpg") and hasattr(os, "getpgid"):
            try:
                g = os.getpgid(p.pid)
            except OSError:
                g = None
            if g == p.pid and g > 1 and g != os.getpgrp():   # its own group, never ours, never 0 or 1
                self.group = g

    def close(self):
        if self.out:
            try:
                os.remove(self.out)
            except OSError:
                pass
            self.out = None


def _signal_group(c, sig):
    """signal the command's whole group. Never after the leader was reaped, never after the group was found empty:
    its id may belong to someone else by then."""
    if c.gone:
        return
    if c.group is None:
        if c.p.poll() is None:
            try:
                c.p.terminate() if sig == signal.SIGTERM else c.p.kill()
            except OSError:
                pass
        return
    try:
        os.killpg(c.group, sig)
    except ProcessLookupError:
        c.gone = True
    except OSError:
        pass


def _exited(c):
    """has the command itself exited? Where the platform can tell without collecting the status (os.waitid with
    WNOWAIT) the leader stays a zombie, which keeps its group id reserved until _reap."""
    if c.reaped:
        return True
    if c.group is not None and hasattr(os, "waitid"):
        try:
            return os.waitid(os.P_PID, c.p.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
        except ChildProcessError:
            return True
    held, SIG.group = SIG.group, None     # poll() collects the status: the handler must not signal the group meanwhile
    if c.p.poll() is not None:
        c.reaped = True
        return True
    SIG.group = held
    return False


def _wait_exit(c, seconds, stop=None):
    """wait until the command exits -> True; until `seconds` pass or stop() says so -> False."""
    end, step = time.monotonic() + seconds, 0.002
    while True:
        if _exited(c):
            return True
        left = end - time.monotonic()
        if left <= 0 or (stop and stop()):
            return False
        time.sleep(min(step, left))
        step = min(step * 2, 0.05)


def _reap(c):
    """collect the exit status. From here the group is never signalled again."""
    if SIG.group is not None and SIG.group == c.group:
        SIG.group = None
    c.gone = True
    rc = c.p.wait()
    c.reaped = True
    return rc


def _end(c, grace):
    """stop a command and everything in its group: SIGTERM (unless it was sent already), up to `grace` seconds for
    the command itself to exit, then SIGKILL to the group every time, also when the command already exited (a child
    that ignores SIGTERM must still die), then collect the status."""
    if not c.termed and (c.group is None or SIG.sent != c.group):
        _signal_group(c, signal.SIGTERM)
    c.termed = True
    _wait_exit(c, grace)
    if SIG.group is not None and SIG.group == c.group:
        SIG.group = None
    _signal_group(c, signal.SIGKILL)
    return _reap(c)


def end_pending(grace=TERM_GRACE):
    """end the commands that were told to stop when the gate was. Called after the verdict is recorded and the lock
    is free, and again on every way out of release()."""
    while PENDING:
        c = PENDING.pop()
        try:
            _end(c, grace)
        except Exception:
            pass
        finally:
            c.close()


def _tail(path):
    """the last TAIL characters of the output file, read from its end."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 4 * TAIL))
            return f.read().decode("utf-8", errors="replace")[-TAIL:]
    except OSError:
        return ""


def _echo(path):
    last = "\n"
    try:
        with open(path, "r", encoding="utf-8", errors="replace", newline="") as f:
            for chunk in iter(lambda: f.read(65536), ""):
                sys.stdout.write(chunk)
                last = chunk[-1]
    except OSError:
        return
    if last != "\n":
        sys.stdout.write("\n")
    sys.stdout.flush()


def run_cmd(cmd, env, timeout, shell=False, capture=False, hold=False):
    """Run the publish, a verify or the rollback command -> {rc, timedOut, tail, error}.

    The command gets its own session, so it leads its own process group and a kill reaches its children without
    touching the gate or the caller's pipeline. capture (verify, rollback): no stdin, output to a private temp file
    (mkstemp, 0600; a background child holding a pipe could otherwise hang the gate), echoed when the command ends,
    its tail returned. Otherwise (publish) stdin, stdout and stderr are the gate's own.
      ended in time           rc is its exit status; the group is left alone (a publish may leave a daemon behind)
      over `timeout` seconds  SIGTERM to the group, KILL_GRACE seconds, SIGKILL to the group; timedOut, rc None
      could not start         rc 127 and the error text
      the gate was told to stop (SIG.flag): the group has SIGTERM. hold (publish: the verdict depends on its exit
          status): wait TERM_GRACE seconds, SIGKILL the group, rc is its exit status. Otherwise return at once with
          rc None and leave the command in PENDING, so the caller records the verdict and frees the lock first.
      not started because the gate was already told to stop: rc None, nothing ran
    An interrupt (Ctrl-C) or error while waiting sends SIGTERM to the group, leaves it in PENDING and is re-raised."""
    r = {"rc": None, "timedOut": False, "tail": "", "error": None}
    if SIG.flag is not None:
        return r
    fd = path = c = None
    try:
        if capture:
            fd, path = tempfile.mkstemp(prefix="lodestar-release-", suffix=".out")
        sys.stdout.flush()
        try:
            p = subprocess.Popen(cmd, shell=shell, env=env, start_new_session=True, stdin=subprocess.DEVNULL if capture else None,
                                 stdout=fd, stderr=subprocess.STDOUT if capture else None)
        except (OSError, ValueError) as e:   # not found, not executable, a NUL byte in the environment: nothing ran
            r.update(rc=127, error=one_line("%s: %s" % (type(e).__name__, e), 300))
            return r
        finally:
            if fd is not None:
                os.close(fd)
                fd = None
        c = _Cmd(p, path)
        SIG.group = c.group
        if _wait_exit(c, timeout, lambda: SIG.flag is not None):
            if c.termed or (c.group is not None and SIG.sent == c.group):   # it was told to stop as it ended: finish the group
                _signal_group(c, signal.SIGKILL)
            r["rc"] = _reap(c)
        elif SIG.flag is None:
            r["timedOut"] = True
            print("timed out after %ss: stopping the command and its process group" % secs(timeout), flush=True)
            _end(c, KILL_GRACE)
        else:
            if SIG.sent != c.group or c.group is None:
                _signal_group(c, signal.SIGTERM)
            c.termed = True
            if hold:
                r["rc"] = _end(c, TERM_GRACE)
            else:
                PENDING.append(c)
        if capture:
            if c.reaped:
                _echo(path)
            r["tail"] = _tail(path)
        return r
    except BaseException:
        if c is not None and not c.reaped and c not in PENDING:
            _signal_group(c, signal.SIGTERM)
            c.termed = True
            PENDING.append(c)
        raise
    finally:
        if c is None:
            if path:
                try:
                    os.remove(path)
                except OSError:
                    pass
        elif c.reaped:
            c.close()


class Ran(tuple):
    """(rc, output tail) of a verify or rollback command, plus what else is known about the run."""
    timedOut = False
    error = None


def shell(cmd, env):
    """run a verify/rollback command through the shell, echo its output -> Ran(rc, output tail). Its limit is
    LODESTAR_RELEASE_TIMEOUT in `env` (the command sees the same number); rc is None when the gate was told to stop
    before the command ended."""
    try:
        limit = float(env.get("LODESTAR_RELEASE_TIMEOUT"))
        if not math.isfinite(limit) or limit <= 0:
            raise ValueError
    except (TypeError, ValueError):
        limit = TIMEOUTS["verify"]
    r = run_cmd(cmd, env, limit, shell=True, capture=True)
    out = Ran((TIMED_OUT if r["timedOut"] else r["rc"], r["tail"]))
    out.timedOut, out.error = r["timedOut"], r["error"]
    return out


# ---- the lock, the GO mark and the .finishing marker
def lock_path(app):
    return os.path.join(LOCKS, app + ".lock")


def read_lock(app):
    """the lock file's content, None when the lane is free."""
    try:
        with open(lock_path(app)) as f:
            return json.load(f)
    except FileNotFoundError:
        return None


def marker_path(app, token):
    """$LODESTAR_HOME/locks/<app>.<token>.finishing: a `--done <token>` is verifying. The token is part of the name,
    so a marker left by a killed process can only ever stand in the way of that same token."""
    if not isinstance(token, str) or not TOKEN.match(token):
        return None
    return os.path.join(LOCKS, "%s.%s.finishing" % (app, token))


def read_marker(app, token):
    p = marker_path(app, token)
    if not p or not os.path.exists(p):
        return None
    try:
        with open(p) as f:
            m = json.load(f)
        return m if isinstance(m, dict) else {}
    except (OSError, ValueError):
        return {}


def drop_marker(app, token):
    p = marker_path(app, token)
    try:
        if p:
            os.remove(p)
    except OSError:
        pass


def status(app):
    p = lock_path(app)
    st = {"app": app}
    if os.path.exists(p):
        with open(p) as f:
            L = json.load(f)
        st.update(lockedBy=L.get("who"), lockAt=L.get("at"), token=L.get("token"), lockAgeMin=int((time.time() - os.path.getmtime(p)) / 60))
        if L.get("stage"):
            st["stage"] = L["stage"]              # gate: a release is running in its own process · go: waiting for --done
        m = read_marker(app, L.get("token"))
        if m is not None:
            st["finishing"] = {"pid": m.get("pid"), "at": m.get("at")}   # a --done is verifying this token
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


def acquire(app, who, note, flags=()):
    """take the lock -> token. `flags` names the verify/rollback commands that were given as flags: the lock notes
    that they were given, never the commands themselves."""
    os.makedirs(LOCKS, exist_ok=True)
    o = owner(app)
    if o and who != o.get("who"):
        raise SystemExit("release refused: %s is owned by %s since %s (%s). Only that session publishes; hand over via %s."
                         % (one_line(app, 80), one_line(o.get("who"), 80), one_line(o.get("at"), 40), one_line(o.get("rule") or "", 120),
                            one_line(o.get("notes") or "the shared notes folder", 200)))
    token = "%x" % int(time.time() * 1000)
    try:
        fd = os.open(lock_path(app), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        st = status(app)
        raise SystemExit("release lane busy: %s holds %s since %s (%d min). Wait, or ask that session to finish with "
                         "`lodestar release %s --done <token>` / `--abort <token>`."
                         % (one_line(st.get("lockedBy"), 80), one_line(app, 80), one_line(st.get("lockAt"), 40), st.get("lockAgeMin", 0), one_line(app, 80)))
    with os.fdopen(fd, "w") as f:
        json.dump({"who": who, "at": now_iso(), "note": note, "token": token, "pid": os.getpid(), "stage": "gate", "flags": sorted(flags)}, f)
    for name in os.listdir(LOCKS):   # the lane was free, so a marker still lying here belongs to a token that is gone
        if name.startswith(app + ".") and name.endswith(".finishing") and TOKEN.match(name[len(app) + 1:-len(".finishing")]):
            try:
                os.remove(os.path.join(LOCKS, name))
            except OSError:
                pass
    return token


@contextlib.contextmanager
def lane(app):
    """every change to an existing lock file (the GO mark, --abort, --done, unlock) reads, checks and writes it while
    holding an exclusive flock on the locks folder itself, so two of them can never interleave: an --abort that lands
    while mark_go is between its read and its rename waits for the rename and then removes the GO lock, and a mark_go
    that comes after an --abort finds no lock and fails (decision 0064). The folder is locked, not a file in it, so
    no file is added and none is ever left behind; the flock goes when the descriptor is closed, also on a crash."""
    os.makedirs(LOCKS, exist_ok=True)
    fd = os.open(LOCKS, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _in_lane(point):
    """called while the lane is held, between a lock mutator's read and its write. Does nothing; tests replace it to
    run a competing call inside that window."""


def mark_go(app, token):
    """the gate is green and GO is about to be printed: from here (and only from here) `--done <token>` is accepted.
    Written to a temp file and renamed, so a reader never sees half a lock; the lock keeps its age. Read, check and
    rename happen under lane(), so an --abort cannot slip in between and see its lock come back."""
    p = lock_path(app)
    with lane(app):
        L = read_lock(app)
        if not L or L.get("token") != token:
            raise SystemExit("release: the lock for %s was released while the gate ran (aborted elsewhere); not printing GO, nothing to "
                             "publish against" % one_line(app, 80))
        st = os.stat(p)
        L["stage"] = "go"
        try:
            with open(p + ".tmp", "w") as f:
                json.dump(L, f)
            os.utime(p + ".tmp", (st.st_atime, st.st_mtime))
            _in_lane("mark_go")
            os.replace(p + ".tmp", p)
        finally:
            if os.path.exists(p + ".tmp"):
                os.remove(p + ".tmp")


def release_lock(app, token=None):
    p = lock_path(app)
    with lane(app):
        if not os.path.exists(p):
            return False
        with open(p) as f:
            L = json.load(f)
        if token and L.get("token") != token:
            raise SystemExit("lock token mismatch: held by %s (%s)" % (one_line(L.get("who"), 80), one_line(L.get("token"), 40)))
        _in_lane("release_lock")
        os.remove(p)
    return True


def unlock(app, token):
    """free the lock if it is still this release's. Never raises and never removes someone else's lock."""
    try:
        with lane(app):
            L = read_lock(app)
            if L and L.get("token") == token:
                _in_lane("unlock")
                os.remove(lock_path(app))
                return True
    except (OSError, ValueError):
        pass
    return False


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


def token_verdict(app, token):
    """the app's latest releases row whose detail.token is `token` -> {verdict, at}, else None."""
    with store.db() as c:
        rows = c.execute("select verdict, at, detail from releases where app=? order by at desc, rowid desc", (app,)).fetchall()
    for r in rows:
        try:
            d = json.loads(r["detail"] or "{}")
        except ValueError:
            continue
        if isinstance(d, dict) and d.get("token") == token:
            return {"verdict": r["verdict"], "at": r["at"]}
    return None


# ---- settings, checked before anything is locked or published
def settings(rel, verify, rollback, attempts, wait):
    """check the verify settings before anything is locked or published -> (verify, rollback, attempts, wait).
    A flag wins over app.json release.verify / release.rollback. A bad value is a usage error (SystemExit)."""
    out = []
    for name, flag in (("verify", verify), ("rollback", rollback)):
        v, where = (flag, "--" + name) if flag is not None else (rel.get(name), "app.json release." + name)
        if v is not None and (not isinstance(v, str) or not v.strip()):
            raise SystemExit("release: %s must be a shell command string, not %s" % (where, one_line(json.dumps(v, default=str), 80)))
        out.append(v)
    if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 1:
        raise SystemExit("release: --verify-attempts must be a whole number, 1 or more (got %r)" % (attempts,))
    if isinstance(wait, bool) or not isinstance(wait, (int, float)) or not math.isfinite(wait) or wait < 0:
        raise SystemExit("release: --verify-wait must be a number of seconds, 0 or more (got %r)" % (wait,))
    return out[0], out[1], attempts, float(wait)


def timeouts(rel, publish=None, verify=None, rollback=None):
    """-> {publish, verify, rollback} in seconds: the flag, else app.json release.timeouts.<name>, else TIMEOUTS.
    Each must be a finite number above 0; there is no "no limit". A bad value is a usage error (SystemExit)."""
    cfg = rel.get("timeouts")
    if cfg is None:
        cfg = {}
    if not isinstance(cfg, dict) or set(cfg) - set(TIMEOUTS):
        raise SystemExit("release: app.json release.timeouts must be an object with only publish, verify and rollback (seconds), not %s"
                         % one_line(json.dumps(cfg, default=str), 80))
    out = {}
    for name, flag in (("publish", publish), ("verify", verify), ("rollback", rollback)):
        v, where = (flag, "--%s-timeout" % name) if flag is not None else (cfg.get(name), "app.json release.timeouts." + name)
        if v is None:
            v = TIMEOUTS[name]
        elif isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v <= 0:
            raise SystemExit("release: %s must be a number of seconds above 0 (got %s)" % (where, one_line(json.dumps(v, default=str), 40)))
        out[name] = float(v)
    return out


def no_nul(**values):
    """values that go into a command's environment cannot hold a NUL byte: a usage error before the lock is taken."""
    for name, v in values.items():
        if isinstance(v, str) and "\x00" in v:
            raise SystemExit("release: %s must not contain a NUL byte (nothing was run)" % name.replace("_", "-"))


def command_env(app, who, version, note):
    return dict(os.environ, LODESTAR_APP=app, LODESTAR_RELEASE_VERSION=version or "", LODESTAR_RELEASE_NOTE=note or "", LODESTAR_RELEASE_WHO=who or "")


# ---- verify, roll back, record
def after_publish(verify, rollback, attempts, wait, env, detail, limits=TIMEOUTS):
    """verify the release that went out; roll it back when verify keeps failing -> verdict. `detail` is filled in as
    it goes (verify before the first attempt, rollback before the rollback starts), so a caller that catches an
    exception can tell how far it got. A command that exits 0 has passed, whatever else happened; told to stop
    before that, this raises Terminated and the caller decides the verdict from `detail`."""
    def step(what, cmd, entry):
        r = shell(cmd, dict(env, LODESTAR_RELEASE_TIMEOUT=secs(limits[what])))
        entry["rc"], entry["tail"] = r[0], r[1]
        entry["timedOut"] = bool(getattr(r, "timedOut", False))
        if getattr(r, "error", None):
            entry["error"] = r.error
            print("the %s command could not start: %s" % (what, r.error), flush=True)
        if entry["rc"] != 0 and SIG.flag is not None:
            raise Terminated(SIG.flag)
        return entry["rc"] == 0

    if SIG.flag is not None:
        raise Terminated(SIG.flag)
    for i in range(1, attempts + 1):
        detail["verify"] = v = {"cmd": verify, "attempts": i, "rc": None, "tail": "", "timeout": limits["verify"], "timedOut": False}
        print("verify (attempt %d of %d, limit %ss): %s" % (i, attempts, secs(limits["verify"]), one_line(verify, 300)), flush=True)
        if step("verify", verify, v):
            return "published"
        if i < attempts:
            nap(wait)
    if not rollback:
        detail["rollback"] = None
        return "verify-failed"
    detail["rollback"] = rb = {"cmd": rollback, "rc": None, "tail": "", "timeout": limits["rollback"], "timedOut": False}
    print("verify failed (%s); rolling back (limit %ss): %s" % (how(v), secs(limits["rollback"]), one_line(rollback, 300)), flush=True)
    return "rolled-back" if step("rollback", rollback, rb) else "rollback-failed"


def how(x, exit_word="exit"):
    """how a verify or rollback run ended, for a line a person reads."""
    if x.get("timedOut"):
        return "timed out after %ss" % secs(x.get("timeout") or 0)
    return "%s %s" % (exit_word, x.get("rc"))


def record(app, who, version, note, verdict, detail):
    """one row in the releases table and one line in the changelog. Who, version and note are stored as one line each."""
    rid = store.new_id("rel")
    who, version, note = (x if x is None else one_line(x, n) for x, n in ((who, 120), (version, 120), (note, 500)))
    d = detail or {}
    v, rb = d.get("verify"), d.get("rollback")
    more = ""
    if v and v.get("rc") != 0:
        more += " · verify exit %s after %s attempt(s)%s" % (v.get("rc"), v.get("attempts"), " (timed out after %ss)" % secs(v.get("timeout") or 0) if v.get("timedOut") else "")
        if rb:
            more += " · rollback exit %s%s" % (rb.get("rc"), " (timed out after %ss)" % secs(rb.get("timeout") or 0) if rb.get("timedOut") else "")
        else:
            more += " · rollback not run" if d.get("error") else " · no rollback command"
    if d.get("finishing"):
        more += " · aborted while --done was finishing (pid %s); that call records its own verdict for this token" % one_line(d["finishing"].get("pid"), 20)
    if d.get("aborted"):
        more += " · the lock was aborted while --done was finishing; an aborted row for this token exists too"
    if d.get("error"):
        more += " · " + one_line(d["error"], 200)
    with store.db() as c:
        c.execute("insert into releases values(?,?,?,?,?,?,?,?)", (rid, app, now_iso(), who, version, note, verdict, json.dumps(detail, default=str)))
    os.makedirs(LOGS, exist_ok=True)
    with open(os.path.join(LOGS, app + ".md"), "a") as f:
        f.write("- %s · %s · %s · %s · %s%s\n" % (now_iso(), verdict, version or "-", who, note, more))
    return rid


def snapshot(app):
    try:   # refresh the Map snapshot (a JSON file any status page can read)
        from . import map as mapmod
        p = mapmod.write_snapshot(app, mapmod.build(app))
        print("Map snapshot written: %s" % p)
    except Exception as e:
        print("Map snapshot not written: %s" % e)


def finish(app, who, version, note, detail, token, verify, rollback, attempts, wait, env, limits, done=False):
    """The release went out: the publish command exited 0, or the caller says so with --done. Verify it, roll it back
    if verify keeps failing, record the verdict, free the lock, print the last line -> exit code. Both paths end
    here, so they cannot drift.

    The verdict comes from what happened, never from where a signal landed: a verify that exited 0 is `published`
    and a rollback that exited 0 is `rolled-back` even if the gate was told to stop meanwhile. Stopped before that
    (SIGTERM, SIGHUP, Ctrl-C, an error): `verify-failed`, or `rollback-failed` once the rollback had started, with
    the reason in detail.error. The record and the unlock come first; only then is a command that was still running
    ended, and an interrupt or error re-raised. SIGTERM and SIGHUP return 128 + the signal number."""
    verdict, stopped = "published", None
    try:
        if verify:
            verdict = after_publish(verify, rollback, attempts, wait, env, detail, limits)
    except BaseException as e:
        stopped = e
        stage = "rollback" if detail.get("rollback") else "verify"
        verdict = "rollback-failed" if detail.get("rollback") else "verify-failed"
        detail["error"] = "terminated by %s during %s" % (e, stage) if isinstance(e, Terminated) else ("%s during %s: %s" % (type(e).__name__, stage, e)).rstrip(": ")
        detail.setdefault("rollback", None)
    if done:
        cur = read_lock(app)
        if not cur or cur.get("token") != token:   # `--abort` took the lock while this ran: say so in this row too
            detail["aborted"] = True
    record(app, who, version, note, verdict, detail)
    unlock(app, token)
    if done:
        drop_marker(app, token)
        if verdict == "published":
            snapshot(app)
    v, rb, tag = detail.get("verify") or {}, detail.get("rollback") or {}, "%s %s" % (one_line(app, 80), one_line(version, 80) or "(no version)")
    if stopped is not None:
        line = "ROLLBACK FAILED: %s was published, then the gate stopped (%s); the release is still live" % (tag, one_line(detail["error"], 200))
    else:
        line = {"published": "PUBLISHED: %s%s" % (tag, ", verified on attempt %s" % v.get("attempts") if verify else ""),
                "rolled-back": "ROLLED BACK: %s failed verify (%s after %s attempt(s)); the rollback command exited 0" % (tag, how(v), v.get("attempts")),
                "rollback-failed": "ROLLBACK FAILED: %s failed verify (%s) and the rollback command %s; the release is still live" % (tag, how(v), how(rb, "exited")),
                "verify-failed": "ROLLBACK FAILED: %s failed verify (%s) and no rollback command is configured; the release is still live" % (tag, how(v))}[verdict]
    if detail.get("aborted"):
        line += " (the lock was aborted while this ran; an aborted row for this token exists too)"
    print(line, flush=True)
    end_pending()
    if isinstance(stopped, Terminated):
        return 128 + stopped.signum
    if stopped is not None:
        raise stopped
    return RC[verdict]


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
            verify_attempts=1, verify_wait=10, publish_timeout=None, verify_timeout=None, rollback_timeout=None):
    no_nul(app=app, __who=who, __note=note, __version=version)
    for flag, token in (("--done", done), ("--abort", abort)):   # given at all, it needs a token: never True or "" (0041)
        if token is not None and token is not False and not (isinstance(token, str) and token):
            raise SystemExit("release: %s needs a token (nothing was published)" % flag)
    if abort and not done:
        return _abort(app, who, note, version, abort)
    old = _install()
    try:
        if done:
            return _done(app, who, note, version, done, verify, rollback, verify_attempts, verify_wait, publish_timeout, verify_timeout, rollback_timeout)
        return _release(app, who, note, version, cmd, force_reason, verify, rollback, verify_attempts, verify_wait, publish_timeout, verify_timeout, rollback_timeout)
    except Terminated as e:   # only before a publish command ran: after that, finish() returns the code itself
        print("release: terminated by %s before the publish command ran: nothing was published and the lock is free" % e, file=sys.stderr, flush=True)
        return 128 + e.signum
    finally:
        end_pending()
        _restore(old)


def _abort(app, who, note, version, token):
    """--abort <token>: free the lock without a release (the outside publish did not happen, or failed). Also clears a
    .finishing marker. If a --done was still verifying, that call records its own verdict when it ends: this row and
    that one both say so, and the caller is told. With no lock it records nothing: an unseen token is refused (exit 1), a
    token that already has a verdict is a quiet exit 0 (decision 0051)."""
    L = status(app)
    o = owner(app)
    if o and (who or L.get("lockedBy")) != o.get("who"):
        raise SystemExit("release refused: %s is owned by %s; --done/--abort need --who %s" % (one_line(app, 80), one_line(o.get("who"), 80), one_line(o.get("who"), 80)))
    if read_lock(app) is None:   # no lock at all: decided on the same read as --done (0051)
        seen = token_verdict(app, token)
        if seen is None:   # a token never seen here (a typo, another app's token): nothing to abort, nothing recorded
            raise SystemExit("release --abort refused: no release in progress for %s (no lock, and this token has no verdict). Nothing "
                             "was recorded. Check the token." % one_line(app, 80))
        # this token already finished (a cleanup step that runs twice): a quiet exit 0, and its verdict is never overwritten
        print("nothing to abort: this token already finished: %s at %s. Nothing was recorded."
              % (one_line(seen["verdict"], 40), one_line(seen["at"], 40)))
        return 0
    m = read_marker(app, token) if L.get("token") == token else None
    release_lock(app, token)
    detail = {"token": token}
    if m is not None:
        detail["finishing"] = {"pid": m.get("pid"), "at": m.get("at")}
        drop_marker(app, token)     # the lock goes first, the marker second
    record(app, who or L.get("lockedBy"), version, note or "", "aborted", detail)
    if m is not None:
        print("aborted while `--done %s` was finishing (pid %s since %s): if that process is still running it records its own verdict "
              "for this token as well" % (token, one_line(m.get("pid"), 20), one_line(m.get("at"), 40)))
    return 0


def _done(app, who, note, version, token, verify, rollback, attempts, wait, publish_timeout, verify_timeout, rollback_timeout):
    """--done <token>: the caller published outside this process. Verify, roll back on failure, record, unlock."""
    kept = "Nothing was run and the lock is kept."
    try:
        rel = load_app(app)[0].get("release") or {}
    except (SystemExit, OSError, ValueError) as e:
        raise SystemExit("release --done: %s. The app must load in the step that calls --done (set LODESTAR_APPS_PATH there as for the "
                         "first call). %s" % (one_line(e, 300), kept))
    L = read_lock(app)
    o = owner(app)
    if o and (who or (L or {}).get("who")) != o.get("who"):
        raise SystemExit("release refused: %s is owned by %s; --done/--abort need --who %s" % (one_line(app, 80), one_line(o.get("who"), 80), one_line(o.get("who"), 80)))
    if L is None:   # no lock at all
        seen = token_verdict(app, token)
        if seen is not None:   # this token already finished (a repeated --done, e.g. a re-run CI step): never overwrite it
            raise SystemExit("release --done refused: this token already finished: %s at %s. Nothing was run or recorded. A new "
                             "release needs a new GO." % (one_line(seen["verdict"], 40), one_line(seen["at"], 40)))
        # a token never seen (a typo, another app's token): nothing to finish here, so nothing is run or recorded (0041)
        raise SystemExit("release --done refused: no release in progress for %s (no lock, and this token has no verdict). Nothing was "
                         "run or recorded. Take a GO first, or check the token." % one_line(app, 80))
    if L.get("token") != token:
        raise SystemExit("lock token mismatch: held by %s (%s)" % (one_line(L.get("who"), 80), one_line(L.get("token"), 40)))
    if L.get("stage") not in (None, "go"):   # a lock from before `stage` existed counts as a GO lock
        raise SystemExit("release --done refused: the release holding this lock runs its own publish command (pid %s, since %s) and "
                         "finishes by itself; --done is only for a lock that printed GO. %s" % (one_line(L.get("pid"), 20), one_line(L.get("at"), 40), kept))
    try:
        verify, rollback, attempts, wait = settings(rel, verify, rollback, attempts, wait)
        limits = timeouts(rel, publish_timeout, verify_timeout, rollback_timeout)
    except SystemExit as e:
        raise SystemExit("%s. %s" % (e, kept))
    for name, value in (("verify", verify), ("rollback", rollback)):
        if name in (L.get("flags") or []) and not value:
            raise SystemExit("release --done: --%s was given when this lock was taken, and a command is never read back from the lock "
                             "file. Repeat --%s \"<command>\" on --done (or set app.json release.%s). %s" % (name, name, name, kept))
    who = who or L.get("who")
    if not verify:   # nothing to check with: exactly what --done always did; only the exit code says it was told to stop (0073)
        release_lock(app, token)
        record(app, who, version, note or "", "published", {"token": token})
        snapshot(app)
        sig = SIG.flag   # read once, last: wherever the signal landed, the lock is free and the one row is written
        if sig is not None:
            print("release: terminated by %s while --done was finishing: published is recorded and the lock is free"
                  % sig_name(sig), file=sys.stderr, flush=True)
            return 128 + sig
        return 0
    note = note or L.get("note") or ""
    mp = marker_path(app, token)   # the token equals the lock's, so it is a gate-made hex token and safe in a file name
    if mp is None:
        raise SystemExit("release --done: the lock's token is not one this gate writes. Clear it with --abort. %s" % kept)
    try:
        fd = os.open(mp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        m = read_marker(app, token) or {}
        raise SystemExit("release --done: already finishing: pid %s has been running verify for token %s since %s. Wait for it. If that "
                         "process is gone, clear the lock and this marker with `lodestar release %s --abort %s`. Nothing was run."
                         % (one_line(m.get("pid", "?"), 20), token, one_line(m.get("at", "?"), 40), one_line(app, 80), token))
    try:
        with os.fdopen(fd, "w") as f:
            json.dump({"token": token, "pid": os.getpid(), "at": now_iso()}, f)
        cur = read_lock(app)   # under the marker: the lock must still be this token's
        if not cur or cur.get("token") != token:
            raise SystemExit("release --done: the lock for token %s was released while this call started (finished or aborted elsewhere). Nothing was run." % token)
        return finish(app, who, version, note, {"token": token}, token, verify, rollback, attempts, wait, command_env(app, who, version, note), limits, done=True)
    finally:
        drop_marker(app, token)   # finish removed the lock first; on an error before the record the lock is kept


def _release(app, who, note, version, cmd, force_reason, verify, rollback, attempts, wait, publish_timeout, verify_timeout, rollback_timeout):
    rel = load_app(app)[0].get("release") or {}
    flags = [n for n, x in (("verify", verify), ("rollback", rollback)) if x is not None]
    verify, rollback, attempts, wait = settings(rel, verify, rollback, attempts, wait)
    limits = timeouts(rel, publish_timeout, verify_timeout, rollback_timeout)
    token = acquire(app, who, note, flags)
    try:
        SIG.raise_ok = True          # the checks may take minutes and nothing is published yet: stop at once
        try:
            if SIG.flag is not None:
                raise Terminated(SIG.flag)
            ok, red = evaluate(app)
        finally:
            SIG.raise_ok = False     # from here a signal only sets the flag
        if SIG.flag is not None:
            raise Terminated(SIG.flag)
        if not ok and not force_reason:
            record(app, who, version, note, "refused", {"red": [{"id": j["id"], "failures": j["failures"][:3], "missing": j["missing"]} for j in red]})
            unlock(app, token)
            for j in red:
                f = (j["failures"] or [{}])[0]
                print("  - %s [%s] %s" % (j["id"], j["status"], f.get("summary") or ("never ran: " + ", ".join(j["missing"]))))
            print("REFUSED: %d release-critical journey(s) not green: %s" % (len(red), ", ".join(j["id"] for j in red)))
            return 2
        if cmd:
            env = command_env(app, who, version, note)
            detail = {"cmd": cmd, "rc": None, "forced": force_reason, "timeout": limits["publish"], "timedOut": False}
            print("publish (limit %ss): %s" % (secs(limits["publish"]), one_line(" ".join(str(x) for x in cmd), 300)), flush=True)
            r = run_cmd(cmd, dict(env, LODESTAR_RELEASE_TIMEOUT=secs(limits["publish"])), limits["publish"], hold=True)
            if r["rc"] is None and not r["timedOut"]:   # told to stop before the command was started: nothing ran
                raise Terminated(SIG.flag)
            detail["rc"] = r["rc"]
            if r["error"]:   # the publish command could not start: nothing went out
                detail["error"] = r["error"]
                record(app, who, version, note, "publish-failed", detail)
                unlock(app, token)
                print("PUBLISH FAILED: the publish command could not start: %s (nothing to roll back)" % r["error"])
                return 127
            if r["timedOut"]:
                detail.update(timedOut=True, error="the publish command timed out after %ss and was killed; it may be partly live" % secs(limits["publish"]))
                record(app, who, version, note, "publish-failed", detail)
                unlock(app, token)
                print("PUBLISH FAILED: the publish command timed out after %ss and was killed with its process group; it may be partly "
                      "live, so check what is live (not rolled back)" % secs(limits["publish"]))
                return TIMED_OUT
            if detail["rc"] != 0:   # a publish that exited 0 never lands here, whatever signal arrived
                sig = SIG.flag
                if sig is not None:
                    detail["error"] = "terminated by %s during publish" % sig_name(sig)
                record(app, who, version, note, "publish-failed", detail)
                unlock(app, token)
                if sig is not None:
                    print("PUBLISH FAILED: the gate was terminated (%s) while the publish command ran, and the command was stopped (exit %s); "
                          "it may be partly live, so check what is live (not rolled back)" % (sig_name(sig), detail["rc"]))
                    return 128 + sig
                print("PUBLISH FAILED: the publish command exited %d (nothing to roll back)" % detail["rc"])
                return detail["rc"]
            # From here the release is live. Whatever happens next, a verdict is recorded before the lock goes.
            return finish(app, who, version, note, detail, token, verify, rollback, attempts, wait, env, limits)
        mark_go(app, token)
        if verify or flags:
            print("INFO: %s%s" % ("verify (and rollback, if verify fails) will run when you call `--done %s`; that call then exits 0, 3 (rolled "
                                  "back) or 4 (still live)." % token if verify else "no verify command is set, so `--done %s` will check nothing." % token,
                                  " Repeat %s on that call: a command given as a flag is not stored." % " and ".join("--" + n for n in flags) if flags else ""), flush=True)
        print("GO %s  (lock held; publish now, then: lodestar release %s --done %s --version VERSION --note %s)"
              % (token, shlex.quote(one_line(app, 80)), token, shlex.quote(one_line(note, 300))))
        return 0
    except BaseException:  # a crash mid-gate never leaves the lane locked
        unlock(app, token)
        raise
