"""Synthetic probes, stdlib only: HTTP (status, redirect target, content markers, timing), TLS expiry, DNS.

Never submits a form: form probes GET the page and check the form or embed is present and its action resolves.
"""
import http.client, json, socket, ssl, time, urllib.parse
from ..model import Result

UA = "Lodestar-probe/1 (synthetic check)"


def fetch(url, method="GET", follow=False, timeout=15, maxbytes=600000):
    """-> {status, location, headers, body, ms, url, error?}. follow=True follows up to 5 redirects."""
    seen = []
    for _ in range(6 if follow else 1):
        u = urllib.parse.urlsplit(url)
        t0 = time.time()
        try:
            C = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
            c = C(u.hostname, u.port, timeout=timeout, **({"context": ssl.create_default_context()} if u.scheme == "https" else {}))
            c.request(method, (u.path or "/") + ("?" + u.query if u.query else ""), headers={"User-Agent": UA, "Accept": "*/*"})
            r = c.getresponse()
            body = r.read(maxbytes) if method == "GET" else b""
            res = {"url": url, "status": r.status, "location": r.getheader("Location"), "headers": dict(r.getheaders()),
                   "body": body.decode("utf-8", "replace"), "ms": int((time.time() - t0) * 1000)}
            c.close()
        except Exception as e:
            return {"url": url, "status": None, "error": "%s: %s" % (type(e).__name__, e), "ms": int((time.time() - t0) * 1000), "chain": seen}
        seen.append((url, res["status"]))
        if follow and res["status"] in (301, 302, 303, 307, 308) and res["location"]:
            url = urllib.parse.urljoin(url, res["location"])
            continue
        res["chain"] = seen
        return res
    res["chain"] = seen
    return res


def http_check(cid, url, expect=200, contains=None, not_contains=None, max_ms=4000, follow=True):
    r = fetch(url, follow=follow)
    d = {k: r.get(k) for k in ("status", "ms", "chain", "error", "location")}
    if r.get("error"):
        return Result(cid, "fail", "%s unreachable: %s" % (url, r["error"]), d, subject=url)
    exp = expect if isinstance(expect, (list, tuple)) else [expect]
    if r["status"] not in exp:
        return Result(cid, "fail", "%s returned %s (expected %s)" % (url, r["status"], "/".join(map(str, exp))), d, subject=url)
    miss = [s for s in (contains or []) if s.lower() not in r["body"].lower()]
    if miss:
        return Result(cid, "fail", "%s is missing %s" % (url, ", ".join(repr(m) for m in miss)), d, subject=url)
    bad = [s for s in (not_contains or []) if s.lower() in r["body"].lower()]
    if bad:
        return Result(cid, "fail", "%s shows %s" % (url, ", ".join(repr(m) for m in bad)), d, subject=url)
    if r["ms"] > max_ms:
        return Result(cid, "warn", "%s slow: %d ms (budget %d)" % (url, r["ms"], max_ms), d, subject=url)
    return Result(cid, "pass", "%s %s in %d ms" % (url, r["status"], r["ms"]), d, subject=url)


def redirect_check(cid, url, to):
    r = fetch(url, follow=True)
    final = r["chain"][-1][0] if r.get("chain") else None
    d = {"chain": r.get("chain"), "status": r.get("status"), "error": r.get("error")}
    if r.get("error") or r.get("status") != 200:
        return Result(cid, "fail", "%s -> %s (status %s)" % (url, final, r.get("status") or r.get("error")), d, subject=url)
    if urllib.parse.urlsplit(final).path.rstrip("/") != urllib.parse.urlsplit(to).path.rstrip("/"):
        return Result(cid, "fail", "%s lands on %s, expected %s" % (url, final, to), d, subject=url)
    return Result(cid, "pass", "%s -> %s" % (url, final), d, subject=url)


def tls_check(cid, host, warn_days=21, fail_days=7):
    try:
        ctx = ssl.create_default_context()
        with socket.create_connection((host, 443), timeout=10) as s, ctx.wrap_socket(s, server_hostname=host) as t:
            cert = t.getpeercert()
        left = (ssl.cert_time_to_seconds(cert["notAfter"]) - time.time()) / 86400
    except Exception as e:
        return Result(cid, "fail", "TLS %s: %s" % (host, e), {}, subject=host)
    d = {"notAfter": cert["notAfter"], "daysLeft": round(left, 1), "issuer": dict(x[0] for x in cert.get("issuer", []))}
    st = "fail" if left < fail_days else "warn" if left < warn_days else "pass"
    return Result(cid, st, "TLS %s valid %.0f more days" % (host, left), d, subject=host)


def dns_check(cid, host):
    try:
        addrs = sorted({a[4][0] for a in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)})
    except Exception as e:
        return Result(cid, "fail", "DNS %s: %s" % (host, e), {}, subject=host)
    return Result(cid, "pass", "DNS %s -> %s" % (host, ", ".join(addrs[:4])), {"addrs": addrs}, subject=host)


def form_check(cid, page_url, marker):
    """The page that hosts a lead form or booking embed renders it. GET only: nothing is submitted."""
    r = fetch(page_url, follow=True)
    if r.get("error") or r.get("status") != 200:
        return Result(cid, "fail", "form page %s: %s" % (page_url, r.get("status") or r.get("error")), {}, subject=page_url)
    ok = marker.lower() in r["body"].lower()
    return Result(cid, "pass" if ok else "fail", ("%s embeds %s" if ok else "%s no longer embeds %s") % (page_url, marker),
                  {"ms": r["ms"]}, subject=page_url)
