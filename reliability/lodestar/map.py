"""The Map: one living picture of an app (format in docs/map-format.md).

build(app) joins: MAP.md (Goal, System, Lanes, Plan, Parking lot, Log strips, found by H2 heading), the scoreboard by
capability from health (curated journeys' capability / intent / status / proof), the Lanes strip's live values, the
health rows, and the last 10 changelog lines. render_md() prints it; splice() writes the scoreboard table into MAP.md
between <!-- scoreboard:begin --> / <!-- scoreboard:end -->; record_proof() writes a journey's proof into curated.json.
"""
import json, os, re, time
from . import health, gate
from .model import ROOT, app_dir, load_app, now_iso

MARK = {"begin": "<!-- scoreboard:begin -->", "end": "<!-- scoreboard:end -->"}
STRIPS = ["goal", "system", "scoreboard", "lanes", "plan", "parking lot", "log"]


def _cfg(app):
    cfg, reg = load_app(app)
    p = cfg.get("paths") or {}
    m = cfg.get("map") or {}
    return cfg, reg, {"map": _path(app, p.get("map")), "changelog": os.path.expanduser(m.get("changelog") or os.path.join(os.environ.get("LODESTAR_HOME") or "~/.lodestar", "changelog", app + ".md")),
                      "status": _path(app, m.get("status"))}


def _path(app, p):
    """a path from app.json: absolute, ~-relative, or relative to the app's folder (apps/<app>/)."""
    if not p:
        return ""
    p = os.path.expanduser(p)
    return p if os.path.isabs(p) else os.path.join(app_dir(app), p)


def sections(md):
    """{heading lower: body} for every H2; 'front' = text before the first H2; 'meta' = yaml front matter."""
    out, meta = {}, {}
    if md.startswith("---"):
        end = md.find("\n---", 3)
        if end > 0:
            for ln in md[3:end].splitlines():
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    meta[k.strip()] = v.strip()
            md = md[end + 4:]
    parts = re.split(r"^## +(.+?)\s*$", md, flags=re.M)
    out["front"] = parts[0].strip()
    for i in range(1, len(parts), 2):
        out[parts[i].strip().lower()] = parts[i + 1].strip()
    out["meta"] = meta
    return out


def parse_lanes(body):
    line = next((ln.strip() for ln in body.splitlines() if ":" in ln and "·" in ln), None) or next((ln.strip() for ln in body.splitlines() if ln.strip()), "")
    out = {"line": line}
    for f in re.split(r"\s+·\s+", line):
        if ":" in f:
            k, v = f.split(":", 1)
            out[k.strip().lower().replace(" ", "_")] = v.strip()
    return out


def parse_plan(body, hmap):
    phases, cur = [], None
    for ln in body.splitlines():
        m = re.match(r"^###\s+(.+)$", ln)
        if m:
            cur = {"title": m.group(1).strip(), "items": []}
            phases.append(cur)
            continue
        m = re.match(r"^\s*- \[([ xX])\]\s*(.*)$", ln)
        if m and cur is not None:
            ids = [i for i in re.findall(r"`([\w.-]+)`", m.group(2)) if i in hmap]
            st = [hmap[i]["status"] for i in ids]
            cur["items"].append({"checked": m.group(1) != " ", "text": m.group(2).strip(), "journeys": [{"id": i, "status": hmap[i]["status"]} for i in ids],
                                 "met": bool(ids) and all(s == "green" for s in st), "health": "green" if ids and all(s == "green" for s in st) else "red" if "red" in st else "amber" if ids else None})
    return phases


def parse_table(body):
    rows, head = [], None
    for ln in body.splitlines():
        if not ln.strip().startswith("|"):
            continue
        cells = [c.strip() for c in ln.strip().strip("|").split("|")]
        if head is None:
            head = [c.lower() for c in cells]
            continue
        if all(re.fullmatch(r":?-{2,}:?", c) for c in cells):
            continue
        rows.append(dict(zip(head, cells)))
    return rows


def changelog(path, n=10):
    try:
        with open(path) as f:
            L = [x.rstrip() for x in f if x.strip()]
    except OSError:
        return []
    return L[-n:][::-1]


