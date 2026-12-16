"""Staging instances for real-path checks, stdlib only.

A real-path check never talks to the live app and never fakes the app either: it starts the app's real server code
as its own process, on a free port, with an empty data directory, drives it over HTTP the way the page does, and
throws the directory away afterwards. `instance()` is that process; `call()` is one request.

  with staging.instance([sys.executable, "server.py"], cwd=src) as app:
      status, body = staging.call(app, "POST", "/api/bookings", {...})
      app.files("outbox")        # what the app wrote under its data dir (the mocked outward effects)

The command gets `--port <free port> --data <temp dir>` appended. On Linux the port stays reserved for the child until
the child answers (see `reserve_port()`), so the server must bind with SO_REUSEADDR, as Python's http.server, Node, Go
and most servers do; one that does not exits with "address in use", a loud error, never a silent wrong server. LODESTAR_CANDIDATE=<dir> (set by a release) points
adapters at a candidate copy of the app instead of the working copy; see `source_dir()`.
"""
import contextlib, http.client, json, os, shutil, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request


class Instance:
    def __init__(self, proc, port, data):
        self.proc, self.port, self.data = proc, port, data
        self.base = "http://127.0.0.1:%d" % port

    def files(self, sub):
        """parsed JSON files under <data>/<sub>, oldest first (e.g. the outbox)."""
        d = os.path.join(self.data, sub)
        out = []
        for name in sorted(os.listdir(d)) if os.path.isdir(d) else []:
            p = os.path.join(d, name)
            if name.endswith(".json"):
                with open(p) as f:
                    out.append(json.load(f))
        return out


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def reserve_port():
    """-> (socket or None, port): a free port, kept bound until the caller closes the socket.

    free_port() lets the port go before the child binds it. In that gap (the child's start-up, longer under load) another
    process can take the port: another `lodestar run` starting its own instance (the port is free, so the kernel may hand
    it out again) or an outgoing connection using it as its source port. The child then fails to bind and exits, but the
    readiness probe gets its 200 from the other process's server, and the check drives the wrong app: a server started
    with another fault, or none, turns a journey red or green that has nothing to do with the run. Seen as a random
    extra red in the reliability fault subtests under parallel load (OPP-0122).

    On Linux a socket bound with SO_REUSEADDR and never listening keeps the port out of every other bind(0) and
    connect(), yet lets a child that also sets SO_REUSEADDR bind and listen on it. BSD and macOS would refuse that
    child, so there the port is released at once, as before."""
    s = socket.socket()
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    except OSError:
        s.close()
        raise
    if not sys.platform.startswith("linux"):
        s.close()
        return None, port
    return s, port


def source_dir(default):
    """the app code under test: $LODESTAR_CANDIDATE when a release gate is judging a candidate, else the working copy."""
    return os.path.expanduser(os.environ.get("LODESTAR_CANDIDATE") or default)


@contextlib.contextmanager
def instance(cmd, cwd, env=None, ready="/healthz", boot_s=8.0):
    held, port = reserve_port()
    data = tempfile.mkdtemp(prefix="lodestar-staging-")
    try:
        proc = subprocess.Popen(list(cmd) + ["--port", str(port), "--data", data], cwd=cwd, env=dict(os.environ, **(env or {})),
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    except BaseException:
        if held:
            held.close()
        shutil.rmtree(data, ignore_errors=True)
        raise
    inst = Instance(proc, port, data)
    try:
        t0 = time.time()
        while True:
            if proc.poll() is not None:
                raise RuntimeError("staging instance exited %s: %s" % (proc.returncode, (proc.stderr.read() or b"").decode()[-600:]))
            try:
                if call(inst, "GET", ready, timeout=1)[0] == 200:
                    if proc.poll() is not None:   # the answer came from someone else's server: ours is gone
                        continue
                    break
            except (OSError, http.client.HTTPException):   # not listening yet, or a garbled answer (a connection to itself)
                pass
            if time.time() - t0 > boot_s:
                raise RuntimeError("staging instance not ready on %s after %.0f s" % (inst.base + ready, boot_s))
            time.sleep(0.05)
        if held:
            held.close()
            held = None
        yield inst
    finally:
        if held:
            held.close()
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
        if proc.stderr:
            proc.stderr.close()
        shutil.rmtree(data, ignore_errors=True)


def call(inst, method, path, body=None, timeout=5):
    """-> (status, parsed JSON | text). A 4xx/5xx is a normal return, not an exception; a refused connection raises OSError."""
    req = urllib.request.Request(inst.base + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            status, raw, ctype = r.status, r.read(), r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        status, raw, ctype = e.code, e.read(), e.headers.get("Content-Type", "")
    text = raw.decode("utf-8", "replace")
    if "json" in ctype:
        try:
            return status, json.loads(text)
        except ValueError:
            pass
    return status, text


def wait_for(fn, timeout=5.0, every=0.1):
    """poll fn() until it returns something truthy; -> (value, seconds waited). value is the last falsy result on timeout."""
    t0 = time.time()
    while True:
        v = fn()
        if v or time.time() - t0 > timeout:
            return v, round(time.time() - t0, 2)
        time.sleep(every)
