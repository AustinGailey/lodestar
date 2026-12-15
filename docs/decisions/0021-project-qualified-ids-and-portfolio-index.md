# 0021: Project-qualified item ids, cross-repo `depends_on` and a portfolio index kept outside the repo

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0048
- **Decided by:** the builder's plan, approved with eight binding conditions by an independent
  reviewer on the bus. The conditions are part of this record.

## Context
Each repo on Lodestar was an island: its own bus, its own item ids, and no way for an item in one
project to wait for a feature in another. Work could start on something whose real blocker lived
in another repo, and nothing said so. The owner of several projects may also not want the list of
those projects, or where they live, to be public, even when one of the repos is.

## Decision

### The id format
- An item's own `id:` stays `OPP-NNNN`. Nothing changes on the bus, in branch names, in file
  names, in claims, in messages or in headings.
- A **qualified id** is a reference form only: `<project>/OPP-NNNN`, where `<project>` is a slug
  (`^[a-z0-9][a-z0-9-]{0,39}$`, the rule categories already use). Only `depends_on` accepts it.
- An unqualified dependency means "this repo" and is resolved exactly as before.
- The project slug written in `depends_on` is public wherever the repo is. Pick a neutral alias
  (`alpha`, `beta`), not the project's real name. The alias only has to match the index.

### The index format
One YAML file, read with a strict schema (unknown keys are refused):

```yaml
projects:
  - id: beta                      # the alias used in depends_on
    repo: git@example.com:team/beta.git   # where its matrix is fetched from
    path: /home/me/code/beta      # optional: a local checkout, used by `lodestar report --index`
    matrix: { ref: main, dir: matrix/opportunities }   # optional, these are the defaults
    bus: { branch: lodestar-bus }  # optional, recorded only: nothing reads another project's bus yet
```

Project ids are unique. The file holds no credentials: the user's own git access (credential
helper, ssh agent) decides what can be read.

### How a private index stays private
- **The index is never part of the repo.** It is found from outside it: `--index FILE`, then
  `LODESTAR_INDEX`, then `~/.lodestar/index.yaml`. No file in the repo points to it. Keep it in a
  private repo, or on the machines that need it.
- **Nothing prints an entry's `repo` or `path`, or where the index file is.** Every message names
  a project by its id and gives a status. A git error quotes the URL it failed on and the git
  helper's error quotes its arguments, so neither is ever passed on: a failed read is "project
  beta could not be read (unreachable)" and nothing more. A schema error names the field
  (`projects.0.repo`) and the reason, never the value. A test holds a failed resolve to that, on
  stdout and stderr.
- **`report --index` keeps to the same rule.** A project that came from the index is read
  through the same code as any other, whose warnings repeat git and file errors. For such a
  project nothing of that text is passed on: a warning is kept only when the whole of it matches a
  fixed form (a count of malformed records, say), "bus unreachable" stands for a bus that could
  not be read, and anything else becomes a status with no detail. An error while reading the
  project is "project beta could not be read". Tests hold both, on stdout, stderr and in `--json`.
- **A warning is printed when the index file sits inside the work tree and git does not ignore
  it**, because one `git add .` would publish it.
- **Another project's objects never enter this repo.** Each project is fetched into a throwaway
  bare repo in the temp dir, which is removed before the command returns. A read-only command
  writes no refs here, and a private project leaves nothing in a public clone.