def build(app):
    cfg, reg, P = _cfg(app)
    h = health.app_health(app)
    hmap = {j["id"]: j for j in h["journeys"]}
    md = None
    if P["map"] and os.path.exists(P["map"]):
        with open(P["map"]) as f:
            md = f.read()
    S = sections(md) if md else {"meta": {}}
    lanes_live = h["lanes"]
    lanes_live["lockHolder"] = ((gate.owner(app) or {}).get("who"))
    st = gate.status(app)
    lanes_live["releaseLock"] = st.get("lockedBy")
    parking = parse_table(S.get("parking lot", "")) if md else []
    for r in parking:   # the id is the first backticked token of the "journey id" / "journey" cell (the owner may add prose)
        cell = r.get("journey id") or r.get("journey") or ""
        m = re.search(r"`([\w.-]+)`", cell)
        r["id"] = m.group(1) if m else (cell.strip("`").split()[0] if cell.strip() else "")
    pk_ids = {r["id"] for r in parking if r["id"].startswith(("j.", "backend.", "cadence."))}
    reg_parked = {x["id"] for x in lanes_live["parked"]}
    return {"app": app, "name": h["name"], "version": S["meta"].get("version"), "updated": S["meta"].get("updated"),
            "mapPath": P["map"], "mapAt": now_iso(os.path.getmtime(P["map"])) if md else None, "mapMissing": md is None,
            "strips": {k: S.get(k) for k in STRIPS if k != "scoreboard"}, "front": S.get("front"), "scoreboardNote": S.get("scoreboard"),
            "lanes": {"declared": parse_lanes(S.get("lanes", "")) if md else {}, "live": lanes_live},
            "plan": parse_plan(S.get("plan", ""), hmap) if md else [],
            "parking": {"rows": parking, "onlyInMap": sorted(pk_ids - reg_parked - {""}), "onlyInRegistry": sorted(reg_parked - pk_ids)},
            "scoreboard": h["capabilities"], "slo": h["slo"], "counts": h["counts"], "journeys": h["journeys"],
            "changelog": changelog(P["changelog"]), "status": st, "at": now_iso()}


def compact(m):
    """the compact Map: everything a status page renders, without the per-button journeys and failure details."""
    js = [{k: j.get(k) for k in ("id", "title", "capability", "intent", "criticality", "status", "journeyStatus", "run", "proof", "owner", "lastRun")}
          | {"why": (j["failures"][0]["summary"][:220] if j["failures"] else None)} for j in m["journeys"] if j.get("intent")]
    btn = [j for j in m["journeys"] if not j.get("intent")]
    return {"app": m["app"], "name": m["name"], "at": m["at"], "version": m["version"], "updated": m["updated"], "mapAt": m["mapAt"], "mapMissing": m["mapMissing"],
            "slo": m["slo"], "counts": m["counts"], "scoreboard": m["scoreboard"], "lanes": m["lanes"], "plan": m["plan"], "parking": m["parking"],
            "strips": {k: v for k, v in m["strips"].items() if k in ("goal", "system", "parking lot", "log")}, "journeys": js,
            "buttons": {"total": len(btn), "red": sum(j["status"] == "red" for j in btn), "amber": sum(j["status"] == "amber" for j in btn)},
            "changelog": m["changelog"], "owner": (m["status"].get("owner") or {}).get("who"), "releaseLock": m["status"].get("lockedBy"),
            "lastRelease": {k: (m["status"].get("last") or {}).get(k) for k in ("at", "verdict", "version", "who", "changelog")} if m["status"].get("last") else None}


SNAP = os.path.join(os.path.expanduser(os.environ.get("LODESTAR_HOME") or "~/.lodestar"), "map")


def write_snapshot(app, m):
    """$LODESTAR_HOME/map/<app>.json: the compact Map as one JSON file, for any page or job that wants to show it."""
    os.makedirs(SNAP, exist_ok=True)
    p = os.path.join(SNAP, app + ".json")
    with open(p, "w") as f:
        json.dump(compact(m), f, separators=(",", ":"), default=str)
    return p


def ensure_serve(port=4677):
    """start `lodestar serve` detached when nothing listens on the port; -> 'running' | 'started'."""
    import socket, subprocess, sys
    s = socket.socket()
    s.settimeout(0.5)
    try:
        s.connect(("127.0.0.1", port))
        return "running"
    except OSError:
        pass
    finally:
        s.close()
    log = open(os.path.join(os.path.expanduser(os.environ.get("LODESTAR_HOME") or "~/.lodestar"), "serve.log"), "a")
    subprocess.Popen([sys.executable, os.path.join(ROOT, "bin", "lodestar"), "serve", "--port", str(port)], stdout=log, stderr=log, stdin=subprocess.DEVNULL, start_new_session=True)
    return "started"


def scoreboard_md(m):
    L = ["| Capability | Intended | Built | Proven | Owner |", "|---|---|---|---|---|"]
    for r in m["scoreboard"]:
        built = {"yes": "green", "partly": "%d/%d green" % (r["green"], r["intended"]), "no": "no" if not r["grey"] else "not run"}[r["built"]]
        if r["red"]:
            built += " (%d red)" % r["red"]
        pv = r["proven"]
        L.append("| %s | %d journey%s%s | %s | %s | %s |" % (r["capability"], r["intended"], "" if r["intended"] == 1 else "s", (" · " + r["status"]) if r.get("status") else "",
                                                          built, ("%s · %s · %s" % (pv.get("project"), str(pv.get("at"))[:10], pv.get("run"))) if pv else "-", r["owner"] or "-"))
    s = m["slo"]
    head = "Intent journeys: **%s%%** green of %d (target %s%%) · all %s%% · generated %s" % (s.get("intent"), s.get("intentCount", 0), s.get("target"), s.get("all"), m["at"])
    return head + "\n\n" + "\n".join(L)


