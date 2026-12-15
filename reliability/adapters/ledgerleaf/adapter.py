"""Ledgerleaf adapter: what "working" means for the sample invoicing app (samples/ledgerleaf).

The interesting journey here is the export: its result is produced by a background worker, not by the request the
button makes. A check that stops at "the export request returned 202" would be green with the worker dead, so the
real-path check waits for the job to finish and reads the file the page would download.
"""
import os, sys
from lodestar.checks import generic, probe, staging
from lodestar.model import ROOT, Result

LINES = [{"desc": "Design review", "qty": 3, "unit_cents": 1999}, {"desc": "Hosting", "qty": 12, "unit_cents": 29},
         {"desc": "Workshop", "qty": 1, "unit_cents": 125000}]


def src():
    return staging.source_dir(os.path.join(ROOT, "samples", "ledgerleaf"))


def app():
    return staging.instance([sys.executable, "server.py"], cwd=src())


def invoice(inst, lines=LINES):
    return staging.call(inst, "POST", "/api/invoices", {"customer": "Sample Customer Co", "email": "billing@example.test", "lines": lines})


def crawl(ctx):
    return generic.crawl_page(ctx, src(), owner="ledgerleaf page")


def c_wiring(ctx, c):
    return generic.wiring(ctx, c, src())


def c_total(ctx, c):
    """Create invoices whose amounts are awkward in floating point; each total must equal integer cents exactly."""
    cases = [LINES, [{"desc": "Sticker", "qty": 1, "unit_cents": 115}], [{"desc": "Design review", "qty": 3, "unit_cents": 1999}]]
    with app() as a:
        for lines in cases:
            want = sum(l["qty"] * l["unit_cents"] for l in lines)
            st, inv = invoice(a, lines)
            if st != 201:
                return Result(c["id"], "fail", "Create returned %s %s" % (st, inv), {"response": inv}, subject="POST /api/invoices")
            if inv["total_cents"] != want:
                return Result(c["id"], "fail", "invoice total is %d cents, its lines add up to %d" % (inv["total_cents"], want),
                              {"invoice": inv, "expected_cents": want}, subject="POST /api/invoices")
            _, again = staging.call(a, "GET", "/api/invoices/" + inv["id"])
            if again.get("total_cents") != want:
                return Result(c["id"], "fail", "stored total differs from the one returned at creation", {"stored": again}, subject="GET /api/invoices/{id}")
        return Result(c["id"], "pass", "%d invoices, every total matches its lines to the cent" % len(cases), {})


def c_send(ctx, c):
    """Send -> status sent -> one email in the outbox, to the billing address, carrying the invoice's total."""
    with app() as a:
        _, inv = invoice(a)
        st, sent = staging.call(a, "POST", "/api/invoices/%s/send" % inv.get("id"))
        if st != 200 or sent.get("status") != "sent":
            return Result(c["id"], "fail", "Send returned %s %s" % (st, sent), {"response": sent}, subject="POST /api/invoices/{id}/send")
        mail = [m for m in a.files("outbox") if m.get("invoice") == inv["id"]]
        if len(mail) != 1:
            return Result(c["id"], "fail", "invoice %s says sent but %d emails were queued (expected 1)" % (inv["id"], len(mail)),
                          {"outbox": a.files("outbox")}, subject="outbox/")
        if mail[0].get("to") != "billing@example.test" or mail[0].get("total_cents") != inv["total_cents"]:
            return Result(c["id"], "fail", "email does not match the invoice", {"mail": mail[0], "invoice": inv}, subject="outbox/")
        return Result(c["id"], "pass", "%s sent, one email queued with the right total" % inv["id"], {"mail": mail[0]})


def c_export(ctx, c):
    """Export -> job queued -> the worker finishes it -> the CSV downloads and its TOTAL row equals the invoice."""
    budget = c.get("args", {}).get("within_s", 5)
    with app() as a:
        _, inv = invoice(a)
        st, job = staging.call(a, "POST", "/api/invoices/%s/export" % inv.get("id"))
        if st != 202:
            return Result(c["id"], "fail", "Export returned %s %s" % (st, job), {"response": job}, subject="POST /api/invoices/{id}/export")
        done, waited = staging.wait_for(lambda: (lambda j: j if j.get("status") == "done" else None)(staging.call(a, "GET", "/api/jobs/" + job["id"])[1]), timeout=budget)
        if not done:
            _, h = staging.call(a, "GET", "/healthz")
            return Result(c["id"], "fail", "export job %s still queued after %s s: nothing picked it up" % (job["id"], budget),
                          {"job": staging.call(a, "GET", "/api/jobs/" + job["id"])[1], "health": h}, subject="worker")
        st, csv = staging.call(a, "GET", "/api/exports/" + done["file"])
        rows = csv.strip().splitlines() if isinstance(csv, str) else []
        if st != 200 or len(rows) != len(LINES) + 2 or rows[-1] != "TOTAL,,,%d" % inv["total_cents"]:
            return Result(c["id"], "fail", "export file is wrong or missing (%s, %d rows)" % (st, len(rows)), {"csv": csv}, subject="GET /api/exports/{file}")
        return Result(c["id"], "pass", "export finished in %.2f s, %d rows, total matches" % (waited, len(rows)), {"job": done})


def c_queue(ctx, c):
    """The queue drains: after a job is filed, healthz reports nothing queued and a recent worker heartbeat."""
    with app() as a:
        _, inv = invoice(a)
        staging.call(a, "POST", "/api/invoices/%s/export" % inv.get("id"))
        h, waited = staging.wait_for(lambda: (lambda x: x if x.get("queued") == 0 else None)(staging.call(a, "GET", "/healthz")[1]), timeout=3)
        if not h:
            _, h = staging.call(a, "GET", "/healthz")
            return Result(c["id"], "fail", "%s job(s) queued for %s s and not draining" % (h.get("queued"), h.get("oldest_queued_s")), {"health": h}, subject="/healthz")
        if h.get("worker_beat_age_s", 99) > 2:
            return Result(c["id"], "warn", "queue empty but the worker last beat %s s ago" % h["worker_beat_age_s"], {"health": h}, subject="/healthz")
        return Result(c["id"], "pass", "queue drained in %.2f s" % waited, {"health": h})


def _home(a, c, contains):
    r = probe.http_check(c["id"], a.base + "/", contains=contains, max_ms=c.get("args", {}).get("max_ms", 800))
    r.subject, r.summary = "GET /", r.summary.replace(a.base, "")   # the staging port changes every run; keep it out of the record
    return r


def c_home(ctx, c):
    with app() as a:
        return _home(a, c, ["Ledgerleaf", 'data-a="create"'])


def c_health(ctx, c):
    with app() as a:
        st, h = staging.call(a, "GET", "/healthz")
        ok = st == 200 and isinstance(h, dict) and h.get("ok") is True
        return Result(c["id"], "pass" if ok else "fail", "healthz %s, version %s" % (st, h.get("version") if isinstance(h, dict) else "?"), {"health": h}, subject="/healthz")


CHECKS = {"wiring": c_wiring, "total": c_total, "send": c_send, "export": c_export, "queue": c_queue,
          "home": c_home, "health": c_health, "proof": generic.proof, "not_built": generic.not_built}
