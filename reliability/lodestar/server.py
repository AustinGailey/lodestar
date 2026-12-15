"""Local dashboard + intake: http://localhost:4677 (stdlib http.server, bound to 127.0.0.1).

  GET  /                      dashboard (dashboard/index.html; reads the JSON below every 30 s)
  GET  /api/health            [app_health] for every app
  GET  /api/needs-you         red critical/daily journeys (what the needs-you hook reads)
  GET  /api/incidents         open report-broken incidents
  GET  /api/map/<app>         the Map (lodestar/map.py build): MAP.md strips + scoreboard + lanes + plan + changelog
  GET  /api/run/<rid>         one run's rows
  POST /api/run/<app>         on-demand run (body {kind?, only?}); returns at once, runs in a thread
  POST /intake                report-broken payload -> incident + draft check (CORS open: the snippet posts from pages)
  GET  /snippet.js            the embeddable report-broken snippet
"""
import json, os, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from . import health, intake, store
from .model import ROOT
from . import run as runner

RUNNING = {}


def _apps():
    from .cli import apps
    return apps()


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="application/json"):
        b = body if isinstance(body, bytes) else (json.dumps(body, default=str) if ctype == "application/json" else body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)

    def do_OPTIONS(self):
        self.send(204, b"", "text/plain")

    def do_GET(self):
        p = self.path.split("?")[0]
        if p in ("/", "/index.html"):
            with open(os.path.join(ROOT, "dashboard", "index.html"), "rb") as f:
                return self.send(200, f.read(), "text/html; charset=utf-8")
        if p == "/snippet.js":
            with open(os.path.join(ROOT, "snippet", "report-broken.js"), "rb") as f:
                return self.send(200, f.read(), "text/javascript")
        if p == "/api/health":
            out = []
            for a in _apps():
                try:
                    h = health.app_health(a)
                    h["running"] = RUNNING.get(a)
                    out.append(h)
                except Exception as e:
                    out.append({"app": a, "error": str(e)})
            return self.send(200, out)
        if p == "/api/needs-you":
            from .cli import needs_you
            return self.send(200, {"items": needs_you()})
        if p == "/api/incidents":
            return self.send(200, intake.incidents())
        if p.startswith("/api/run/"):
            return self.send(200, store.run_results(p.rsplit("/", 1)[1]))
        if p.startswith("/api/map/"):
            from . import map as mapmod
            app = p.rsplit("/", 1)[1]
            if app not in _apps():
                return self.send(404, {"error": "no app " + app})
            try:
                return self.send(200, mapmod.build(app))
            except Exception as e:
                return self.send(500, {"error": "%s: %s" % (type(e).__name__, e)})
        self.send(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self.send(400, {"error": "bad json"})
        p = self.path.split("?")[0]
        if p == "/intake":
            return self.send(200, intake.take(body))
        if p.startswith("/api/run/"):
            app = p.rsplit("/", 1)[1]
            if app not in _apps():
                return self.send(404, {"error": "no app " + app})
            if RUNNING.get(app):
                return self.send(409, {"error": "already running", "since": RUNNING[app]})

            def go():
                RUNNING[app] = store.now_iso() if hasattr(store, "now_iso") else True
                try:
                    runner.run(app, kinds=body.get("kind"), only=set(body["only"]) if body.get("only") else None, trigger="on-demand")
                finally:
                    RUNNING.pop(app, None)
            threading.Thread(target=go, daemon=True).start()
            return self.send(202, {"started": app})
        self.send(404, {"error": "not found"})


def serve(port=4677):
    s = ThreadingHTTPServer(("127.0.0.1", port), H)
    print("lodestar dashboard on http://localhost:%d" % port, flush=True)
    s.serve_forever()
