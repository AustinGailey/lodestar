# The credential vault and the audit log

Two things the Buddies need before they are handed a credential: a place where secrets are not
readable at rest, and a record of every use that can be checked later. Why it is built this way:
[decision 0066](decisions/0066-credential-vault-and-audit-log.md).

```bash
export LODESTAR_VAULT_DIR=.lodestar/vault            # a local folder; the embedded database lives there
export LODESTAR_VAULT_KEY="$(openssl rand -base64 32)"   # 32 random bytes; keep it in your secret store, not in a file here

printf '%s' "$TOKEN" | npx lodestar vault put linkedin LINKEDIN_ACCESS_TOKEN --scope read
npx lodestar vault list                              # connector, name, scope; never a value
npx lodestar vault grant builder-1a2b linkedin:read  # without a grant every release is denied
npx lodestar audit verify                            # prints: head SEQ:HASH
npx lodestar audit verify --expect 12:9f3c...        # proves the log still contains the head you wrote down
```

A human runs `vault put` and `vault grant`. Agents never create, read or store a real credential.

## What is stored

| Table | What it holds |
|---|---|
| `vault_secrets` | One row per secret: `connector`, `name`, `scope`, `key_id`, and the value as AES-256-GCM `nonce`, `ciphertext`, `tag` |
| `vault_grants` | Which agent may use which `connector:scope` |
| `audit_log` | One row per attempt: `seq`, `at`, `agent_id`, `connector`, `scope`, `tool`, `status`, `prev_hash`, `hash` |

The tables come from migration `0007_vault_and_audit.sql`. Unlike the matrix copy in
[the database](database.md), **this data cannot be rebuilt from files**: keep the vault in its own
folder, and do not throw that folder away.

## Encryption

- AES-256-GCM from `node:crypto`. No other cipher, no key derivation, nothing home-made.
- A fresh random 96-bit nonce for every write, an overwrite of the same secret included.
- A 16-byte tag, set explicitly on both sides and checked before any byte is returned.
- The associated data is the JSON array `["lodestar-vault", 1, connector, name, scope, key_id]`.
  JSON quotes each field, so two different rows never give the same bytes. A row whose
  `connector`, `name`, `scope` or `key_id` column is edited, or that is copied to another place,
  no longer decrypts.
- Every failure to decrypt is the same error with the same text, and returns nothing.

## The key

- `LODESTAR_VAULT_KEY`: exactly 32 bytes in standard base64 (44 characters with padding). The
  decoding is strict: the bytes are encoded again and compared, so a stray newline, a missing `=`
  or the URL-safe alphabet is refused. The refusal names the variable and never the value.
- `LODESTAR_VAULT_KEY_ID` (optional, default `env-1`) labels the key. It is stored with each row
  and bound into the associated data; it is never derived from the key.
- The environment is the only key source that ships. `KeyProvider` (`src/vault/crypto.ts`) is the
  hook an OS keychain would implement; none is built (OPP-0081).
- **Fail closed.** No key, a malformed key or a hook that returns anything but 32 bytes: the vault
  does not open. There is no fallback and no key derived from a password.
- Lose the key and every secret is lost. Enter them again under a new key.

## Scopes and grants: least privilege

A secret is kept for one connector and one scope (`linkedin` + `read`). An agent gets it only when
`vault_grants` holds exactly that agent, connector and scope. No row means denied. The check comes
before the lookup, so a denial says nothing about whether the secret exists.

`CredentialVault.withSecret(agentId, { connector, name, scope }, fn)` hands the value to `fn`. In
order: grant check, lookup, decrypt, **audit row**, then `fn`. If the row cannot be written the call
throws and the value goes nowhere. A denial, a missing secret and a failed decryption each leave a
row too.

## Where the agent id, connector and scope come from

Nothing is taken from a model or from a tool call's input.

| Field | Buddy tool calls (`PersistentAudit`) | Adapter credential reads (`credential`) |
|---|---|---|
| agent id | Required constructor argument, set by whoever starts the run: the session's bus agent id, or `buddy:<name>` | The bus agent id of whoever runs the command (`LODESTAR_AGENT` / `lodestar hello`), bound once by `vault.source(agentId)` |
| connector | The skill's manifest: `connector:` | The adapter's own name (`linkedin`, `instagram`, `facebook`, `webhook`), written in its code |
| scope | The skill's manifest: `scope:` | The kind of call, written in the adapter's code: `read` for a channel reading, `publish` for a post |

A skill with no `connector` in its manifest is recorded with the agent id and no connector or
scope. A tool name that is not one of the Buddy's skills is the model's own text, so it is recorded
as `(unknown tool)`.

