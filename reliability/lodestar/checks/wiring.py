"""Static wiring, stdlib only: does the code say the chain exists?

For a page that follows three conventions (controls are `data-a="<action>"`, handlers are `actions.<name> = ...` or
`actions['<name>'] = ...`, server calls are `api("METHOD", "/path/{param}", ...)`) and a server that declares
`ROUTES = [("METHOD", "/path/{param}"), ...]`, this reads the source and answers, per control:

  - is there a handler for it? (a button with no handler is a dead button)
  - does every server call the handler makes match a declared route? (a handler that calls nothing that exists)

It proves the chain is written down. It does not prove any link of it runs; that is what real-path checks are for.
"""
import ast, os, re

CONTROL = re.compile(r"""data-a=["']([\w-]+)["']""")
HANDLER = re.compile(r"""^actions(?:\.([\w$]+)|\[['"]([\w-]+)['"]\])\s*=""", re.M)
API = re.compile(r"""\bapi\(\s*['"](GET|POST|PUT|PATCH|DELETE)['"]\s*,\s*['"]([^'"]+)['"]""")


def read(path):
    with open(path) as f:
        return f.read()


def controls(*sources):
    """every data-a value that appears in the page or in markup the page code renders."""
    out = []
    for s in sources:
        for m in CONTROL.finditer(s):
            if m.group(1) not in out:
                out.append(m.group(1))
    return out


def handlers(js):
    """{action: body text} for every `actions.x = ...` assignment (the body runs to the next assignment)."""
    marks = [(m.start(), m.group(1) or m.group(2)) for m in HANDLER.finditer(js)]
    out = {}
    for i, (pos, name) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(js)
        out[name] = js[pos:end]
    return out


def calls(body):
    return [(m.group(1), m.group(2)) for m in API.finditer(body)]


def routes(server_py):
    """the ROUTES table of a server module, read with ast (the module is never imported or run)."""
    for node in ast.parse(read(server_py)).body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", None) == "ROUTES" for t in node.targets):
            return [tuple(r) for r in ast.literal_eval(node.value)]
    return []


def scan(src):
    """-> {controls, handlers, routes, findings: {control: [problem, ...]}} for an app laid out as server.py + static/."""
    html, js = read(os.path.join(src, "static", "index.html")), read(os.path.join(src, "static", "app.js"))
    R = set(routes(os.path.join(src, "server.py")))
    H = handlers(js)
    C = controls(html, js)
    findings = {}
    for c in C:
        probs = []
        if c not in H:
            probs.append("no handler: nothing is assigned to actions.%s" % c)
        else:
            for method, path in calls(H[c]):
                if (method, path) not in R:
                    probs.append("handler calls %s %s, which the server does not declare" % (method, path))
        findings[c] = probs
    return {"controls": C, "handlers": sorted(H), "routes": sorted(R), "findings": findings,
            "orphans": sorted(h for h in H if h not in C)}
