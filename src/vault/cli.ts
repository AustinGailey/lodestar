/**
 * `lodestar vault` and `lodestar audit` (docs/vault.md), and the one place the CLI opens the
 * audited credential path for commands that call adapters.
 *
 * A secret's value enters through stdin only: never an argument (arguments show in the process
 * list and in shell history) and never a flag. Nothing here prints a value or the key.
 */
import { readFileSync } from 'node:fs';
import { openEmbedded, type Db } from '../db/engine.ts';
import { migrate } from '../db/migrate.ts';
import { AuditLog, formatHead, parseHead } from './audit.ts';
import type { CredentialSource } from './credential.ts';
import { VAULT_KEY_ENV, VAULT_KEY_ID_ENV, envKeyProvider } from './crypto.ts';
import { CredentialVault } from './vault.ts';

/**
 * The local folder of the embedded database that holds the vault and the audit log. Keep it apart
 * from a `db --data-dir` folder: that one is a copy that can be rebuilt, this one cannot.
 */
export const VAULT_DIR_ENV = 'LODESTAR_VAULT_DIR';

export const VAULT_HELP = `Vault and audit log (docs/vault.md): secrets encrypted in the database, released by grant, every use recorded
  vault put CONNECTOR NAME --scope S   Store a secret. The value is read from stdin, never from an argument
  vault list                           What is stored: connector, name, scope. Never a value
  vault rm CONNECTOR NAME --scope S    Remove a secret
  vault grant AGENT CONNECTOR:SCOPE    Let an agent use a connector's scope. Without a grant every release is denied
  vault revoke AGENT CONNECTOR:SCOPE   Take a grant back
  vault grants                         Who may use what
  audit verify [--expect SEQ:HASH]     Check the audit log's hash chain and print its head as SEQ:HASH. Write the head
                                   down somewhere else; a later run with --expect proves the log still contains it.
                                   Without --expect only an inconsistent edit is caught (the chain has no key)
                                   The database is the local folder in --data-dir or ${VAULT_DIR_ENV}. The key is 32 random
                                   bytes in base64 in ${VAULT_KEY_ENV} (${VAULT_KEY_ID_ENV} labels it). No key, no vault.
                                   With ${VAULT_DIR_ENV} set, \`channels check\`, \`posts run\` and \`docs import\` take credentials
                                   through the vault and record each use; without it they read the environment, unrecorded`;

export interface VaultFlags {
  'data-dir'?: string;
  scope?: string;
  expect?: string;
}

const own = (env: NodeJS.ProcessEnv, name: string) => (Object.hasOwn(env, name) && env[name] ? env[name] : undefined);

async function openDb(dir: string): Promise<Db> {
  const db = await openEmbedded(dir);
  try {
    await migrate(db);
  } catch (e) {
    await db.close();
    throw e;
  }
  return db;
}

/**
 * Runs `fn` with the audited credential path when `LODESTAR_VAULT_DIR` is set, and with `undefined`
 * when it is not (the adapters then read the environment, and nothing is recorded). A database
 * folder without a valid key is an error, not a fallback to the environment.
 */
export async function withCredentials<T>(env: NodeJS.ProcessEnv, agentId: string, fn: (credentials: CredentialSource | undefined) => Promise<T>): Promise<T> {
  const dir = own(env, VAULT_DIR_ENV);
  if (!dir) return fn(undefined);
  const keys = envKeyProvider(env);
  await keys.load(); // refuse before the database is opened
  const db = await openDb(dir);
  try {
    const vault = await CredentialVault.open(db, { keys });
    return await fn(vault.source(agentId));
  } finally {
    await db.close();
  }
}

/** The value from stdin, without the one line ending a shell adds. */
function readSecret(): string {
  if (process.stdin.isTTY) throw new Error('pipe the value in: `vault put` reads it from stdin so that it is never an argument');
  return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
}

function pair(text: string | undefined): { connector: string; scope: string } {
  const m = /^([^:]+):([^:]+)$/.exec(text ?? '');
  if (!m) throw new Error('name the grant as CONNECTOR:SCOPE, for example linkedin:read');
  return { connector: m[1]!, scope: m[2]! };
}