## The audit log

`PersistentAudit` (`src/vault/audit.ts`) is a governance policy for the one dispatcher
([runtime](runtime.md)). The dispatcher reports every attempt once, so there is one row per
attempt: allowed, denied, bad input, unknown tool or failed. A connector skill also needs the
agent's grant before it runs. If a row cannot be written, the dispatcher withholds the result.

```ts
const log = new AuditLog(db);
const vault = await CredentialVault.open(db);
const governance = new PersistentAudit({
  log, agentId: 'buddy:scout', skills,
  policy: allowListPolicy(buddy.skills),
  granted: (agent, connector, scope) => vault.granted(agent, connector, scope),
});
await runBuddy({ buddy, skills, driver, prompt, governance });
```

A row holds who, what and how it ended (`ok`, `denied`, `error`). It never holds the input, the
result, an error text, a denial reason, a URL or a secret.

The vault writes rows of its own: `vault.read`, `env.read`, `vault.put`, `vault.rm`, `vault.grant`,
`vault.revoke`.

The table is insert only: database triggers reject `UPDATE`, `DELETE` and `TRUNCATE`. `seq` is the
primary key and is inside the hashed row; the first row follows a fixed genesis hash of 64 zeros;
`prev_hash` is unique, so two rows cannot follow the same row. Appends take an explicit table lock,
because a transaction alone lets two writers read the same head.

## Adapters

The channel adapters (`src/channels/linkedin.ts`, `meta.ts`), the posting adapters
(`src/publish/linkedin.ts`, the webhook in `adapters.ts`) and the docs connector
(`src/docs/notion.ts`, connector `notion`, scope `read`) get their token, URL and signing secret
from one helper, `credential(ctx, { connector, scope, name })`. A test greps `src/channels`,
`src/publish`, `src/runtime`, `src/vault` and `src/docs` for any other read; it does not cover the
rest of `src`. `name` is the environment variable name from the adapter's config or from
`--token-env`.

**What is and is not covered today**

Every place in `src` that takes a credential from the environment, and the command that uses it.

Through the helper, so granted and recorded when `LODESTAR_VAULT_DIR` is set:

| Credential | Command | What it does with it |
|---|---|---|
| The channel adapters' `token_env` (LinkedIn, Instagram, Facebook) | `channels check` | Reads |
| The LinkedIn posting adapter's `token_env` | `posts run` | Writes: it publishes |
| The webhook posting adapter's `url_env` and `secret_env` | `posts run` | Writes: it publishes |
| `NOTION_TOKEN`, or the variable `--token-env` names | `docs import` | Reads; one row per request sent |
| `CONFLUENCE_SITE`, `CONFLUENCE_EMAIL` and `CONFLUENCE_API_TOKEN`, or the variables `--site-env`, `--email-env` and `--token-env` name | `docs import --source confluence` | Reads; three rows (one per variable) per request sent, under the grant `confluence:read` |

**Not through the helper yet: no grant is checked and no row is written, with or without a vault.**
These ten read the environment directly. Five of them write.

<!-- unaudited-credential-reads:start (test/vault.test.ts holds this table equal to what src does) -->
| Credential | Command | Where | What it does with it |
|---|---|---|---|
| `GITHUB_TOKEN` | `review gate-all` | `src/cli.ts` | **Writes**: sets a commit status on the head of every open pull request, after listing them |
| `GITHUB_TOKEN` | `branches prune` | `src/cli.ts` | **Writes**: deletes merged branches (`--dry-run` only reads) |
| `GITHUB_TOKEN` | `issues sync` | `src/cli.ts` | **Writes**: creates, updates and closes issues (`--dry-run` only reads) |
| `GITHUB_TOKEN` | The dashboard's merge action | `src/warroom/commands.ts` | **Writes**: merges a pull request and deletes its branch |
| `GITHUB_TOKEN` | The dashboard's pull request list | `src/warroom/sources.ts` | Reads: lists the open pull requests |
| `GITHUB_TOKEN` | `steer pull` | `src/cli.ts` | **Writes**: posts an answer comment on the decisions issue |
| `GITHUB_TOKEN` | Verified-mode evidence (`autonomy check`, `autonomy`) | `src/cli.ts` | Reads: the listed logins' reviews and decision comments |
| `GITHUB_TOKEN` | Steering by reply (`steer`, and the pickup, heading and publish checks) | `src/cli.ts` | Reads: the decisions issue's comments |
| `GITHUB_TOKEN` | The dispatch sweep's steering read | `src/dispatch/dispatch.ts` | Reads: the decisions issue's comments |
| `GITHUB_TOKEN`, or the variable `--token-env` names | `discover vcs` | `src/discovery/cli.ts` | Reads: an organisation's repositories and their files |
<!-- unaudited-credential-reads:end -->

