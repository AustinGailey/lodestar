/**
 * The one place an adapter gets a credential (docs/vault.md). The channel adapters and the posting
 * adapters call `credential` and never read `ctx.env` for one themselves; a test greps for that.
 *
 * Two paths, and only one of them is audited:
 * - `ctx.credentials` is set (a database is open and the vault is unlocked): the agent needs a grant
 *   for the connector's scope, an audit row is written, and only then is the value handed over. It
 *   comes from the vault, or from the environment variable when the vault holds no such secret.
 *   No row, no value.
 * - `ctx.credentials` is absent (no database): the environment variable is read as before this
 *   helper existed. Nothing is checked and nothing is recorded on this path.
 *
 * This file imports nothing, so adapters that use it load no database engine.
 */

/** Which credential: the connector (the adapter's name), the scope of the call, and the name of the environment variable the adapter's config gives. */
export interface CredentialUse {
  connector: string;
  scope: string;
  name: string;
}

/** The audited path. Made by `CredentialVault.source(agentId)`, which fixes who is asking. */
export interface CredentialSource {
  /** The value, after the grant check and the audit row. `fromEnv` is called only when the vault holds no such secret. */
  read(use: CredentialUse, fromEnv: () => string | undefined): Promise<string | undefined>;
}

export interface CredentialContext {
  env: NodeJS.ProcessEnv;
  credentials?: CredentialSource;
}

/** The variable that holds the vault key (`VAULT_KEY_ENV` in crypto.ts; spelled out here because this file imports nothing, and a test holds the two equal). */
const VAULT_KEY_NAME = 'LODESTAR_VAULT_KEY';
/** Fixed text: it names the variable and never a value. */
export const VAULT_KEY_REFUSAL = 'LODESTAR_VAULT_KEY is the vault key, not a connector credential: refusing to read it as one';

/**
 * The value, or undefined when it is not set anywhere. The caller decides what a missing or malformed value means.
 * The vault key is never a credential: asking for it by name throws before the vault or the environment is consulted.
 */
export async function credential(ctx: CredentialContext, use: CredentialUse): Promise<string | undefined> {
  if (use.name === VAULT_KEY_NAME) throw new Error(VAULT_KEY_REFUSAL);
  const fromEnv = () => {
    // hasOwn: a name like __proto__ must read as unset, not as something inherited from Object.
    const held = Object.hasOwn(ctx.env, use.name) ? ctx.env[use.name] : undefined;
    return typeof held === 'string' ? held : undefined;
  };
  if (!ctx.credentials) return fromEnv();
  return ctx.credentials.read(use, fromEnv);
}
