"""lodestar <command>

  apps                                  list registered apps: the built-in apps/ plus every <dir>/<app>/app.json of
                                        $LODESTAR_APPS_PATH (os.pathsep-separated), so an app registers from its own repo
  validate <app>                        check the registry format
  crawl <app>                           rebuild apps/<app>/registry.json from the adapter's crawl (+ curated.json)
  run <app|all> [--kind static,journey,probe] [--only id,id] [--trigger manual|nightly|release-gate] [--real]
                                        (--real: proof checks of `run: real` journeys fail instead of skip)
  map <app> [--json [--compact]] [--md FILE] [--write] [--ensure-serve] [--push]
                                        the Map: MAP.md strips + scoreboard by capability + health + changelog
                                        --write splices the scoreboard into MAP.md between its markers; --compact is the
                                        small JSON (no btn.* rows); --ensure-serve starts the dashboard if :4677 is
                                        quiet; --push writes $LODESTAR_HOME/map/<app>.json (a snapshot file)
  proof <app> <journey> --project P --run R [--note N] [--by B]   record that a journey ran for real on a live project
  health <app|all> [--json]             red/green per journey, SLO, trend
  report <app> [--md FILE]              the audit table (markdown)
  needs-you [--json]                    red critical/daily journeys as Needs-you items (decision cards)
  release <app> --who W --note N [--version V] [--verify "SHELL CMD"] [--rollback "SHELL CMD"]
          [--verify-attempts N (1)] [--verify-wait SECONDS (10)] [--publish-timeout S (3600)] [--verify-timeout S (600)]
          [--rollback-timeout S (900)] [-- publish cmd...] | --done TOKEN [same flags] | --abort TOKEN | --status
                                        gate, publish, then verify; a failed verify runs the rollback. Exit 0 PUBLISHED ·
                                        2 REFUSED · 3 ROLLED BACK · 4 ROLLBACK FAILED (still live) · 124 the publish
                                        command timed out · 127 it could not start · 129/143 the gate was ended by
                                        SIGHUP/SIGTERM · else the publish command's own.
                                        Without a publish command it prints GO <token>; publish, then --done <token> runs
                                        verify (and rollback) with the same exit codes, or --abort <token> gives up.
                                        --verify/--rollback default to app.json release.verify/.rollback, the timeouts
                                        (seconds; verify is per attempt) to release.timeouts.{publish,verify,rollback}.
                                        A command over its limit is killed with its process group and counts as failed.
                                        A bad or missing value for any of these flags is a usage error (exit 1)
  intake <file.json>                    file a report-broken payload by hand
  serve [--port 4677]                   dashboard + /intake endpoint
  sample <app> [--port P]               run a sample app in the foreground so you can click through it
                                        (SAMPLE_FAULT=<app>.<fault> switches on one of its named bugs)
"""
import json, os, sys
from . import gate, health, intake, model, store
from .model import load_app, validate
from . import run as runner


def apps():
    return model.list_apps()


def opt(a, k, d=None):
    if k in a:
        i = a.index(k)
        v = a[i + 1] if i + 1 < len(a) and not a[i + 1].startswith("--") else True
        return v
    return d


def needs_you():
    out = []
    for app in apps():
        try:
            h = health.app_health(app)
        except Exception:
            continue
        s = gate.stuck(app)
        if s:   # a release that failed its verify and was not rolled back is still live: someone has to act
            v, rb, err = s["detail"].get("verify") or {}, s["detail"].get("rollback"), s["detail"].get("error")
            one = gate.one_line   # version, error text and command output are someone else's text: one line, no control characters
            out.append({"id": "lodestar-%s-release" % app, "app": app, "journey": "release", "criticality": "critical",
                        "title": "%s release %s failed its check after publishing and is still live" % (one(h["name"], 80), one(s["version"], 80) or "(no version)"),
                        "why": ("the gate stopped before it had a result: %s" % one(err, 300)) if err else
                               "verify %s after %s attempt(s); %s. %s" % (gate.how(v, "exited"), v.get("attempts"), "the rollback command %s" % gate.how(rb, "exited") if rb else "no rollback command is configured",
                                                                        one(((rb or {}).get("tail") or v.get("tail") or "")[-400:], 100000)[-160:]),
                        "subject": one(s["version"], 120) if s["version"] is not None else None, "since": s["at"], "count": 1, "route": None, "dashboard": "http://localhost:4677/#/map/%s" % app})
        for j in h["journeys"]:
            if j["status"] == "red" and j["criticality"] in ("critical", "daily"):
                f = j["failures"][0] if j["failures"] else {}
                out.append({"id": "lodestar-%s-%s" % (app, j["id"]), "app": app, "journey": j["id"], "title": j["title"],
                            "criticality": j["criticality"], "why": f.get("summary"), "subject": f.get("subject"), "since": f.get("at"),
                            "count": len(j["failures"]), "route": (j.get("trigger") or {}).get("route"),
                            "dashboard": "http://localhost:4677/#/%s/%s" % (app, j["id"])})
    rank = {"critical": 0, "daily": 1}
    return sorted(out, key=lambda x: (rank[x["criticality"]], x["app"], x["journey"]))