def render_md(m):
    out = ["# %s: the Map (Lodestar view, %s)" % (m["name"], m["at"]), ""]
    if m["mapMissing"]:
        out += ["**MAP.md is missing** (%s): the owner session writes it (docs/map-format.md)." % m["mapPath"], ""]
    for k in ("goal", "system"):
        if m["strips"].get(k):
            out += ["## " + k.title(), "", m["strips"][k], ""]
    out += ["## Scoreboard", "", scoreboard_md(m), ""]
    lv, ld = m["lanes"]["live"], m["lanes"]["declared"]
    out += ["## Lanes", "", "Declared: " + (ld.get("line") or "-"), "Live: Feature in flight: %s (%d of %d) · Parking lot: %d · Queued: %d · Done: %d · Owner: %s · Release lock: %s" % (
        ", ".join(lv["inFlight"]) or "none", len(lv["inFlight"]), lv["wipCap"], len(lv["parked"]), len(lv["queued"]), len(lv["done"]), lv.get("lockHolder") or "none", lv.get("releaseLock") or "free"), ""]
    if m["plan"]:
        out += ["## Plan", ""]
        for ph in m["plan"]:
            out.append("### " + ph["title"])
            for it in ph["items"]:
                out.append("- [%s] %s%s" % ("x" if it["checked"] else " ", it["text"], ("  ← journeys: " + ", ".join("%s=%s" % (j["id"], j["status"]) for j in it["journeys"])) if it["journeys"] else ""))
            out.append("")
    if m["strips"].get("parking lot") or m["parking"]["onlyInRegistry"]:
        out += ["## Parking lot", "", m["strips"].get("parking lot") or ""]
        if m["parking"]["onlyInRegistry"]:
            out.append("\nParked in curated.json but not in MAP.md: " + ", ".join(m["parking"]["onlyInRegistry"]))
        if m["parking"]["onlyInMap"]:
            out.append("In MAP.md but not parked in curated.json: " + ", ".join(m["parking"]["onlyInMap"]))
        out.append("")
    red = [j for j in m["journeys"] if j["status"] == "red" and j.get("intent")]
    out += ["## Health", "", "intent %s%% · all %s%% · green %d · amber %d · red %d · not run %d" % (m["slo"].get("intent"), m["slo"].get("all"), *[m["counts"][c] for c in ("green", "amber", "red", "grey")]), ""]
    for j in red[:30]:
        f = j["failures"][0] if j["failures"] else {}
        out.append("- RED `%s` (%s): %s" % (j["id"], j.get("capability"), (f.get("summary") or "")[:160]))
    out += ["", "## Changelog (last 10)", ""] + (m["changelog"] or ["(none yet)"])
    if m["strips"].get("log"):
        out += ["", "## Owner log", ""] + m["strips"]["log"].splitlines()[:12]
    return "\n".join(out) + "\n"


def splice(app, m=None):
    """write the scoreboard table between the markers in MAP.md; returns what happened."""
    m = m or build(app)
    p = m["mapPath"]
    if not p or not os.path.exists(p):
        return "MAP.md missing: nothing spliced"
    with open(p) as f:
        t = f.read()
    if MARK["begin"] not in t or MARK["end"] not in t:
        return "MAP.md has no scoreboard markers: nothing spliced"
    a, b = t.index(MARK["begin"]) + len(MARK["begin"]), t.index(MARK["end"])
    new = t[:a] + "\n" + scoreboard_md(m) + "\n" + t[b:]
    if new == t:
        return "scoreboard unchanged"
    with open(p, "w") as f:
        f.write(new)
    return "scoreboard spliced into " + p


def record_proof(app, journey, project, run, note=None, by=None):
    if not (project and run):
        raise SystemExit("proof needs --project <key> and --run <lodestar run id | live>")
    p = os.path.join(app_dir(app), "curated.json")
    with open(p) as f:
        cur = json.load(f)
    j = next((x for x in cur["journeys"] if x["id"] == journey), None)
    if not j:
        raise SystemExit("no curated journey %s" % journey)
    j["proof"] = {"project": project, "at": now_iso(), "run": run, "by": by}
    if note:
        j["proof"]["note"] = note
    if j.get("status") in ("queued", "in-flight"):
        j["status"] = "done"
    with open(p, "w") as f:
        json.dump(cur, f, indent=1)
    # keep registry.json in step without a full crawl
    rp = os.path.join(app_dir(app), "registry.json")
    if os.path.exists(rp):
        with open(rp) as f:
            reg = json.load(f)
        for x in reg["journeys"]:
            if x["id"] == journey:
                x["proof"], x["status"] = j["proof"], j.get("status")
        with open(rp, "w") as f:
            json.dump(reg, f, indent=1)
    return {"journey": journey, "proof": j["proof"], "status": j.get("status"), "next": "lodestar map %s --write" % app}
