# Discovery: the version-control feed

Discovery's first feed reads an organisation's repositories from a version control tool and writes
what it finds to the local database as **Systems** and **Connections**. It only reads. GitHub is the
first tool; it sits behind an interface, so another tool is one new file
([decision 0004](decisions/0004-vcs-connector-oracle-and-infrastructure.md),
[decision 0017](decisions/0017-systems-and-connections-shape.md)).

```mermaid
flowchart LR
  T["Version control tool<br/>GitHub first"] -- "GET only" --> I["VersionControl<br/>interface"]
  I --> D["Inventory<br/>languages, CI, code owners, deploy configs"]
  D --> DB[("Local embedded database<br/>systems, connections")]
```

```bash
export GITHUB_TOKEN=...   # a human sets a read-only token; it is never stored or printed
npx lodestar discover vcs --org NAME --embedded --data-dir .lodestar/db
```

| Flag | Meaning |
|---|---|
| `--org NAME` | The organisation to inventory |
| `--embedded --data-dir DIR` | Required. Results go to the embedded Postgres in that local folder and nowhere else (`.lodestar/` is ignored by git) |
| `--tool github` | Which tool. `github` is the default and, today, the only one |
| `--token-env NAME` | The environment variable that holds the token, when it is not `GITHUB_TOKEN`. A name, never a value |

The command prints counts only. What it found is in the database, not in the repo, not on the bus
and not in the output. **It has not yet been run against a real organisation**: it was built and
tested on a synthetic fixture, and the assumptions about the GitHub API that could not be checked
are listed at the top of `src/discovery/github.ts` (OPP-0074 is the first live run).

## What it reads

| Per repository | From |
|---|---|
| Name, URL, default branch, visibility, archived, fork, description, last push | The repository list |
| Languages, in bytes, and the largest one | The tool's language report |
| CI | File paths: GitHub Actions, GitLab CI, CircleCI, Jenkins, Azure Pipelines, Bitbucket Pipelines, Travis CI, Buildkite |
| Deploy configs | File paths: Dockerfile, Docker Compose, Helm, Kustomize, Terraform, Pulumi, Serverless Framework, Vercel, Netlify, Fly.io, Render, Procfile, Cloudflare Workers, Firebase |
| Code owners | The file where the tool looks for it: its path, how many rules, the distinct owners |

A read that fails for one repository (for example, the token may not read its languages) is noted
on that repository and the inventory goes on. A refused token or a rate limit stops it, and nothing
is written.

## What it writes

| Row | Table | `kind` |
|---|---|---|
| The organisation on the tool (`github:NAME`) | `systems` | `version-control` |
| The read-only feed on it | `connections` | `data-feed` |
| Each repository (`github:NAME/repo`), findings in `attrs` | `systems` | `repository` |
| Repository to its organisation | `connections` | `hosted-on` |
| Each CI service or deploy tool found (`ci:github-actions`, `deploy:docker`), one row however many repositories use it | `systems` | `ci`, `deploy` |
| Repository to each of those, with the files that show it | `connections` | `built-by`, `deployed-with` |

Running it again updates the same rows in one transaction. A repository's connection that no longer
holds is removed. A repository that is gone from the tool keeps its row with an old `last_seen_at`.

## Read-only, and how that is kept

- The interface (`src/discovery/vcs.ts`) has only read methods.
- The GitHub connector sends `GET` and nothing else, to `api.github.com` only, and does not follow
  redirects. A test hands it a recording transport and asserts that every request, on every path
  including the failures, is a `GET` without a body.
- The token comes from the environment. It is sent as a header and is not written to the database,
  the output or an error. Errors never repeat what the tool answered.
- Tests use a synthetic fixture through an injected transport: no network, no token, no real
  organisation. Keep it that way, and keep made-up names in fixtures (`docs/privacy.md`).

## Adding a tool

1. Write `src/discovery/<tool>.ts`: a function that returns a `VersionControl` (list repositories,
   languages, file paths, read a file, and where the tool keeps its code owners file).
2. Add it to `VCS_TOOLS` in `src/discovery/tools.ts` with the name of its token variable.

Nothing else changes: the inventory, the database writer and the command know only the interface.
The tests prove it with a second, made-up tool that goes through the same code.