def report_md(app):
    h = health.app_health(app)
    L = ["| Journey | Criticality | Status | What failed | Where |", "|---|---|---|---|---|"]
    order = {"red": 0, "amber": 1, "grey": 2, "green": 3}
    crit = {"critical": 0, "daily": 1, "weekly": 2, "rare": 3}
    for j in sorted(h["journeys"], key=lambda j: (order[j["status"]], crit[j["criticality"]], j["id"])):
        f = j["failures"][0] if j["failures"] else None
        why = (f["summary"] if f else ("never ran: " + ", ".join(j["missing"]) if j["missing"] else "")).replace("|", "/")
        more = " (+%d more)" % (len(j["failures"]) - 1) if len(j["failures"]) > 1 else ""
        L.append("| %s `%s` | %s | %s | %s%s | %s |" % (j["title"].replace("|", "/"), j["id"], j["criticality"],
                 {"red": "RED", "amber": "amber", "grey": "not run", "green": "green"}[j["status"]], why[:200], more,
                 (f["subject"] if f and f["subject"] else (j.get("trigger") or {}).get("route") or "").replace("|", "/")[:80]))
    s = h["slo"]
    head = "**%s**: %d journeys · green %d · amber %d · red %d · not run %d · SLO all %s%% · daily-use %s%% (target %s%%)\n\n" % (
        h["name"], len(h["journeys"]), h["counts"]["green"], h["counts"]["amber"], h["counts"]["red"], h["counts"]["grey"], s["all"], s["key"], s["target"])
    return head + "\n".join(L) + "\n"


