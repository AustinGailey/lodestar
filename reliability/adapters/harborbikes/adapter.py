"""Harbor Bikes adapter: what "working" means for the sample booking app (samples/harborbikes).

Three kinds of check, as in ARCHITECTURE.md:
  static    wiring            every control has a handler whose server calls are declared routes
  journey   book, confirmation, double, cancel, mine
                              the real server process on a staging data dir, driven over HTTP the way the page drives it
  probe     home, health      the app answers, with the right content, inside its time budget

Each real-path check boots its own instance, so one journey's leftovers can't make another pass or fail.
"""
import os, sys
from lodestar.checks import generic, probe, staging
from lodestar.model import ROOT, Result

DAY = "2031-05-17"
RIDER = {"name": "Test Rider", "email": "rider@example.test"}


def src():
    return staging.source_dir(os.path.join(ROOT, "samples", "harborbikes"))


def app():
    return staging.instance([sys.executable, "server.py"], cwd=src())


def book(inst, bike="gull", date=DAY, email=RIDER["email"]):
    return staging.call(inst, "POST", "/api/bookings", {"bike": bike, "date": date, "name": RIDER["name"], "email": email})


def crawl(ctx):
    return generic.crawl_page(ctx, src(), owner="harborbikes page")


def c_wiring(ctx, c):
    return generic.wiring(ctx, c, src())


def c_book(ctx, c):
    """Book -> 201 confirmed -> the bike is no longer offered for that day -> the other bikes still are."""
    with app() as a:
        st, b = book(a)
        if st != 201 or b.get("status") != "confirmed":
            return Result(c["id"], "fail", "Book returned %s %s, expected 201 confirmed" % (st, b), {"response": b}, subject="POST /api/bookings")
        _, bikes = staging.call(a, "GET", "/api/bikes?date=" + DAY)
        avail = {x["id"]: x["available"] for x in bikes}
        if avail.get("gull") is not False:
            return Result(c["id"], "fail", "booked bike is still offered for %s" % DAY, {"bikes": bikes}, subject="GET /api/bikes")
        if not (avail.get("heron") and avail.get("tern")):
            return Result(c["id"], "fail", "booking one bike made others unavailable", {"bikes": bikes}, subject="GET /api/bikes")
        return Result(c["id"], "pass", "booking %s confirmed and the bike left the list for %s" % (b["id"], DAY), {"booking": b})


def c_confirmation(ctx, c):
    """Book -> exactly one confirmation in the outbox, addressed to the rider, naming the booking."""
    with app() as a:
        st, b = book(a)
        if st != 201:
            return Result(c["id"], "fail", "could not book (%s), so no confirmation to look for" % st, {"response": b})
        mail = a.files("outbox")
        mine = [m for m in mail if m.get("booking") == b["id"] and m.get("kind") == "confirmed"]
        if len(mine) != 1:
            return Result(c["id"], "fail", "booking %s saved but %d confirmations were queued (expected 1)" % (b["id"], len(mine)),
                          {"outbox": mail, "booking": b}, subject="outbox/")
        if mine[0].get("to") != RIDER["email"]:
            return Result(c["id"], "fail", "confirmation addressed to %r, not the rider" % mine[0].get("to"), {"mail": mine[0]}, subject="outbox/")
        return Result(c["id"], "pass", "confirmation for %s queued to the rider" % b["id"], {"mail": mine[0]})


def c_double(ctx, c):
    """Two riders, same bike, same day: the second is refused with 409 and only one booking exists."""
    with app() as a:
        s1, b1 = book(a)
        s2, b2 = book(a, email="second@example.test")
        _, second = staging.call(a, "GET", "/api/bookings?email=second@example.test")
        if s1 != 201:
            return Result(c["id"], "fail", "first booking failed (%s)" % s1, {"response": b1})
        if s2 != 409 or second:
            return Result(c["id"], "fail", "the same bike was booked twice for %s (second request returned %s)" % (DAY, s2),
                          {"first": b1, "second": b2}, subject="POST /api/bookings")
        return Result(c["id"], "pass", "second booking refused with 409", {"second": b2})


def c_cancel(ctx, c):
    """Cancel -> status cancelled -> the bike is offered again -> someone else can book it."""
    with app() as a:
        _, b = book(a)
        st, cancelled = staging.call(a, "POST", "/api/bookings/%s/cancel" % b.get("id"))
        if st != 200 or cancelled.get("status") != "cancelled":
            return Result(c["id"], "fail", "Cancel returned %s %s" % (st, cancelled), {"response": cancelled}, subject="POST /api/bookings/{id}/cancel")
        s2, b2 = book(a, email="second@example.test")
        if s2 != 201:
            return Result(c["id"], "fail", "bike still blocked after its booking was cancelled (%s)" % s2, {"response": b2}, subject="POST /api/bookings")
        return Result(c["id"], "pass", "cancelled %s and the bike was bookable again" % b["id"], {})


def c_mine(ctx, c):
    """My bookings shows this rider's bookings and nobody else's."""
    with app() as a:
        book(a)
        book(a, bike="heron")
        book(a, bike="tern", email="second@example.test")
        st, rows = staging.call(a, "GET", "/api/bookings?email=" + RIDER["email"].replace("@", "%40"))
        if st != 200 or sorted(r["bike"] for r in rows) != ["gull", "heron"]:
            return Result(c["id"], "fail", "My bookings returned %s" % ([r.get("bike") for r in rows] if isinstance(rows, list) else rows),
                          {"rows": rows}, subject="GET /api/bookings")
        return Result(c["id"], "pass", "2 of 3 bookings shown, the other rider's is not", {})


def c_home(ctx, c):
    with app() as a:
        r = probe.http_check(c["id"], a.base + "/", contains=["Harbor Bikes", 'data-a="search"'], max_ms=c.get("args", {}).get("max_ms", 800))
        r.subject, r.summary = "GET /", r.summary.replace(a.base, "")   # the staging port changes every run; keep it out of the record
        return r


def c_health(ctx, c):
    with app() as a:
        st, h = staging.call(a, "GET", "/healthz")
        ok = st == 200 and isinstance(h, dict) and h.get("ok") is True
        return Result(c["id"], "pass" if ok else "fail", "healthz %s, version %s" % (st, h.get("version") if isinstance(h, dict) else "?"), {"health": h}, subject="/healthz")


CHECKS = {"wiring": c_wiring, "book": c_book, "confirmation": c_confirmation, "double": c_double, "cancel": c_cancel, "mine": c_mine,
          "home": c_home, "health": c_health, "proof": generic.proof, "not_built": generic.not_built}
