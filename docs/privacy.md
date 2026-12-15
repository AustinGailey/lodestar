# Privacy guard: private names stay out of a public repo

A Lodestar repo records a lot in the open: the backlog, decisions, agent messages, pull requests.
When the repo is public and its owner also runs private work (a product before launch, a client,
a partner, a private repository), one sentence such as "he wants to try it on *Product X*" puts a
private name in public history for good. The privacy guard catches that before it merges.

```bash
npx lodestar privacy check                               # tracked files and their paths
npx lodestar privacy check --commits origin/main..HEAD   # and the messages of your commits
npx lodestar privacy check --bus                         # and every file on the bus branch
echo "$TITLE" | npx lodestar privacy check --stdin "pull request text"
```

It exits 1 when a name from your list appears, and prints where (`docs/guide.md:12`,
`commit 1a2b3c4:3`, `bus:messages/...:9`) but never the name or the text of the line, so a public
CI log does not repeat the leak. When a path itself holds a name, that part of the path is printed as `***`.
`--count-only` prints how many places and not where. `--repo DIR` checks another checkout
without running from inside it. Exit 0 means clean. Exit 2 means the check could not run:
the list is broken, or missing when you passed `--require`, or git could not read the range.

## The list lives outside the repo

A list of private names in a public repo would be the leak. So would a list of hashes: short
names are quick to guess. The guard reads the list from two places and uses both when both exist:

| Where | Use it for |
|---|---|
| `LODESTAR_PRIVATE_NAMES` environment variable | CI (a repository secret) and cloud agent sessions |
| `~/.lodestar/private-names` file (or the file `LODESTAR_PRIVATE_NAMES_FILE` points to) | your own machine |

One name per line, or several separated by commas. Lines that start with `#` are comments.

How names match:

- Case does not matter, and neither does how the words are joined: the entry `AcmeRocket` matches
  "Acme Rocket", "acme-rocket", "acme_rocket" and "acmerocket".
- Only whole words match: the entry `ork` matches "the ORK team" and not "fork". That also
  means a name glued to more letters or digits is missed: the entry `AcmeRocket` does not match
  "AcmeRockets" or "useAcmeRocketClient". Words are split where the entry splits them: `ABCorp`
  is one word and does not match "AB Corp"; write `AB Corp`.
- A name wrapped over two lines is found. Letters of any script work, accents and combining
  marks included (text is compared in Unicode NFC form).
- An entry written `/like this/` on its own line is a regular expression, for anything the rules
  above miss (for example `/acmerocket\w*/`).
- An entry with no letters or digits, or a regular expression that does not compile, stops the
  check with exit 2 instead of being skipped.

List every form that would identify the private thing: the product name, the private repository's
name, the client's or partner's name, a private domain. Leave out words that are also ordinary
words in your repo, or the check will fail on them.

With no list the command checks nothing, says so and exits 0, so forks and new adopters are not
blocked. Add `--require` where a missing list should be an error.

## In CI

`.github/workflows/privacy.yml` runs the check on every pull request (files, the PR's commit
messages, and its title and description, which become the squash commit) and on every push to
`main`. To turn it on, add the list as a repository secret named `LODESTAR_PRIVATE_NAMES`
(Settings, Secrets and variables, Actions). Until the secret exists the job passes with a note.

The secret reaches pull requests from branches of the repository itself, which is where agents
and collaborators work. GitHub does not pass secrets to a pull request from a fork, so that run
checks nothing and passes; the push to `main` after it merges is checked, so read a fork's
diff for names before you merge it. The workflow uses the plain `pull_request` trigger because
GitHub blocks `pull_request_target` on public repositories by default.

The checker comes from `main` and reads the pull request as data, so a pull request cannot
break its own check by accident. Anyone who can push a branch to the repository can already
change the workflow, so treat the list as something collaborators could read.

## For agents

- Never write the name of a private project, client, partner or private repository in a tracked
  file, commit message, pull request, bus message or claim note. Say "his first product", "a
  client", "a private repo". When quoting the human, replace the name in square brackets.
- Run `npx lodestar privacy check --commits origin/main..HEAD` before you push when a list is
  configured in your session.
- A reviewer treats a private name anywhere in a PR as blocking.

## What it does not do

- It finds names on the list and nothing else. It does not recognise personal data, secrets or
  tokens.
- Binary files and files over 2 MB are checked by their path only; the run says how many.
- It reads the present, not the past. A name that was merged and later replaced is still in git
  history, and in the edit history of a pull request. Removing it from history means rewriting
  history and force-pushing, which is the repo owner's call.
- The bus branch is checked only when asked (`--bus`), because bus files are written by the CLI
  and are not edited afterwards.
