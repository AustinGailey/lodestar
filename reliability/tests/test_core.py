"""Core tests: python3 -m unittest discover -s tests  (stdlib only; a temp LODESTAR_HOME and a temp apps root)."""
import json, os, shutil, sys, tempfile, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TMP = tempfile.mkdtemp(prefix="lodestar-test-")
os.environ["LODESTAR_HOME"] = os.path.join(TMP, "home")
sys.path.insert(0, ROOT)

from lodestar import model, run as runner, store, health, gate, intake  # noqa: E402

ADAPTER = '''
import os
from lodestar.model import Result
def ok(ctx, c): return Result(c["id"], "pass", "fine", {})
def flip(ctx, c): return Result(c["id"], "fail" if os.environ.get("T_RED") else "pass", "flip", {}, subject="x")
CHECKS = {"ok": ok, "flip": flip}
'''


def make_root():
    r = os.path.join(TMP, "root")
    os.makedirs(os.path.join(r, "apps", "t1"), exist_ok=True)
    os.makedirs(os.path.join(r, "adapters", "t"), exist_ok=True)
    with open(os.path.join(r, "adapters", "t", "adapter.py"), "w") as f:
        f.write(ADAPTER)
    with open(os.path.join(r, "apps", "t1", "app.json"), "w") as f:
        json.dump({"name": "T1", "adapter": "t", "release": {"critical": ["j.crit"]}}, f)
    reg = {"app": "t1", "journeys": [
        {"id": "j.crit", "title": "critical", "criticality": "critical", "trigger": {}, "chain": [], "result": {}, "checks": ["c.flip"]},
        {"id": "j.ok", "title": "ok", "criticality": "weekly", "trigger": {}, "chain": [], "result": {}, "checks": ["c.ok"]},
        {"id": "j.never", "title": "never", "criticality": "rare", "trigger": {}, "chain": [], "result": {}, "checks": ["c.none"]}],
        "checks": [{"id": "c.flip", "kind": "static", "journey": "j.crit", "run": "flip"}, {"id": "c.ok", "kind": "probe", "journey": "j.ok", "run": "ok"},
                   {"id": "c.none", "kind": "journey", "journey": "j.never", "run": "missing"}]}
    with open(os.path.join(r, "apps", "t1", "registry.json"), "w") as f:
        json.dump(reg, f)
    model.ROOT = runner.ROOT = r
    return r


