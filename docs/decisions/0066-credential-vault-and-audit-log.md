# 0066: Credential vault and audit log: AES-256-GCM rows, grants per connector scope, an unkeyed hash chain checked against an anchor

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0016
- **Decided by:** the builder (builder-b016) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with ten binding conditions and picked both open choices (key from the
  environment only; `audit verify` prints the head and takes `--expect`). The plan check was `auto`
  at the autopilot level, so no human decided this. A human can veto it.
- **Number:** 0017 was taken by an open pull request when this was written; 0018 and 0019 are left
  free for other open work.

## Context
Discovery starts by asking for credentials and network access. Before that, secrets must not be
readable at rest, an agent must get only what its scopes allow, and every use must leave a record.
Decision 0016 gave the seam: one dispatcher that asks a `Governance` policy before every tool call
and tells it after. The channel and posting adapters read tokens straight from the environment.

## Decision
- **Secrets are rows in the embedded database, encrypted with AES-256-GCM from `node:crypto`.** A
  fresh random 96-bit nonce per write, a 16-byte tag set explicitly on cipher and decipher and
  checked before anything is returned. No new dependency and no cryptography of our own.
- **The associated data binds the row to its place:** the JSON array
  `["lodestar-vault", format, connector, name, scope, key_id]`. A JSON array is unambiguous where a
  joined string is not. Editing any of those columns makes the row unreadable.
- **The key comes from `LODESTAR_VAULT_KEY` only:** strictly decoded base64 (encode again and
  compare), exactly 32 bytes. `KeyProvider` is a hook for an OS keychain; no provider ships.
  No key, no vault: no fallback and no key derived from a password.
- **Deny by default.** A secret belongs to a connector and a scope. `vault_grants` says which agent
  may use which `connector:scope`; no row means no release. A connector skill names its connector
  and scope in its manifest, and `PersistentAudit` denies it without the grant.
- **Fail closed on the record.** The audit row for a release is written before the value is handed
  over. If the row cannot be written, nothing is released. In the dispatcher, a result whose row
  cannot be written is withheld (decision 0016).
- **The audit log is an insert-only table with a hash chain.** `hash = SHA-256(JSON array of the
  row's fields, seq and prev_hash included)`, a fixed genesis hash, `seq` as primary key, a unique
  `prev_hash`. Triggers reject `UPDATE`, `DELETE` and `TRUNCATE`. Appends take an explicit table
  lock: a transaction alone does not serialise writers.
- **The chain is unkeyed, and the documents say what that means.** `verify()` alone catches an
  inconsistent edit. A rewrite with every later hash recomputed, a cut tail and a replaced log all
  pass it. They are caught only against a head recorded elsewhere: `lodestar audit verify` prints
  `SEQ:HASH` and `--expect SEQ:HASH` checks it. A keyed chain (an HMAC under the vault key) was not
  chosen: it would add a second use for the encryption key, and anyone who holds the key could
  still rewrite the log. An anchor outside the database is what answers the threat.
- **Rows hold status only:** who, connector, scope, tool, `ok`/`denied`/`error`. No input, result,
  error text, denial reason or URL. A tool name outside the Buddy's skills is recorded as
  `(unknown tool)`, because that name is the model's text.
- **Agent id, connector and scope never come from a model.** The agent id is a required argument
  from whoever starts the run or the command; the connector and scope come from the skill's
  manifest or the adapter's code (`docs/vault.md` has the table).
- **Adapters take credentials through one helper.** `credential(ctx, ...)` in
  `src/vault/credential.ts` serves the channel adapters, the posting adapters and the docs
  connectors (`notion:read`, `confluence:read`). Ten calls that use a version-control token still read the
  environment directly, with no grant and no row: `review gate-all`, `branches prune` and
  `issues sync` (`src/cli.ts`), the dashboard's merge action (`src/warroom/commands.ts`), the
  dashboard's pull request list (`src/warroom/sources.ts`), `discover vcs`
  (`src/discovery/cli.ts`), `steer pull`, verified-mode evidence (`autonomy check`) and steering
  by reply (`steer`) in `src/cli.ts`, and the dispatch sweep's steering read
  (`src/dispatch/dispatch.ts`). The first four and `steer pull` write. OPP-0085 routes all ten
  through the helper;
  `docs/vault.md` lists them and a test fails when a credential read outside the helper is not in
  that list. The helper holds the one guard that
  refuses the vault key's variable name, in any letter case, and any name with a control
  character; `discover vcs` calls that guard directly until it is routed. With a vault
  open it checks the grant and writes the row, for a vault value and for an environment value
  alike. With no database it reads the environment as before, and that path is not audited and is
  not called audited anywhere.
- **Migration 0007.** 0004 and 0005 were on main and 0006 was taken by the version-control Discovery connector, now on main too.

## Consequences
- The vault's database folder is the first one that cannot be rebuilt from files. It is kept apart
  from the matrix copy (`LODESTAR_VAULT_DIR`).
- Migrations apply in name order and the runner refuses a new file that sorts before an applied
  one. A database that has applied 0007 will refuse a lower number that lands later. Whoever merges
  second renumbers, or lower numbers merge first.
- With `LODESTAR_VAULT_DIR` set, `channels check` and `posts run` need a grant per connector scope
  for the agent that runs them. That is a behaviour change, on purpose, and only when it is set.
- The embedded engine has one writer process per folder. The table lock is for a server engine,
  where it is the thing that keeps the chain single.
- Detecting a rewrite depends on a human recording the head. OPP-0080 would post it to the bus.
- Key rotation and a keychain provider are not built (OPP-0081); `key_id` is stored and bound so
  that they can be.

## Alternatives not taken
- **Environment variables only, no vault.** Nothing to build, and nothing at rest to steal, but no
  scopes, no record, and every process sees every credential.
- **A hosted secret manager.** Right for a deployed service; a dependency and a network call for a
  tool that today runs on one machine with an embedded database.
- **A key derived from a passphrase.** Weaker than random bytes and one more thing to get wrong.
- **An HMAC-keyed chain.** See above.
