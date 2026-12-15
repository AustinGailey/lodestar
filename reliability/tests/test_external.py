"""An app in its own repository, end to end: python3 -m unittest discover -s tests

A throwaway app registered through $LODESTAR_APPS_PATH (temp dir, temp LODESTAR_HOME, the real CLI): it is listed,
validated, run and released like a built-in one; its checks are `command` checks with no adapter file; and
`release --verify/--rollback` records published / rolled-back / rollback-failed / verify-failed with the right exit code,
bad verify settings are usage errors before anything is published, and an interrupt after the publish still records a verdict.
"""
import json, os, shutil, signal, sqlite3, subprocess, sys, tempfile, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CLI = [sys.executable, os.path.join(ROOT, "bin", "lodestar")]


def journey(jid, crit, checks):
    return {"id": jid, "title": jid, "criticality": crit, "trigger": {}, "chain": [], "result": {}, "checks": checks}


REG = {"app": "shop", "journeys": [journey("j.checkout", "critical", ["e2e.checkout"]), journey("j.env", "daily", ["e2e.env"]),
                                   journey("j.slow", "rare", ["e2e.slow", "e2e.bg", "e2e.clash"]), journey("j.adapter", "rare", ["a.custom"])],
       "checks": [
    {"id": "e2e.checkout", "kind": "journey", "journey": "j.checkout", "run": "command", "args": {"cmd": ["sh", "-c", "echo ran in $(pwd -P); test ! -e RED"]}},
    {"id": "e2e.env", "kind": "journey", "journey": "j.env", "run": "command", "args": {"cmd": "echo K=$K app=$LODESTAR_APP && test \"$K\" = V", "env": {"K": "V"}}},
    {"id": "e2e.slow", "kind": "journey", "journey": "j.slow", "run": "command", "args": {"cmd": "echo started; sleep 300", "timeout": 3}},
    {"id": "e2e.bg", "kind": "journey", "journey": "j.slow", "run": "command", "args": {"cmd": "sleep 8 & echo left one running", "timeout": 60}},
    {"id": "e2e.clash", "kind": "journey", "journey": "j.slow", "run": "command", "args": {"cmd": "echo app=$LODESTAR_APP", "env": {"LODESTAR_APP": "mine"}}},
    {"id": "a.custom", "kind": "static", "journey": "j.adapter", "run": "custom"}]}