OPP-0085 routes all ten through the helper. Until then "every connector call is recorded" is true
of the first table only. A test scans `src` for credential reads from the environment outside the
helper and fails when one is missing from the second table, or when a row there no longer matches
the code, so a new unaudited read cannot appear without being listed.

Two more things hold a credential without being a connector call:

- `LODESTAR_VAULT_KEY` (and `LODESTAR_VAULT_KEY_ID`) is read by the vault's own key provider
  (`src/vault/crypto.ts`, `src/vault/cli.ts`), to open the vault. It is not a connector credential
  and the helper refuses to hand it out.
- Programs Lodestar starts inherit its whole environment, and so every credential set in it: `git`,
  the dispatch launcher's command, the dashboard's commands and the legal check that `posts run`
  calls. Nothing is recorded for what they do with it.

| | `LODESTAR_VAULT_DIR` is set | `LODESTAR_VAULT_DIR` is not set |
|---|---|---|
| Where the value comes from | The vault; the environment variable only when the vault holds no such secret | The environment variable, as before |
| Grant needed | Yes, for both sources | No |
| Recorded | Yes: `vault.read` or `env.read`, written before the value is handed over | **No. This path is not audited** |
| No key, or a bad one | The command fails. It does not fall back to the environment | n/a |

`lodestar channels check`, `lodestar posts run` and `lodestar docs import` take the audited path
when `LODESTAR_VAULT_DIR` is set. For `docs import` the vault's folder must not be the `--data-dir`
that holds the imported documents.

## Threat model

**Protects**
- A copied database folder, backup, dump or write-ahead log shows no secret and no key. A test
  scans the raw bytes of every file and every table, and a control proves the same scan finds the
  value when it is stored unencrypted.
- A stored secret cannot be moved to another connector, name, scope or key id.
- An agent without the grant gets no secret, and with the vault open cannot use the environment
  variable to get around that.
- The vault key is never handed out by the helper: one guard (`refuseVaultKeyName` in
  `src/vault/credential.ts`) refuses the name `LODESTAR_VAULT_KEY` with a fixed message, before the
  vault or the environment is read. It ignores letter case and surrounding whitespace, because
  environment names are not case-sensitive on Windows, and it refuses any name that holds a control
  character, because the operating system cuts a name at a NUL. Every place that turns a configured
  or typed variable name into a credential goes through it: the helper, and so the channel adapters,
  the posting adapters and the docs connector (`--token-env` is checked by the same guard as well),
  and `discover vcs --token-env`, which calls the guard itself because it is not on the helper yet.
  The other five unaudited calls above use the fixed name `GITHUB_TOKEN` and take no name from anyone.
- No secret is released without its audit row.

**Detects, with limits**
- The hash chain is SHA-256 with **no key**. `audit verify` on its own catches only an
  *inconsistent* change: a row edited, removed or moved without the rest being recomputed.
- Someone who can write to the database (and switch the triggers off) can change a row and
  recompute every later hash, cut rows off the end, or replace the whole log. `audit verify` on
  its own **passes** in all three cases. A test shows this.
- Those are caught only against an anchor: a head (`SEQ:HASH`) recorded somewhere the database's
  writers cannot change. `audit verify` prints the head; `--expect SEQ:HASH` fails unless the log
  still holds that exact row. Recording it is a manual step today (OPP-0080 would post it to the bus).
- The triggers stop mistakes and ordinary clients. They do not stop the owner of the database.

**Does not protect**
- An attacker who has both the key and the database.
- A compromised host process. The key and any secret in use are in its memory. Code loaded into
  the process, a module adapter included, sees the process environment and so the key.
- A connector that misuses a secret it was rightly given.
- The unaudited path: with no database open, credentials are read from the environment and nothing
  is recorded.
- The grants table from someone with database write access. They can add a grant; they still
  cannot read a secret without the key.
- `monitor.ts` replaces environment values in an adapter's error text with the variable's name. A
  value that comes from the vault is not in the environment, so that net does not cover it; the
  built-in adapters never put a token in an error.

## Not built here

Hosted secret managers, key rotation and an OS keychain provider (OPP-0081), OAuth refresh flows,
real connectors, posting the head to the bus (OPP-0080), and routing the ten unaudited calls
above through the helper (OPP-0085).
