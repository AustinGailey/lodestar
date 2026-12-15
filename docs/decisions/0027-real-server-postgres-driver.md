# 0027: A real-server Postgres driver for the db tests, and a CI job that runs them on PostgreSQL 19

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0069
- **Decided by:** the builder (builder-e1f3) proposed the design as the item's plan; the plan check
  passed with eleven binding conditions from the reviewer agent (reviewer-5a7d), which this record
  includes. A human can still veto it.
- **Follows:** [decision 0015](0015-source-of-truth-database.md), which said the migrations must
  pass on a real server before anything is hosted.

## Context
Decision 0015 made the embedded engine (PGlite 0.6.3, which reports PostgreSQL 19.0, with pgvector
0.8.7) the only engine. It is real Postgres code compiled to WebAssembly, but single-connection and
pre-1.0, so the migrations were proven only there. The `Db` interface in `src/db/engine.ts` (four
methods) was written so that a second implementation could be added.

## Decision
1. **Driver: [`postgres`](https://github.com/porsager/postgres) 4.3.0**, exact pin, a
   **devDependency** only (like PGlite: a normal install and every `lodestar` command go without
   it). It has no dependencies of its own and ships its own types, so the lockfile gains one entry
   (integrity checked against the registry). Chosen over `pg` + `@types/pg`, which bring six
   transitive packages with caret ranges. It is loaded by dynamic `import()` in `openServer` only;
   a test forbids a static import of `postgres` anywhere in `src/` and `bin/`.
2. **`openServer(url)` is a second `Db`**, with the same contract as the embedded one: one
   connection (`max: 1`, never recycled, because the tests rely on session settings); `query` with
   `$n` parameters; `exec` on the simple query protocol (several statements, as in a migration file);
   `transaction` refuses to nest and closes only at the root, as the PGlite wrapper does. Where the
   clients convert values differently the driver follows PGlite: a string given for a json/jsonb
   parameter is sent as it is (the importer passes JSON text), and int8 comes back as a number when
   it fits. No test assertion was changed for the real engine.
3. **Loopback only, checked before anything is loaded or opened (`parseServerUrl`).** The URL is
   `postgres://user[:password]@host[:port]/database`. The host must be exactly `127.0.0.1`, `[::1]`
   or `localhost`, which is connected as `127.0.0.1` so no name is looked up; or a percent-encoded
   absolute socket folder. Refused: other 127/8 addresses, numeric and IPv4-mapped forms, a
   trailing dot, any other spelling, a host list, an empty host, a relative or non-normal socket
   path, a missing user or database, whitespace, and any query string or fragment (libpq-style
   parameters such as `host`, `hostaddr`, `service` and `sslmode` can change where the connection
   goes). Errors never repeat the URL. Host, port, user, password and database, and every other
   setting the client would otherwise default from `PG*` environment variables (ssl, pool size,
   timeouts, application name, channel binding), are passed explicitly. Two client settings have
   no neutral value to pass, `target_session_attrs` and `require_auth`: from the environment they
   can only make the client refuse a server, never send it elsewhere. Server-less unit tests
   (`test/db-server-url.test.ts`) cover each refusal and show that hostile `PG*` variables change
   nothing.
4. **The test URL is `LODESTAR_TEST_PG_URL`, read in `test/` only.** The guard test forbids that
   name, `DATABASE_URL`, `PGHOST` and `process.env.PG` in `src/` and `bin/`. `lodestar db` stays
   `--embedded` only and has no server option; only `src/db/engine.ts` may mention `openServer` or
   load `postgres`.
5. **One test source, two engines.** The engine tests in `test/db.test.ts` run once on PGlite
   (always) and once on the server when the URL is set. The server run creates
   `lodestar_test_<pid>_<random>` from `template0` with `LOCALE 'C'` (PGlite sorts that way) on a
   separate admin connection, runs in it, and drops it `WITH (FORCE)` afterwards, also when a test
   or the setup fails. Nothing else on the server is touched. Tests that need no engine (the CLI,
   the dependency guard) run once.
6. **Unset URL: the server run is skipped with a note**, and `npm run check` behaves as before. The
   CI job sets `LODESTAR_TEST_PG_REQUIRED=1`, which turns a missing URL into a failure; an
   unreachable server fails the setup and so the job.
7. **CI job `db-server`** in `ci.yml`, on the same triggers as the other jobs (`pull_request`, push
   to `main`, manual; never `pull_request_target`), `contents: read`, `timeout-minutes: 15`,
   checkout with `persist-credentials: false`. Service image
   `pgvector/pgvector:0.8.7-pg19@sha256:89879f41d564f67b0c1462a491d16fcbc6de39ac10db17e7a4bba2138a5e0ba5`
   (plain `pg19` tags now carry pgvector 1.0.0, so the pgvector version is pinned too), published on
   the runner's loopback only, with a literal throwaway password and no secrets. A step checks that
   the server is major 19 and offers pgvector 0.8.7 before the tests run.
8. **Bumping the image.** When PGlite and its pgvector package are bumped (decision 0015), bump this
   image to the matching PostgreSQL major and pgvector version in the same pull request, pinned by
   the digest of the multi-arch index, and update the check step and `docs/database.md`.

## Consequences
- Every migration and the import/export round trip are proven on a real PostgreSQL 19 server on
  each pull request, not only on the embedded engine.
- A developer can run the same suite locally against the same pinned image (`docs/database.md`).
- The repo now contains a network driver. It is a devDependency, reachable only through a guard that
  refuses anything but this machine, and only from the tests.

## Not done here
- Any hosted or production database, a `DATABASE_URL` or a server option for `lodestar db`.
- Connection pooling, TLS, or a second PostgreSQL major in CI (a new item if wanted).
- Changes to applied migrations: none were needed.