def main(a=None):
    a = list(sys.argv[1:] if a is None else a)
    if not a or a[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    c, rest = a[0], a[1:]
    if c == "apps":
        for x in apps():
            cfg, reg = load_app(x)
            print("%-12s %-28s %3d journeys %3d checks  %s%s" % (x, cfg.get("name"), len(reg["journeys"]), len(reg["checks"]), cfg.get("url") or "",
                                                              "  (%s)" % model.app_dir(x) if model.is_external(x) else ""))
    elif c == "validate":
        cfg, reg = load_app(rest[0])
        errs = validate(reg)
        cp = os.path.join(model.app_dir(rest[0]), "curated.json")
        if os.path.exists(cp):   # curated.json is validated too: a bad append fails here, not at the next crawl
            with open(cp) as f:
                cur = json.load(f)
            errs += ["curated.json: " + e for e in validate({"journeys": cur.get("journeys", []), "checks": cur.get("checks", [])})]
        print("\n".join(errs) or "ok")
        return 1 if errs else 0
    elif c == "crawl":
        cfg, reg = load_app(rest[0])
        A = runner.adapter(cfg, rest[0])
        if not hasattr(A, "crawl"):
            print("app %s has no adapter crawl(): write registry.json by hand" % rest[0])
            return 1
        new = A.crawl(runner.context(rest[0], cfg, reg))
        errs = validate(new)
        if errs:
            print("\n".join(errs))
            return 1
        with open(os.path.join(model.app_dir(rest[0]), "registry.json"), "w") as f:
            json.dump(new, f, indent=1)
        print("registry %s: %d journeys, %d checks" % (rest[0], len(new["journeys"]), len(new["checks"])))
    elif c == "run":
        targets = apps() if rest[0] == "all" else [rest[0]]
        kinds = opt(rest, "--kind")
        only = opt(rest, "--only")
        bad = 0
        for app in targets:
            rid, res = runner.run(app, kinds=kinds.split(",") if isinstance(kinds, str) else None,
                                  only=set(only.split(",")) if isinstance(only, str) else None, trigger=opt(rest, "--trigger", "manual"),
                                  args={"real": "--real" in rest})
            n = {}
            for r in res:
                n[r.status] = n.get(r.status, 0) + 1
            print("%s %s: %s" % (app, rid, " ".join("%s=%d" % kv for kv in sorted(n.items()))))
            bad += n.get("fail", 0) + n.get("error", 0)
        return 1 if bad else 0
    elif c == "health":
        targets = apps() if not rest or rest[0] == "all" else [rest[0]]
        hs = [health.app_health(x) for x in targets]
        if "--json" in rest:
            print(json.dumps(hs, indent=1, default=str))
        else:
            for h in hs:
                print("%-12s SLO %s%% (daily-use %s%%, intent %s%% of %d)  green %d amber %d red %d not-run %d" % (h["app"], h["slo"]["all"], h["slo"]["key"], h["slo"].get("intent"), h["slo"].get("intentCount", 0), *[h["counts"][k] for k in ("green", "amber", "red", "grey")]))
    elif c == "report":
        md = report_md(rest[0])
        p = opt(rest, "--md")
        if isinstance(p, str):
            with open(p, "w") as f:
                f.write(md)
        print(md)
    elif c == "needs-you":
        n = needs_you()
        from . import needsyou
        if "--decide-docs" in rest:   # [--open FILE: the decisions/lodestar-* docs read back, {id: doc}]
            op = opt(rest, "--open")
            opened = json.load(open(op)) if isinstance(op, str) else {}
            live = {k: v for k, v in opened.items() if not v.get("answer") and not v.get("withdrawn")}
            print(json.dumps({"create": needsyou.decide_docs(n, set(live)), "withdraw": needsyou.withdrawals(opened, n)}, indent=1))
            return 0
        if "--answers" in rest:
            print(json.dumps({"mark": needsyou.apply_answers(json.load(open(opt(rest, "--answers"))))}, indent=1))
            return 0
        print(json.dumps({"items": n, "at": store.now_iso() if hasattr(store, "now_iso") else None}, indent=1) if "--json" in rest else
              "\n".join("[%s] %s · %s: %s" % (x["criticality"], x["app"], x["title"], x["why"]) for x in n) or "nothing red")
    elif c == "release":
        app = rest[0]
        if "--status" in rest:
            print(json.dumps(gate.status(app), indent=1, default=str))
            return 0
        cmd = rest[rest.index("--") + 1:] if "--" in rest else None
        rest = rest[:rest.index("--")] if "--" in rest else rest   # flags are read before `--`; the publish command is left alone
        text = lambda k: (lambda v: v if isinstance(v, str) else None)(opt(rest, k))
        limits = ("--publish-timeout", "--verify-timeout", "--rollback-timeout")
        for k in ("--verify", "--rollback", "--verify-attempts", "--verify-wait") + limits:   # these never mean "on": a missing value is a mistake
            if k in rest and text(k) is None:
                print("release: %s needs a value (nothing was published)" % k, file=sys.stderr)
                return 1
        for k in ("--done", "--abort"):   # a finish needs the GO token: no value (or an empty one) is a mistake (0041)
            if k in rest and not text(k):
                print("release: %s needs a token (nothing was published)" % k, file=sys.stderr)
                return 1
        try:
            attempts, wait = int(text("--verify-attempts") or 1), float(text("--verify-wait") or 10)
        except ValueError:
            print("release: --verify-attempts takes a whole number and --verify-wait takes seconds (nothing was published)", file=sys.stderr)
            return 1
        try:
            publish_t, verify_t, rollback_t = (float(text(k)) if text(k) is not None else None for k in limits)
        except ValueError:
            print("release: --publish-timeout, --verify-timeout and --rollback-timeout take seconds (nothing was published)", file=sys.stderr)
            return 1
        return gate.release(app, opt(rest, "--who", os.environ.get("USER")), opt(rest, "--note", ""), opt(rest, "--version"), cmd,
                            done=opt(rest, "--done"), abort=opt(rest, "--abort"), force_reason=opt(rest, "--force"),
                            verify=text("--verify"), rollback=text("--rollback"), verify_attempts=attempts, verify_wait=wait,
                            publish_timeout=publish_t, verify_timeout=verify_t, rollback_timeout=rollback_t)
    elif c == "map":
        from . import map as mapmod
        served = mapmod.ensure_serve() if "--ensure-serve" in rest else None
        m = mapmod.build(rest[0])
        if "--write" in rest:
            print(mapmod.splice(rest[0], m))
        if "--push" in rest:
            p = mapmod.write_snapshot(rest[0], m)
            if "--json" not in rest:
                print("snapshot %s" % p)
        if "--json" in rest:
            out = mapmod.compact(m) if "--compact" in rest else m
            if served:
                out["serve"] = served
            print(json.dumps(out, separators=(",", ":") if "--compact" in rest else None, indent=None if "--compact" in rest else 1, default=str))
        else:
            md = mapmod.render_md(m)
            p = opt(rest, "--md")
            if isinstance(p, str):
                with open(p, "w") as f:
                    f.write(md)
            print(md)
    elif c == "proof":
        from . import map as mapmod
        print(json.dumps(mapmod.record_proof(rest[0], rest[1], opt(rest, "--project"), opt(rest, "--run"), opt(rest, "--note"), opt(rest, "--by", os.environ.get("USER"))), indent=1))
    elif c == "intake":
        with open(rest[0]) as f:
            print(json.dumps(intake.take(json.load(f)), indent=1))
    elif c == "sample":
        import subprocess
        cfg, _ = load_app(rest[0])
        port = str(opt(rest, "--port", cfg.get("url", ":0").rsplit(":", 1)[1]))
        data = os.path.join(store.HOME, "samples", rest[0])
        return subprocess.call([sys.executable, os.path.join(model.source_dir(rest[0], cfg), "server.py"), "--port", port, "--data", data])
    elif c == "serve":
        from . import server
        model.find_apps()   # a name registered twice stops the dashboard here, not on every request
        server.serve(int(opt(rest, "--port", 4677)))
    else:
        print(__doc__)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
