#!/usr/bin/env python3
"""Ledgerleaf: a fictional invoicing app with a background export worker. Sample target for Lodestar (stdlib only).

  python3 server.py --port 4702 --data /tmp/ledgerleaf

The chain a real-path check has to prove here is longer than one request: the page files an export job, a worker
thread picks it up, writes <data>/exports/<job>.csv and marks the job done, and the page polls the job until the
download link appears. Sending an invoice writes the email to <data>/outbox/ instead of sending it.

SAMPLE_FAULT (comma-separated) switches on a named bug:
  ledgerleaf.worker-stalled   the worker never picks up a job (it stays queued)
  ledgerleaf.rounding         totals are computed in floating-point dollars and truncated
  ledgerleaf.send-no-email    "Send" marks the invoice sent without queuing the email
"""
import argparse, json, os, queue, re, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
VERSION = "0.9.2"
FAULTS = {f.strip() for f in os.environ.get("SAMPLE_FAULT", "").split(",") if f.strip()}

ROUTES = [("POST", "/api/invoices"), ("GET", "/api/invoices/{id}"), ("POST", "/api/invoices/{id}/send"),
          ("POST", "/api/invoices/{id}/export"), ("GET", "/api/jobs/{id}"), ("GET", "/api/exports/{file}"),
          ("GET", "/healthz")]

LOCK = threading.Lock()
JOBS = queue.Queue()
BEAT = {"at": time.time()}


def total_cents(lines):
    if "ledgerleaf.rounding" in FAULTS:
        return int(sum(l["qty"] * (l["unit_cents"] / 100.0) for l in lines) * 100)   # 1 x $1.15 -> 114.99999999999999 -> 114
    return sum(int(l["qty"]) * int(l["unit_cents"]) for l in lines)


class Store:
    def __init__(self, data):
        self.data = data
        for d in ("outbox", "exports"):
            os.makedirs(os.path.join(data, d), exist_ok=True)
        self.path = os.path.join(data, "ledger.json")

    def load(self):
        try:
            with open(self.path) as f:
                return json.load(f)
        except (OSError, ValueError):
            return {"invoices": {}, "jobs": {}}

    def save(self, db):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(db, f, indent=1)
        os.replace(tmp, self.path)


def worker(store):
    """the consumer of export jobs: one thread, one job at a time."""
    while True:
        BEAT["at"] = time.time()
        if "ledgerleaf.worker-stalled" in FAULTS:
            time.sleep(0.2)
            continue
        try:
            jid = JOBS.get(timeout=0.2)
        except queue.Empty:
            continue
        with LOCK:
            db = store.load()
            job = db["jobs"][jid]
            inv = db["invoices"][job["invoice"]]
            name = jid + ".csv"
            with open(os.path.join(store.data, "exports", name), "w") as f:
                f.write("description,qty,unit_cents,line_cents\n")
                for l in inv["lines"]:
                    f.write("%s,%d,%d,%d\n" % (l["desc"].replace(",", " "), l["qty"], l["unit_cents"], l["qty"] * l["unit_cents"]))
                f.write("TOTAL,,,%d\n" % inv["total_cents"])
            job.update(status="done", file=name, finished=time.time())
            store.save(db)


def make_handler(store):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def send(self, code, body, ctype="application/json"):
            b = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(b)

        def static(self, name, ctype):
            with open(os.path.join(HERE, "static", name), "rb") as f:
                self.send(200, f.read(), ctype)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/":
                return self.static("index.html", "text/html; charset=utf-8")
            if path == "/app.js":
                return self.static("app.js", "text/javascript")
            if path == "/healthz":
                db = store.load()
                queued = [j for j in db["jobs"].values() if j["status"] == "queued"]
                oldest = max((time.time() - j["created"] for j in queued), default=0)
                return self.send(200, {"ok": True, "app": "ledgerleaf", "version": VERSION, "queued": len(queued),
                                       "oldest_queued_s": round(oldest, 2), "worker_beat_age_s": round(time.time() - BEAT["at"], 2)})
            m = re.fullmatch(r"/api/invoices/([\w-]+)", path)
            if m:
                inv = store.load()["invoices"].get(m.group(1))
                return self.send(200, inv) if inv else self.send(404, {"error": "no invoice " + m.group(1)})
            m = re.fullmatch(r"/api/jobs/([\w-]+)", path)
            if m:
                job = store.load()["jobs"].get(m.group(1))
                return self.send(200, job) if job else self.send(404, {"error": "no job " + m.group(1)})
            m = re.fullmatch(r"/api/exports/([\w-]+\.csv)", path)
            if m:
                p = os.path.join(store.data, "exports", m.group(1))
                if os.path.exists(p):
                    with open(p, "rb") as f:
                        return self.send(200, f.read(), "text/csv")
            self.send(404, {"error": "not found"})

        def do_POST(self):
            n = int(self.headers.get("Content-Length") or 0)
            try:
                body = json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                return self.send(400, {"error": "bad json"})
            path = self.path.split("?")[0]
            if path == "/api/invoices":
                lines = body.get("lines") or []
                ok = body.get("customer") and lines and all(isinstance(l.get("qty"), int) and isinstance(l.get("unit_cents"), int) and l.get("desc") for l in lines)
                if not ok:
                    return self.send(422, {"error": "customer and lines [{desc, qty, unit_cents}] are required"})
                with LOCK:
                    db = store.load()
                    inv = {"id": "INV-%04d" % (len(db["invoices"]) + 1), "customer": body["customer"], "email": body.get("email") or "",
                           "lines": lines, "total_cents": total_cents(lines), "status": "draft"}
                    db["invoices"][inv["id"]] = inv
                    store.save(db)
                return self.send(201, inv)
            m = re.fullmatch(r"/api/invoices/([\w-]+)/(send|export)", path)
            if m:
                with LOCK:
                    db = store.load()
                    inv = db["invoices"].get(m.group(1))
                    if not inv:
                        return self.send(404, {"error": "no invoice " + m.group(1)})
                    if m.group(2) == "send":
                        inv["status"] = "sent"
                        store.save(db)
                        if "ledgerleaf.send-no-email" not in FAULTS:
                            with open(os.path.join(store.data, "outbox", "%d-%s.json" % (int(time.time() * 1000), inv["id"])), "w") as f:
                                json.dump({"to": inv["email"], "invoice": inv["id"], "total_cents": inv["total_cents"],
                                           "subject": "Invoice %s from Ledgerleaf" % inv["id"]}, f)
                        return self.send(200, inv)
                    job = {"id": "job-%04d" % (len(db["jobs"]) + 1), "invoice": inv["id"], "status": "queued", "created": time.time(), "file": None}
                    db["jobs"][job["id"]] = job
                    store.save(db)
                JOBS.put(job["id"])
                return self.send(202, job)
            self.send(404, {"error": "not found"})
    return H


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=4702)
    ap.add_argument("--data", default=os.path.join(HERE, ".data"))
    a = ap.parse_args()
    store = Store(a.data)
    threading.Thread(target=worker, args=(store,), daemon=True).start()
    s = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(store))
    print("ledgerleaf %s on http://127.0.0.1:%d (data %s)" % (VERSION, s.server_address[1], a.data), flush=True)
    s.serve_forever()


if __name__ == "__main__":
    main()