class External(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="lodestar-ext-"))
        self.home, self.repo = os.path.join(self.tmp, "home"), os.path.join(self.tmp, "repo")
        self.apps, self.src = os.path.join(self.repo, "lodestar"), os.path.join(self.repo, "web")
        os.makedirs(os.path.join(self.apps, "shop"))
        os.makedirs(self.src)
        self.write_app({"name": "Shop", "source": "../../web", "release": {"critical": ["j.checkout"]}})
        with open(os.path.join(self.apps, "shop", "registry.json"), "w") as f:
            json.dump(REG, f)
        self.env = {"LODESTAR_APPS_PATH": self.apps}

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_app(self, cfg):
        with open(os.path.join(self.apps, "shop", "app.json"), "w") as f:
            json.dump(cfg, f)

    def cli(self, *args, **env):
        e = dict(os.environ, LODESTAR_HOME=self.home, **dict(self.env, **env))
        for k in ("LODESTAR_CANDIDATE", "SAMPLE_FAULT"):
            e.pop(k, None)
        return subprocess.run(CLI + list(args), env=e, cwd=self.tmp, capture_output=True, text=True, timeout=120)

    def release(self, *flags, publish=("sh", "-c", "echo $LODESTAR_APP $LODESTAR_RELEASE_VERSION $LODESTAR_RELEASE_WHO $LODESTAR_RELEASE_NOTE >> published")):
        return self.cli("release", "shop", "--who", "ci", "--note", "a note", "--version", "1.2.3", *flags, "--", *publish)

    def last(self):
        return json.loads(self.cli("release", "shop", "--status").stdout)

    def rows(self, check):
        c = sqlite3.connect(os.path.join(self.home, "lodestar.db"))
        try:
            return [(s, m, json.loads(d)) for s, m, d in c.execute("select status, summary, detail from results where check_id=? order by rowid", (check,))]
        finally:
            c.close()

    def changelog(self):
        with open(os.path.join(self.home, "changelog", "shop.md")) as f:
            return f.read().splitlines()

    # ---- registration
    def test_external_app_is_listed_validated_run_and_reported(self):
        out = self.cli("apps").stdout
        self.assertIn("shop", out)
        self.assertIn("harborbikes", out)            # built-in apps are still there, first
        self.assertLess(out.index("harborbikes"), out.index("shop"))
        self.assertEqual(self.cli("validate", "shop").stdout.strip(), "ok")
        r = self.cli("run", "shop", "--only", "e2e.checkout,e2e.env")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        h = json.loads(self.cli("health", "shop", "--json").stdout)[0]
        self.assertEqual({j["id"]: j["status"] for j in h["journeys"]}["j.checkout"], "green")
        self.assertIn("j.checkout", self.cli("report", "shop").stdout)
        self.assertNotIn("shop", self.cli("apps", LODESTAR_APPS_PATH="").stdout)   # without the variable it is not registered

    def test_name_collision_is_a_clear_error(self):
        other = os.path.join(self.tmp, "other")
        for name in ("harborbikes", "shop"):             # collides with a built-in app, then with another external one
            shutil.copytree(os.path.join(self.apps, "shop"), os.path.join(other, name))
            r = self.cli("apps", LODESTAR_APPS_PATH=os.pathsep.join([self.apps, other]))
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("%r is registered twice" % name, r.stderr)
            shutil.rmtree(other)
        r = self.cli("apps", LODESTAR_APPS_PATH=os.path.join(self.tmp, "nope"))
        self.assertIn("is not a directory", r.stderr)

    def test_adapter_in_the_app_folder_and_unknown_runner(self):
        r = self.cli("run", "shop", "--only", "a.custom")
        self.assertEqual(self.rows("a.custom")[-1][0], "error")      # no adapter, not a built-in runner: an error, never a pass
        with open(os.path.join(self.apps, "shop", "adapter.py"), "w") as f:
            f.write("from lodestar.model import Result\nCHECKS = {'custom': lambda ctx, c: Result(c['id'], 'pass', ctx['source'], {})}\n")
        r = self.cli("run", "shop", "--only", "a.custom")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.rows("a.custom")[-1][:2], ("pass", self.src))

    # ---- the command check
    def test_command_check_pass_fail_and_cwd(self):
        self.cli("run", "shop", "--only", "e2e.checkout,e2e.env")
        st, summary, d = self.rows("e2e.checkout")[-1]
        self.assertEqual((st, d["rc"], d["cwd"]), ("pass", 0, self.src))    # relative `source` resolved from the app's folder
        self.assertIn("ran in " + self.src, d["output"])
        st, _, d = self.rows("e2e.env")[-1]
        self.assertEqual(st, "pass")
        self.assertIn("K=V app=shop", d["output"])
        open(os.path.join(self.src, "RED"), "w").close()
        r = self.cli("run", "shop", "--only", "e2e.checkout")
        self.assertEqual(r.returncode, 1)
        st, summary, d = self.rows("e2e.checkout")[-1]
        self.assertEqual((st, d["rc"]), ("fail", 1))
        self.assertIn("exit 1", summary)

    def test_command_check_timeout_and_missing_binary(self):
        t0 = time.time()                                 # the command sleeps 300 s and the check allows 3: generous on both
        self.cli("run", "shop", "--only", "e2e.slow")    # sides, so a loaded runner still starts it and still sees it killed
        self.assertLess(time.time() - t0, 100)
        st, summary, d = self.rows("e2e.slow")[-1]
        self.assertEqual(st, "fail")
        self.assertIn("timed out", summary)
        self.assertTrue(d["timedOut"])
        self.assertIn("started", d["output"])
        reg = dict(REG, checks=[dict(REG["checks"][0], args={"cmd": ["no-such-binary-xyz"]})] + REG["checks"][1:])
        with open(os.path.join(self.apps, "shop", "registry.json"), "w") as f:
            json.dump(reg, f)
        self.cli("run", "shop", "--only", "e2e.checkout")
        self.assertEqual(self.rows("e2e.checkout")[-1][0], "fail")

    def test_command_check_does_not_wait_for_a_background_child(self):
        self.cli("run", "shop", "--only", "e2e.bg")
        st, _, d = self.rows("e2e.bg")[-1]
        self.assertEqual((st, d["rc"]), ("pass", 0))
        self.assertLess(d["seconds"], 6)                 # the child sleeps 8 s holding stdout; the check ended with the command
        self.assertIn("left one running", d["output"])

    def test_command_check_env_may_override_a_builtin_variable(self):
        r = self.cli("run", "shop", "--only", "e2e.clash")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        st, _, d = self.rows("e2e.clash")[-1]
        self.assertEqual(st, "pass")
        self.assertIn("app=mine", d["output"])           # args.env wins

    # ---- release: verify and rollback
    def test_release_green_refused_and_env(self):
        r = self.release()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("PUBLISHED"))
        with open(os.path.join(self.tmp, "published")) as f:
            self.assertEqual(f.read().strip(), "shop 1.2.3 ci a note")
        open(os.path.join(self.src, "RED"), "w").close()
        r = self.release("--verify", "true", "--rollback", "touch rolledback")
        self.assertEqual(r.returncode, 2)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("REFUSED"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "refused")
        self.assertNotIn("lockedBy", st)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "rolledback")))

    def test_verify_pass_is_published(self):
        r = self.release("--verify", "echo checking $LODESTAR_RELEASE_VERSION; test -e published", "--rollback", "touch rolledback")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("PUBLISHED"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "published")
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["verify"]["rc"], d["verify"]["attempts"]), (0, 1))
        self.assertIn("checking 1.2.3", d["verify"]["tail"])
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "rolledback")))

    def test_verify_fail_rolls_back(self):
        r = self.release("--verify", "echo health check said 503; exit 7", "--rollback", "echo $LODESTAR_RELEASE_VERSION > rolledback")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("ROLLED BACK"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "rolled-back")
        self.assertNotIn("lockedBy", st)                               # the lane is free again
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["verify"]["rc"], d["rollback"]["rc"]), (7, 0))
        self.assertIn("503", d["verify"]["tail"])
        with open(os.path.join(self.tmp, "rolledback")) as f:
            self.assertEqual(f.read().strip(), "1.2.3")
        self.assertRegex(self.changelog()[-1], r"· rolled-back · 1\.2\.3 · ci · a note · verify exit 7 after 1 attempt\(s\) · rollback exit 0$")
        self.assertIn("rolled-back", self.cli("map", "shop").stdout)   # visible on the Map's changelog
        self.assertEqual(self.cli("needs-you").stdout.strip(), "nothing red")   # rolled back: nothing for a person to do

    def test_rollback_failure_is_exit_4_and_needs_you(self):
        r = self.release("--verify", "false", "--rollback", "echo cannot reach the host; exit 9")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("ROLLBACK FAILED"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "rollback-failed")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual(d["rollback"]["rc"], 9)
        self.assertIn("cannot reach the host", d["rollback"]["tail"])
        self.assertIn("rollback exit 9", self.changelog()[-1])
        items = json.loads(self.cli("needs-you", "--json").stdout)["items"]
        self.assertEqual([(x["app"], x["journey"], x["criticality"]) for x in items], [("shop", "release", "critical")])
        self.assertIn("still live", items[0]["title"])
        docs = json.loads(self.cli("needs-you", "--decide-docs").stdout)["create"]
        self.assertEqual(docs[0]["doc_id"], "lodestar-shop-release")
        self.assertEqual(self.release("--verify", "true").returncode, 0)   # a later good release clears the card
        self.assertEqual(self.cli("needs-you").stdout.strip(), "nothing red")

    def test_verify_fail_without_rollback_command(self):
        r = self.release("--verify", "false")
        self.assertEqual(r.returncode, 4)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("ROLLBACK FAILED"))
        self.assertEqual(self.last()["last"]["verdict"], "verify-failed")
        self.assertIn("no rollback command", self.changelog()[-1])

    def test_verify_retries_until_it_passes(self):
        verify = "n=$(cat tries 2>/dev/null || echo 0); echo $((n+1)) > tries; test $n -ge 2"   # passes on the third attempt
        r = self.release("--verify", verify, "--rollback", "touch rolledback", "--verify-attempts", "3", "--verify-wait", "0")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(json.loads(self.last()["last"]["detail"])["verify"]["attempts"], 3)
        os.remove(os.path.join(self.tmp, "tries"))
        r = self.release("--verify", verify, "--rollback", "touch rolledback", "--verify-attempts", "2", "--verify-wait", "0")
        self.assertEqual(r.returncode, 3)                              # two attempts are not enough: rolled back
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "rolledback")))

    def test_verify_and_rollback_default_to_app_json(self):
        self.write_app({"name": "Shop", "source": self.src, "adapter": None,
                        "release": {"critical": ["j.checkout"], "verify": "false", "rollback": "touch rolledback-by-config"}})
        self.assertEqual(self.release().returncode, 3)
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "rolledback-by-config")))
        self.assertEqual(self.release("--verify", "true").returncode, 0)   # the flag wins over app.json

    def test_publish_failure_is_not_rolled_back(self):
        r = self.release("--verify", "true", "--rollback", "touch rolledback", publish=("sh", "-c", "exit 5"))
        self.assertEqual(r.returncode, 5)
        self.assertEqual(self.last()["last"]["verdict"], "publish-failed")
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "rolledback")))


    def test_publish_command_that_cannot_start_is_publish_failed_127(self):
        r = self.release("--verify", "true", "--rollback", "touch rolledback", publish=("no-such-binary-xyz", "deploy"))
        self.assertEqual(r.returncode, 127, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("PUBLISH FAILED"))
        self.assertNotIn("Traceback", r.stderr)
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "publish-failed")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual(d["rc"], 127)
        self.assertIn("no-such-binary-xyz", d["error"])
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "rolledback")))

    def test_a_later_publish_failed_release_does_not_clear_the_card(self):
        self.assertEqual(self.release("--verify", "false", "--rollback", "exit 9").returncode, 4)
        card = lambda: [(x["app"], x["journey"]) for x in json.loads(self.cli("needs-you", "--json").stdout)["items"]]
        self.assertEqual(card(), [("shop", "release")])
        self.assertEqual(self.release(publish=("sh", "-c", "exit 5")).returncode, 5)
        self.assertEqual(self.last()["last"]["verdict"], "publish-failed")
        self.assertEqual(card(), [("shop", "release")])                # nothing new went out: the bad release is still live
        self.assertEqual(self.release(publish=("no-such-binary-xyz",)).returncode, 127)
        self.assertEqual(card(), [("shop", "release")])
        self.assertEqual(self.release("--verify", "false", "--rollback", "true").returncode, 3)
        self.assertEqual(card(), [])                                   # a later rolled-back release clears it
        self.assertEqual(self.release("--verify", "false").returncode, 4)
        self.assertEqual(card(), [("shop", "release")])
        self.assertEqual(self.release().returncode, 0)
        self.assertEqual(card(), [])                                   # and so does a later published one

    # ---- release: bad settings are usage errors before the lock and the publish
    def assert_usage_error(self, r, text):
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(text, r.stderr)
        self.assertNotIn("Traceback", r.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "published")))   # the publish command never ran
        st = self.last()
        self.assertIsNone(st["last"])                                           # nothing recorded
        self.assertNotIn("lockedBy", st)                                        # and the lane was never taken

    def test_verify_flags_without_a_value_are_usage_errors(self):
        for flag in ("--verify", "--rollback", "--verify-attempts", "--verify-wait"):
            self.assert_usage_error(self.release(flag), flag + " needs a value")                    # last flag before `--`
            self.assert_usage_error(self.release(flag, "--force", "because"), flag + " needs a value")   # followed by a flag
        self.assert_usage_error(self.release("--verify", ""), "--verify must be a shell command string")

    def test_bad_attempts_and_wait_are_usage_errors(self):
        for flags, text in ((("--verify-wait", "inf"), "--verify-wait"), (("--verify-wait", "nan"), "--verify-wait"),
                            (("--verify-wait", "-1"), "--verify-wait"), (("--verify-wait", "soon"), "--verify-wait"),
                            (("--verify-attempts", "0"), "--verify-attempts"), (("--verify-attempts", "1.5"), "--verify-attempts")):
            self.assert_usage_error(self.release("--verify", "false", "--rollback", "touch rolledback", *flags), text)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "rolledback")))

    def test_non_string_verify_in_app_json_is_a_usage_error(self):
        for rel in ({"verify": 123}, {"verify": {"cmd": "true"}}, {"rollback": ["./rollback.sh"]}, {"verify": ""}):
            self.write_app({"name": "Shop", "source": self.src, "release": dict(rel, critical=["j.checkout"])})
            self.assert_usage_error(self.release(), "app.json release.%s must be a shell command string" % list(rel)[0])
        self.write_app({"name": "Shop", "source": self.src, "release": {"critical": ["j.checkout"], "verify": 123}})
        self.assertEqual(self.release("--verify", "true").returncode, 0)   # the flag wins, so the bad app.json value is not used

    # ---- release: nothing after the publish goes unrecorded
    def test_interrupt_during_verify_records_verify_failed_and_frees_the_lane(self):
        e = dict(os.environ, LODESTAR_HOME=self.home, **self.env)
        p = subprocess.Popen(CLI + ["release", "shop", "--who", "ci", "--note", "a note", "--version", "1.2.3", "--verify", "touch verifying; exec sleep 300",
                                    "--rollback", "touch rolledback", "--", "touch", "published"], env=e, cwd=self.tmp, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
        try:
            t0 = time.time()
            while not os.path.exists(os.path.join(self.tmp, "verifying")) and p.poll() is None and time.time() - t0 < 100:
                time.sleep(0.05)
            self.assertTrue(os.path.exists(os.path.join(self.tmp, "verifying")), "the verify command never started")
            p.send_signal(signal.SIGINT)                               # Ctrl-C, or a CI job being cancelled
            out, err = p.communicate(timeout=100)
        finally:
            if p.poll() is None:
                p.kill()
                p.communicate()
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("KeyboardInterrupt", err)                        # the interrupt is not swallowed
        self.assertTrue(out.strip().splitlines()[-1].startswith("ROLLBACK FAILED"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "verify-failed")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertIn("KeyboardInterrupt during verify", d["error"])
        self.assertIn("KeyboardInterrupt during verify", self.changelog()[-1])
        items = json.loads(self.cli("needs-you", "--json").stdout)["items"]
        self.assertEqual([(x["app"], x["journey"]) for x in items], [("shop", "release")])
        self.assertIn("KeyboardInterrupt", items[0]["why"])

    def test_go_path_warns_that_verify_and_rollback_are_not_run(self):
        r = self.cli("release", "shop", "--who", "ci", "--note", "n", "--verify", "touch verified", "--rollback", "touch rolledback")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        lines = r.stdout.strip().splitlines()
        self.assertTrue(lines[-1].startswith("GO "))
        self.assertIn("WARNING: the verify and rollback commands are not run on this path", r.stdout)
        token = lines[-1].split()[1]
        self.assertEqual(self.cli("release", "shop", "--who", "ci", "--done", token, "--version", "1").returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "verified")))
        r = self.cli("release", "shop", "--who", "ci", "--note", "n")           # nothing configured: no warning
        self.assertNotIn("WARNING", r.stdout)
        self.cli("release", "shop", "--abort", r.stdout.strip().splitlines()[-1].split()[1])


if __name__ == "__main__":
    unittest.main()
