# 0015: Source of Truth database: YAML on main stays canonical, Postgres is a derived copy

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0015
- **Decided by:** the builder's plan, approved with conditions by an independent reviewer on the
  bus (plan check `auto` at automation level autopilot). The conditions are part of this record.

## Context
The data model the project is heading for is a chain: Systems, Connections, Source of Truth
documents, Skills, Opportunities, Automations, Runs. Document search needs vectors. Until now the
only store was files: the Opportunity Matrix as YAML on `main`. OPP-0015 asks for a
migration-managed Postgres schema with pgvector, with the opportunity schema as its first slice,
and for opportunity files to import without loss.

## Decision
- **YAML on `main` is the source of truth. The database is a derived copy.** Opportunities change
  by pull request, as before. `lodestar db import` makes the tables mirror the files, and the
  database can be dropped and rebuilt at any time. Nothing reads the database to decide anything
  yet: `next`, `claim`, `validate` and the rest still read the files.
- **Lossless means the bytes.** Each row keeps the file's bytes (`raw bytea` and their SHA-256),
  the parsed file as written (`doc jsonb`) and typed columns for queries. Export writes the bytes
  back under the file's own name. `bytea` and not `text`, so that CRLF line ends, a missing final
  newline, comments, a byte order mark and any byte sequence come back identical. The tests run
  the round trip over every file in `matrix/opportunities` and over synthetic edge cases, and
  check that the typed columns equal what `loadMatrix` reads, so the columns cannot drift from the
  files unnoticed.
- **Import is all or nothing.** Every file is validated with the rules of `lodestar validate`
  first, then all writes happen in one transaction.
- **Migrations are plain SQL files run by a small in-repo runner.** `db/migrations/NNNN_name.sql`,
  applied in name order, each in one transaction with its row in `schema_migrations` (name and
  SHA-256). Forward only. The runner refuses to continue when an applied file was edited or
  removed, or when a new file sorts before an applied one. Chosen over a migration library
  because it adds no dependency, the SQL is what a reviewer reads, and the library considered
  needs a network driver that the embedded engine does not use.
- **Enum lists are written by hand in SQL and checked against the code.** Plain SQL cannot be
  generated from the const arrays in `src/matrix/schema.ts`, so the CHECK constraints list the
  values, and a test reads the constraints back from the catalog and compares them with `TYPES`,
  `PILLARS`, `THEATERS`, `STATUSES`, `AGENT_MODES` and `EFFORT_POINTS`. Changing an array
  therefore needs a new migration, and the failing test says so.
- **The only engine is embedded Postgres, in process.** `@electric-sql/pglite` **0.6.3** with
  `@electric-sql/pglite-pgvector` **0.1.3**, both Apache-2.0, both pinned to those exact versions
  (no caret), as devDependencies. PGlite 0.6.3 reports PostgreSQL 19.0; its pgvector is 0.8.7.
  There is no network driver in the repo and no `DATABASE_URL`: `lodestar db` runs only with
  `--embedded`, in memory or in a local folder given by `--data-dir`. Nothing in this change can
  reach a hosted database, and none was created or touched.
- **The engine is loaded by dynamic import** inside the `db` commands and the db tests only. Other
  commands and the rest of the test suite do not pay the WebAssembly start (about 1.5 s).
  `npm run check` is still the single CI command and `ci.yml` is unchanged.
- **pgvector: `sot_docs.embedding` is `vector(1536)`, nullable, with an HNSW index on cosine
  distance.** 1536 is a placeholder until an embedding model is chosen. It is under the 2000
  dimensions an HNSW index on `vector` can hold. Nothing computes embeddings yet. A different
  size is a new migration that rebuilds the column and the index. A test inserts synthetic
  vectors and gets the right nearest neighbours through the index.
- **The rest of the chain is stubs.** `systems`, `connections`, `skills`, `automations` and `runs`
  have an id, a name, a jsonb `attrs`, timestamps and the foreign keys along the chain. Later
  items give them real columns by migration.
- **Test data is synthetic.** Fixtures are made-up items written by the tests. No real account,
  customer data or private name is in them.

## Consequences
- One command, `npx lodestar db check --embedded`, proves on any machine, offline, that the schema
  applies and that every opportunity file survives the round trip.
- Two places now describe an opportunity: the zod schema and the SQL. A change to the schema that
  the SQL does not follow fails a test instead of drifting.
- Migrations are proven only on the embedded engine. It is real Postgres code compiled to
  WebAssembly, but it is single-connection, pre-1.0, and a newer major than hosted services run
  today. Before anything is hosted, the same tests must pass on a real server: that is OPP-0069.
- An applied migration can never be edited, including its comments. Fixes go in a new file.
- The pinned engine adds about 27 MB to `node_modules` and about ten seconds to one test file,
  which runs in parallel with the others.
- Exact pins mean engine upgrades are deliberate: a pull request that changes both versions
  together (the pgvector package names its PGlite version as an exact peer).

Later: the real-server driver and the `db-server` CI job are [decision 0027](0027-real-server-postgres-driver.md).

## Not done here
- A driver for a real Postgres server and a CI job that uses one (OPP-0069).
- Hosting or provisioning any database.
- Computing embeddings, a search query or an API over `sot_docs`.
- Making the CLI read from the database, or moving the bus to Postgres.
- Real columns for the stub tables. Auth and tenancy.
