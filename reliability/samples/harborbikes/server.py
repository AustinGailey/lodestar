#!/usr/bin/env python3
"""Harbor Bikes: a fictional bike-rental booking app. Sample target for Lodestar's checks (stdlib only).

  python3 server.py --port 4701 --data /tmp/harborbikes

State lives in <data>/bookings.json. The one effect that would leave the building, the confirmation email, is written
to <data>/outbox/ instead of being sent: that is the only thing a real-path check does not exercise for real.

SAMPLE_FAULT (comma-separated) switches on a named bug so you can watch a journey go red:
  harborbikes.double-booking      the availability check is skipped
  harborbikes.drop-confirmation   the booking is saved but no confirmation is queued
  harborbikes.slow-home           the home page takes 1.5 s
"""
import argparse, json, os, re, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
VERSION = "1.4.0"
FAULTS = {f.strip() for f in os.environ.get("SAMPLE_FAULT", "").split(",") if f.strip()}
BIKES = [{"id": "gull", "name": "Gull city bike", "day_rate_cents": 2800},
         {"id": "heron", "name": "Heron touring bike", "day_rate_cents": 4200},
         {"id": "tern", "name": "Tern cargo bike", "day_rate_cents": 5500}]

# The route table is the contract the static wiring check reads: every api() call in static/app.js must match a row.
ROUTES = [("GET", "/api/bikes"), ("POST", "/api/bookings"), ("GET", "/api/bookings"),
          ("POST", "/api/bookings/{id}/cancel"), ("GET", "/healthz")]

LOCK = threading.Lock()


class Store:
    def __init__(self, data):
        self.data = data
        os.makedirs(os.path.join(data, "outbox"), exist_ok=True)
        self.path = os.path.join(data, "bookings.json")

    def load(self):
        try:
            with open(self.path) as f:
                return json.load(f)
        except (OSError, ValueError):
            return []

    def save(self, rows):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(rows, f, indent=1)
        os.replace(tmp, self.path)

    def mail(self, kind, booking):
        """the mailer boundary: a real deployment would hand this to an email provider."""
        name = "%d-%s-%s.json" % (int(time.time() * 1000), kind, booking["id"])
        with open(os.path.join(self.data, "outbox", name), "w") as f:
            json.dump({"to": booking["email"], "kind": kind, "booking": booking["id"], "bike": booking["bike"],
                       "date": booking["date"], "subject": "Harbor Bikes: booking %s %s" % (booking["id"], kind)}, f)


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
            path, _, query = self.path.partition("?")
            q = dict(kv.split("=", 1) for kv in query.split("&") if "=" in kv)
            if path == "/":
                if "harborbikes.slow-home" in FAULTS:
                    time.sleep(1.5)
                return self.static("index.html", "text/html; charset=utf-8")
            if path == "/app.js":
                return self.static("app.js", "text/javascript")
            if path == "/healthz":
                return self.send(200, {"ok": True, "app": "harborbikes", "version": VERSION, "bookings": len(store.load())})
            if path == "/api/bikes":
                date = q.get("date", "")
                taken = {b["bike"] for b in store.load() if b["date"] == date and b["status"] == "confirmed"}
                return self.send(200, [dict(b, available=b["id"] not in taken) for b in BIKES])
            if path == "/api/bookings":
                email = q.get("email", "").replace("%40", "@").lower()
                return self.send(200, [b for b in store.load() if b["email"] == email])
            self.send(404, {"error": "not found"})

        def do_POST(self):
            n = int(self.headers.get("Content-Length") or 0)
            try:
                body = json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                return self.send(400, {"error": "bad json"})
            path = self.path.split("?")[0]
            if path == "/api/bookings":
                bike, date = body.get("bike"), body.get("date")
                email = (body.get("email") or "").lower()
                if bike not in {b["id"] for b in BIKES} or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date or "") or "@" not in email:
                    return self.send(422, {"error": "bike, date (YYYY-MM-DD) and email are required"})
                with LOCK:
                    rows = store.load()
                    clash = any(b["bike"] == bike and b["date"] == date and b["status"] == "confirmed" for b in rows)
                    if clash and "harborbikes.double-booking" not in FAULTS:
                        return self.send(409, {"error": "%s is already booked on %s" % (bike, date)})
                    booking = {"id": "HB-%04d" % (len(rows) + 1), "bike": bike, "date": date, "email": email,
                               "name": body.get("name") or "", "status": "confirmed"}
                    rows.append(booking)
                    store.save(rows)
                if "harborbikes.drop-confirmation" not in FAULTS:
                    store.mail("confirmed", booking)
                return self.send(201, booking)
            m = re.fullmatch(r"/api/bookings/([\w-]+)/cancel", path)
            if m:
                with LOCK:
                    rows = store.load()
                    booking = next((b for b in rows if b["id"] == m.group(1)), None)
                    if not booking:
                        return self.send(404, {"error": "no booking " + m.group(1)})
                    booking["status"] = "cancelled"
                    store.save(rows)
                store.mail("cancelled", booking)
                return self.send(200, booking)
            self.send(404, {"error": "not found"})
    return H


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=4701)
    ap.add_argument("--data", default=os.path.join(HERE, ".data"))
    a = ap.parse_args()
    s = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(Store(a.data)))
    print("harborbikes %s on http://127.0.0.1:%d (data %s)" % (VERSION, s.server_address[1], a.data), flush=True)
    s.serve_forever()


if __name__ == "__main__":
    main()
