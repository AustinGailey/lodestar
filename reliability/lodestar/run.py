"""Run an app's checks through its adapter and record the results.

Adapter contract (adapters/<adapter>/adapter.py; for an app registered through $LODESTAR_APPS_PATH: adapter.py in the
app's own folder, and optional):
  CHECKS = {run_name: fn(ctx, check) -> Result | [Result]}   one fn per `check.run` value in the registry
  crawl(ctx) -> registry dict                                  optional: rebuild journeys/checks from the app's code
ctx = {app, cfg, reg, root, dir, source, args}. A fn that raises becomes an `error` result (never a silent pass).
Built-in runners (BUILTIN) need no adapter: `command` (checks/command.py). An adapter fn of the same name wins.
"""
import contextlib, fcntl, importlib.util, os, time, traceback
from . import model, store
from .checks import command
from .model import ROOT, Result, load_app, validate

BUILTIN = {"command": command.run}


def adapter(cfg, app=None):
    """the app's adapter module, or None when it has none (every check then uses a built-in runner)."""
    name = cfg.get("adapter")
    if app and model.is_external(app):
        p = os.path.join(model.app_dir(app), "adapter.py")
        if not os.path.exists(p):
            if name:
                raise SystemExit("app %s: app.json names adapter %r but there is no %s" % (app, name, p))
            return None
        name = "ext_" + app
    elif not name:
        return None
    else:
        p = os.path.join(ROOT, "adapters", name, "adapter.py")
    spec = importlib.util.spec_from_file_location("lodestar_adapter_" + name, p)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


@contextlib.contextmanager
def app_lock(app, wait_s=1800):
    """one `lodestar run` per app at a time, across processes and sessions: staging checks share one jobs/ copy and run dirs, so
    two overlapping runs (a session's checks and another session's release gate) corrupt each other. Blocks, then proceeds."""
    os.makedirs(os.path.join(store.HOME, "locks"), exist_ok=True)
    p = os.path.join(store.HOME, "locks", app + ".run.lock")
    f = open(p, "a+")
    t0, said = time.time(), False
    while True:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if not said:
                f.seek(0)
                print("lodestar: another %s run holds %s (%s); waiting" % (app, p, f.read().strip()[:120] or "?"), flush=True)
                said = True
            if time.time() - t0 > wait_s:
                f.close()
                raise SystemExit("lodestar: gave up after %d s waiting for the %s run lock" % (wait_s, app))
            time.sleep(2)
    try:
        f.seek(0)
        f.truncate()
        f.write("pid %d since %s\n" % (os.getpid(), time.strftime("%H:%M:%S")))
        f.flush()
        yield
    finally:
        fcntl.flock(f, fcntl.LOCK_UN)
        f.close()


def context(app, cfg, reg, args=None):
    return {"app": app, "cfg": cfg, "reg": reg, "root": ROOT, "dir": model.app_dir(app), "source": model.source_dir(app, cfg), "args": args or {}}


def run(app, kinds=None, only=None, trigger="manual", record=True, args=None):
    with app_lock(app):
        return _run(app, kinds, only, trigger, record, args)


def _run(app, kinds=None, only=None, trigger="manual", record=True, args=None):
    cfg, reg = load_app(app)
    errs = validate(reg)
    if errs:
        raise SystemExit("registry %s invalid:\n  " % app + "\n  ".join(errs))
    A = adapter(cfg, app)
    fns = dict(BUILTIN, **(getattr(A, "CHECKS", None) or {}))
    ctx = context(app, cfg, reg, args)
    rid = store.start_run(app, trigger) if record else None
    out = []
    for c in reg["checks"]:
        if kinds and c["kind"] not in kinds:
            continue
        if only and c["id"] not in only and c.get("journey") not in only:
            continue
        fn = fns.get(c["run"])
        t0 = time.time()
        try:
            if not fn:
                raise RuntimeError("no check fn %r: not in adapter %s, and not a built-in runner (%s)" % (c["run"], cfg.get("adapter") or "(none)", ", ".join(sorted(BUILTIN))))
            r = fn(ctx, c)
            rs = r if isinstance(r, list) else [r]
        except Exception as e:  # an exception is an error, never a pass
            rs = [Result(c["id"], "error", "%s: %s" % (type(e).__name__, e), {"trace": traceback.format_exc()[-3000:]})]
        ms = int((time.time() - t0) * 1000)
        for r in rs:
            r.check = c["id"]
            r.journey = r.journey or c.get("journey")
            r.ms = r.ms or ms
        out.extend(rs)
    if record:
        store.finish_run(rid, out)
    return rid, out