class Core(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        make_root()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(TMP, ignore_errors=True)

    def test_validate_flags_unchecked_journey(self):
        errs = model.validate({"journeys": [{"id": "a", "title": "a", "criticality": "daily", "trigger": {}, "chain": [], "result": {}, "checks": []}], "checks": []})
        self.assertTrue(any("no checks" in e for e in errs))

    def test_missing_check_fn_is_error_not_pass(self):
        _, res = runner.run("t1", only={"c.none"})
        self.assertEqual(res[0].status, "error")

    def test_health_and_slo(self):
        os.environ.pop("T_RED", None)
        runner.run("t1", kinds=["static", "probe"])
        h = health.app_health("t1")
        st = {j["id"]: j["status"] for j in h["journeys"]}
        self.assertEqual(st["j.crit"], "green")
        self.assertEqual(h["slo"]["all"], 100.0)   # grey journeys don't count
        os.environ["T_RED"] = "1"
        runner.run("t1", only={"c.flip"})
        h = health.app_health("t1")
        self.assertEqual({j["id"]: j["status"] for j in h["journeys"]}["j.crit"], "red")
        self.assertEqual(h["slo"]["all"], 50.0)
        os.environ.pop("T_RED")

    def test_latest_is_the_last_run_even_when_run_ids_sort_backwards(self):
        # Two runs inside one second whose id suffix (low 16 bits of the millisecond clock) wraps in between: the second
        # run's id then sorts before the first's. Health must still read the second run. This was the "random" failure of
        # the fault-injection subtests in test_samples, which do sub-second runs back to back.
        ms = next(m for m in range(1_800_000_000_000, 1_800_000_070_000) if m & 0xffff == 0xfff0 and m % 1000 < 500)
        clock = iter([ms, ms + 100])                         # milliseconds: same second, suffix fff0 then 0054
        real = store.new_id

        def new_id(prefix):                                  # store.new_id on a fake clock
            t = next(clock)
            return "%s-%s-%04x" % (prefix, time.strftime("%Y%m%dT%H%M%S", time.gmtime(t // 1000)), t & 0xffff)
        store.new_id = new_id
        try:
            os.environ.pop("T_RED", None)
            first, _ = runner.run("t1", only={"c.flip"})
            os.environ["T_RED"] = "1"
            second, _ = runner.run("t1", only={"c.flip"})
        finally:
            store.new_id = real
            os.environ.pop("T_RED", None)
        self.assertLess(second, first)                       # the ids really do sort backwards
        self.assertEqual(first[:19], second[:19])            # ...within the same second
        self.assertEqual({r["run"] for r in store.latest("t1")["c.flip"]}, {second})
        self.assertEqual({j["id"]: j["status"] for j in health.app_health("t1")["journeys"]}["j.crit"], "red")
        self.assertEqual([r["id"] for r in store.runs("t1", 2)], [second, first])   # newest first, tie on `started` broken by rowid

    def test_gate_refuses_red_and_frees_lock(self):
        os.environ["T_RED"] = "1"
        rc = gate.release("t1", "tester", "should refuse", cmd=["true"])
        os.environ.pop("T_RED")
        self.assertEqual(rc, 2)
        self.assertFalse(os.path.exists(gate.lock_path("t1")))
        self.assertEqual(gate.status("t1")["last"]["verdict"], "refused")

    def test_gate_publishes_green_and_lock_is_exclusive(self):
        os.environ.pop("T_RED", None)
        tok = gate.acquire("t1", "a", "n")
        with self.assertRaises(SystemExit):
            gate.acquire("t1", "b", "n")
        gate.release_lock("t1", tok)
        self.assertEqual(gate.release("t1", "tester", "green", cmd=["true"]), 0)
        self.assertEqual(gate.status("t1")["last"]["verdict"], "published")

    def test_gate_records_a_verdict_when_verify_or_rollback_raises(self):
        os.environ.pop("T_RED", None)
        real = gate.shell
        for boom, fail_on, rollback, verdict in ((KeyboardInterrupt(), "check", "undo", "verify-failed"), (RuntimeError("disk full"), "check", None, "verify-failed"),
                                                 (RuntimeError("ssh died"), "undo", "undo", "rollback-failed")):
            def fake(cmd, env):
                if cmd == fail_on:
                    raise boom
                return 1, "said no"                      # the verify command fails, so the rollback starts
            gate.shell = fake
            try:
                with self.assertRaises(type(boom)):      # re-raised, not swallowed
                    gate.release("t1", "tester", "boom", version="9", cmd=["true"], verify="check", rollback=rollback)
            finally:
                gate.shell = real
            self.assertFalse(os.path.exists(gate.lock_path("t1")))
            last = gate.status("t1")["last"]
            self.assertEqual(last["verdict"], verdict)
            self.assertIn(type(boom).__name__, json.loads(last["detail"])["error"])
            s = gate.stuck("t1")
            self.assertEqual((s["verdict"], s["version"]), (verdict, "9"))     # the Needs-you card has something to show
        self.assertEqual(gate.release("t1", "tester", "fixed", cmd=["true"]), 0)
        self.assertIsNone(gate.stuck("t1"))

    def test_gate_checks_settings_before_the_lock(self):
        os.environ.pop("T_RED", None)
        before = gate.status("t1")["last"]
        for kw in ({"verify": 5}, {"rollback": ["x"]}, {"verify_attempts": 0}, {"verify_attempts": "2"}, {"verify_attempts": True},
                   {"verify_wait": float("inf")}, {"verify_wait": float("nan")}, {"verify_wait": -1}, {"verify_wait": "3"}):
            with self.assertRaises(SystemExit, msg=str(kw)):
                gate.release("t1", "tester", "bad", cmd=["false"], **kw)
            self.assertFalse(os.path.exists(gate.lock_path("t1")))
        self.assertEqual(gate.status("t1")["last"], before)                     # nothing ran, nothing recorded

    def test_intake_makes_incident_and_draft(self):
        r = intake.take({"app": "t1", "route": "#/x", "element": {"dataA": "go"}, "note": "nothing happened", "actions": [{"kind": "click", "sel": "[data-a=go]"}]})
        self.assertTrue(os.path.exists(r["draft"]))
        self.assertEqual(intake.incidents("t1")[0]["id"], r["incident"])


SLOW_SERVER = '''
import argparse, json, os, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
ap = argparse.ArgumentParser(); ap.add_argument("--port", type=int); ap.add_argument("--data"); a = ap.parse_args()
time.sleep(float(os.environ.get("T_BOOT_S", "0")))          # a slow start: the gap in which the port used to be up for grabs
class H(BaseHTTPRequestHandler):
    def log_message(self, *x): pass
    def do_GET(self):
        b = json.dumps({"pid": os.getpid()}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b)
ThreadingHTTPServer(("127.0.0.1", a.port), H).serve_forever()
'''


@unittest.skipUnless(sys.platform.startswith("linux"), "the port is reserved on Linux only (BSD and macOS refuse a second SO_REUSEADDR bind)")
class StagingPort(unittest.TestCase):
    """OPP-0122: a staging instance's port is not up for grabs between choosing it and the child binding it."""

    def setUp(self):
        from lodestar.checks import staging
        self.staging = staging
        self.dir = tempfile.mkdtemp(prefix="lodestar-staging-test-")
        with open(os.path.join(self.dir, "server.py"), "w") as f:
            f.write(SLOW_SERVER)

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_a_reserved_port_is_refused_to_others_and_open_to_a_reuseaddr_server(self):
        import socket
        held, port = self.staging.reserve_port()
        try:
            for _ in range(2000):                      # every other free-port request skips it
                with socket.socket() as s:
                    s.bind(("127.0.0.1", 0))
                    self.assertNotEqual(s.getsockname()[1], port)
            with socket.socket() as s:                  # a plain bind (another app) is refused
                with self.assertRaises(OSError):
                    s.bind(("127.0.0.1", port))
        finally:
            held.close()

    def test_the_port_stays_reserved_while_the_child_boots_and_the_answer_is_the_childs(self):
        import socket, threading
        seen, ports, out = set(), [], {}
        real = self.staging.reserve_port

        def spy():
            r = real()
            ports.append(r[1])
            return r
        self.staging.reserve_port = spy
        os.environ["T_BOOT_S"] = "0.8"

        def boot():
            with self.staging.instance([sys.executable, "server.py"], cwd=self.dir, ready="/") as inst:
                out["pid"], out["answer"] = inst.proc.pid, self.staging.call(inst, "GET", "/")[1]
        t = threading.Thread(target=boot)
        try:
            t.start()
            while t.is_alive():                         # another process starting its own instance meanwhile
                with socket.socket() as s:
                    s.bind(("127.0.0.1", 0))
                    seen.add(s.getsockname()[1])
            t.join()
        finally:
            self.staging.reserve_port = real
            os.environ.pop("T_BOOT_S", None)
        self.assertEqual(len(ports), 1)
        self.assertGreater(len(seen), 50)
        self.assertNotIn(ports[0], seen, "the port was handed to someone else while the child was starting")
        self.assertEqual(out["answer"], {"pid": out["pid"]})


if __name__ == "__main__":
    unittest.main()
