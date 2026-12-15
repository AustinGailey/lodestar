"""Check functions and a crawl that any adapter can reuse.

  crawl_page(ctx, src)   registry = apps/<app>/curated.json (hand-written intent journeys and their checks)
                         + one `btn.<action>` journey per control found in the page, all fed by one `static.wiring` check
  wiring(ctx, c, src)    one result per control: has a handler, and the handler's server calls are declared routes
  proof(ctx, c)          a `run: real` journey: skip on a normal run, and on `--real` fail until someone records proof
  not_built(ctx, c)      a parked journey: always skip, so it shows grey ("not run") and never counts as green
"""
import json, os
from ..model import Result, app_dir
from . import wiring as W


def curated(app):
    p = os.path.join(app_dir(app), "curated.json")
    with open(p) as f:
        return json.load(f)


def crawl_page(ctx, src, owner="page"):
    cur = curated(ctx["app"])
    J, C = list(cur.get("journeys", [])), list(cur.get("checks", []))
    s = W.scan(src)
    C.append({"id": "static.wiring", "kind": "static", "run": "wiring", "title": "every control has a handler and a declared route"})
    for a in s["controls"]:
        J.append({"id": "btn." + a, "title": 'Button "%s" does something' % a, "criticality": "weekly", "owner": owner, "surface": "page",
                  "trigger": {"route": "/", "element": '[data-a="%s"]' % a, "action": "click"},
                  "chain": [{"step": "click -> actions.%s" % a, "actor": "page", "consumer": "app.js"},
                            {"step": "handler's api() calls match the server's ROUTES", "actor": "app.js", "consumer": "server"}],
                  "result": {"where": "the control has a handler and every call it makes is a declared route"},
                  "checks": ["static.wiring"]})
    return {"app": ctx["app"], "name": ctx["cfg"].get("name", ctx["app"]), "journeys": J, "checks": C}


def wiring(ctx, c, src):
    s = W.scan(src)
    out = []
    for a in s["controls"]:
        probs = s["findings"][a]
        out.append(Result(c["id"], "fail" if probs else "pass", probs[0] if probs else "wired: handler and routes exist",
                          {"problems": probs, "routes": s["routes"]}, journey="btn." + a, subject='[data-a="%s"]' % a))
    known = {j["id"] for j in ctx["reg"]["journeys"]}
    for r in out:   # a control added since the last crawl has no journey yet: say so instead of dropping the row
        if r.journey not in known:
            r.status, r.summary, r.journey = "warn", "control %s is not in the registry: run `lodestar crawl %s`" % (r.subject, ctx["app"]), None
    return out or Result(c["id"], "error", "no data-a controls found under %s" % src, {})


def proof(ctx, c):
    jid = c.get("journey")
    j = next((x for x in ctx["reg"]["journeys"] if x["id"] == jid), {})
    p = j.get("proof") or {}
    if p.get("project") and p.get("at") and p.get("run"):
        return Result(c["id"], "pass", "proven on %s at %s (%s)" % (p["project"], p["at"], p["run"]), {"proof": p})
    if not ctx["args"].get("real"):
        return Result(c["id"], "skip", "only provable for real; run with --real to make a missing proof red", {})
    return Result(c["id"], "fail", "never proven for real (record it: lodestar proof %s %s --project <where> --run <id>)" % (ctx["app"], jid), {"status": j.get("status")})


def not_built(ctx, c):
    return Result(c["id"], "skip", "parked: not built yet", {})
