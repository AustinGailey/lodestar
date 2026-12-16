# The database: a Postgres copy of the matrix

The Opportunity Matrix is YAML on `main`, and that does not change: files are the source of truth
and they change by pull request. The database is a **derived copy** for queries the files are bad
at (the dependency graph in SQL, and later document search with vectors). It can be thrown away
and rebuilt from the files at any time. Why it is built this way:
[decision 0015](decisions/0015-source-of-truth-database.md).

```bash
npx lodestar db check   --embedded                      # build it in memory from the files and prove the round trip
npx lodestar db migrate --embedded --data-dir .lodestar/db   # apply db/migrations to a local database folder
npx lodestar db import  --embedded --data-dir .lodestar/db   # make it mirror matrix/opportunities
npx lodestar db export  --embedded --data-dir .lodestar/db --out /tmp/matrix   # write the files back, byte for byte
```

`--embedded` is required. Postgres runs inside the CLI process (PGlite with pgvector): no server,
no port, no network. There is no connection string and no `DATABASE_URL`; these commands cannot
reach a hosted database. Without `--data-dir` the database is in memory, is built from the files
first and is gone when the command ends. With it, the database lives in that local folder
(`.lodestar/` is ignored by git). Every command applies pending migrations first.

## What is in it

| Table | What it holds |
|---|---|
| `opportunities` | One row per file: typed columns (`status`, `pillar`, `due`, ...), `scores`, `rationale` and `actuals` as jsonb, the parsed file as written (`doc`), and the file's bytes (`raw`, `raw_sha256`) |
| `opportunity_deps` | `depends_on` as rows, in the order written |
| `sot_docs` | Source of Truth documents with a nullable `embedding vector(1536)` and an HNSW index. Filled by `lodestar docs import` ([docs-connector.md](docs-connector.md)), which records where each document came from; nothing computes embeddings yet |
| `doc_flags` | Candidates for a human to look at among imported documents: possibly stale, possible conflict, possible duplicate |
| `systems`, `connections` | What Discovery finds ([discovery.md](discovery.md)): a system has a `kind` (`version-control`, `repository`, `ci`, `deploy`), a `source` and an `external_id`; a connection is a directed link from one system (`data-feed`, `hosted-on`, `built-by`, `deployed-with`). Filled only by `lodestar discover`, never from the matrix |
| `skills`, `automations`, `runs` | Stubs for the rest of the chain: id, name, `attrs`, timestamps, foreign keys |
| `vault_secrets`, `vault_grants`, `audit_log` | The credential vault and the audit log ([vault](vault.md)). Not derived from files: keep them in a database folder of their own, which cannot be thrown away and rebuilt |
| `schema_migrations` | Which migration files were applied, with their checksums |

## Import, export, check

- **Import** validates every file with the rules of `lodestar validate` and then writes in one
  transaction. A bad file means nothing is written. Files that are gone are removed from the
  database: it mirrors the folder.
- **Export** writes each stored file under its own name with exactly the bytes that were
  imported, including CRLF line ends, comments and a missing final newline.
- **Check** exits 1 unless the database holds exactly the files in `matrix/opportunities` and
  every row's typed columns agree with its file.

## Migrations

Plain SQL in `db/migrations/NNNN_what_it_does.sql`, applied in name order, each in one
transaction. Forward only.

- Add a change as a **new** file with the next number. An applied file is never edited, not even
  a comment: the runner compares checksums and refuses.
- The enum lists in the CHECK constraints are written by hand. If you change `TYPES`, `PILLARS`,
  `THEATERS`, `STATUSES`, `AGENT_MODES` or `EFFORT_POINTS` in `src/matrix/schema.ts`, a test fails
  until a new migration replaces the constraint.
- The tests (`test/db.test.ts`) run inside `npm run check` on the embedded engine. Fixtures there
  are synthetic; keep them that way.

## The same tests on a real server

The `db-server` CI job runs the engine tests in `test/db.test.ts` a second time, on a real
PostgreSQL 19 server with pgvector 0.8.7 (the versions PGlite reports), so every migration is
proven on the real engine too ([decision 0027](decisions/0027-real-server-postgres-driver.md)).
This is for tests only: `lodestar db` still runs only with `--embedded` and has no way to reach a
server.

Without `LODESTAR_TEST_PG_URL` (the normal case, and `npm run check`), that second run is skipped
with a note. To run it on your machine, start the same pinned image, bound to loopback only:

```bash
docker run --rm -d --name lodestar-pg -e POSTGRES_PASSWORD=throwaway-local-only \
  -p 127.0.0.1:5432:5432 \
  pgvector/pgvector:0.8.7-pg19@sha256:89879f41d564f67b0c1462a491d16fcbc6de39ac10db17e7a4bba2138a5e0ba5
LODESTAR_TEST_PG_URL=postgres://postgres:throwaway-local-only@127.0.0.1:5432/postgres \
  node --import tsx --test test/db.test.ts
docker stop lodestar-pg
```

- The run creates its own database (`lodestar_test_<pid>_<random>`, C collation, from
  `template0`) on a separate connection, runs the tests in it and drops it with `WITH (FORCE)`
  afterwards, also when a test fails. Nothing else on the server is touched.
- The URL must reach this machine: the host is exactly `127.0.0.1`, `[::1]` or `localhost`
  (connected as 127.0.0.1), or a percent-encoded absolute socket folder
  (`postgres://user@%2Fvar%2Frun%2Fpostgresql/postgres`). User and database are required; a query
  string, a fragment or a host list is refused. Host, port, user, password and database are passed
  to the client explicitly, so the `PG*` environment variables never decide where or as whom it
  connects.
- The client is [`postgres`](https://github.com/porsager/postgres), an exact-pinned devDependency
  loaded by dynamic import, on one connection.
