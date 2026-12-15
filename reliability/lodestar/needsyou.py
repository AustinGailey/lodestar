"""Needs-you hook: red critical/daily journeys become decision cards, and the owner's answers come back here.

Lodestar only produces and consumes JSON documents; whatever inbox the owner already reads (an issue tracker, a
review queue, a chat channel) shows them as a question with two options. A scheduled job does the I/O:

  lodestar needs-you --decide-docs > F     the docs to write: decisions/lodestar-<app>-<journey> (create only; an
                                           existing open card is left alone; a card whose journey went green gets
                                           `withdrawn {by:"lodestar", why:"green again", at}`)
  lodestar needs-you --answers F           F = the decisions/lodestar-* docs read back; applies each answer:
                                           fix -> a brief in $LODESTAR_HOME/fix-queue/<journey>.md for a fix session
                                           known -> mute the journey's Needs-you card for 7 days (still red on the dashboard)
                                           custom words -> appended to the brief
Every card links the dashboard row and the failing subject (sources), and says who owns the fix.
"""
import json, os, time
from . import store
from .model import now_iso

MUTES = os.path.join(store.HOME, "mutes.json")
FIXQ = os.path.join(store.HOME, "fix-queue")


def _mutes():
    try:
        with open(MUTES) as f:
            m = json.load(f)
    except (OSError, ValueError):
        m = {}
    return {k: v for k, v in m.items() if v.get("until", 0) > time.time()}


def doc_id(item):
    return ("lodestar-%s-%s" % (item["app"], item["journey"])).replace(".", "-")[:150]


def decide_docs(items, open_ids=()):
    mutes, out = _mutes(), []
    for x in items:
        did = doc_id(x)
        if did in mutes or did in open_ids:
            continue
        src = [{"kind": "web", "label": "Lodestar · " + x["journey"], "href": x["dashboard"]}]
        if x.get("route") and str(x["route"]).startswith("#/"):
            src.append({"kind": "app", "label": "Where it breaks", "route": x["route"]})
        elif x.get("subject", "") and str(x["subject"]).startswith("http"):
            src.append({"kind": "web", "label": x["subject"], "href": x["subject"]})
        out.append({"collection": "decisions", "doc_id": did, "data": {
            "kind": "pick", "policyKey": "lodestar.red", "question": "Broken: %s. Fix it now?" % x["title"],
            "why": (x.get("why") or "")[:300] + ("" if x.get("count", 1) < 2 else " (+%d more)" % (x["count"] - 1)),
            "options": [{"id": "fix", "label": "Fix it now"}, {"id": "known", "label": "Known, leave it a week"}],
            "recommend": "fix", "select": "one", "sources": src,
            "preview": {"context": "Lodestar %s journey '%s' is red since %s. Subject: %s." % (x["criticality"], x["journey"], x.get("since") or "?", x.get("subject") or "-")},
            "raised": {"at": now_iso(), "by": "lodestar"}, "target": {"key": None, "stage": "lodestar"}, "updatedAt": now_iso(),
            "answer": None, "auto": None, "hold": None, "withdrawn": None}})
    return out


def withdrawals(open_docs, items):
    red = {doc_id(x) for x in items}
    return [{"collection": "decisions", "doc_id": k, "patch": {"withdrawn": {"by": "lodestar", "why": "green again", "at": now_iso()}}}
            for k, d in open_docs.items() if k.startswith("lodestar-") and not d.get("answer") and not d.get("withdrawn") and k not in red]


def apply_answers(docs):
    os.makedirs(FIXQ, exist_ok=True)
    mutes, done = _mutes(), []
    for k, d in docs.items():
        a = d.get("answer") or {}
        if not k.startswith("lodestar-") or not a or d.get("lodestarApplied"):
            continue
        picks = a.get("options") or [a.get("value")]
        if "known" in picks:
            mutes[k] = {"until": time.time() + 7 * 86400, "by": a.get("by"), "at": a.get("at")}
        if "fix" in picks or a.get("text"):
            with open(os.path.join(FIXQ, k + ".md"), "w") as f:
                f.write("# Fix %s\n\n%s\n\n%s\n\nOwner: %s\nSources: %s\n" % (k, d.get("question"), d.get("why"), a.get("text") or "(no words)", json.dumps(d.get("sources"))))
        done.append({"collection": "decisions", "doc_id": k, "patch": {"lodestarApplied": now_iso()}})
    with open(MUTES, "w") as f:
        json.dump(mutes, f, indent=1)
    return done
