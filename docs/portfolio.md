# Depending on another project: qualified ids and the portfolio index

An item can wait for an item in another Lodestar repo. The design and its reasons are in
[decision 0021](decisions/0021-project-qualified-ids-and-portfolio-index.md); this is the how-to.

## 1. Write the dependency

```yaml
# matrix/opportunities/OPP-0031.yaml
depends_on:
  - OPP-0007          # an item in this repo, as always
  - beta/OPP-0003     # an item in the project the index calls "beta"
```

`beta` is an alias, and it is public wherever this repo is. Use a neutral one (`alpha`, `beta`),
not the project's real name.

## 2. Write the index, outside the repo

```yaml
# ~/.lodestar/index.yaml
projects:
  - id: beta
    repo: git@example.com:team/beta.git
    path: /home/me/code/beta          # optional, for `lodestar report --index`
    matrix: { ref: main, dir: matrix/opportunities }   # optional, the defaults
```

Lodestar looks for it in this order: `--index FILE`, the `LODESTAR_INDEX` variable, then
`~/.lodestar/index.yaml`. Never commit it to a public repo. If the list of projects is private,
keep the file in a private repo or only on the machines that need it. Lodestar warns when the file
is inside the work tree and git does not ignore it.

`repo` is an https or ssh URL, the scp form (`host:path`) or an absolute local path. It holds no
password and no token: your own git access decides what can be read.

`matrix.ref` may name any branch, tag or commit, so whoever writes the index decides which branch
counts as the truth: an item that is `done` there meets the dependency even if it is still open on
the project's default branch.

## 3. What the commands do

| Command | With a qualified dependency |
|---|---|
| `lodestar validate` | Unknown project or unknown item: an error. No index, or a project that cannot be read: a warning, and the exit code does not change |
| `lodestar rank` | Shows `blocked:beta/OPP-0003 (not done)`, or the reason it could not be checked |
| `lodestar next`, `autonomy check select`, `dispatch` | Offer, pick or launch the item only when the dependency was read and is `done` |
| `lodestar report --index [FILE]` | Reports on every index entry that has a `path`, headed by its id |

Anything short of a dependency that was read and is `done` blocks the item: no index, a project
that cannot be reached, an item that does not exist, a file that is not a valid item (or one that
is too large to be one, or cannot be read). An index
named by `--index` or `LODESTAR_INDEX` that is missing or not valid is an error, not "no index".

No message prints a project's `repo` or `path`, or where the index is: only the project id and a
status. That holds for `report --index` too: when a project's bus or settings cannot be read, the
report says so (`bus unreachable`) without the git error, which would quote the remote's URL.

Another project is fetched into a temporary repo that is removed at once, never into this one,
wherever the command runs: inside a git hook or with `GIT_DIR` set, the read still goes to the
temporary repo. For that read Lodestar drops the `GIT_*` variables it inherited, except the ones
that say how to reach a remote (`GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_ASKPASS`,
`GIT_SSL_*`, `GIT_HTTP_*`), which config files git reads (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`,
`GIT_CONFIG_NOSYSTEM`) and `GIT_EXEC_PATH`. Config passed through `GIT_CONFIG_COUNT` or `git -c` is
not inherited: if access to the other repo needs a setting, put it in your git config or a
credential helper.

A matrix with no qualified dependency never looks for the index and behaves exactly as before.

## Agents
An agent session needs the index and read access to the other repo, or it sees the item as blocked.
Set `LODESTAR_INDEX` where agents run.

## Not the Observatory's portfolio file
`lodestar observatory --portfolio FILE` ([docs/observatory.md](observatory.md#your-other-projects-the-portfolio-file))
reads a different file: per-project totals for the sky. The two are separate.
