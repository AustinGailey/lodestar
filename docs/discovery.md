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
| `--list-partial` | Name the repositories that were not read whole (see below). Without it the output holds counts only |

| Exit code | Meaning |
|---|---|
| `0` | Every repository was read whole and written |
| `1` | It failed and nothing was written |
| `2` | Partial: written, but some reads failed or were cut short. Nothing stored before was lost. Run it again |

A scheduled job should treat `2` as "run again", not as success.

The command prints counts only (unless `--list-partial` asks for names). What it found is in the database, not in the repo, not on the bus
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

## Unknown is not empty

A repository's inventory has four parts: its details (what the repository list says about it), and
three that are read after the list: languages, files (CI and deploy configs come from the file
list) and code owners. A part is **unknown** when its read failed (a network error, a server error,
a refused read, a renamed repository), when the answer was not understood (a field that is missing,
`null` where a value must be, or of the wrong type) or when the tool cut the file list short. An
unknown part is never treated as "there is nothing":

```mermaid
flowchart TD
  R["Read one part of one repository"] --> Q{"Complete answer?"}
  Q -- "yes" --> W["Write what it says<br/>remove what it no longer shows"]
  Q -- "no: failed, not understood or cut short" --> K["Keep the stored rows untouched<br/>add only what was positively seen"]
  K --> P["Report the repository<br/>exit 2"]
```

| The part | When it is unknown, in the database |
|---|---|
| Details | Each field the list did not give in a form that was understood (default branch, visibility, archived, fork, description, last push) keeps its stored value. Without a default branch no file can be read, so files and code owners are unknown too |
| Languages | The stored `languages` and `primary_language` stay (`null` if never read) |
| Files | No connection is removed and none is rewritten. A CI service or deploy tool that was seen in a cut-short list is added. Stored `ci` and `deploy` stay, plus what was seen |
| Code owners | The stored `codeowners` stays |

The repository's row says which parts are kept from an earlier run in `attrs->'unknown'`, with the
reasons in `attrs->'notes'`. The command reports how many repositories were partial, per part, and
exits `2`. A connection is removed only when the file list was read whole and no longer shows it.

Only a positive, complete answer means "nothing". For GitHub those are: an empty language report
(`{}`), a file list that says `truncated: false`, the `409` the file list answers for a repository
with no commits, and `null` for a description or a last push. Everything else is unknown: a
repository listed without a default branch, a file list without `truncated` or with an entry that
cannot be read, a language size that is not a number. A list entry that has no name at all cannot
be placed, so the list counts as failed and nothing is written.

Three things stop the inventory before anything is written (exit `1`): a failed repository list, a
refused token or a rate limit at any point, and a tool that cannot be reached for three repositories
in a row.

## What it writes

| Row | Table | `kind` |
|---|---|---|
| The organisation on the tool (`github:NAME`) | `systems` | `version-control` |
| The read-only feed on it | `connections` | `data-feed` |
| Each repository (`github:NAME/repo`), findings in `attrs` | `systems` | `repository` |
| Repository to its organisation | `connections` | `hosted-on` |
| Each CI service or deploy tool found (`ci:github-actions`, `deploy:docker`), one row however many repositories use it | `systems` | `ci`, `deploy` |
| Repository to each of those, with the files that show it | `connections` | `built-by`, `deployed-with` |

Running it again updates the same rows in one transaction. A repository's connection is removed only
when its file list was read whole and no longer shows it; rows from an earlier run are otherwise
kept ([unknown is not empty](#unknown-is-not-empty)). A repository that is gone from the tool keeps
its row with an old `last_seen_at`.

## Read-only, and how that is kept

- The interface (`src/discovery/vcs.ts`) has only read methods.
- The GitHub connector sends `GET` and nothing else, to `api.github.com` only, and does not follow
  redirects. A test hands it a recording transport and asserts that every request, on every path
  including the failures, is a `GET` without a body.
- The token comes from the environment. It is sent as a header and is not written to the database,
  the output or an error. Errors never repeat what the tool or the database answered. The read is
  not yet granted or recorded by the credential vault ([vault.md](vault.md) lists it as unaudited;
  OPP-0085 routes it), and `--token-env` cannot name the vault key.
- Tests use a synthetic fixture through an injected transport: no network, no token, no real
  organisation. Keep it that way, and keep made-up names in fixtures (`docs/privacy.md`).

## Adding a tool

1. Write `src/discovery/<tool>.ts`: a function that returns a `VersionControl` (list repositories,
   languages, file paths, read a file, and where the tool keeps its code owners file).
2. Add it to `VCS_TOOLS` in `src/discovery/tools.ts` with the name of its token variable.

Nothing else changes: the inventory, the database writer and the command know only the interface.
The tests prove it with a second, made-up tool that goes through the same code.
