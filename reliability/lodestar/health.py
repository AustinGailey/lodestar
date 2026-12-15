"""Health = the registry joined with the latest results.

journey status: red if any of its checks' latest rows is fail/error, amber if warn, grey if a check never ran or every
row is a skip, green only when every non-skip row passed (a skipped proof or a control disabled on the seed is neutral). App SLO = % of journeys green: `all`, `key` (critical+daily) and `intent`
(journeys that carry an `intent`, i.e. written from what the owner expects rather than crawled from buttons; the headline).
Capabilities (docs/map-format.md §2): journeys grouped by `capability`; Built = every journey green, Proven = any proof.
Trend = the same SLO per past run (results of that run plus the latest earlier result for checks it skipped).
"""
from . import store
from .model import load_app

RANK = {"pass": 0, "skip": 1, "warn": 2, "fail": 3, "error": 3}
COLOR = {0: "green", 1: "grey", 2: "amber", 3: "red"}


def worst(rows):
    return max((RANK.get(r["status"], 3) for r in rows), default=1)


def journey_status(j, latest):
    rows, missing = [], []
    for cid in j.get("checks", []):
        if cid in latest:
            mine = [r for r in latest[cid] if not r.get("journey") or r["journey"] == j["id"]]
            if mine:
                rows.extend(mine)
            else:
                missing.append(cid)
        else:
            missing.append(cid)
    live = [r for r in rows if r["status"] != "skip"]   # a skipped subject (on-demand proof, disabled control) never greys a journey that has other evidence
    w = worst(live) if live else 1
    if missing and w < 1:
        w = 1
    fails = sorted([r for r in rows if RANK.get(r["status"], 3) >= 2], key=lambda r: -RANK.get(r["status"], 3))
    return COLOR[w], fails, missing


def app_health(app):
    cfg, reg = load_app(app)
    latest = store.latest(app)
    js = []
    for j in reg["journeys"]:
        color, fails, missing = journey_status(j, latest)
        last = max((r["at"] for cid in j.get("checks", []) for r in latest.get(cid, [])), default=None)
        js.append({"id": j["id"], "title": j["title"], "criticality": j["criticality"], "surface": j.get("surface"),
                   "owner": j.get("owner"), "status": color, "lastRun": last, "missing": missing,
                   "capability": j.get("capability"), "intent": j.get("intent"), "journeyStatus": j.get("status"), "run": j.get("run"),
                   "proof": j.get("proof"), "touches": j.get("touches"), "askedOn": j.get("askedOn"), "unblocksWhen": j.get("unblocksWhen"),
                   "failures": [{"check": r["check_id"], "subject": r["subject"], "status": r["status"],
                                 "summary": r["summary"], "detail": r["detail"], "at": r["at"]} for r in fails],
                   "trigger": j.get("trigger"), "result": j.get("result"), "chain": j.get("chain")})
    def slo(sel):   # % green among journeys that ran (grey = never ran / on demand; it shows separately)
        sel = [x for x in sel if x["status"] != "grey"]
        return round(100.0 * sum(x["status"] == "green" for x in sel) / len(sel), 1) if sel else None
    key = [x for x in js if x["criticality"] in ("critical", "daily")]
    intent = [x for x in js if x.get("intent")]
    return {"app": app, "name": cfg.get("name", app), "url": cfg.get("url"), "journeys": js,
            "counts": {c: sum(x["status"] == c for x in js) for c in ("green", "amber", "red", "grey")},
            "slo": {"all": slo(js), "key": slo(key), "intent": slo(intent) if intent else None, "intentCount": len(intent), "target": cfg.get("slo", 99.0)},
            "capabilities": capabilities(js), "lanes": lanes(js),
            "trend": trend(app, reg), "runs": store.runs(app, 10)}


def capabilities(js):
    """scoreboard rows: one per capability (journeys without one are not on the board)."""
    by = {}
    for j in js:
        if j.get("capability"):
            by.setdefault(j["capability"], []).append(j)
    rows = []
    for cap, L in by.items():
        proofs = [j["proof"] for j in L if j.get("proof")]
        st = {j["status"] for j in L}
        built = "yes" if st == {"green"} else "partly" if "green" in st else "no"
        owners = sorted({(j.get("owner") or "").split(" (")[0] for j in L if j.get("owner")})
        sts = [j.get("journeyStatus") for j in L if j.get("journeyStatus")]
        rows.append({"capability": cap, "journeys": [j["id"] for j in L], "intended": len(L),
                     "status": "parked" if sts and all(x == "parked" for x in sts) else "in-flight" if "in-flight" in sts else "done" if sts and all(x == "done" for x in sts) else "queued" if sts else None,
                     "built": built, "green": sum(j["status"] == "green" for j in L), "red": sum(j["status"] == "red" for j in L), "grey": sum(j["status"] == "grey" for j in L),
                     "proven": sorted(proofs, key=lambda p: p.get("at") or "")[-1] if proofs else None,
                     "owner": ", ".join(owners)[:80], "runs": sorted({j.get("run") for j in L if j.get("run")})})
    order = {"no": 0, "partly": 1, "yes": 2}
    return sorted(rows, key=lambda r: (r["proven"] is not None, order[r["built"]], r["capability"]))


def lanes(js):
    """the Lanes strip's live values: WIP (in-flight journeys), parked, done, queued."""
    out = {"inFlight": [j["id"] for j in js if j.get("journeyStatus") == "in-flight"],
           "parked": [{"id": j["id"], "askedOn": j.get("askedOn"), "unblocksWhen": j.get("unblocksWhen"), "touches": j.get("touches")} for j in js if j.get("journeyStatus") == "parked"],
           "queued": [j["id"] for j in js if j.get("journeyStatus") == "queued"], "done": [j["id"] for j in js if j.get("journeyStatus") == "done"]}
    out["wipCap"] = 1
    return out


def trend(app, reg, n=20):
    """SLO per past run, oldest first: each run's own rows, carried forward per check."""
    rs = list(reversed(store.runs(app, n)))
    state, out = {}, []
    for r in rs:
        rows = store.run_results(r["id"])
        by = {}
        for x in rows:
            by.setdefault(x["check_id"], []).append(x)
        state.update(by)
        js = [(journey_status(j, state)[0], bool(j.get("intent"))) for j in reg["journeys"]]
        ran = [c for c, _ in js if c != "grey"]
        ri = [c for c, i in js if i and c != "grey"]
        out.append({"run": r["id"], "at": r["started"], "trigger": r["trigger"],
                    "slo": round(100.0 * ran.count("green") / len(ran), 1) if ran else None,
                    "intent": round(100.0 * ri.count("green") / len(ri), 1) if ri else None,
                    "red": sum(c == "red" for c, _ in js)})
    return out