- **The fetch is pinned to that throwaway repo, whatever the environment says.** `GIT_DIR` and
  its relatives outrank the working directory, and git sets them for hooks (always so in a linked
  work tree), so an inherited one would send the fetch into the current repo and mark it shallow.
  Every git command of the read therefore runs with `GIT_DIR` set to the throwaway repo and with
  an environment from which all `GIT_*` variables are dropped except an allowlist: `GIT_SSH`,
  `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_ASKPASS`, `GIT_SSL_*` and `GIT_HTTP_*` (how the user
  reaches and authenticates to a remote), `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` and
  `GIT_CONFIG_NOSYSTEM` (which user and system config file is read: credential helpers, proxies
  and CA bundles live there, and a config file cannot move a repository), and `GIT_EXEC_PATH`
  (the git installation). An allowlist rather than a list of what to drop, so that a location
  variable a later git adds is dropped too. What goes: every variable that says where a
  repository, its objects, its index or its refs are (`GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`,
  `GIT_NAMESPACE`, `GIT_CEILING_DIRECTORIES`, `GIT_SHALLOW_FILE` and the rest); config injected
  for one command (`GIT_CONFIG`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT` with its keys and
  values), because it was meant for some other git command and can carry anything;
  `GIT_ALLOW_PROTOCOL`, which outranks the `protocol.*.allow=never` the fetch passes;
  `GIT_TEMPLATE_DIR`; and the `GIT_TRACE*` family, which could write the URL to a file. The cost:
  access that depends on per-command config in the environment reads as `unreachable`, which
  blocks. A credential helper or the user's config file is the way to give access. Tests run
  `validate` and `rank` with `GIT_DIR` naming the current repo, and from a hook in a linked work
  tree, and hold the current repo's refs, object count and `shallow` file unchanged.

### Resolution, failing closed
For each distinct qualified dependency, the project's `matrix.ref` is fetched once (shallow) and
`<dir>/OPP-NNNN.yaml` is read and parsed with the item schema. Each dependency gets one status:

| Status | Meaning | Ready? | `validate` |
|---|---|---|---|
| `done` | the item was read, is a valid item with that id, and is `done` | yes | ok |
| `open` | it exists and is not done | no | error only if the depending item is itself `done` |
| `unknown-project` | the index does not list the project | no | error |
| `unknown-item` | the project has no such item file | no | error |
| `invalid` | the file does not parse, is not an item, carries another id, is larger than 1 MiB or cannot be read | no | warning |
| `unreachable` | the project could not be read | no | warning |
| `no-index` | there is no index at all | no | warning |
| `bad-index` | an index was named or found and could not be used | no | error |

- **Only a resolved `done` meets a qualified dependency.** `readiness()` takes an optional map of
  these statuses. A caller that passes no map (the graph, the Observatory, the issue mirror, the
  report) shows the item as blocked. No caller can show it as ready.
- `rank`, `next`, `autonomy check select` and `dispatch` resolve and pass the map, so an item
  whose cross-repo dependency is not done is never offered, picked or launched. `rank` shows why:
  `blocked:beta/OPP-0003 (unreachable)`.
- **`validate` needs the index to check a qualified dependency.** With it, an unknown project and
  an unknown item are errors (exit 1). Without one, each qualified dependency gets a warning and
  the exit code is unchanged, so a repo whose CI has no index still passes its check, and its
  items stay blocked. An unreachable project is a warning for the same reason: a network failure
  must not turn the check red, and it still cannot release work.
- **"No index" means only that the default file is absent.** An index named by `--index` or
  `LODESTAR_INDEX` that is missing or does not pass the schema is an error in `validate` and blocks
  readiness. There is no silent fallback. A default file that exists and is broken is an error too.
- **A matrix with no qualified dependency does nothing new.** It never looks for the index and runs
  no git command for this feature, so every existing command behaves as before. A test asserts that
  no fetch happens.

### The fetch is hardened twice: in the schema and at the call
- `repo` must be an https URL, an ssh URL, the scp form (`host:path`) or an absolute local path.
  Refused: a leading `-`, any `::` (git's `ext::` and `fd::` transports run commands), whitespace
  and control characters, a URL with a password, an https URL with a user name (how a token is
  usually passed), and a URL with a query or a fragment.
- `matrix.ref` is a plain branch or tag name (no leading `-`, no `..`). `matrix.dir` is relative,
  with no `..`.
- git runs through the existing `git()` helper (no shell) as
  `git -c protocol.ext.allow=never -c protocol.fd.allow=never fetch --quiet --no-tags
  --no-recurse-submodules --depth 1 -- <repo> <ref>`, with `GIT_TERMINAL_PROMPT=0`, ssh in batch
  mode and a 30 second timeout. The same checks run again just before the call, so an entry built
  any other way cannot reach git either.

### The database
`opportunity_deps.depends_on` had a foreign key to `opportunities (id)`; an item of another project
has no row. Migration `0004_cross_repo_deps.sql` drops that key, keeps the column and adds a format
CHECK for both id forms. `opportunity_deps_no_self` stays. The tables are a derived copy
(decision 0015) and `db import` validates every file in code before it writes, so it still refuses
a dependency on an unknown item of this repo.

### `lodestar report --index`
`lodestar report --index [FILE]` takes its project list from the index entries that have a local
`path`, heads each project by its index id, and names the entries without a path as skipped (by
id). Paths given on the command line still win. Without `--index`, `report` never reads the index.

## Not the Observatory's portfolio file
The Observatory already has a "portfolio file" (`--portfolio`, `LODESTAR_PORTFOLIO`, decision
0010): a JSON file of per-project totals for the sky. This index is a different file with a
different job, and reuses neither the flag nor the variable. They are not merged here.

## Consequences
- An agent session without the index, or without git access to the other repo, sees an item with
  a cross-repo dependency as blocked for good. That is the safe side. The human provisions
  `LODESTAR_INDEX` (and access) where agents run.
- Each command that resolves pays one shallow fetch per referenced project. There is no cache.
- A `repo` that is a local path reads that checkout's own ref, which can be behind its remote. A
  URL is the better choice.
- The database no longer enforces that a local dependency has a row; the importer does.

## Not in this decision
Qualified ids on the bus, in claims, messages, branches or headings. Cross-repo cycle detection and
transitive readiness (the other project's own dependencies are its business). Reading another
project's bus. Drawing cross-repo dependencies in `graph` and the Observatory (they show the item
as blocked). A cache.
