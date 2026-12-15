"""Built-in `command` runner: a check that is a command. Available to every app, no adapter file needed.

  {"id": "e2e.checkout", "kind": "journey", "journey": "j.checkout", "run": "command",
   "args": {"cmd": ["pnpm", "exec", "playwright", "test", "e2e/checkout.spec.ts"], "timeout": 900, "env": {"CI": "1"}}}
cmd: a list (no shell) or a string (run through the shell). cwd = the app's resolved `source` directory
($LODESTAR_CANDIDATE when the gate judges a candidate copy). Passes only on exit code 0; a non-zero exit, a timeout
(default 600 s; the whole process group is killed) or a command that cannot start is a fail. The tail of the combined
stdout+stderr is the evidence.
env: extra variables for the command. They are applied last, so args.env wins over the caller's environment and over
the built-in LODESTAR_APP (a key such as LODESTAR_APP in args.env overrides it; it is not an error).
The check ends when the command itself exits: a background child the command left running (and that still holds
stdout) is not waited for, and is left alone unless the check timed out.
"""
import os, signal, subprocess, tempfile, time
from ..model import Result

TAIL = 4000


def tail(s, n=TAIL):
    s = s if isinstance(s, str) else (s or b"").decode("utf-8", "replace")
    return s[-n:]


def run(ctx, c):
    a = c.get("args") or {}
    cmd, timeout = a.get("cmd"), float(a.get("timeout") or 600)
    if not cmd or not isinstance(cmd, (str, list)):
        return Result(c["id"], "error", "command check needs args.cmd (a list, or a string for the shell)", {})
    cwd = os.path.expanduser(os.environ.get("LODESTAR_CANDIDATE") or ctx["source"])
    shown = cmd if isinstance(cmd, str) else " ".join(str(x) for x in cmd)
    d = {"cmd": cmd, "cwd": cwd, "timeout": timeout}
    if not os.path.isdir(cwd):
        return Result(c["id"], "fail", "source directory %s does not exist" % cwd, d, subject=shown[:200])
    env = dict(os.environ, LODESTAR_APP=ctx["app"])
    env.update({str(k): str(v) for k, v in (a.get("env") or {}).items()})   # args.env wins, also over LODESTAR_*
    t0 = time.time()
    with tempfile.TemporaryFile() as log:   # a file, not a pipe: waiting is for the process, not for whoever holds stdout
        def output():
            n = os.fstat(log.fileno()).st_size   # pread: the file offset is shared with a child that may still be writing
            return tail(os.pread(log.fileno(), 4 * TAIL, max(0, n - 4 * TAIL)))
        try:
            p = subprocess.Popen(cmd if isinstance(cmd, str) else [str(x) for x in cmd], shell=isinstance(cmd, str), cwd=cwd, env=env,
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as e:
            return Result(c["id"], "fail", "could not start `%s`: %s" % (shown[:120], e), d, subject=shown[:200])
        try:
            p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(p.pid, signal.SIGKILL)   # the shell and whatever it started
            except OSError:
                p.kill()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            d.update(timedOut=True, output=output())
            return Result(c["id"], "fail", "timed out after %g s: %s" % (timeout, shown[:120]), d, subject=shown[:200])
        except BaseException:   # interrupted: do not leave the command running
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            raise
        out = output()
    d.update(rc=p.returncode, seconds=round(time.time() - t0, 2), output=out)
    if p.returncode == 0:
        return Result(c["id"], "pass", "exit 0: %s" % shown[:160], d, subject=shown[:200])
    last = next((ln.strip() for ln in reversed(d["output"].splitlines()) if ln.strip()), "")
    return Result(c["id"], "fail", ("exit %d: %s" % (p.returncode, shown[:100])) + (" · " + last[:160] if last else ""), d, subject=shown[:200])
