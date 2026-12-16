/**
 * The credential vault (docs/vault.md, decision 0066): secrets encrypted in the database, released
 * only to an agent that holds a grant for the connector's scope, and only after the audit row for
 * that release is written.
 *
 * - At rest a secret is AES-256-GCM ciphertext (crypto.ts). The key is never in the database.
 * - Deny is the default: no grant row, no release.
 * - Fail closed: no key, no vault; no audit row, no secret.
 *
 * The agent id is always an argument from the caller: the bus agent id of the session that runs the
 * command, or the id a Buddy's run was started with. Nothing here reads it from a tool call.
 */
import type { Db } from '../db/engine.ts';
import { AuditLog, type AuditEntry } from './audit.ts';
import type { CredentialSource, CredentialUse } from './credential.ts';
import { FORMAT, MAX_SECRET_BYTES, VaultOpenError, checkedKey, envKeyProvider, refProblem, seal, unseal, type KeyProvider, type SecretRef } from './crypto.ts';

export class CredentialDenied extends Error {
  constructor(ref: { connector: string; scope: string }) {
    super(`no grant for ${ref.connector}:${ref.scope}; a human grants it with \`lodestar vault grant\``);
    this.name = 'CredentialDenied';
  }
}

export interface SecretListing extends SecretRef {
  keyId: string;
  updatedAt: string;
}

export interface Grant {
  agentId: string;
  connector: string;
  scope: string;
}

export interface VaultOptions {
  /** Where the key comes from. Defaults to the environment (`LODESTAR_VAULT_KEY`). */
  keys?: KeyProvider;
  log?: AuditLog;
}

interface StoredSecret {
  format: number;
  key_id: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}

const agentProblem = (agentId: unknown) => (typeof agentId === 'string' && agentId.length >= 1 && agentId.length <= 100 ? undefined : 'an agent id is required (100 characters at most)');

export class CredentialVault {
  readonly #db: Db;
  readonly #key: Buffer;
  readonly #keyId: string;
  readonly log: AuditLog;

  private constructor(db: Db, key: Buffer, keyId: string, log: AuditLog) {
    this.#db = db;
    this.#key = key;
    this.#keyId = keyId;
    this.log = log;
  }

  /** Opens the vault, or throws `VaultKeyError`. There is no vault without a valid key. */
  static async open(db: Db, opts: VaultOptions = {}): Promise<CredentialVault> {
    const keys = opts.keys ?? envKeyProvider();
    const key = checkedKey(await keys.load());
    return new CredentialVault(db, key, keys.id, opts.log ?? new AuditLog(db));
  }

  /** Stores or replaces a secret, with its audit row in the same transaction. The value is sealed under a new nonce every time. */
  async put(by: string, ref: SecretRef, value: string): Promise<void> {
    const problem = agentProblem(by) ?? refProblem(ref);
    if (problem) throw new Error(problem);
    if (typeof value !== 'string' || value === '') throw new Error('the secret is empty; nothing was stored');
    const plaintext = Buffer.from(value, 'utf8');
    if (plaintext.length > MAX_SECRET_BYTES) throw new Error(`the secret is longer than ${MAX_SECRET_BYTES} bytes; nothing was stored`);
    const sealed = seal(this.#key, ref, this.#keyId, plaintext);
    await this.#db.transaction(async (tx) => {
      await this.log.appendIn(tx, { agentId: by, connector: ref.connector, scope: ref.scope, tool: 'vault.put', status: 'ok' });
      await tx.query(
        `INSERT INTO vault_secrets (connector, name, scope, format, key_id, nonce, ciphertext, tag) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (connector, name, scope) DO UPDATE SET format = EXCLUDED.format, key_id = EXCLUDED.key_id, nonce = EXCLUDED.nonce, ciphertext = EXCLUDED.ciphertext, tag = EXCLUDED.tag, updated_at = now()`,
        [ref.connector, ref.name, ref.scope, FORMAT, this.#keyId, sealed.nonce, sealed.ciphertext, sealed.tag],
      );
    });
  }