/** Returns the exit code. `agentId` is the bus identity of whoever runs the command; `audit verify` needs none. */
export async function vaultCommand(command: 'vault' | 'audit', sub: string | undefined, args: string[], flags: VaultFlags, agentId: () => string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const subs = command === 'vault' ? ['put', 'list', 'rm', 'grant', 'revoke', 'grants'] : ['verify'];
  if (!sub || !subs.includes(sub)) {
    console.error(`usage: lodestar ${command} ${subs.join('|')} (see \`lodestar help\`)`);
    return 1;
  }
  const dir = flags['data-dir'] ?? own(env, VAULT_DIR_ENV);
  if (!dir) {
    console.error(`error: name the database folder with --data-dir DIR or ${VAULT_DIR_ENV}`);
    return 1;
  }
  let db: Db | undefined;
  try {
    if (command === 'audit') {
      const expect = flags.expect === undefined ? undefined : parseHead(flags.expect);
      db = await openDb(dir);
      const result = await new AuditLog(db).verify({ expect });
      console.log(`head ${formatHead(result.head)}`);
      if (!result.ok) {
        console.error(`audit verify: FAILED. ${result.problem}`);
        return 1;
      }
      console.log(
        expect
          ? `audit verify: ${result.rows} row(s), the chain is consistent and still contains the recorded row ${expect.seq}`
          : `audit verify: ${result.rows} row(s), the chain is consistent. That alone does not rule out a rewrite or a cut tail: record the head above elsewhere and pass it to --expect next time`,
      );
      return 0;
    }

    const keys = envKeyProvider(env);
    await keys.load(); // refuse before the database is opened
    const by = agentId();
    const ref = () => {
      const [connector, name, ...extra] = args;
      // An extra argument may be a value typed by mistake, so it is not repeated.
      if (!connector || !name || extra.length) throw new Error(`usage: lodestar vault ${sub} CONNECTOR NAME --scope S (the value is never an argument)`);
      if (!flags.scope) throw new Error('--scope is required: the scope this secret serves, for example read or publish');
      return { connector, name, scope: flags.scope };
    };
    const grant = () => {
      const [agent, what, ...extra] = args;
      if (!agent || extra.length) throw new Error(`usage: lodestar vault ${sub} AGENT CONNECTOR:SCOPE`);
      return { agentId: agent, ...pair(what) };
    };
    // Arguments are checked before stdin is read or the database is opened.
    const target = sub === 'put' || sub === 'rm' ? ref() : undefined;
    const g = sub === 'grant' || sub === 'revoke' ? grant() : undefined;
    const value = sub === 'put' ? readSecret() : undefined;
    db = await openDb(dir);
    const vault = await CredentialVault.open(db, { keys });
    switch (sub) {
      case 'put':
        await vault.put(by, target!, value!);
        console.log(`stored ${target!.connector}/${target!.name} for scope ${target!.scope}`);
        return 0;
      case 'rm': {
        const removed = await vault.remove(by, target!);
        console.log(removed ? `removed ${target!.connector}/${target!.name} for scope ${target!.scope}` : 'there was no such secret');
        return removed ? 0 : 1;
      }
      case 'list': {
        const rows = await vault.list();
        for (const r of rows) console.log(`${r.connector}/${r.name}  scope ${r.scope}  key ${r.keyId}  updated ${r.updatedAt}`);
        if (!rows.length) console.log('The vault is empty.');
        return 0;
      }
      case 'grant':
        await vault.grant(by, g!);
        console.log(`${g!.agentId} may use ${g!.connector}:${g!.scope}`);
        return 0;
      case 'revoke': {
        const revoked = await vault.revoke(by, g!);
        console.log(revoked ? `${g!.agentId} may no longer use ${g!.connector}:${g!.scope}` : 'there was no such grant');
        return revoked ? 0 : 1;
      }
      default: {
        const rows = await vault.grants();
        for (const r of rows) console.log(`${r.agentId}  ${r.connector}:${r.scope}`);
        if (!rows.length) console.log('No grants: every release is denied.');
        return 0;
      }
    }
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 1;
  } finally {
    await db?.close();
  }
}
