"""Core types: an App registers journeys and checks; a check run yields Results.

Registry format (apps/<app>/registry.json, see docs/registry-format.md):
  {app, name, journeys:[Journey], checks:[Check]}
  Journey = {id, title, criticality: critical|daily|weekly|rare, owner, surface,
             trigger: {route, element, action}, chain: [{step, actor, consumer}], result: {where}, checks: [check ids],
             intent journeys also: capability, intent, touches, status: parked|queued|in-flight|done, run: staging|real|static,
             proof: {project, at, run} | null, askedOn + unblocksWhen when parked (docs/map-format.md)}
  Check   = {id, kind: static|journey|probe, journey?, run: <adapter fn name | built-in runner>, args: {...}, title}
A journey is green only when every check it lists passed in its latest run.

Where apps live: the built-in apps/ folder first, then every directory in $LODESTAR_APPS_PATH (os.pathsep-separated),
each holding <app>/app.json. That is how an app registers from its own repository (docs/adding-an-app.md).
"""
import json, os, time
from dataclasses import dataclass, field, asdict

STATUSES = ("pass", "warn", "fail", "skip", "error")
CRIT = ("critical", "daily", "weekly", "rare")
KINDS = ("static", "journey", "probe")
JSTATUS = ("parked", "queued", "in-flight", "done")
RUNS = ("staging", "real", "static")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


@dataclass
class Result:
    check: str
    status: str                      # pass | warn | fail | skip | error
    summary: str
    detail: dict = field(default_factory=dict)
    journey: str = None              # filled from the registry when the check names one
    subject: str = None              # what exactly failed (button, route, url) for per-item findings
    ms: int = 0

    def to(self):
        return asdict(self)


def now_iso(t=None):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t or time.time()))


def apps_path():
    """directories from $LODESTAR_APPS_PATH (os.pathsep-separated; empty entries ignored)."""
    return [os.path.abspath(os.path.expanduser(p)) for p in (os.environ.get("LODESTAR_APPS_PATH") or "").split(os.pathsep) if p.strip()]


def find_apps():
    """-> {app: folder holding its app.json}: built-in apps first, then $LODESTAR_APPS_PATH in order. A name registered
    twice is an error, never a silent shadow."""
    out = {}
    for root in [os.path.join(ROOT, "apps")] + apps_path():
        if not os.path.isdir(root):
            if root != os.path.join(ROOT, "apps"):
                raise SystemExit("LODESTAR_APPS_PATH: %s is not a directory" % root)
            continue
        for a in sorted(os.listdir(root)):
            d = os.path.join(root, a)
            if not os.path.exists(os.path.join(d, "app.json")) or os.path.realpath(d) == os.path.realpath(out.get(a, "")):
                continue
            if a in out:
                raise SystemExit("app %r is registered twice: %s and %s. Rename one (the folder name is the app name)." % (a, out[a], d))
            out[a] = d
    return out


def list_apps():
    return sorted(find_apps())


def app_dir(app):
    """the folder holding <app>/app.json; an unknown app gets the built-in path (callers report the missing file)."""
    if not apps_path():
        return os.path.join(ROOT, "apps", app)
    return find_apps().get(app) or os.path.join(ROOT, "apps", app)


def is_external(app):
    """registered through $LODESTAR_APPS_PATH (its paths resolve from its own folder, not from reliability/)."""
    return os.path.dirname(os.path.abspath(app_dir(app))) != os.path.join(ROOT, "apps")


def source_dir(app, cfg=None):
    """app.json `source` resolved: absolute stays; relative to reliability/ for a built-in app, to the folder holding
    app.json for an external one (default: that folder)."""
    cfg = cfg if cfg is not None else load_app(app)[0]
    s = os.path.expanduser(cfg.get("source") or "")
    if os.path.isabs(s):
        return os.path.normpath(s)
    return os.path.normpath(os.path.join(app_dir(app) if is_external(app) else ROOT, s))


def load_app(app):
    """<apps root>/<app>/app.json (config) + registry.json (journeys + checks)."""
    d = app_dir(app)
    if not os.path.exists(os.path.join(d, "app.json")):
        raise SystemExit("no app %r: no %s (registered: %s)" % (app, os.path.join(d, "app.json"), ", ".join(list_apps()) or "none"))
    with open(os.path.join(d, "app.json")) as f:
        cfg = json.load(f)
    reg = {"app": app, "journeys": [], "checks": []}
    p = os.path.join(d, "registry.json")
    if os.path.exists(p):
        with open(p) as f:
            reg = json.load(f)
    return cfg, reg


def validate(reg):
    """-> list of problems (empty = valid). Used by `lodestar validate` and before every run."""
    errs, jids, cids = [], set(), set()
    for j in reg.get("journeys", []):
        for k in ("id", "title", "criticality", "trigger", "chain", "result"):
            if k not in j:
                errs.append("journey %s: missing %s" % (j.get("id", "?"), k))
        if j.get("criticality") not in CRIT:
            errs.append("journey %s: criticality %r not in %s" % (j.get("id"), j.get("criticality"), CRIT))
        if j.get("id") in jids:
            errs.append("journey %s: duplicate id" % j["id"])
        jids.add(j.get("id"))
        if j.get("status") is not None and j.get("status") not in JSTATUS:
            errs.append("journey %s: status %r not in %s" % (j.get("id"), j.get("status"), JSTATUS))
        if j.get("run") is not None and j.get("run") not in RUNS:
            errs.append("journey %s: run %r not in %s" % (j.get("id"), j.get("run"), RUNS))
        if j.get("status") == "parked" and not (j.get("askedOn") and j.get("unblocksWhen")):
            errs.append("journey %s: parked without askedOn + unblocksWhen" % j.get("id"))
        p = j.get("proof")
        if p is not None and not (isinstance(p, dict) and p.get("project") and p.get("at") and p.get("run")):
            errs.append("journey %s: proof must be {project, at, run}" % j.get("id"))
        if j.get("intent") and not j.get("capability"):
            errs.append("journey %s: intent without capability" % j.get("id"))
    for c in reg.get("checks", []):
        if c.get("kind") not in KINDS:
            errs.append("check %s: kind %r not in %s" % (c.get("id"), c.get("kind"), KINDS))
        if c.get("id") in cids:
            errs.append("check %s: duplicate id" % c["id"])
        cids.add(c.get("id"))
        if c.get("journey") and c["journey"] not in jids:
            errs.append("check %s: journey %s not registered" % (c["id"], c["journey"]))
    for j in reg.get("journeys", []):
        for cid in j.get("checks", []):
            if cid not in cids:
                errs.append("journey %s: check %s not registered" % (j["id"], cid))
        if not j.get("checks"):
            errs.append("journey %s: no checks (an unchecked journey can never be green)" % j["id"])
    return errs
