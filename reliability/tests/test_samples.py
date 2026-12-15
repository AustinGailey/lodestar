"""The two sample apps, end to end: python3 -m unittest discover -s tests

Runs the real adapters against the real sample servers (each check boots its own staging instance), with a temp
LODESTAR_HOME. Proves the registry is valid, a clean run is green, each named fault turns the journey it should turn
red (and only that one), and the release gate refuses a red release-critical journey but not a red daily one.
"""
import json, os, shutil, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CLI = [sys.executable, os.path.join(ROOT, "bin", "lodestar")]

FAULTS = {   # fault -> (app, {journey: colour it must turn})
    "harborbikes.double-booking": ("harborbikes", {"j.no-double-booking": "red"}),
    "harborbikes.drop-confirmation": ("harborbikes", {"j.confirmation-queued": "red"}),
    "harborbikes.slow-home": ("harborbikes", {"site.up": "amber"}),
    "ledgerleaf.rounding": ("ledgerleaf", {"j.invoice-total": "red"}),
    "ledgerleaf.send-no-email": ("ledgerleaf", {"j.send-invoice": "red"}),
    "ledgerleaf.worker-stalled": ("ledgerleaf", {"j.export-csv": "red", "backend.queue-drains": "red"}),
}


class Samples(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="lodestar-samples-")

    def tearDown(self):
        shutil.rmtree(self.home, ignore_errors=True)

    def cli(self, *args, fault=None):
        env = dict(os.environ, LODESTAR_HOME=self.home)
        env.pop("SAMPLE_FAULT", None)
        env.pop("LODESTAR_CANDIDATE", None)
        if fault:
            env["SAMPLE_FAULT"] = fault
        return subprocess.run(CLI + list(args), env=env, capture_output=True, text=True, timeout=120)

    def colours(self, app):
        h = json.loads(self.cli("health", app, "--json").stdout)[0]
        return {j["id"]: j["status"] for j in h["journeys"]}, h

    def test_registries_are_valid_and_current(self):
        for app in ("harborbikes", "ledgerleaf"):
            self.assertEqual(self.cli("validate", app).stdout.strip(), "ok")
            with open(os.path.join(ROOT, "apps", app, "registry.json")) as f:
                before = f.read()
            self.assertEqual(self.cli("crawl", app).returncode, 0)
            with open(os.path.join(ROOT, "apps", app, "registry.json")) as f:
                self.assertEqual(json.loads(f.read()), json.loads(before), "registry.json is stale: run `lodestar crawl %s`" % app)

    def test_clean_run_is_green_and_grey_is_not_green(self):
        r = self.cli("run", "all")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        for app, parked, real in (("harborbikes", "j.pay-deposit", "j.confirmation-delivered"), ("ledgerleaf", "j.recurring-invoices", "j.csv-opens")):
            st, h = self.colours(app)
            self.assertEqual(h["counts"]["red"], 0)
            self.assertEqual(h["counts"]["amber"], 0)
            self.assertEqual(st[parked], "grey")      # parked: never counts as green
            self.assertEqual(st[real], "grey")        # provable only for real: not run on a normal run
            self.assertEqual(h["slo"]["intent"], 100.0)

    def test_each_fault_turns_its_journey_and_nothing_else(self):
        for fault, (app, want) in FAULTS.items():
            with self.subTest(fault=fault):
                self.cli("run", app, fault=fault)
                st, _ = self.colours(app)
                changed = {j: c for j, c in st.items() if c in ("red", "amber")}
                self.assertEqual(changed, want)

    def test_real_flag_makes_missing_proof_red(self):
        self.cli("run", "harborbikes", "--real")
        st, _ = self.colours("harborbikes")
        self.assertEqual(st["j.confirmation-delivered"], "red")

    def test_gate_refuses_red_critical_and_passes_red_daily(self):
        ok = self.cli("release", "harborbikes", "--who", "t", "--note", "clean", "--", "true")
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        bad = self.cli("release", "harborbikes", "--who", "t", "--note", "broken", "--", "true", fault="harborbikes.double-booking")
        self.assertEqual(bad.returncode, 2)
        self.assertIn("j.no-double-booking", bad.stdout)
        st = json.loads(self.cli("release", "harborbikes", "--status").stdout)
        self.assertEqual(st["last"]["verdict"], "refused")
        self.assertNotIn("lockedBy", st)              # a refusal frees the lane
        # ledgerleaf's export journeys are daily, not release-critical: a stalled worker does not block a publish
        daily = self.cli("release", "ledgerleaf", "--who", "t", "--note", "worker down", "--", "true", fault="ledgerleaf.worker-stalled")
        self.assertEqual(daily.returncode, 0, daily.stdout + daily.stderr)

    def test_candidate_dir_is_what_the_gate_judges(self):
        cand = os.path.join(self.home, "candidate")
        shutil.copytree(os.path.join(ROOT, "samples", "harborbikes"), cand)
        p = os.path.join(cand, "static", "app.js")
        with open(p) as f:
            js = f.read()
        with open(p, "w") as f:
            f.write(js.replace("actions.cancel = ", "actions.cancelBooking = "))   # the Cancel button now has no handler
        env = dict(os.environ, LODESTAR_HOME=self.home, LODESTAR_CANDIDATE=cand)
        subprocess.run(CLI + ["run", "harborbikes", "--kind", "static"], env=env, capture_output=True, text=True, timeout=60)
        st, _ = self.colours("harborbikes")
        self.assertEqual(st["btn.cancel"], "red")
        self.assertEqual(st["btn.book"], "green")


if __name__ == "__main__":
    unittest.main()
