"""An app in its own repository, end to end: python3 -m unittest discover -s tests

A throwaway app registered through $LODESTAR_APPS_PATH (temp dir, temp LODESTAR_HOME, the real CLI): it is listed,
validated, run and released like a built-in one; its checks are `command` checks with no adapter file; and
`release --verify/--rollback` records published / rolled-back / rollback-failed / verify-failed with the right exit code,
bad verify settings are usage errors before anything is published, and an interrupt after the publish still records a verdict.
`release --done <token>` (a publish outside the process) verifies and rolls back the same way; the publish, verify and
rollback commands each have a timeout that kills their process group; SIGTERM and SIGHUP end the gate with a verdict.

Every command here is a fake `sh` one-liner in the temp dir: nothing is deployed and nothing touches the network.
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
        self.procs = []

    def tearDown(self):
        for p in self.procs:                             # a gate a test left running, even when an assertion failed
            if p.poll() is None:
                p.kill()
            try:
                p.communicate(timeout=20)
            except Exception:
                pass
        for name in os.listdir(self.tmp):                # and every background process a fake command wrote down
            if name.endswith(".pid"):
                try:
                    with open(os.path.join(self.tmp, name)) as f:
                        os.kill(int(f.read().strip()), signal.SIGKILL)
                except (OSError, ValueError):
                    pass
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

    def py(self, code):
        """run a few lines against the gate module itself, in its own process with this test's home and apps."""
        e = dict(os.environ, LODESTAR_HOME=self.home, PYTHONPATH=ROOT, **self.env)
        return subprocess.run([sys.executable, "-c", code], env=e, cwd=self.tmp, capture_output=True, text=True, timeout=120)

    def start(self, *args, ignore=None):
        """the CLI in the background, to be signalled; tearDown kills it if the test does not get that far."""
        e = dict(os.environ, LODESTAR_HOME=self.home, **self.env)
        p = subprocess.Popen(CLI + list(args), env=e, cwd=self.tmp, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                             preexec_fn=(lambda: signal.signal(ignore, signal.SIG_IGN)) if ignore else None)
        self.procs.append(p)
        return p

    def path(self, name):
        return os.path.join(self.tmp, name)

    def wait_file(self, name, p=None):
        t0 = time.time()
        while not os.path.exists(self.path(name)) and (p is None or p.poll() is None) and time.time() - t0 < 100:
            time.sleep(0.02)
        self.assertTrue(os.path.exists(self.path(name)), "%s never appeared" % name)

    def pid(self, name):
        self.wait_file(name)
        for _ in range(250):                              # the file exists a moment before the number is in it
            with open(self.path(name)) as f:
                text = f.read().strip()
            if text:
                return int(text)
            time.sleep(0.02)
        self.fail("%s stayed empty" % name)

    def assert_gone(self, name, within=5):
        """the process a fake command wrote into <name> has ended (a zombie nobody collected counts as ended)."""
        pid, t0 = self.pid(name), time.time()
        while True:
            try:
                with open("/proc/%d/stat" % pid) as f:
                    alive = f.read().rsplit(")", 1)[1].split()[0] != "Z"
            except FileNotFoundError:
                alive = False
                if not os.path.isdir("/proc/self"):       # no /proc (macOS): ask the kernel
                    try:
                        os.kill(pid, 0)
                        alive = True
                    except ProcessLookupError:
                        pass
                    except OSError:
                        alive = True
            except (OSError, IndexError):
                alive = True
            if not alive:
                return
            if time.time() - t0 > within:
                self.fail("process %d from %s is still running" % (pid, name))
            time.sleep(0.05)

    def releases(self):
        c = sqlite3.connect(os.path.join(self.home, "lodestar.db"))
        try:
            return [(v, json.loads(d)) for v, d in c.execute("select verdict, detail from releases where app='shop' order by rowid")]
        except sqlite3.OperationalError:                  # nothing was ever recorded
            return []
        finally:
            c.close()

    def locked(self):
        return os.path.exists(os.path.join(self.home, "locks", "shop.lock"))

    def lock_files(self):
        """what is left in the locks folder, the check runner's own lock aside."""
        return sorted(n for n in os.listdir(os.path.join(self.home, "locks")) if n != "shop.run.lock")

    def marker(self, token):
        return os.path.join(self.home, "locks", "shop.%s.finishing" % token)

    def go(self, *flags, note="a note"):
        """the gate with no publish command -> (token, result): the lock is held and the caller publishes."""
        r = self.cli("release", "shop", "--who", "ci", "--note", note, *flags)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        line = r.stdout.strip().splitlines()[-1]
        self.assertTrue(line.startswith("GO "), r.stdout)
        return line.split()[1], r

    def done(self, token, *flags, **env):
        return self.cli("release", "shop", "--who", "ci", "--done", token, "--version", "1.2.3", *flags, **env)

    def configure(self, **release):
        self.write_app({"name": "Shop", "source": self.src, "adapter": None, "release": dict(release, critical=["j.checkout"])})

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
        p = subprocess.Popen(CLI + ["release", "shop", "--who", "ci", "--note", "a note", "--version", "1.2.3", "--verify", "echo $$ > bg.pid; touch verifying; exec sleep 300",
                                    "--rollback", "touch rolledback", "--", "touch", "published"], env=e, cwd=self.tmp, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, preexec_fn=lambda: signal.signal(signal.SIGINT, signal.SIG_DFL))
        self.procs.append(p)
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
        self.assert_gone("bg.pid")                                     # the verify command has its own session now: the gate ends it
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "rolledback")))

    # ---- release: the publish happens outside the process (GO <token>, then --done <token>)
    ENV_TO_FILE = "echo $LODESTAR_APP $LODESTAR_RELEASE_VERSION $LODESTAR_RELEASE_WHO $LODESTAR_RELEASE_NOTE $LODESTAR_RELEASE_TIMEOUT >> "

    def test_go_says_verify_runs_at_done_and_done_runs_it(self):
        token, r = self.go("--verify", self.ENV_TO_FILE + "verified", "--rollback", "touch rolledback")
        self.assertNotIn("WARNING", r.stdout)
        self.assertIn("INFO: verify (and rollback, if verify fails) will run when you call `--done %s`" % token, r.stdout)
        self.assertIn("Repeat --verify and --rollback on that call", r.stdout)
        self.assertFalse(os.path.exists(self.path("verified")))                 # nothing is verified before the caller published
        st = self.last()
        self.assertEqual((st["stage"], st["token"]), ("go", token))
        r = self.done(token, "--verify", self.ENV_TO_FILE + "verified", "--rollback", "touch rolledback")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("PUBLISHED: shop 1.2.3, verified on attempt 1"))
        with open(self.path("verified")) as f:
            self.assertEqual(f.read().strip(), "shop 1.2.3 ci a note 600")       # version from --done, note from the lock, the limit
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "published")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["token"], d["verify"]["rc"], d["verify"]["attempts"]), (token, 0, 1))
        self.assertFalse(os.path.exists(self.marker(token)))
        self.assertFalse(os.path.exists(self.path("rolledback")))
        token, r = self.go()                                                    # nothing configured: no extra line
        self.assertEqual(len(r.stdout.strip().splitlines()), 1)
        self.assertEqual(self.cli("release", "shop", "--abort", token).returncode, 0)

    def test_done_verify_fail_rolls_back(self):
        self.configure(verify="echo health check said 503; exit 7", rollback="echo $LODESTAR_RELEASE_VERSION > rolledback")
        token, r = self.go()
        self.assertIn("INFO: verify", r.stdout)
        self.assertNotIn("Repeat", r.stdout)                                    # app.json supplies the commands: nothing to repeat
        r = self.done(token)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("ROLLED BACK"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "rolled-back")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["verify"]["rc"], d["rollback"]["rc"], d["token"]), (7, 0, token))
        self.assertIn("503", d["verify"]["tail"])
        with open(self.path("rolledback")) as f:
            self.assertEqual(f.read().strip(), "1.2.3")
        self.assertRegex(self.changelog()[-1], r"· rolled-back · 1\.2\.3 · ci · a note · verify exit 7 after 1 attempt\(s\) · rollback exit 0$")
        self.assertEqual(self.cli("needs-you").stdout.strip(), "nothing red")
        self.assertFalse(os.path.exists(os.path.join(self.home, "map", "shop.json")))   # the Map snapshot is for a published release

    def test_done_rollback_failure_is_exit_4_and_one_needs_you_item(self):
        self.configure(verify="false", rollback="echo cannot reach the host; exit 9")
        token, _ = self.go()
        r = self.done(token)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("ROLLBACK FAILED"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "rollback-failed")
        self.assertNotIn("lockedBy", st)
        self.assertEqual(json.loads(st["last"]["detail"])["rollback"]["rc"], 9)
        items = json.loads(self.cli("needs-you", "--json").stdout)["items"]
        self.assertEqual([(x["app"], x["journey"], x["criticality"]) for x in items], [("shop", "release", "critical")])
        self.assertIn("the rollback command exited 9", items[0]["why"])
        self.configure(verify="false")                                          # no rollback command: verify-failed, also exit 4
        token, _ = self.go()
        r = self.done(token, "--verify-attempts", "2", "--verify-wait", "0")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        last = self.last()["last"]
        self.assertEqual((last["verdict"], json.loads(last["detail"])["verify"]["attempts"]), ("verify-failed", 2))
        self.assertIn("no rollback command", self.changelog()[-1])

    def test_done_without_a_verify_command_is_exactly_as_before(self):
        token, r = self.go()
        self.assertEqual(r.stdout, "GO %s  (lock held; publish now, then: lodestar release shop --done %s --version VERSION --note 'a note')\n" % (token, token))
        r = self.cli("release", "shop", "--who", "ci", "--done", token, "--version", "1")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.assertEqual(r.stdout, "Map snapshot written: %s\n" % os.path.join(self.home, "map", "shop.json"))
        self.assertEqual(self.releases(), [("published", {"token": token})])
        self.assertRegex(self.changelog()[-1], r"^- \S+ · published · 1 · ci · $")
        self.assertFalse(self.locked())
        self.assertEqual(self.lock_files(), [])

    def test_done_with_a_wrong_token_or_twice_runs_nothing(self):
        self.configure(verify="echo ran >> verified")
        token, _ = self.go()
        for bad in ("0", "nope", token + "0"):
            r = self.done(bad)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("lock token mismatch", r.stderr)
        self.assertFalse(os.path.exists(self.path("verified")))
        self.assertTrue(self.locked())                                          # the lane is still held by the real token
        self.assertEqual(self.releases(), [])
        self.assertEqual(self.done(token).returncode, 0)
        with open(self.path("verified")) as f:
            self.assertEqual(f.read().split(), ["ran"])
        # A second --done after the first finished finds no lock, but the token already has a verdict: refused,
        # nothing run, nothing recorded.
        before = self.releases()
        r = self.done(token)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("this token already finished: published at ", r.stderr)
        self.assertNotIn("Traceback", r.stderr)
        with open(self.path("verified")) as f:
            self.assertEqual(f.read().split(), ["ran"])                         # verify did not run a second time
        self.assertEqual(self.releases(), before)

    def test_repeat_done_after_exit_4_keeps_the_needs_you_item(self):
        self.configure(verify="false", rollback="exit 7")
        token, _ = self.go()
        self.assertEqual(self.done(token).returncode, 4)
        before = self.releases()
        card = lambda: [(x["app"], x["journey"]) for x in json.loads(self.cli("needs-you", "--json").stdout)["items"]]
        self.assertEqual(card(), [("shop", "release")])
        r = self.done(token)                                                    # e.g. CI re-runs the failed step
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertEqual(len(r.stderr.strip().splitlines()), 1, r.stderr)     # one line
        self.assertIn("this token already finished: rollback-failed at ", r.stderr)
        self.assertEqual(self.releases(), before)                              # nothing recorded
        self.assertEqual(card(), [("shop", "release")])                        # the still-live failure stays in front of a person
        self.assertFalse(self.locked())

    def footprint(self):
        """everything a --done may write: releases rows, the changelog, the Map snapshot (bytes, or None)."""
        def read(path):
            try:
                with open(path, "rb") as f:
                    return f.read()
            except FileNotFoundError:
                return None
        rows = self.releases() if os.path.exists(os.path.join(self.home, "lodestar.db")) else []
        return (rows, read(os.path.join(self.home, "changelog", "shop.md")), read(os.path.join(self.home, "map", "shop.json")))

    def needs_you(self):
        return [(x["app"], x["journey"]) for x in json.loads(self.cli("needs-you", "--json").stdout)["items"]]

    def test_done_without_a_lock_and_an_unseen_token_is_refused(self):
        self.configure(verify="touch verified", rollback="touch rolledback")
        before, card = self.footprint(), self.needs_you()
        for token in ("abc123", "0", "zz-not-hex"):
            r = self.done(token)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertEqual(len(r.stderr.strip().splitlines()), 1, r.stderr)     # one line
            self.assertIn("no release in progress for shop", r.stderr)
            self.assertIn("Nothing was run or recorded", r.stderr)
            self.assertNotIn("Traceback", r.stderr)
            self.assertEqual(r.stdout, "")                                        # no snapshot line either
        self.assertEqual(self.footprint(), before)                                # no row, no changelog line, no snapshot
        self.assertEqual(before, ([], None, None))
        self.assertFalse(os.path.exists(self.path("verified")))                   # verify never started
        self.assertFalse(os.path.exists(self.path("rolledback")))
        self.assertFalse(self.locked())
        self.assertEqual(self.needs_you(), card)

    def test_done_without_a_lock_after_a_release_is_refused_and_changes_nothing(self):
        self.configure(verify="echo ran >> verified")
        token, _ = self.go()
        self.assertEqual(self.done(token).returncode, 0)
        before = self.footprint()
        self.assertEqual([v for v, _ in before[0]], ["published"])
        r = self.done(token[::-1] + "f")                                          # a typo of the token just used
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("no release in progress for shop", r.stderr)
        self.assertEqual(self.footprint(), before)                                # byte-identical
        with open(self.path("verified")) as f:
            self.assertEqual(f.read().split(), ["ran"])                           # verify ran once, for the real --done

    def test_done_with_another_apps_token_and_no_lock_is_refused(self):
        os.makedirs(os.path.join(self.apps, "cafe"))
        with open(os.path.join(self.apps, "cafe", "app.json"), "w") as f:
            json.dump({"name": "Cafe", "source": self.src, "adapter": None, "release": {"critical": ["j.checkout"]}}, f)
        with open(os.path.join(self.apps, "cafe", "registry.json"), "w") as f:
            json.dump(dict(REG, app="cafe"), f)
        self.configure(verify="touch verified")
        r = self.cli("release", "cafe", "--who", "ci", "--note", "n")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        token = r.stdout.strip().splitlines()[-1].split()[1]
        cafe_lock = os.path.join(self.home, "locks", "cafe.lock")
        with open(cafe_lock) as f:
            held = f.read()
        before = self.footprint()
        r = self.done(token)                                                      # cafe's GO token, used on shop
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("no release in progress for shop", r.stderr)
        self.assertEqual(self.footprint(), before)
        self.assertFalse(os.path.exists(self.path("verified")))
        with open(cafe_lock) as f:
            self.assertEqual(f.read(), held)                                      # cafe's lane is untouched
        r = self.cli("release", "cafe", "--who", "ci", "--done", token, "--version", "1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)                    # and still finishes normally

    def abort(self, token):
        return self.cli("release", "shop", "--who", "ci", "--abort", token)

    def verdict(self, token, app="shop"):
        """gate.token_verdict for `token`, read in its own process: the verdict string, or None."""
        r = self.py("import json\nfrom lodestar import gate\nv = gate.token_verdict(%r, %r)\nprint(json.dumps(v and v['verdict']))" % (app, token))
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_abort_without_a_lock_and_an_unseen_token_is_refused(self):
        self.configure()
        before = self.footprint()
        for token in ("abc123", "0", "zz-not-hex"):
            r = self.abort(token)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertEqual(len(r.stderr.strip().splitlines()), 1, r.stderr)     # one line
            self.assertIn("release --abort refused: no release in progress for shop", r.stderr)
            self.assertIn("Nothing was recorded. Check the token.", r.stderr)
            self.assertNotIn("Traceback", r.stderr)
            self.assertEqual(r.stdout, "")
        self.assertEqual(self.footprint(), before)                                # no row, no changelog line
        self.assertEqual(before, ([], None, None))
        self.assertFalse(self.locked())

    def test_repeat_abort_is_quiet_and_records_nothing(self):
        self.configure()
        token, _ = self.go()
        r = self.abort(token)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        before = self.footprint()
        self.assertEqual([v for v, _ in before[0]], ["aborted"])
        r = self.abort(token)                                                     # a cleanup step that runs twice
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("nothing to abort: this token already finished: aborted at ", r.stdout)
        self.assertIn("Nothing was recorded.", r.stdout)
        self.assertEqual(r.stderr, "")
        self.assertEqual(self.footprint(), before)                                # still one aborted row, changelog unchanged
        self.assertFalse(self.locked())

    def test_abort_after_done_keeps_the_published_verdict(self):
        self.configure()
        token, _ = self.go()
        self.assertEqual(self.done(token).returncode, 0)
        before = self.footprint()
        self.assertEqual([v for v, _ in before[0]], ["published"])
        r = self.abort(token)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("nothing to abort: this token already finished: published at ", r.stdout)
        self.assertEqual(self.footprint(), before)                                # row count did not grow
        self.assertEqual(self.verdict(token), "published")                        # --done's "already finished" still says published
        r = self.done(token)
        self.assertIn("this token already finished: published at ", r.stderr)

    def test_abort_with_a_token_seen_only_under_another_app_is_refused(self):
        os.makedirs(os.path.join(self.apps, "cafe"))
        with open(os.path.join(self.apps, "cafe", "app.json"), "w") as f:
            json.dump({"name": "Cafe", "source": self.src, "adapter": None, "release": {"critical": ["j.checkout"]}}, f)
        with open(os.path.join(self.apps, "cafe", "registry.json"), "w") as f:
            json.dump(dict(REG, app="cafe"), f)
        self.configure()
        r = self.cli("release", "cafe", "--who", "ci", "--note", "n")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        token = r.stdout.strip().splitlines()[-1].split()[1]
        r = self.cli("release", "cafe", "--who", "ci", "--done", token, "--version", "1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.verdict(token, "cafe"), "published")
        before = self.footprint()
        r = self.abort(token)                                                     # cafe's finished token, used on shop
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("no release in progress for shop", r.stderr)
        self.assertEqual(self.footprint(), before)
        self.assertEqual(self.verdict(token, "cafe"), "published")

    def test_abort_with_a_lock_held_is_unchanged(self):
        self.configure()
        token, _ = self.go()
        r = self.abort("0")                                                       # another token: refused, lock kept
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("lock token mismatch", r.stderr)
        self.assertTrue(self.locked())
        self.assertEqual(self.releases(), [])
        r = self.abort(token)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertFalse(self.locked())
        self.assertEqual([(v, d["token"]) for v, d in self.releases()], [("aborted", token)])

    def test_done_or_abort_without_a_token_is_a_usage_error(self):
        self.configure(verify="touch verified", rollback="touch rolledback")
        for held in (False, True):
            if held:
                token, _ = self.go()
                with open(os.path.join(self.home, "locks", "shop.lock")) as f:
                    lock = f.read()
            before = self.footprint()
            for args, flag in ((["--done"], "--done"), (["--done", "--version", "1"], "--done"), (["--done", ""], "--done"),
                               (["--abort"], "--abort"), (["--abort", "--note", "x"], "--abort"), (["--abort", ""], "--abort")):
                r = self.cli("release", "shop", "--who", "ci", *args)
                self.assertEqual(r.returncode, 1, (args, r.stdout + r.stderr))
                self.assertEqual(r.stderr.strip(), "release: %s needs a token (nothing was published)" % flag)
                self.assertEqual(r.stdout, "")
                self.assertEqual(self.footprint(), before)
                self.assertEqual(self.locked(), held)
                if held:
                    with open(os.path.join(self.home, "locks", "shop.lock")) as f:
                        self.assertEqual(f.read(), lock)                          # a held GO lock is kept as it was
            self.assertFalse(os.path.exists(self.path("verified")))
            self.assertFalse(os.path.exists(self.path("rolledback")))
        self.assertEqual(self.done(token).returncode, 0)                          # the real token still finishes

    def test_gate_release_rejects_a_token_that_is_not_a_non_empty_string(self):
        self.configure(verify="touch verified")
        for kw in ("done", "abort"):
            for bad in ("True", "''", "1"):
                r = self.py("from lodestar import gate\ngate.release('shop', 'ci', '', %s=%s)" % (kw, bad))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn("release: --%s needs a token (nothing was published)" % kw, r.stderr)
        self.assertEqual(self.footprint(), ([], None, None))
        self.assertFalse(self.locked())
        self.assertFalse(os.path.exists(self.path("verified")))

    def test_done_needs_the_app_to_load(self):
        self.configure(verify="touch verified")
        token, _ = self.go()
        r = self.done(token, LODESTAR_APPS_PATH="")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("LODESTAR_APPS_PATH", r.stderr)
        self.assertIn("Nothing was run and the lock is kept", r.stderr)
        self.assertNotIn("Traceback", r.stderr)
        self.assertTrue(self.locked())
        self.assertFalse(os.path.exists(self.path("verified")))
        self.assertEqual(self.releases(), [])
        self.assert_done_usage_error(self.done(token, "--verify-timeout", "0"), "--verify-timeout")   # bad settings keep the lock too
        self.assertEqual(self.done(token).returncode, 0)

    def assert_done_usage_error(self, r, text):
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(text, r.stderr)
        self.assertIn("the lock is kept", r.stderr)
        self.assertNotIn("Traceback", r.stderr)
        self.assertTrue(self.locked())

    def test_a_verify_or_rollback_flag_given_at_go_is_not_dropped_at_done(self):
        token, _ = self.go("--verify", "touch verified-by-flag; false", "--rollback", "touch rolledback-by-flag")
        with open(os.path.join(self.home, "locks", "shop.lock")) as f:
            lock = f.read()
        self.assertNotIn("verified-by-flag", lock)                              # no command string is stored in the lock
        self.assertNotIn("rolledback-by-flag", lock)
        self.assertEqual(json.loads(lock)["flags"], ["rollback", "verify"])     # only that the flags were given
        self.assert_done_usage_error(self.done(token), "Repeat --verify")
        self.assert_done_usage_error(self.done(token, "--verify", "touch verified-again; false"), "Repeat --rollback")
        self.assertFalse(os.path.exists(self.path("verified-again")))           # nothing ran while a flag was missing
        self.assertEqual(self.releases(), [])
        r = self.done(token, "--verify", "touch verified-again; false", "--rollback", "touch rolledback-again")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(self.path("rolledback-again")))
        self.assertFalse(os.path.exists(self.path("verified-by-flag")))         # the commands of the first call were never run
        self.configure(verify="true", rollback="true")                          # app.json may supply what the flag did
        token, _ = self.go("--verify", "false")
        self.assertEqual(self.done(token).returncode, 0)

    def test_done_is_refused_while_a_release_runs_its_own_publish_and_sigterm_ends_that_publish(self):
        p = self.start("release", "shop", "--who", "ci", "--note", "a note", "--version", "1.2.3", "--verify", "touch verified", "--rollback", "touch rolledback",
                       "--", "sh", "-c", "sleep 300 & echo $! > bg.pid; touch publishing; wait")
        self.wait_file("publishing", p)
        st = self.last()
        self.assertEqual(st["stage"], "gate")
        r = self.done(st["token"], "--verify", "touch verified", "--rollback", "touch rolledback")   # the token is readable from --status
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("runs its own publish command", r.stderr)
        self.assertIn("the lock is kept", r.stderr)
        self.assertTrue(self.locked())
        self.assertEqual(self.releases(), [])
        p.send_signal(signal.SIGTERM)                                           # a CI job being cancelled mid-publish
        out, err = p.communicate(timeout=60)
        self.assertEqual(p.returncode, 143, out + err)
        self.assertTrue(out.strip().splitlines()[-1].startswith("PUBLISH FAILED: the gate was terminated (SIGTERM)"))
        verdict, d = self.releases()[-1]
        self.assertEqual((verdict, d["error"]), ("publish-failed", "terminated by SIGTERM during publish"))
        self.assertFalse(self.locked())
        self.assert_gone("bg.pid")
        self.assertFalse(os.path.exists(self.path("verified")))
        self.assertFalse(os.path.exists(self.path("rolledback")))               # a failed publish is not rolled back

    def test_two_done_calls_abort_while_finishing_and_sigterm_on_the_done_path(self):
        self.configure(verify="sleep 300 & echo $! > bg.pid; touch verifying; wait", rollback="touch rolledback")
        token, _ = self.go()
        p = self.start("release", "shop", "--who", "ci", "--done", token, "--version", "1.2.3")
        self.wait_file("verifying", p)
        st = self.last()
        self.assertEqual(st["finishing"]["pid"], p.pid)                         # --status shows who is finishing
        r = self.done(token)                                                    # a second --done with the same token
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("already finishing: pid %d" % p.pid, r.stderr)
        self.assertIn("--abort %s" % token, r.stderr)
        self.assertEqual(self.releases(), [])
        r = self.cli("release", "shop", "--who", "ci", "--abort", token)        # --abort while that --done is still verifying
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("aborted while `--done %s` was finishing (pid %d" % (token, p.pid), r.stdout)
        self.assertFalse(self.locked())
        self.assertFalse(os.path.exists(self.marker(token)))
        p.send_signal(signal.SIGTERM)
        out, err = p.communicate(timeout=60)
        self.assertEqual(p.returncode, 143, out + err)
        last = out.strip().splitlines()[-1]
        self.assertTrue(last.startswith("ROLLBACK FAILED: shop 1.2.3 was published, then the gate stopped (terminated by SIGTERM during verify)"), out)
        self.assertIn("the lock was aborted while this ran", last)
        (v1, d1), (v2, d2) = self.releases()                                    # two rows for one token, and both say why
        self.assertEqual((v1, d1["finishing"]["pid"], v2, d2["aborted"], d2["token"]), ("aborted", p.pid, "verify-failed", True, token))
        log = self.changelog()
        self.assertIn("aborted while --done was finishing (pid %d)" % p.pid, log[-2])
        self.assertIn("the lock was aborted while --done was finishing", log[-1])
        self.assert_gone("bg.pid")
        self.assertFalse(os.path.exists(self.path("rolledback")))
        self.assertFalse(self.locked())
        self.assertEqual(self.lock_files(), [])

    def test_a_marker_left_by_a_killed_done_does_not_block_a_later_release(self):
        self.configure(verify="touch verified")
        token, _ = self.go()
        with open(self.marker(token), "w") as f:                                # as a --done killed mid-verify leaves it
            json.dump({"token": token, "pid": 4194000, "at": "2026-01-01T00:00:00Z"}, f)
        r = self.done(token)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("already finishing: pid 4194000", r.stderr)
        self.assertIn("since 2026-01-01T00:00:00Z", r.stderr)
        self.assertIn("lodestar release shop --abort %s" % token, r.stderr)     # and how to clear it
        self.assertEqual(self.last()["finishing"], {"pid": 4194000, "at": "2026-01-01T00:00:00Z"})
        self.assertFalse(os.path.exists(self.path("verified")))
        self.assertEqual(self.cli("release", "shop", "--who", "ci", "--abort", token).returncode, 0)
        self.assertEqual(self.lock_files(), [])
        with open(self.marker("abc123"), "w") as f:                             # a marker for some other, long-gone token
            f.write("{}")
        token, _ = self.go()
        self.assertFalse(os.path.exists(self.marker("abc123")))                 # swept when the lane is taken
        with open(self.marker("abc123"), "w") as f:
            f.write("{}")
        self.assertEqual(self.done(token).returncode, 0)                        # and it never blocks another token
        self.assertTrue(os.path.exists(self.path("verified")))

    def test_done_compares_the_token_again_under_its_marker(self):
        r = self.py('''
import os, time
from lodestar import gate
token = gate.acquire("shop", "ci", "n")
gate.mark_go("shop", token)
real = gate.settings
def swap(*a):                       # between the first token check and the marker: the lock changes hands
    os.remove(gate.lock_path("shop"))
    time.sleep(0.005)
    print("NEW", gate.acquire("shop", "other", "n2"))
    return real(*a)
gate.settings = swap
try:
    gate.release("shop", "ci", "", done=token, verify="touch verified")
except SystemExit as e:
    print("EXIT", e)
print("MARKER", os.path.exists(gate.marker_path("shop", token)), "LOCK", gate.read_lock("shop")["token"])
''')
        out = dict(line.split(" ", 1) for line in r.stdout.strip().splitlines())
        self.assertIn("was released while this call started", out["EXIT"], r.stdout + r.stderr)
        self.assertEqual((out["MARKER"], r.stderr), ("False LOCK " + out["NEW"], ""))    # marker gone, the new holder's lock untouched
        self.assertFalse(os.path.exists(self.path("verified")))
        self.assertEqual(self.releases(), [])

    # ---- the GO mark and --abort cannot interleave (decision 0064)
    ABORT = """
import json, os, subprocess, sys
def abort(token):                   # the real CLI, in its own process, like a second CI job
    return subprocess.Popen([sys.executable, %r, "release", "shop", "--who", "ci", "--abort", token], stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
""" % CLI[1]

    def test_abort_inside_the_mark_go_window_waits_and_leaves_no_lock(self):
        r = self.py(self.ABORT + '''
from lodestar import gate
token = gate.acquire("shop", "ci", "n")
seen = {}
def window(point):                  # mark_go has read the lock and written its temp file, and not yet renamed it: --abort lands here
    if point != "mark_go":
        return
    p = seen["p"] = abort(token)
    try:
        p.wait(timeout=3)           # without the lane it finishes here and the rename below brings the lock back
    except subprocess.TimeoutExpired:
        pass
    seen["finished_in_window"] = p.poll() is not None
gate._in_lane = window
gate.mark_go("shop", token)
out, err = seen["p"].communicate(timeout=60)
print(json.dumps({"rc": seen["p"].returncode, "err": err, "in_window": seen["finished_in_window"], "lock": gate.read_lock("shop"),
                  "files": sorted(os.listdir(gate.LOCKS))}))
''')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertFalse(out["in_window"], "--abort ran while mark_go held the lane")
        self.assertEqual((out["rc"], out["err"]), (0, ""))
        self.assertIsNone(out["lock"])                                          # the abort came second and removed the GO lock
        self.assertEqual([f for f in out["files"] if f != "shop.run.lock"], [])  # no .tmp, no extra file
        self.assertEqual([v for v, _ in self.releases()], ["aborted"])

    def test_abort_that_wins_the_race_means_no_go_and_exit_1(self):
        r = self.py(self.ABORT + '''
from lodestar import gate
real, seen = gate.evaluate, {}
def checks_then_abort(app):         # the checks are green; --abort <token> (seen in --status) lands before the GO mark
    res = real(app)
    p = abort(gate.read_lock("shop")["token"])
    seen["out"] = p.communicate(timeout=60) + (p.returncode,)
    return res
gate.evaluate = checks_then_abort
try:
    rc = gate.release("shop", "ci", "a note")
    print(json.dumps({"rc": rc}))
except SystemExit as e:
    print(json.dumps({"exit": str(e), "abort": seen["out"], "lock": gate.read_lock("shop"), "files": sorted(os.listdir(gate.LOCKS))}))
''')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertNotIn("rc", out, "GO was printed after the abort")
        self.assertIn("was released while the gate ran (aborted elsewhere); not printing GO", out["exit"])
        self.assertNotIn("GO ", r.stdout)
        self.assertEqual(out["abort"][2], 0, out["abort"])
        self.assertIsNone(out["lock"])
        self.assertEqual([f for f in out["files"] if f != "shop.run.lock"], [])
        self.assertEqual([v for v, _ in self.releases()], ["aborted"])
        r = self.cli("release", "shop", "--who", "ci", "--note", "n")           # the lane is free for the next release
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("GO "))

    def test_after_an_abort_that_raced_the_go_mark_done_with_that_token_is_refused(self):
        """OPP-0115: whichever order the race took, the aborted row stands and a later --done <token> publishes nothing."""
        for abort_first in (True, False):
            with self.subTest(abort_first=abort_first):
                r = self.py(self.ABORT + '''
from lodestar import gate
token = gate.acquire("shop", "ci", "n")
seen = {}
def window(point):                  # inside mark_go, after its read: --abort lands here and waits for the lane
    if point == "mark_go" and not %r:
        seen["p"] = abort(token)
gate._in_lane = window
if %r:                              # --abort first: it removes the lock before mark_go reads it
    p = abort(token)
    p.communicate(timeout=60)
try:
    gate.mark_go("shop", token)
    go = True
except SystemExit:
    go = False
if "p" in seen:
    seen["p"].communicate(timeout=60)
print(json.dumps({"token": token, "go": go, "lock": gate.read_lock("shop")}))
''' % (abort_first, abort_first))
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                out = json.loads(r.stdout.strip().splitlines()[-1])
                self.assertEqual(out["go"], not abort_first)
                self.assertIsNone(out["lock"])                                  # the lock never comes back
                d = self.cli("release", "shop", "--who", "ci", "--version", "9", "--done", out["token"])
                self.assertEqual(d.returncode, 1, d.stdout + d.stderr)
                self.assertIn("this token already finished: aborted", d.stderr)
                self.assertEqual([v for v, x in self.releases() if x.get("token") == out["token"]], ["aborted"])
                self.assertEqual(self.lock_files(), [])

    # ---- release: a timeout for each of the three commands, and the whole process group goes
    BG = "sleep 300 & echo $! > bg.pid; "              # a fake command that leaves a child behind and writes its pid down

    def test_publish_timeout_is_publish_failed_124_and_kills_the_group(self):
        t0 = time.time()
        r = self.release("--publish-timeout", "1", "--verify", "touch verified", "--rollback", "touch rolledback", publish=("sh", "-c", self.BG + "wait"))
        self.assertEqual(r.returncode, 124, r.stdout + r.stderr)
        self.assertLess(time.time() - t0, 60)
        self.assertIn("publish (limit 1s)", r.stdout)                           # the limit in force is printed when the command starts
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("PUBLISH FAILED: the publish command timed out after 1s"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "publish-failed")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["rc"], d["timedOut"], d["timeout"]), (None, True, 1))
        self.assertIn("timed out after 1s", self.changelog()[-1])
        self.assert_gone("bg.pid")
        self.assertFalse(os.path.exists(self.path("verified")))                 # not verified and not rolled back
        self.assertFalse(os.path.exists(self.path("rolledback")))
        self.assertEqual(self.cli("needs-you").stdout.strip(), "nothing red")

    def test_verify_timeout_is_a_failed_attempt_then_rolls_back(self):
        r = self.release("--verify", self.BG + "echo trying; wait", "--verify-timeout", "1", "--verify-attempts", "2", "--verify-wait", "0",
                         "--rollback", "touch rolledback")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("verify (attempt 2 of 2, limit 1s)", r.stdout)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("ROLLED BACK: shop 1.2.3 failed verify (timed out after 1s after 2 attempt(s))"))
        d = json.loads(self.last()["last"]["detail"])
        self.assertEqual((d["verify"]["rc"], d["verify"]["timedOut"], d["verify"]["timeout"], d["verify"]["attempts"]), (124, True, 1, 2))
        self.assertEqual((d["rollback"]["rc"], d["rollback"]["timedOut"], d["rollback"]["timeout"]), (0, False, 900))
        self.assertIn("trying", d["verify"]["tail"])                               # the output so far is kept
        self.assertIn("verify exit 124 after 2 attempt(s) (timed out after 1s) · rollback exit 0", self.changelog()[-1])
        self.assert_gone("bg.pid")
        self.assertTrue(os.path.exists(self.path("rolledback")))

    def test_verify_timeout_kills_a_child_that_ignores_sigterm_after_the_command_itself_went(self):
        # The command (sh, waiting) dies on SIGTERM; its child ignores SIGTERM. SIGKILL still goes to the group.
        t0 = time.time()
        r = self.release("--verify", "(trap '' TERM; exec sleep 300) & echo $! > bg.pid; wait", "--verify-timeout", "1")
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assert_gone("bg.pid", within=1)
        self.assertLess(time.time() - t0, 60)
        self.assertEqual(self.last()["last"]["verdict"], "verify-failed")

    def test_rollback_timeout_is_rollback_failed_and_sigkill_ends_a_command_that_traps_sigterm(self):
        # The one test that pays the full grace: the rollback ignores SIGTERM, so only the SIGKILL 5 s later ends it.
        t0 = time.time()
        r = self.release("--verify", "false", "--rollback", "trap '' TERM; echo $$ > bg.pid; echo stuck on the old host; sleep 300", "--rollback-timeout", "1")
        took = time.time() - t0
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertGreater(took, 5)
        self.assertTrue(r.stdout.strip().splitlines()[-1].startswith("ROLLBACK FAILED: shop 1.2.3 failed verify (exit 1) and the rollback command timed out after 1s"))
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "rollback-failed")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["rollback"]["rc"], d["rollback"]["timedOut"], d["rollback"]["timeout"]), (124, True, 1))
        self.assertIn("stuck on the old host", d["rollback"]["tail"])
        self.assert_gone("bg.pid")
        items = json.loads(self.cli("needs-you", "--json").stdout)["items"]
        self.assertEqual([(x["app"], x["journey"]) for x in items], [("shop", "release")])
        self.assertIn("the rollback command timed out after 1s", items[0]["why"])

    def test_timeouts_come_from_app_json_and_a_flag_wins(self):
        self.configure(verify=self.BG + "wait", rollback="touch rolledback", timeouts={"verify": 1, "rollback": 30})
        r = self.release()
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("verify (attempt 1 of 1, limit 1s)", r.stdout)
        self.assertIn("rolling back (limit 30s)", r.stdout)
        self.assert_gone("bg.pid")
        self.configure(verify="echo limit=$LODESTAR_RELEASE_TIMEOUT", timeouts={"verify": 1})
        r = self.release("--verify-timeout", "45")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("limit=45", r.stdout)                                     # the flag wins, and the command is told its limit

    def test_bad_timeouts_are_usage_errors_before_the_lock(self):
        for flag in ("--publish-timeout", "--verify-timeout", "--rollback-timeout"):
            self.assert_usage_error(self.release(flag), flag + " needs a value")
            for bad in ("0", "-1", "nan", "inf", "soon"):
                self.assert_usage_error(self.release("--verify", "false", "--rollback", "touch rolledback", flag, bad), "-timeout")
        for bad, text in (({"verify": "5"}, "release.timeouts.verify"), ({"publish": 0}, "release.timeouts.publish"), ({"rollback": True}, "release.timeouts.rollback"),
                          ({"verfy": 5}, "release.timeouts must be"), ([5], "release.timeouts must be")):
            self.configure(timeouts=bad)
            self.assert_usage_error(self.release(), text)
        self.assertFalse(os.path.exists(self.path("rolledback")))

    def test_verify_or_rollback_that_cannot_start_counts_as_failed(self):
        r = self.release("--verify", "no-such-binary-xyz --check", "--rollback", "touch rolledback")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)                  # the shell reports 127: a failed attempt, then the rollback
        self.assertEqual(json.loads(self.last()["last"]["detail"])["verify"]["rc"], 127)
        r = self.py('''
import os
from lodestar import gate
print("PUBLISH", gate.run_cmd(["no-such-binary-xyz"], dict(os.environ), 5))
def cannot(*a, **k):
    raise OSError("sh is gone")
gate.subprocess.Popen = cannot
detail = {}
print("VERDICT", gate.after_publish("check", "undo", 1, 0, dict(os.environ), detail))
print("DETAIL", detail["verify"]["rc"], detail["verify"]["error"], "/", detail["rollback"]["rc"], detail["rollback"]["error"])
print("LEFT", [n for n in os.listdir(gate.tempfile.gettempdir()) if n.startswith("lodestar-release-") and str(os.getpid()) in n])
''')
        self.assertEqual(r.stderr, "")
        self.assertNotIn("Traceback", r.stdout)
        self.assertIn("'rc': 127", r.stdout)
        self.assertIn("no-such-binary-xyz", r.stdout)
        self.assertIn("VERDICT rollback-failed", r.stdout)                      # verify could not start, then neither could the rollback
        self.assertIn("DETAIL 127 OSError: sh is gone / 127 OSError: sh is gone", r.stdout)

    def test_the_output_file_is_private_and_removed(self):
        r = self.py('''
import os, stat, tempfile
from lodestar import gate
tempfile.tempdir = os.path.join(os.getcwd(), "outfiles")
os.mkdir(tempfile.tempdir)
print("MODE", gate.shell("stat -c %a outfiles/* 2>/dev/null || stat -f %Lp outfiles/*", dict(os.environ))[1].strip())
print("LEFT", os.listdir(tempfile.tempdir))
gate.shell("sleep 300 & echo $! > bg.pid; wait", dict(os.environ, LODESTAR_RELEASE_TIMEOUT="0.3"))
print("LEFT", os.listdir(tempfile.tempdir))
''')
        self.assertEqual(r.stderr, "")
        self.assertIn("MODE 600", r.stdout)
        self.assertEqual(r.stdout.count("LEFT []"), 2, r.stdout)                # removed after a normal end and after a timeout
        self.assert_gone("bg.pid")

    # ---- release: SIGTERM and SIGHUP after the publish exited 0 still leave a verdict and a free lane
    def signalled(self, sig, wait_for, *flags, publish=("touch", "published"), ignore=None):
        p = self.start("release", "shop", "--who", "ci", "--note", "a note", "--version", "1.2.3", *flags, "--", *publish, ignore=ignore)
        self.wait_file(wait_for, p)
        t0 = time.time()
        p.send_signal(sig)
        out, err = p.communicate(timeout=60)
        return p.returncode, out, err, time.time() - t0

    def test_sigterm_during_verify_records_verify_failed_and_frees_the_lane(self):
        rc, out, err, took = self.signalled(signal.SIGTERM, "verifying", "--verify", self.BG + "touch verifying; wait", "--rollback", "touch rolledback")
        self.assertEqual(rc, 143, out + err)
        self.assertNotIn("Traceback", err)
        self.assertLess(took, 4)                                                # well inside what a CI runner allows before SIGKILL
        self.assertTrue(out.strip().splitlines()[-1].startswith("ROLLBACK FAILED: shop 1.2.3 was published, then the gate stopped (terminated by SIGTERM during verify)"), out)
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "verify-failed")
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["error"], d["rollback"]), ("terminated by SIGTERM during verify", None))
        self.assertIn("terminated by SIGTERM during verify", self.changelog()[-1])
        self.assert_gone("bg.pid")
        self.assertFalse(os.path.exists(self.path("rolledback")))
        items = json.loads(self.cli("needs-you", "--json").stdout)["items"]
        self.assertEqual([(x["app"], x["journey"]) for x in items], [("shop", "release")])
        self.assertIn("terminated by SIGTERM", items[0]["why"])

    def test_sighup_during_rollback_records_rollback_failed(self):
        rc, out, err, _ = self.signalled(signal.SIGHUP, "rolling", "--verify", "false", "--rollback", self.BG + "touch rolling; wait")
        self.assertEqual(rc, 129, out + err)
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "rollback-failed")
        self.assertNotIn("lockedBy", st)
        self.assertEqual(json.loads(st["last"]["detail"])["error"], "terminated by SIGHUP during rollback")
        self.assert_gone("bg.pid")

    def test_an_ignored_sighup_stays_ignored(self):
        rc, out, err, _ = self.signalled(signal.SIGHUP, "verifying", "--verify", "touch verifying; sleep 1; touch verified", ignore=signal.SIGHUP)   # as under nohup
        self.assertEqual(rc, 0, out + err)
        self.assertTrue(os.path.exists(self.path("verified")))
        self.assertEqual(self.last()["last"]["verdict"], "published")

    def test_a_publish_that_exits_0_is_never_publish_failed_because_of_a_signal(self):
        # The publish traps SIGTERM and still exits 0: it went out. The gate was told to stop, so verify did not run.
        rc, out, err, _ = self.signalled(signal.SIGTERM, "publishing", "--verify", "touch verified", "--rollback", "touch rolledback",
                                         publish=("sh", "-c", "trap 'echo finishing the upload; exit 0' TERM; " + self.BG + "touch publishing; wait"))
        self.assertEqual(rc, 143, out + err)
        st = self.last()
        self.assertEqual(st["last"]["verdict"], "verify-failed")               # still live and unchecked: a person has to look
        self.assertNotIn("lockedBy", st)
        d = json.loads(st["last"]["detail"])
        self.assertEqual((d["rc"], d["error"]), (0, "terminated by SIGTERM during verify"))
        self.assertIn("finishing the upload", out)
        self.assert_gone("bg.pid")
        self.assertFalse(os.path.exists(self.path("verified")))
        self.assertEqual(len(json.loads(self.cli("needs-you", "--json").stdout)["items"]), 1)

    def test_a_signal_while_the_verdict_is_recorded_changes_nothing(self):
        r = self.py('''
import json, signal
from lodestar import gate
real_record, real_now, state = gate.record, gate.now_iso, {"recording": False, "signals": 0}
def now(*a):
    if state["recording"]:          # the handler runs in the middle of the insert and of the changelog line
        gate._on_signal(signal.SIGTERM, None)
        state["signals"] += 1
    return real_now(*a)
def record(*a):
    state["recording"] = True
    try:
        return real_record(*a)
    finally:
        state["recording"] = False
gate.now_iso, gate.record = now, record
rc = gate.release("shop", "ci", "a note", version="1.2.3", cmd=["true"], verify="true", rollback="touch rolledback")
print("RESULT", json.dumps([rc, state["signals"], gate.SIG.flag == signal.SIGTERM, signal.getsignal(signal.SIGTERM) is signal.SIG_DFL]))
''')
        result = [l for l in r.stdout.splitlines() if l.startswith("RESULT ")]
        self.assertEqual(json.loads(result[0][7:]), [0, 2, True, True], r.stdout + r.stderr)   # exit 0, flag seen, old handler back
        self.assertEqual(r.stderr, "")
        self.assertEqual([v for v, _ in self.releases()], ["published"])        # one row, the verdict that was decided
        self.assertEqual(len(self.changelog()), 1)
        self.assertFalse(self.locked())
        self.assertFalse(os.path.exists(self.path("rolledback")))

    def test_sigterm_during_the_gate_checks_frees_the_lane_and_publishes_nothing(self):
        r = self.py('''
import os, signal
from lodestar import gate
def checks(app):                    # the signal lands while the release-critical checks run
    os.kill(os.getpid(), signal.SIGTERM)
    raise AssertionError("the handler should have stopped the checks")
gate.evaluate = checks
print("RC", gate.release("shop", "ci", "n", cmd=["touch", "published"]), os.path.exists(gate.lock_path("shop")))
''')
        self.assertIn("RC 143 False", r.stdout, r.stdout + r.stderr)
        self.assertIn("nothing was published and the lock is free", r.stderr)
        self.assertFalse(os.path.exists(self.path("published")))
        self.assertEqual(self.releases(), [])

    # ---- release: a --done with no verify command that is told to stop says so in its exit code (decision 0073)
    # The child sends itself a real signal at one fixed line (a hook, no sleep) and the real handler takes it: POINT is
    # "before the unlock" (inside release_lock, the lock read and not yet removed), "unlocked" (lock gone, nothing
    # recorded yet), "recorded" (the row and the changelog line are written), "after the snapshot" (nothing left but
    # the exit code) or "refused" (while a --done that is about to be refused looks at the lock). os.kill to the own
    # process runs the Python handler before it returns, and the hook checks that: the flag must be the signal, or
    # still None when the signal is set to ignore. Each hook run is written to the file `fired`.
    DONE_HOOK = '''
import os, signal, sys
from lodestar import cli, gate
SIGNAL, POINT, IGNORED, TOKEN = signal.Signals(%d), %r, %r, %r
if IGNORED:
    signal.signal(SIGNAL, signal.SIG_IGN)                # as under nohup
def send(point, locked):
    if point != POINT:
        return
    if os.path.exists(gate.lock_path("shop")) != locked:
        raise AssertionError("at %%r the lock should %%s" %% (point, "still be there" if locked else "be gone"))
    os.kill(os.getpid(), SIGNAL)
    if gate.SIG.flag != (None if IGNORED else SIGNAL):
        raise AssertionError("at %%r the handler left the flag at %%r" %% (point, gate.SIG.flag))
    with open("fired", "a") as f:
        f.write(point + "\\n")
real_record, real_snapshot, real_owner = gate.record, gate.snapshot, gate.owner
def in_lane(point):
    if point == "release_lock":
        send("before the unlock", True)
def record(*a):
    send("unlocked", False)
    rid = real_record(*a)
    send("recorded", False)
    return rid
def snapshot(app):
    real_snapshot(app)
    send("after the snapshot", False)
def owner(app):
    send("refused", True)
    return real_owner(app)
gate._in_lane, gate.record, gate.snapshot, gate.owner = in_lane, record, snapshot, owner
sys.exit(cli.main(["release", "shop", "--who", "ci", "--done", TOKEN, "--version", "1"]))
'''
    DONE_POINTS = ("before the unlock", "unlocked", "recorded", "after the snapshot")

    def done_signalled(self, sig, point, token, ignored=False):
        if os.path.exists(self.path("fired")):
            os.remove(self.path("fired"))
        r = self.py(self.DONE_HOOK % (sig, point, ignored, token))
        with open(self.path("fired")) as f:
            self.assertEqual(f.read(), point + "\n", r.stdout + r.stderr)      # the signal was sent, once, at that point
        return r

    def done_told_to_stop(self, sig, code):
        snapshot_line = "Map snapshot written: %s\n" % os.path.join(self.home, "map", "shop.json")
        for n, point in enumerate(self.DONE_POINTS, 1):
            with self.subTest(point=point):
                token, _ = self.go()
                r = self.done_signalled(sig, point, token)
                self.assertEqual(r.returncode, code, r.stdout + r.stderr)
                self.assertEqual(r.stderr, "release: terminated by %s while --done was finishing: published is recorded and the lock is free\n" % sig.name)
                self.assertEqual(r.stdout, snapshot_line)                       # stdout is what it is without a signal
                rows = self.releases()
                self.assertEqual(len(rows), n)                                  # one row for this release, not two and not none
                self.assertEqual(rows[-1], ("published", {"token": token}))     # the same row as without a signal
                self.assertEqual(len(self.changelog()), n)
                self.assertRegex(self.changelog()[-1], r"^- \S+ · published · 1 · ci · $")   # and the same changelog line
                self.assertFalse(self.locked())
                self.assertEqual(self.lock_files(), [])
                again = self.cli("release", "shop", "--who", "ci", "--done", token, "--version", "1")   # nothing was left half done
                self.assertEqual(again.returncode, 1, again.stdout + again.stderr)
                self.assertIn("this token already finished: published", again.stderr)
                self.assertEqual(len(self.releases()), n)

    def test_sigterm_on_a_done_without_verify_records_published_once_and_exits_143(self):
        self.done_told_to_stop(signal.SIGTERM, 143)

    def test_sighup_on_a_done_without_verify_records_published_once_and_exits_129(self):
        self.done_told_to_stop(signal.SIGHUP, 129)

    def test_an_ignored_sighup_on_a_done_without_verify_is_exit_0(self):
        token, _ = self.go()
        r = self.done_signalled(signal.SIGHUP, "recorded", token, ignored=True)   # as under nohup: no handler, no flag
        self.assertEqual((r.returncode, r.stderr), (0, ""), r.stdout)
        self.assertEqual(self.releases(), [("published", {"token": token})])
        self.assertFalse(self.locked())

    def test_a_done_that_is_refused_stays_exit_1_when_a_signal_arrived(self):
        token, _ = self.go()
        r = self.done_signalled(signal.SIGTERM, "refused", token + "0")         # not the lock's token
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("lock token mismatch", r.stderr)
        self.assertNotIn("terminated by", r.stderr)
        self.assertEqual(self.releases(), [])                                   # nothing recorded, and the GO lock is kept
        self.assertTrue(self.locked())
        self.cli("release", "shop", "--abort", token)

    # ---- release: text for people is one line, and caller text never reaches a command string
    NASTY = "1.9 fix\nsecond line\r\x1b[31mred\x1b[0m ‮evil end $(touch injected) `touch injected` '; touch injected; '"

    def test_note_and_version_with_control_characters_stay_one_line(self):
        before = 0
        r = self.cli("release", "shop", "--who", "ci\x1b[2J", "--note", self.NASTY, "--version", "1.9\n2.0\x07", "--verify", "printf 'bad\\033[31m\\nrow\\r\\n'; false",
                     "--", "sh", "-c", 'printf %s "$LODESTAR_RELEASE_NOTE" > note.txt')
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        with open(self.path("note.txt"), newline="") as f:
            self.assertEqual(f.read(), self.NASTY)                              # the command gets the caller's text as it was, in a variable
        self.assertFalse(os.path.exists(self.path("injected")))
        with open(os.path.join(self.home, "changelog", "shop.md")) as f:
            log = f.read()
        self.assertEqual(log.count("\n"), before + 1)                           # one changelog line
        last = r.stdout.strip().splitlines()[-1]
        items = json.loads(self.cli("needs-you", "--json").stdout)["items"]
        self.assertEqual(len(items), 1)
        for text in (log.rstrip("\n"), last, items[0]["title"], items[0]["why"], items[0]["subject"]):
            self.assertNotRegex(text, "[\x00-\x1f\x7f-\x9f  ‪-‮]")
        self.assertIn("1.9 2.0", items[0]["title"])
        self.assertIn("bad", items[0]["why"])
        self.assertIn("· 1.9 2.0 · ci [2J · 1.9 fix second line", log)

    def test_the_paste_ready_done_line_quotes_the_note(self):
        import shlex
        token, r = self.go(note=self.NASTY)
        lines = r.stdout.splitlines()
        self.assertEqual(len(lines), 1)                                         # GO is one line whatever the note holds
        self.assertNotRegex(lines[0], "[\x00-\x1f\x7f-\x9f  ‪-‮]")
        words = shlex.split(lines[0][lines[0].index("lodestar release"):].rstrip(")"))
        self.assertEqual(words[:7], ["lodestar", "release", "shop", "--done", token, "--version", "VERSION"])
        self.assertEqual(words[7], "--note")                                    # the placeholder is one plain word
        self.assertEqual(words[-2], "--note")                                   # the whole note is one shell word: nothing in it runs
        self.assertTrue(words[-1].startswith("1.9 fix second line"))
        self.assertIn("$(touch injected)", words[-1])
        self.cli("release", "shop", "--abort", token)

    def test_text_read_back_from_lock_and_owner_files_is_cleaned(self):
        token, _ = self.go()
        lock = os.path.join(self.home, "locks", "shop.lock")
        with open(lock) as f:
            L = json.load(f)
        with open(lock, "w") as f:
            json.dump(dict(L, who="mallory\n\x1b[2JGO fake"), f)
        for r, text in ((self.go_raw(), "mallory [2JGO fake holds"), (self.done("0"), "held by mallory [2JGO fake (")):   # lane busy; token mismatch
            self.assertEqual(r.returncode, 1)
            self.assertIn(text, r.stderr)
            self.assertNotRegex(r.stderr.rstrip("\n"), "[\x00-\x09\x0b-\x1f\x7f-\x9f]|\n.*\n")
        self.cli("release", "shop", "--abort", token)
        with open(os.path.join(self.home, "locks", "shop.owner.json"), "w") as f:
            json.dump({"who": "owner\x1b[31m", "at": "now\r", "rule": "one\nlane", "notes": "the\x07notes"}, f)
        r = self.go_raw()
        self.assertEqual(r.returncode, 1)
        self.assertIn("owned by owner [31m since now (one lane)", r.stderr)
        self.assertNotRegex(r.stderr.rstrip("\n"), "[\x00-\x1f\x7f-\x9f]")
        r = self.py('''
from lodestar import gate
for kw in ({"who": "a\\x00b"}, {"note": "a\\x00b"}, {"version": "1\\x00"}):
    try:
        gate.release("shop", kw.get("who", "owner\\x1b[31m"), kw.get("note", "n"), version=kw.get("version"), cmd=["touch", "published"])
    except SystemExit as e:
        print("EXIT", e)
print("LOCKED", gate.read_lock("shop"))
''')
        self.assertEqual(r.stdout.count("must not contain a NUL byte"), 3, r.stdout + r.stderr)   # refused before the lock is taken
        self.assertIn("LOCKED None", r.stdout)
        self.assertFalse(os.path.exists(self.path("published")))

    def go_raw(self):
        return self.cli("release", "shop", "--who", "ci", "--note", "n")


if __name__ == "__main__":
    unittest.main()
