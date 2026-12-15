"""Results store with history: SQLite at $LODESTAR_HOME/lodestar.db (default ~/.lodestar).

runs(id, app, trigger, started, finished, ok)       one row per `lodestar run`
results(run, app, check_id, journey, subject, status, summary, detail, ms, at)
incidents(id, app, at, status, route, element, note, payload, draft_check)   report-broken intake
releases(id, app, at, who, version, changelog, verdict, detail)                release-gate decisions
"""
import contextlib, json, os, sqlite3, time
from .model import now_iso

HOME = os.path.expanduser(os.environ.get("LODESTAR_HOME") or "~/.lodestar")

SCHEMA = """
create table if not exists runs(id text primary key, app text, trigger text, started text, finished text, ok int);
create table if not exists results(run text, app text, check_id text, journey text, subject text, status text,
  summary text, detail text, ms int, at text);
create index if not exists results_app on results(app, at);
create table if not exists incidents(id text primary key, app text, at text, status text, route text, element text,
  note text, payload text, draft_check text);
create table if not exists releases(id text primary key, app text, at text, who text, version text, changelog text,
  verdict text, detail text);
"""


@contextlib.contextmanager
def db():
    """one connection per use: commits on success, rolls back on an exception, always closes."""
    os.makedirs(HOME, exist_ok=True)
    c = sqlite3.connect(os.path.join(HOME, "lodestar.db"), timeout=30)
    c.row_factory = sqlite3.Row
    c.executescript(SCHEMA)
    try:
        with c:
            yield c
    finally:
        c.close()


def new_id(prefix):
    return "%s-%s-%04x" % (prefix, time.strftime("%Y%m%dT%H%M%S", time.gmtime()), int(time.time() * 1000) & 0xffff)


def start_run(app, trigger):
    rid = new_id("run")
    with db() as c:
        c.execute("insert into runs values(?,?,?,?,?,?)", (rid, app, trigger, now_iso(), None, None))
    return rid


def finish_run(rid, results):
    ok = all(r.status in ("pass", "warn", "skip") for r in results)
    with db() as c:
        c.executemany("insert into results values(?,?,?,?,?,?,?,?,?,?)", [
            (rid, rid and app_of(c, rid), r.check, r.journey, r.subject, r.status, r.summary,
             json.dumps(r.detail, default=str)[:200000], r.ms, now_iso()) for r in results])
        c.execute("update runs set finished=?, ok=? where id=?", (now_iso(), int(ok), rid))
    return ok


def app_of(c, rid):
    row = c.execute("select app from runs where id=?", (rid,)).fetchone()
    return row["app"] if row else None


def latest(app, check_ids=None):
    """-> {check_id: [rows of its latest run]} (a check yields one row per subject).

    "Latest" is the run whose rows were written last (rowid), never the greatest run id or `at`: `at` has one-second
    resolution and a run id's suffix is the low 16 bits of the millisecond clock, which wraps every 65.5 s, so of two
    runs started in the same second the later one can sort first. Runs of one app are serialised (run.app_lock) and
    write their rows when they finish, so rowid order is run order."""
    with db() as c:
        rows = c.execute("""select r.* from results r join (select check_id, max(rowid) last from results
            where app=? group by check_id) l on r.check_id=l.check_id
            join results x on x.rowid=l.last and r.run=x.run where r.app=?""", (app, app)).fetchall()
    out = {}
    for r in rows:
        if check_ids and r["check_id"] not in check_ids:
            continue
        out.setdefault(r["check_id"], []).append(dict(r, detail=json.loads(r["detail"] or "{}")))
    return out


def runs(app=None, limit=60):
    with db() as c:
        q = "select * from runs" + (" where app=?" if app else "") + " order by started desc, rowid desc limit ?"   # started has one-second resolution: rowid breaks the tie
        return [dict(r) for r in c.execute(q, ((app, limit) if app else (limit,))).fetchall()]


def run_results(rid):
    with db() as c:
        return [dict(r, detail=json.loads(r["detail"] or "{}")) for r in
                c.execute("select * from results where run=?", (rid,)).fetchall()]
