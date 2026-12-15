"""Report-broken intake: a report from the embeddable snippet becomes an incident + a draft regression check.

Payload (snippet/report-broken.js POSTs it to /intake, or `lodestar intake <file.json>`):
  {app, route, element:{selector, text, dataA, dataV}, note, state:{...}, console:[...], actions:[{t, kind, sel, text}],
   url, ua, at}
The draft check is a journey stub in apps/<app>/drafts/<incident>.json: trigger = the reported route + element, chain =
the last actions, expected = the reporter's note. It joins the registry once someone moves it into curated.json, and
until then it shows on the dashboard as a grey journey ("reported, no check yet").
"""
import json, os, re
from . import store
from .model import app_dir, now_iso


def draft_check(inc_id, p):
    el = p.get("element") or {}
    sel = el.get("selector") or ('[data-a="%s"]' % el["dataA"] if el.get("dataA") else None)
    jid = "reported." + inc_id.split("-", 1)[1]
    return {"id": jid, "title": "Reported broken: %s" % (p.get("note") or el.get("text") or sel or p.get("route"))[:90],
            "criticality": "daily", "owner": "unassigned", "surface": "page", "reportedBy": "user", "incident": inc_id,
            "trigger": {"route": p.get("route"), "element": sel, "action": "click"},
            "chain": [{"step": "%s %s" % (a.get("kind"), a.get("sel") or a.get("text") or ""), "actor": "user", "consumer": "?"} for a in (p.get("actions") or [])[-6:]],
            "result": {"where": p.get("note") or "what the reporter expected (fill in)"},
            "evidence": {"console": (p.get("console") or [])[-10:], "state": p.get("state")},
            "checks": []}


def take(p):
    app = re.sub(r"[^\w-]", "", p.get("app") or "unknown")
    iid = store.new_id("inc")
    d = draft_check(iid, p)
    os.makedirs(os.path.join(app_dir(app), "drafts"), exist_ok=True) if os.path.isdir(app_dir(app)) else None
    dp = os.path.join(app_dir(app), "drafts", iid + ".json")
    if os.path.isdir(os.path.dirname(dp)):
        with open(dp, "w") as f:
            json.dump(d, f, indent=1)
    with store.db() as c:
        c.execute("insert into incidents values(?,?,?,?,?,?,?,?,?)", (iid, app, p.get("at") or now_iso(), "open", p.get("route"),
                  json.dumps(p.get("element") or {}), p.get("note"), json.dumps(p)[:200000], json.dumps(d)))
    return {"incident": iid, "draft": dp, "journey": d["id"]}


def incidents(app=None, status="open"):
    with store.db() as c:
        q = "select id, app, at, status, route, element, note, draft_check from incidents where status=?" + (" and app=?" if app else "") + " order by at desc"
        return [dict(r, element=json.loads(r["element"] or "{}"), draft_check=json.loads(r["draft_check"] or "{}")) for r in
                c.execute(q, (status, app) if app else (status,)).fetchall()]


def close(iid, why):
    with store.db() as c:
        c.execute("update incidents set status=? where id=?", ("closed: " + why, iid))