  /** Removes a secret, with its audit row in the same transaction. False when there was none. */
  async remove(by: string, ref: SecretRef): Promise<boolean> {
    const problem = agentProblem(by) ?? refProblem(ref);
    if (problem) throw new Error(problem);
    return this.#db.transaction(async (tx) => {
      const { rows } = await tx.query('DELETE FROM vault_secrets WHERE connector = $1 AND name = $2 AND scope = $3 RETURNING name', [ref.connector, ref.name, ref.scope]);
      await this.log.appendIn(tx, { agentId: by, connector: ref.connector, scope: ref.scope, tool: 'vault.rm', status: rows.length ? 'ok' : 'error' });
      return rows.length > 0;
    });
  }

  /** What the vault holds: names only. There is no way to list a value. */
  async list(): Promise<SecretListing[]> {
    const { rows } = await this.#db.query<{ connector: string; name: string; scope: string; key_id: string; updated_at: string }>(
      `SELECT connector, name, scope, key_id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at FROM vault_secrets ORDER BY connector, name, scope`,
    );
    return rows.map((r) => ({ connector: r.connector, name: r.name, scope: r.scope, keyId: r.key_id, updatedAt: r.updated_at }));
  }

  /** Lets `agentId` use `connector:scope`. Audited. */
  async grant(by: string, g: Grant): Promise<void> {
    const problem = agentProblem(by) ?? agentProblem(g.agentId) ?? refProblem(g, false);
    if (problem) throw new Error(problem);
    await this.#db.transaction(async (tx) => {
      await this.log.appendIn(tx, { agentId: by, connector: g.connector, scope: g.scope, tool: 'vault.grant', status: 'ok' });
      await tx.query('INSERT INTO vault_grants (agent_id, connector, scope) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [g.agentId, g.connector, g.scope]);
    });
  }

  /** Takes a grant back. Audited. False when there was none. */
  async revoke(by: string, g: Grant): Promise<boolean> {
    const problem = agentProblem(by) ?? agentProblem(g.agentId) ?? refProblem(g, false);
    if (problem) throw new Error(problem);
    return this.#db.transaction(async (tx) => {
      const { rows } = await tx.query('DELETE FROM vault_grants WHERE agent_id = $1 AND connector = $2 AND scope = $3 RETURNING agent_id', [g.agentId, g.connector, g.scope]);
      await this.log.appendIn(tx, { agentId: by, connector: g.connector, scope: g.scope, tool: 'vault.revoke', status: rows.length ? 'ok' : 'error' });
      return rows.length > 0;
    });
  }

  async grants(): Promise<Grant[]> {
    const { rows } = await this.#db.query<{ agent_id: string; connector: string; scope: string }>('SELECT agent_id, connector, scope FROM vault_grants ORDER BY agent_id, connector, scope');
    return rows.map((r) => ({ agentId: r.agent_id, connector: r.connector, scope: r.scope }));
  }

  /** Whether the agent holds exactly this `connector:scope`. Anything else, an error included, is no. */
  async granted(agentId: string, connector: string, scope: string): Promise<boolean> {
    if (agentProblem(agentId) || refProblem({ connector, scope }, false)) return false;
    const { rows } = await this.#db.query('SELECT 1 AS yes FROM vault_grants WHERE agent_id = $1 AND connector = $2 AND scope = $3', [agentId, connector, scope]);
    return rows.length === 1;
  }

  /**
   * The grant check, the lookup and the audit row, in that order. Returns the value only after the
   * `ok` row is written; when that write fails it throws and the decrypted bytes go nowhere.
   * `undefined` means the vault holds no such secret (and `missing` said that is acceptable).
   */
  async #release(agentId: string, ref: SecretRef, missing: { tool: string; status: 'ok' | 'error' }): Promise<string | undefined> {
    const problem = agentProblem(agentId) ?? refProblem(ref);
    if (problem) throw new Error(problem);
    const row = (tool: string, status: AuditEntry['status']) => this.log.append({ agentId, connector: ref.connector, scope: ref.scope, tool, status });
    if (!(await this.granted(agentId, ref.connector, ref.scope))) {
      await row('vault.read', 'denied');
      throw new CredentialDenied(ref);
    }
    const stored = (
      await this.#db.query<StoredSecret>('SELECT format, key_id, nonce, ciphertext, tag FROM vault_secrets WHERE connector = $1 AND name = $2 AND scope = $3', [ref.connector, ref.name, ref.scope])
    ).rows[0];
    if (!stored) {
      await row(missing.tool, missing.status);
      return undefined;
    }
    let plaintext: Buffer;
    try {
      if (stored.key_id !== this.#keyId) throw new VaultOpenError();
      plaintext = unseal(this.#key, ref, stored.key_id, stored, stored.format);
    } catch {
      await row('vault.read', 'error');
      throw new VaultOpenError();
    }
    await row('vault.read', 'ok');
    return plaintext.toString('utf8');
  }

  /**
   * Hands the secret to `fn` and returns what `fn` returns. Denied without a grant; the denial, a
   * missing secret and a failed decryption each leave a row. Use the value inside `fn` and do not
   * keep it.
   */
  async withSecret<T>(agentId: string, ref: SecretRef, fn: (value: string) => T | Promise<T>): Promise<T> {
    const value = await this.#release(agentId, ref, { tool: 'vault.read', status: 'error' });
    if (value === undefined) throw new Error(`the vault holds no secret ${ref.connector}/${ref.name} for scope ${ref.scope}`);
    return fn(value);
  }

  /**
   * The audited credential path for adapters (`credential` in credential.ts), bound to one agent.
   * The environment variable is read only when the vault holds no such secret, and only after the
   * same grant check and an `env.read` row.
   */
  source(agentId: string): CredentialSource {
    const problem = agentProblem(agentId);
    if (problem) throw new Error(problem);
    return {
      read: async (use: CredentialUse, fromEnv: () => string | undefined) => {
        const value = await this.#release(agentId, use, { tool: 'env.read', status: 'ok' });
        return value === undefined ? fromEnv() : value;
      },
    };
  }
}
