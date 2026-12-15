/**
 * The one place a connector gets a credential (docs/vault.md). The channel adapters, the posting
 * adapters and the docs connector call `credential` and never read the environment for one
 * themselves; a test greps for that.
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

/** Fixed text: it repeats nothing of what was passed. */
export const CONTROL_CHAR_REFUSAL = 'the name of the environment variable holds a control character (a NUL, a tab, a line break or the like): refusing to read it as a credential';

// C0 and C1 control characters and DEL. A NUL matters most: the operating system reads a name only
// up to it, so `LODESTAR_VAULT_KEY\0anything` resolves to the vault key on Linux.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * The one guard for a variable name that is about to be read as a credential. True for the vault
 * key's name in any letter case, with surrounding whitespace, and with control characters anywhere
 * in it or anything after a NUL: on Windows environment names are not case-sensitive, so
 * `lodestar_vault_key` reads the same variable there, and a name is cut at its first NUL.
 */
export const isVaultKeyName = (name: unknown): boolean => {
  if (typeof name !== 'string') return false;
  const plain = (text: string) => text.replace(CONTROLS, '').trim().toUpperCase();
  return plain(name) === VAULT_KEY_NAME || plain(name.split('\u0000')[0]!) === VAULT_KEY_NAME;
};

/**
 * Throws a fixed refusal when `name` names the vault key, or holds a control character at all (no
 * real variable name has one, and what the platform would resolve such a name to is not ours to
 * guess). Everything that turns a configured or typed variable name into a credential calls this first.
 */
export function refuseVaultKeyName(name: unknown): void {
  if (isVaultKeyName(name)) throw new Error(VAULT_KEY_REFUSAL);
  if (typeof name === 'string' && CONTROL.test(name)) throw new Error(CONTROL_CHAR_REFUSAL);
}

/**
 * The value, or undefined when it is not set anywhere. The caller decides what a missing or malformed value means.
 * The vault key is never a credential: asking for it by name throws before the vault or the environment is consulted,
 * and so does a name with a control character in it.
 */
export async function credential(ctx: CredentialContext, use: CredentialUse): Promise<string | undefined> {
  refuseVaultKeyName(use.name);
  const fromEnv = () => {
    // hasOwn: a name like __proto__ must read as unset, not as something inherited from Object.
    const held = Object.hasOwn(ctx.env, use.name) ? ctx.env[use.name] : undefined;
    return typeof held === 'string' ? held : undefined;
  };
  if (!ctx.credentials) return fromEnv();
  return ctx.credentials.read(use, fromEnv);
}
