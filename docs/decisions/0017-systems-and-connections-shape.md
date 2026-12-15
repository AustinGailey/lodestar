# 0017: Systems and Connections get their first shape from the version-control feed

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0018
- **Decided by:** the builder (builder-b018). OPP-0018 is an `autonomous` item, so no plan check ran
  and no human decided this; an independent reviewer sees it in the pull request and a human can
  veto it.

## Context
Decision 0015 left `systems` and `connections` as stubs (id, name, `attrs`, timestamps) for later
items to shape. OPP-0018, the first Discovery feed, has to write both. Decision 0004 asks that
GitHub be replaceable by any version control tool. Nothing so far said what a Connection is.

## Decision
- **A system is something the company runs or relies on.** `systems.kind` is one of
  `version-control` (an organisation on a tool), `repository`, `ci`, `deploy`, `other`. New columns:
  `kind`, `source` (which feed reported it), `external_id` (what the source calls it), `url`,
  `last_seen_at`. What differs per tool stays in `attrs`.
- **A connection is a directed link that starts at one system.** `connections.kind` is one of
  `data-feed` (the read-only feed Discovery holds on that system, no target), `hosted-on`,
  `built-by`, `deployed-with`, `other`. New columns: `kind`, `target_system_id`, `source`,
  `last_seen_at`. The existing chain is kept: `sot_docs.connection_id` can point at the `data-feed`
  connection a document came through.
- **CI services and deploy tools are systems of their own, shared.** `ci:github-actions` is one row
  however many repositories, organisations or tools use it, so "what is built by X" is one join.
  A feed creates such a row and afterwards only refreshes `last_seen_at`; it does not overwrite its
  `attrs`.
- **Names carry the source:** `github:org`, `github:org/repo`. Two tools never collide on the
  existing `UNIQUE (name)`.
- **A feed owns what it wrote and nothing else.** A rerun updates its rows, removes a repository's
  connections with the same `source` that no longer hold, and leaves rows written by hand or by
  another feed. A repository gone from the tool keeps its row with an old `last_seen_at`; nothing
  is deleted from `systems`.
- **Unknown is not empty.** A read that failed or was cut short says nothing about what is there.
  For that part of that repository the feed keeps what it stored before (no delete, no overwrite),
  adds only what it positively saw, lists the part in `attrs.unknown`, and the command exits 2. A
  connection is removed only on a complete read that no longer shows it. A connector must throw
  for anything but a complete answer; "nothing" is returned only when the tool said so.
- **The tool sits behind `VersionControl` (`src/discovery/vcs.ts`), and the interface is small and
  about files.** List repositories, languages, file paths, read a file, plus where the tool keeps a
  code owners file. CI and deploy detection work on file paths in tool-neutral code, so a new tool
  gets them without writing any. The inventory and the database writer take the interface; only
  `tools.ts` names an implementation.
- **Kind lists are written by hand in SQL and checked against the code by a test**, as decision 0015
  does for the matrix enums.
- **Results stay local.** The command writes only to the embedded database in a local folder and
  prints counts. It has no option to write the inventory to the repo or the bus.

## Consequences
- Owners from a code owners file are stored on the repository (`attrs.codeowners`), not as systems
  or people. A people or teams model is a later item.
- Detection by file path can be wrong both ways: a Dockerfile that nothing deploys, a deploy done by
  a script with no recognisable file. The evidence files are kept on the connection so a reader can
  judge.
- One request per repository for the file list, one for languages, one more when there is a code
  owners file, in sequence. Slow for a very large organisation, and well inside a rate limit.
- A new kind is a new migration that replaces the CHECK constraint.

## Not done here
- A live run. The connector was built and tested on a synthetic fixture only; GitHub's documentation
  could not be reached from the build session, and the unchecked assumptions are listed at the top
  of `src/discovery/github.ts` (OPP-0074).
- A second real tool, user accounts (only organisations), repository contents beyond the code
  owners file, Source of Truth documents from the inventory, and anything that reads the database
  to decide something.
