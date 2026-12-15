/**
 * The vault's cryptography, and nothing else (docs/vault.md, decision 0020).
 *
 * AES-256-GCM from `node:crypto`. Each sealing draws a fresh random 96-bit nonce, the tag is 16
 * bytes, and the associated data binds what the row says about itself. Nothing here is invented:
 * no key derivation, no home-made mode, no second cipher.
 *
 * Nothing in this file puts a key, a secret or the cipher's own error into a message.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** The environment variable that holds the key: 32 random bytes in standard base64. */
export const VAULT_KEY_ENV = 'LODESTAR_VAULT_KEY';
/** Optional: a label for that key, stored with each row so a later key can be told apart. */
export const VAULT_KEY_ID_ENV = 'LODESTAR_VAULT_KEY_ID';
export const DEFAULT_KEY_ID = 'env-1';

/** The layout of the associated data and of a stored row. A change to either is a new number. */
export const FORMAT = 1;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** The longest value the vault takes. A credential is short; anything larger is a mistake. */
export const MAX_SECRET_BYTES = 64 * 1024;

const NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Which secret: the connector that uses it, its name there, and the scope it serves. */
export interface SecretRef {
  connector: string;
  name: string;
  scope: string;
}

/** What is wrong with a reference, or nothing. The rules match the table's CHECK constraints. */
export function refProblem(ref: { connector: unknown; name?: unknown; scope: unknown }, needName = true): string | undefined {
  if (typeof ref.connector !== 'string' || !NAME.test(ref.connector)) return 'the connector must be lowercase letters, digits, _ or - (start with a letter, 48 at most)';
  if (typeof ref.scope !== 'string' || !NAME.test(ref.scope)) return 'the scope must be lowercase letters, digits, _ or - (start with a letter, 48 at most)';
  if (needName && (typeof ref.name !== 'string' || !SECRET_NAME.test(ref.name))) return 'the secret name must look like the name of an environment variable (100 characters at most)';
  return undefined;
}

/** Where the key comes from. The environment is the only source that ships; an OS keychain would be a second implementation. */
export interface KeyProvider {
  /** A label for the key, never derived from it. */
  readonly id: string;
  /** The 32 key bytes. Called once, when the vault opens. */
  load(): Buffer | Promise<Buffer>;
}

export class VaultKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultKeyError';
  }
}

/**
 * Strict standard base64 of exactly 32 bytes. `Buffer.from(text, 'base64')` accepts and skips
 * characters that are not base64, so the bytes are encoded again and compared with what was given.
 * The refusal names the variable and never repeats any of the value.
 */
export function decodeKey(text: unknown, what: string = VAULT_KEY_ENV): Buffer {
  const refusal = `${what} must hold 32 random bytes in standard base64 (44 characters, padding included); the vault stays closed`;
  if (typeof text !== 'string' || text === '') throw new VaultKeyError(`${what} is not set; the vault stays closed. There is no fallback and no key derived from a password`);
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length !== KEY_BYTES || bytes.toString('base64') !== text) throw new VaultKeyError(refusal);
  return bytes;
}

/** The key from the environment, and from nowhere else. Only a variable the environment itself holds counts. */
export function envKeyProvider(env: NodeJS.ProcessEnv = process.env): KeyProvider {
  const own = (name: string) => (Object.hasOwn(env, name) ? env[name] : undefined);
  const id = own(VAULT_KEY_ID_ENV) ?? DEFAULT_KEY_ID;
  if (!KEY_ID.test(id)) throw new VaultKeyError(`${VAULT_KEY_ID_ENV} must be lowercase letters, digits or - (32 at most); the vault stays closed`);
  return { id, load: () => decodeKey(own(VAULT_KEY_ENV)) };
}

/** Checks what a provider handed over. A hook that returns anything but 32 bytes does not open the vault. */
export function checkedKey(key: unknown): Buffer {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new VaultKeyError('the key provider did not return 32 bytes; the vault stays closed');
  return Buffer.from(key);
}

/**
 * The associated data: a JSON array of fixed length and order. JSON quotes and escapes each string,
 * so no two different rows give the same bytes (a plain join with a separator would let
 * `a|b` + `c` equal `a` + `b|c`).
 */
export function associatedData(ref: SecretRef, keyId: string, format: number = FORMAT): Buffer {
  return Buffer.from(JSON.stringify(['lodestar-vault', format, ref.connector, ref.name, ref.scope, keyId]), 'utf8');
}

/** A sealed value as stored: standard base64 of the nonce, the ciphertext and the tag. */
export interface Sealed {
  nonce: string;
  ciphertext: string;
  tag: string;
}

/** Encrypts under a nonce drawn now. Every call draws its own, an overwrite of the same row included. */
export function seal(key: Buffer, ref: SecretRef, keyId: string, plaintext: Buffer): Sealed {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(ref, keyId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

export class VaultOpenError extends Error {
  constructor() {
    // One fixed sentence: which check failed, and the cipher's own error, stay out of it.
    super('the secret could not be opened: the key is not the one it was sealed with, or the stored row was changed');
    this.name = 'VaultOpenError';
  }
}

const strict = (text: unknown, bytes?: number): Buffer => {
  if (typeof text !== 'string') throw new VaultOpenError();
  const buf = Buffer.from(text, 'base64');
  if (buf.toString('base64') !== text || (bytes !== undefined && buf.length !== bytes)) throw new VaultOpenError();
  return buf;
};

/**
 * Decrypts, or throws `VaultOpenError`. The tag is set before `final()`, and nothing is returned
 * unless `final()` accepted it: a wrong key, a changed byte anywhere, or a row whose connector,
 * name, scope or key id was edited all end in the same error and no bytes.
 */
export function unseal(key: Buffer, ref: SecretRef, keyId: string, sealed: Sealed, format: number = FORMAT): Buffer {
  if (format !== FORMAT) throw new VaultOpenError();
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, strict(sealed.nonce, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData(ref, keyId, format));
    decipher.setAuthTag(strict(sealed.tag, TAG_BYTES));
    const head = decipher.update(strict(sealed.ciphertext));
    plaintext = Buffer.concat([head, decipher.final()]);
  } catch {
    throw new VaultOpenError();
  }
  return plaintext;
}
