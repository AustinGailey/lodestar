import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkedinAdapter } from '../src/channels/linkedin.ts';
import type { Channel } from '../src/channels/types.ts';
import { openEmbedded, type Db } from '../src/db/engine.ts';
import { migrate } from '../src/db/migrate.ts';
import { linkedinPostingAdapter } from '../src/publish/linkedin.ts';
import { AuditLog, type AuditEntry } from '../src/vault/audit.ts';
import { VAULT_KEY_REFUSAL, credential, isVaultKeyName, refuseVaultKeyName } from '../src/vault/credential.ts';
import { NOTION_API_ORIGIN, TOKEN_NOT_RELEASED, notionRequest } from '../src/docs/notion.ts';
import { DocsSourceError } from '../src/docs/types.ts';
import { VAULT_KEY_ENV, VaultKeyError, VaultOpenError, associatedData, checkedKey, decodeKey, envKeyProvider, seal, unseal, type KeyProvider, type SecretRef } from '../src/vault/crypto.ts';
import { CredentialDenied, CredentialVault } from '../src/vault/vault.ts';

// Everything here runs on Postgres inside this process (PGlite): no server, no network.
// Every value is made up and says so. Keys are drawn at run time and exist only in this process.

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(REPO, 'bin', 'lodestar.mjs');
const FAKE = 'FAKE-SECRET-not-real-0000';
const REF: SecretRef = { connector: 'linkedin', name: 'LINKEDIN_ACCESS_TOKEN', scope: 'read' };
const AGENT = 'builder-test';
const HUMAN = 'pat';

const newKey = () => randomBytes(32);
const provider = (key: Buffer, id = 'test-1'): KeyProvider => ({ id, load: () => key });
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `lodestar-vault-${name}-`));

let db: Db;
before(async () => {
  db = await openEmbedded();
});
after(() => db.close());

async function fresh(key = newKey()): Promise<{ vault: CredentialVault; key: Buffer }> {
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  return { vault: await CredentialVault.open(db, { keys: provider(key) }), key };
}

const auditText = async () => JSON.stringify((await db.query('SELECT * FROM audit_log ORDER BY seq')).rows);
const auditRows = async () => (await db.query<{ agent_id: string; connector: string | null; scope: string | null; tool: string; status: string }>('SELECT agent_id, connector, scope, tool, status FROM audit_log ORDER BY seq')).rows;
const last = async () => (await auditRows()).at(-1)!;

/** Every file under `dir`, as raw bytes. */
function filesOf(dir: string): { path: string; bytes: Buffer }[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .map((path) => ({ path, bytes: readFileSync(path) }));
}

/** The files that hold `value` as text, base64, hex or UTF-16. */
function filesHolding(dir: string, value: string): string[] {
  const text = Buffer.from(value, 'utf8');
  const forms = [text, Buffer.from(text.toString('base64').replace(/=+$/, '')), Buffer.from(text.toString('hex')), Buffer.from(text.toString('hex').toUpperCase()), Buffer.from(value, 'utf16le')];
  return filesOf(dir)
    .filter((f) => forms.some((form) => f.bytes.includes(form)))
    .map((f) => f.path);
}

test('vault key: strict base64 of exactly 32 bytes, and a refusal that names the variable and never the value', () => {
  const key = newKey();
  const text = key.toString('base64');
  assert.deepEqual(decodeKey(text), key);

  const bad: Record<string, unknown> = {
    'unset': undefined,
    'empty': '',
    'too short': randomBytes(31).toString('base64'),
    'too long': randomBytes(33).toString('base64'),
    'a trailing newline': `${text}\n`,
    'a space inside': `${text.slice(0, 10)} ${text.slice(10)}`,
    'padding removed': text.replace(/=+$/, ''),
    'the URL-safe alphabet': randomBytes(32).fill(0xfb).toString('base64url'),
    'a character that is not base64': `${text.slice(0, 20)}!${text.slice(20)}`,
    'hex of the right length': randomBytes(32).toString('hex'),
    'a number': 42,
  };
  for (const [what, value] of Object.entries(bad)) {
    assert.throws(
      () => decodeKey(value),
      (e: Error) => e instanceof VaultKeyError && e.message.includes(VAULT_KEY_ENV) && e.message.includes('stays closed') && (typeof value !== 'string' || value.length < 8 || !e.message.includes(value.slice(0, 8))),
      what,
    );
  }
  // Lenient decoding would have accepted these: that is why the check encodes again and compares.
  assert.equal(Buffer.from(`${text}\n`, 'base64').length, 32);
  assert.equal(Buffer.from(`${text.slice(0, 20)}!${text.slice(20)}`, 'base64').length, 32);

  assert.deepEqual(envKeyProvider({ [VAULT_KEY_ENV]: text }).load(), key);
  assert.equal(envKeyProvider({ [VAULT_KEY_ENV]: text }).id, 'env-1');
  assert.equal(envKeyProvider({ [VAULT_KEY_ENV]: text, LODESTAR_VAULT_KEY_ID: 'k2' }).id, 'k2');
  assert.throws(() => envKeyProvider({ LODESTAR_VAULT_KEY_ID: 'Not Valid' }), VaultKeyError);
  assert.throws(() => envKeyProvider({}).load(), /LODESTAR_VAULT_KEY is not set; the vault stays closed/);
  assert.throws(() => checkedKey(randomBytes(31)), VaultKeyError);
  assert.throws(() => checkedKey(text), VaultKeyError, 'a string is not key bytes');
});

test('vault: without a valid key it does not open, from the environment or from a hook', async () => {
  await fresh();
  await assert.rejects(CredentialVault.open(db, { keys: envKeyProvider({}) }), VaultKeyError);
  await assert.rejects(CredentialVault.open(db, { keys: { id: 'hook', load: () => randomBytes(16) } }), VaultKeyError);
  await assert.rejects(CredentialVault.open(db, { keys: { id: 'hook', load: () => 'a password' as unknown as Buffer } }), VaultKeyError);
});

test('vault crypto: AES-256-GCM round trip, a fresh 96-bit nonce every time, a 16-byte tag', () => {
  const key = newKey();
  const a = seal(key, REF, 'test-1', Buffer.from(FAKE));
  const b = seal(key, REF, 'test-1', Buffer.from(FAKE));
  assert.equal(unseal(key, REF, 'test-1', a).toString(), FAKE);
  assert.equal(unseal(key, REF, 'test-1', b).toString(), FAKE);
  assert.equal(Buffer.from(a.nonce, 'base64').length, 12);
  assert.equal(Buffer.from(a.tag, 'base64').length, 16);
  assert.equal(Buffer.from(a.ciphertext, 'base64').length, Buffer.byteLength(FAKE), 'GCM adds no padding');
  assert.notEqual(a.nonce, b.nonce, 'the same value sealed twice has two nonces');
  assert.notEqual(a.ciphertext, b.ciphertext);
  assert.ok(!Buffer.from(a.ciphertext, 'base64').includes(Buffer.from(FAKE)));
  const nonces = new Set(Array.from({ length: 200 }, () => seal(key, REF, 'test-1', Buffer.from(FAKE)).nonce));
  assert.equal(nonces.size, 200);
});

test('vault crypto: a wrong key, any changed byte, a shortened tag and any changed binding all fail the same way and return nothing', () => {
  const key = newKey();
  const sealed = seal(key, REF, 'test-1', Buffer.from(FAKE));
  const flip = (b64: string, bit = 0) => {
    const bytes = Buffer.from(b64, 'base64');
    bytes[0]! ^= 1 << bit;
    return bytes.toString('base64');
  };
  const attempts: Record<string, () => Buffer> = {
    'another key': () => unseal(newKey(), REF, 'test-1', sealed),
    'a flipped ciphertext bit': () => unseal(key, REF, 'test-1', { ...sealed, ciphertext: flip(sealed.ciphertext) }),
    'a flipped tag bit': () => unseal(key, REF, 'test-1', { ...sealed, tag: flip(sealed.tag, 7) }),
    'a flipped nonce bit': () => unseal(key, REF, 'test-1', { ...sealed, nonce: flip(sealed.nonce) }),
    'a tag cut to 12 bytes': () => unseal(key, REF, 'test-1', { ...sealed, tag: Buffer.from(sealed.tag, 'base64').subarray(0, 12).toString('base64') }),
    'a tag cut to 4 bytes': () => unseal(key, REF, 'test-1', { ...sealed, tag: Buffer.from(sealed.tag, 'base64').subarray(0, 4).toString('base64') }),
    'a truncated ciphertext': () => unseal(key, REF, 'test-1', { ...sealed, ciphertext: Buffer.from(sealed.ciphertext, 'base64').subarray(1).toString('base64') }),
    'base64 that is not canonical': () => unseal(key, REF, 'test-1', { ...sealed, ciphertext: `${sealed.ciphertext}\n` }),
    'another connector': () => unseal(key, { ...REF, connector: 'facebook' }, 'test-1', sealed),
    'another name': () => unseal(key, { ...REF, name: 'OTHER_TOKEN' }, 'test-1', sealed),
    'another scope': () => unseal(key, { ...REF, scope: 'publish' }, 'test-1', sealed),
    'another key id': () => unseal(key, REF, 'test-2', sealed),
    'another format': () => unseal(key, REF, 'test-1', sealed, 2),
  };
  const keyText = key.toString('base64');
  for (const [what, attempt] of Object.entries(attempts)) {
    let result: Buffer | undefined;
    assert.throws(
      () => {
        result = attempt();
      },
      (e: Error) => e instanceof VaultOpenError && e.message === new VaultOpenError().message && !e.message.includes(FAKE) && !e.message.includes(keyText) && e.cause === undefined,
      what,
    );
    assert.equal(result, undefined, `${what}: nothing is returned`);
  }
});

test('vault crypto: the associated data cannot be made equal by moving text between fields', () => {
  const ad = (connector: string, name: string, scope: string, keyId = 'k') => associatedData({ connector, name, scope }, keyId).toString();
  assert.notEqual(ad('a|b', 'c', 'd'), ad('a', 'b|c', 'd'));
  assert.notEqual(ad('a","b', 'c', 'd'), ad('a', 'b","c', 'd'));
  assert.notEqual(ad('a', 'b', 'c', 'd'), ad('a', 'b', 'cd', ''));
  assert.deepEqual(JSON.parse(ad('linkedin', 'TOKEN', 'read', 'env-1')), ['lodestar-vault', 1, 'linkedin', 'TOKEN', 'read', 'env-1']);
  assert.notEqual(associatedData(REF, 'k', 1).toString(), associatedData(REF, 'k', 2).toString());
});

test('vault: a stored secret comes back only to an agent with the grant, and an overwrite gets a new nonce', async () => {
  const { vault } = await fresh();
  await vault.put(HUMAN, REF, FAKE);
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  assert.equal(await vault.withSecret(AGENT, REF, (v) => v.length), FAKE.length);
  assert.equal(await vault.withSecret(AGENT, REF, (v) => v), FAKE);

  const row = async () => (await db.query<{ nonce: string; ciphertext: string; tag: string }>('SELECT nonce, ciphertext, tag FROM vault_secrets')).rows[0]!;
  const first = await row();
  await vault.put(HUMAN, REF, FAKE);
  const second = await row();
  assert.notEqual(second.nonce, first.nonce, 'an overwrite with the same value draws a new nonce');
  assert.notEqual(second.ciphertext, first.ciphertext);
  assert.equal((await db.query('SELECT 1 FROM vault_secrets')).rows.length, 1);

  assert.deepEqual((await vault.list()).map(({ updatedAt, ...r }) => r), [{ ...REF, keyId: 'test-1' }]);
  assert.ok(!JSON.stringify(await vault.list()).includes(FAKE), 'a listing never holds a value');
  assert.ok(!Object.values(vault as object).some((v) => Buffer.isBuffer(v)), 'the key is not a readable property');

  await assert.rejects(vault.put(HUMAN, REF, ''), /empty/);
  await assert.rejects(vault.put(HUMAN, { ...REF, connector: 'Not Valid' }, FAKE), (e: Error) => !e.message.includes(FAKE));
  await assert.rejects(vault.put('', REF, FAKE), /agent id is required/);
  assert.equal(await vault.remove(HUMAN, REF), true);
  assert.equal(await vault.remove(HUMAN, REF), false);
  await assert.rejects(vault.withSecret(AGENT, REF, (v) => v), /holds no secret/);
  assert.deepEqual(
    (await auditRows()).map((r) => `${r.agent_id} ${r.tool} ${r.status}`),
    ['pat vault.put ok', 'pat vault.grant ok', 'builder-test vault.read ok', 'builder-test vault.read ok', 'pat vault.put ok', 'pat vault.rm ok', 'pat vault.rm error', 'builder-test vault.read error'],
    'put, grant, rm and every release are audited',
  );
  assert.ok(!(await auditText()).includes(FAKE));
});

test('vault: a row whose connector, name, scope or key id column was edited no longer opens', async () => {
  for (const [column, value] of [['connector', 'facebook'], ['name', 'OTHER_TOKEN'], ['scope', 'publish'], ['key_id', 'test-2']] as const) {
    const { vault, key } = await fresh();
    await vault.put(HUMAN, REF, FAKE);
    await db.query(`UPDATE vault_secrets SET ${column} = $1`, [value]);
    // Ask for the row where it now claims to be, with a grant for that place and the key under the id it now claims.
    const moved = { ...REF, ...(column === 'key_id' ? {} : { [column]: value }) };
    const opener = column === 'key_id' ? await CredentialVault.open(db, { keys: provider(key, 'test-2') }) : vault;
    await opener.grant(HUMAN, { agentId: AGENT, connector: moved.connector, scope: moved.scope });
    let got: string | undefined;
    await assert.rejects(opener.withSecret(AGENT, moved, (v) => (got = v)), VaultOpenError, column);
    assert.equal(got, undefined, `${column}: nothing was handed over`);
    assert.deepEqual(await last(), { agent_id: AGENT, connector: moved.connector, scope: moved.scope, tool: 'vault.read', status: 'error' });
  }
  // A row sealed under one key id is not opened by a vault that holds another, whatever its key.
  const { vault, key } = await fresh();
  await vault.put(HUMAN, REF, FAKE);
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  await assert.rejects((await CredentialVault.open(db, { keys: provider(key, 'test-2') })).withSecret(AGENT, REF, (v) => v), VaultOpenError);
  await assert.rejects((await CredentialVault.open(db, { keys: provider(newKey()) })).withSecret(AGENT, REF, (v) => v), VaultOpenError);
});

test('least privilege: no grant means a denial, no decryption and an audited attempt', async () => {
  const { vault } = await fresh();
  await vault.put(HUMAN, REF, FAKE);
  let handed = 0;
  const take = () => vault.withSecret(AGENT, REF, () => ++handed);

  await assert.rejects(take(), (e: Error) => e instanceof CredentialDenied && !e.message.includes(FAKE));
  assert.deepEqual(await last(), { agent_id: AGENT, connector: 'linkedin', scope: 'read', tool: 'vault.read', status: 'denied' });

  // A grant for another scope, another connector or another agent opens nothing.
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'publish' });
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'facebook', scope: 'read' });
  await vault.grant(HUMAN, { agentId: 'someone-else', connector: 'linkedin', scope: 'read' });
  await assert.rejects(take(), CredentialDenied);
  await assert.rejects(vault.withSecret(AGENT, { ...REF, scope: 'publish' }, () => ++handed), /holds no secret/, 'a grant for publish does not reach the secret kept for read');
  assert.equal(handed, 0);
  // Denied before any lookup: the answer is the same whether or not the secret exists.
  await assert.rejects(vault.withSecret(AGENT, { connector: 'linkedin', name: 'NO_SUCH', scope: 'read' }, () => ++handed), CredentialDenied);

  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  assert.equal(await take(), 1);
  assert.equal(await vault.revoke(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' }), true);
  await assert.rejects(take(), CredentialDenied);
  assert.equal(handed, 1);
  assert.equal(await vault.granted(AGENT, 'linkedin', 'read'), false);
  assert.equal(await vault.granted('', 'linkedin', 'read'), false);
  for (const r of await auditRows()) assert.ok(r.agent_id && r.connector && r.scope, 'every vault row has an agent id, a connector and a scope');
});

test('fail closed: when the audit row cannot be written, no secret is released', async () => {
  const { key } = await fresh();
  let failing = false;
  class Flaky extends AuditLog {
    override append(entry: AuditEntry) {
      if (failing) return Promise.reject(new Error('the audit log is unavailable'));
      return super.append(entry);
    }
  }
  const vault = await CredentialVault.open(db, { keys: provider(key), log: new Flaky(db) });
  await vault.put(HUMAN, REF, FAKE);
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  const before = (await auditRows()).length;

  failing = true;
  let handed = 0;
  await assert.rejects(vault.withSecret(AGENT, REF, () => ++handed), /audit log is unavailable/);
  let fromEnv = 0;
  await assert.rejects(vault.source(AGENT).read(REF, () => (fromEnv++, 'x')), /audit log is unavailable/);
  await assert.rejects(vault.source(AGENT).read({ ...REF, name: 'NOT_IN_VAULT' }, () => (fromEnv++, 'x')), /audit log is unavailable/, 'the environment path is closed too');
  assert.equal(handed, 0);
  assert.equal(fromEnv, 0);
  assert.equal((await auditRows()).length, before);

  // The same when the table itself refuses the row.
  failing = false;
  await db.exec('ALTER TABLE audit_log ADD CONSTRAINT closed CHECK (false) NOT VALID');
  await assert.rejects(vault.withSecret(AGENT, REF, () => ++handed));
  await assert.rejects(vault.put(HUMAN, { ...REF, name: 'SECOND' }, FAKE));
  assert.equal(handed, 0);
  assert.equal((await db.query('SELECT 1 FROM vault_secrets')).rows.length, 1, 'a put without its audit row is rolled back');
});

test('credential helper: the environment without a database, the vault with one, and a grant either way once it is open', async () => {
  const env = { LINKEDIN_ACCESS_TOKEN: 'FAKE-ENV-TOKEN-not-real', ONLY_IN_ENV: 'FAKE-ENV-ONLY-not-real' };
  const use = { connector: 'linkedin', scope: 'read', name: 'LINKEDIN_ACCESS_TOKEN' };
  // No database: the environment variable, as before. Nothing is recorded on this path.
  assert.equal(await credential({ env }, use), 'FAKE-ENV-TOKEN-not-real');
  assert.equal(await credential({ env }, { ...use, name: 'UNSET' }), undefined);
  assert.equal(await credential({ env }, { ...use, name: '__proto__' }), undefined, 'nothing inherited from Object reads as a credential');

  const { vault } = await fresh();
  await vault.put(HUMAN, REF, FAKE);
  const ctx = { env, credentials: vault.source(AGENT) };
  await assert.rejects(credential(ctx, use), CredentialDenied, 'with the vault open the environment is no way around a missing grant');
  await assert.rejects(credential(ctx, { ...use, name: 'ONLY_IN_ENV' }), CredentialDenied);

  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  assert.equal(await credential(ctx, use), FAKE, 'the vault wins over the environment');
  assert.deepEqual(await last(), { agent_id: AGENT, connector: 'linkedin', scope: 'read', tool: 'vault.read', status: 'ok' });
  assert.equal(await credential(ctx, { ...use, name: 'ONLY_IN_ENV' }), 'FAKE-ENV-ONLY-not-real');
  assert.deepEqual(await last(), { agent_id: AGENT, connector: 'linkedin', scope: 'read', tool: 'env.read', status: 'ok' });
  const text = await auditText();
  for (const value of [FAKE, ...Object.values(env)]) assert.ok(!text.includes(value));
  assert.throws(() => vault.source(''), /agent id is required/);
});

test('credential helper: the vault key is never handed out as a connector credential, with or without a database', async () => {
  const key = newKey().toString('base64'); // drawn at run time, exists only in this process
  const env = { [VAULT_KEY_ENV]: key };
  const use = { connector: 'linkedin', scope: 'read', name: VAULT_KEY_ENV };
  assert.ok(VAULT_KEY_REFUSAL.includes(VAULT_KEY_ENV), 'the helper and the key provider name the same variable');
  const refused = async (run: Promise<unknown>) => {
    const err = await run.then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof Error, 'it throws instead of returning the key');
    assert.equal(err.message, VAULT_KEY_REFUSAL, 'a fixed message');
    assert.ok(!err.message.includes(key), 'the message never echoes the value');
  };
  await refused(credential({ env }, use));

  const { vault } = await fresh();
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  const before = await auditText();
  await refused(credential({ env, credentials: vault.source(AGENT) }, use));
  assert.equal(await auditText(), before, 'refused before the vault is asked: no env.read row claims a release');
});

test('credential helper: the vault key is refused in any letter case and with surrounding whitespace, by the one shared guard', async () => {
  // On Windows environment names are not case-sensitive, so each of these reads the key there.
  const key = newKey().toString('base64');
  const variants = ['LODESTAR_VAULT_KEY', 'lodestar_vault_key', 'Lodestar_Vault_Key', 'lodestar_VAULT_key', ' LODESTAR_VAULT_KEY', 'LODESTAR_VAULT_KEY ', '\tlodestar_vault_key\n'];
  for (const name of variants) {
    assert.equal(isVaultKeyName(name), true, JSON.stringify(name));
    assert.throws(() => refuseVaultKeyName(name), (e: Error) => e.message === VAULT_KEY_REFUSAL);
    // The variable is set under exactly this name, as a case-insensitive platform would resolve it.
    const env = { [name]: key };
    const err = await credential({ env }, { connector: 'linkedin', scope: 'read', name }).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof Error && err.message === VAULT_KEY_REFUSAL && !err.message.includes(key), JSON.stringify(name));
  }
  // Other names pass: the guard is for one variable, not a pattern.
  for (const name of ['LODESTAR_VAULT_KEY_ID', 'LODESTAR_VAULT_DIR', 'LODESTAR_VAULT_KEYS', 'VAULT_KEY', 'LINKEDIN_ACCESS_TOKEN', '', undefined, 7]) assert.equal(isVaultKeyName(name), false, String(name));
  assert.equal(await credential({ env: { LODESTAR_VAULT_KEY_ID: 'k2' } }, { connector: 'linkedin', scope: 'read', name: 'LODESTAR_VAULT_KEY_ID' }), 'k2');

  // A configured adapter with a differently cased name gets the refusal, and nothing is sent.
  let sent = 0;
  const fetchStub = (async () => {
    sent++;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const config = { use: 'linkedin', organization: '2414183', token_env: 'lodestar_vault_key' };
  const channel: Channel = { id: 'linkedin-acme-tea', platform: 'linkedin', purpose: 'Show the tea being made', owner: 'human', status: 'live', adapter: config };
  await assert.rejects(linkedinAdapter(config, { fetch: fetchStub }).read!(channel, { env: { lodestar_vault_key: key }, repo: '/nowhere' }), (e: Error) => !e.message.includes(key));
  assert.equal(sent, 0);
});

test('docs connector: its token goes through the helper, so the vault key is refused, a grant is needed and each request is a row', async () => {
  const key = newKey().toString('base64');
  const sent: string[] = [];
  const fetchStub = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    sent.push(new Headers(init.headers).get('authorization') ?? '');
    return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const search = `${NOTION_API_ORIGIN}/v1/search`;

  // No database: the vault key's name is refused with the fixed text and nothing is sent.
  await assert.rejects(notionRequest({ fetch: fetchStub, env: { LODESTAR_VAULT_KEY: key }, tokenEnv: 'LODESTAR_VAULT_KEY' }, 'POST', search, {}), (e: Error) => e instanceof DocsSourceError && e.message === VAULT_KEY_REFUSAL && !e.message.includes(key));
  assert.equal(sent.length, 0);

  // A vault is open: no grant, no token, no request; the environment is no way around it.
  const { vault } = await fresh();
  const deps = { fetch: fetchStub, env: { NOTION_TOKEN: 'FAKE-ENV-not-real-0000' }, credentials: vault.source(AGENT) };
  await assert.rejects(notionRequest(deps, 'POST', search, {}), (e: Error) => e instanceof DocsSourceError && e.message === TOKEN_NOT_RELEASED);
  assert.equal(sent.length, 0);
  assert.deepEqual(await last(), { agent_id: AGENT, connector: 'notion', scope: 'read', tool: 'vault.read', status: 'denied' });

  await vault.grant(HUMAN, { agentId: AGENT, connector: 'notion', scope: 'read' });
  await notionRequest(deps, 'POST', search, {});
  assert.deepEqual(sent, ['Bearer FAKE-ENV-not-real-0000']);
  assert.deepEqual(await last(), { agent_id: AGENT, connector: 'notion', scope: 'read', tool: 'env.read', status: 'ok' });

  await vault.put(HUMAN, { connector: 'notion', name: 'NOTION_TOKEN', scope: 'read' }, FAKE);
  await notionRequest(deps, 'POST', search, {});
  assert.equal(sent.at(-1), `Bearer ${FAKE}`, 'the vault wins over the environment');
  assert.deepEqual(await last(), { agent_id: AGENT, connector: 'notion', scope: 'read', tool: 'vault.read', status: 'ok' });
  const text = await auditText();
  for (const value of [FAKE, key, 'FAKE-ENV-not-real-0000']) assert.ok(!text.includes(value));
});

test('adapters: a channel read and a post take their token through the vault, and each use is a row with agent id and scope', async () => {
  const { vault } = await fresh();
  await vault.put(HUMAN, REF, FAKE);
  await vault.put(HUMAN, { ...REF, scope: 'publish' }, `${FAKE}-publish`);
  const sent: string[] = [];
  const fetchStub = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    sent.push(new Headers(init.headers).get('authorization') ?? '');
    return new Response(JSON.stringify({}), { status: init.method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json', 'x-restli-id': 'urn:li:share:1' } });
  }) as typeof fetch;
  const config = { use: 'linkedin', organization: '2414183', token_env: 'LINKEDIN_ACCESS_TOKEN' };
  const channel: Channel = { id: 'linkedin-acme-tea', platform: 'linkedin', purpose: 'Show the tea being made', owner: 'human', status: 'live', adapter: config };
  const post = { id: 'p1', author: 'herald-a', theater: 'social', channel: 'linkedin', body: 'Acme Tea opens its spring list on Monday.', state: 'approved', queuedAt: '2026-12-14T12:00:00Z' } as const;
  const ctx = { env: {}, repo: '/nowhere', credentials: vault.source(AGENT) };
  const before = (await auditRows()).length;

  // No grant: the adapter gets nothing and contacts nothing.
  await assert.rejects(linkedinAdapter(config, { fetch: fetchStub }).read!(channel, ctx), CredentialDenied);
  await assert.rejects(linkedinPostingAdapter(config, { fetch: fetchStub }).publish(post, ctx), CredentialDenied);
  assert.equal(sent.length, 0);

  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  await linkedinAdapter(config, { fetch: fetchStub }).read!(channel, ctx);
  assert.ok(sent.length > 0 && sent.every((h) => h === `Bearer ${FAKE}`), 'the read used the secret kept for the read scope');
  await assert.rejects(linkedinPostingAdapter(config, { fetch: fetchStub }).publish(post, ctx), CredentialDenied, 'a read grant does not publish');

  sent.length = 0;
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'publish' });
  await linkedinPostingAdapter(config, { fetch: fetchStub }).publish(post, ctx);
  assert.deepEqual(sent, [`Bearer ${FAKE}-publish`]);

  const rows = (await auditRows()).slice(before).filter((r) => r.tool === 'vault.read');
  assert.deepEqual(rows.map((r) => `${r.scope} ${r.status}`), ['read denied', 'publish denied', 'read ok', 'publish denied', 'publish ok'], 'one row per credential use');
  for (const r of rows) assert.ok(r.agent_id === AGENT && r.connector === 'linkedin' && r.scope);
  assert.ok(!(await auditText()).includes(FAKE));
});

test('coverage: no adapter or docs connector reads a credential from the environment except through the helper', () => {
  const dirs = ['src/channels', 'src/publish', 'src/runtime', 'src/vault', 'src/docs'];
  const files = dirs.flatMap((d) => readdirSync(join(REPO, d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && /\.(ts|mjs|js)$/.test(e.name)).map((e) => join(e.parentPath, e.name)));
  assert.ok(files.length > 20);
  // A read of one variable out of an environment object: `env[...]`, `ctx.env.NAME`, `process.env.NAME`.
  const read = /\benv\s*\[|\bctx\.env\b|\bprocess\.env\s*\.|\benv\.[A-Z_]{2}/;
  const allowed = new Map<string, RegExp[]>([
    // The helper itself.
    ['src/vault/credential.ts', [/Object\.hasOwn\(ctx\.env, use\.name\) \? ctx\.env\[use\.name\]/, /^\s*(\*|\/\/)/]],
    // The key and the database folder: configuration of the vault itself, read by name with hasOwn.
    ['src/vault/crypto.ts', [/Object\.hasOwn\(env, name\) \? env\[name\]/]],
    ['src/vault/cli.ts', [/Object\.hasOwn\(env, name\) && env\[name\] \? env\[name\]/]],
    // The mock adapter's clock, not a credential.
    ['src/channels/adapters.ts', [/LODESTAR_MOCK_NOW/, /mockNow\(ctx\.env\)/]],
    ['src/channels/monitor.ts', [/LODESTAR_MOCK_NOW/]],
    // Where the vault's database is, not a credential.
    ['src/docs/cli.ts', [/Object\.hasOwn\(env, VAULT_DIR_ENV\) && env\[VAULT_DIR_ENV\]/]],
  ]);
  const found: string[] = [];
  for (const file of files) {
    const rel = file.slice(REPO.length).replace(/\\/g, '/').replace(/^\//, '');
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (read.test(line) && !(allowed.get(rel) ?? []).some((ok) => ok.test(line))) found.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(found, [], 'a credential read from the environment outside src/vault/credential.ts');

  // The check can fail: the line this change removed from the adapters is one it catches.
  for (const old of ['const raw = ctx.env[urlEnv];', 'const secret = ctx.env[config.secret_env];', 'const held = Object.hasOwn(ctx.env, name) ? ctx.env[name] : undefined;', 'const t = process.env.TOKEN;']) assert.ok(read.test(old), old);
  for (const file of ['src/channels/linkedin.ts', 'src/channels/meta.ts', 'src/publish/linkedin.ts', 'src/publish/adapters.ts']) assert.match(readFileSync(join(REPO, file), 'utf8'), /await credential\(ctx, \{ connector: /, file);
  assert.match(readFileSync(join(REPO, 'src/docs/notion.ts'), 'utf8'), /await credential\(\{ env: .*\{ connector: 'notion', scope: 'read', name \}\)/);
});

test('no plaintext at rest: nothing in the database folder or in any table holds the secret, and the scan is proven able to find one', async () => {
  const dir = tmp('rest');
  const key = newKey();
  const disk = await openEmbedded(dir);
  await migrate(disk);
  const vault = await CredentialVault.open(disk, { keys: provider(key) });
  await vault.put(HUMAN, REF, FAKE);
  await vault.grant(HUMAN, { agentId: AGENT, connector: 'linkedin', scope: 'read' });
  assert.equal(await vault.withSecret(AGENT, REF, (v) => v), FAKE);
  await vault.put(HUMAN, REF, FAKE); // an overwrite leaves the old row version in the files too

  // Every table, every column, as text.
  const tables = (await disk.query<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'`)).rows.map((r) => r.t);
  assert.ok(tables.includes('vault_secrets') && tables.includes('audit_log'));
  for (const t of tables) {
    const dump = JSON.stringify((await disk.query(`SELECT to_jsonb(x) AS row FROM "${t}" x`)).rows);
    for (const form of [FAKE, Buffer.from(FAKE).toString('base64').replace(/=+$/, ''), Buffer.from(FAKE).toString('hex'), key.toString('base64'), key.toString('hex')]) assert.ok(!dump.includes(form), `table ${t}`);
  }
  await disk.close();

  // Every file in the folder, as raw bytes, the write-ahead log included.
  const files = filesOf(dir);
  assert.ok(files.length > 100 && files.some((f) => /pg_wal/.test(f.path) && f.bytes.length > 0), 'the scan reads the whole folder, pg_wal included');
  assert.ok(files.every((f) => f.bytes.length === statSync(f.path).size));
  assert.deepEqual(filesHolding(dir, FAKE), [], 'the secret is nowhere in the folder');
  assert.ok(!files.some((f) => f.bytes.includes(key) || f.bytes.includes(Buffer.from(key.toString('base64')))), 'the key is nowhere in the folder');

  // Control: the same value stored without encryption, in a database made the same way, is found
  // by the same scan. Without this, "zero hits" could mean the scan cannot see into the files.
  const control = tmp('control');
  const plain = await openEmbedded(control);
  await migrate(plain);
  await plain.exec('CREATE TABLE unencrypted (v text)');
  await plain.query('INSERT INTO unencrypted (v) VALUES ($1)', [FAKE]);
  await plain.close();
  const hits = filesHolding(control, FAKE);
  assert.ok(hits.length > 0, 'the scan finds a value stored in the clear');
  assert.ok(hits.some((p) => /pg_wal/.test(p)), 'and finds it in the write-ahead log');
  assert.ok(hits.some((p) => !/pg_wal/.test(p)), 'and in the table file');
});

test('cli: vault put reads stdin only, list never prints a value, audit verify prints the head, and no key means no vault', () => {
  const dir = tmp('cli');
  const key = newKey().toString('base64');
  const base = { ...process.env, LODESTAR_AGENT: 'builder-cli', LODESTAR_ROLE: 'builder', LODESTAR_VAULT_DIR: dir };
  delete (base as Record<string, unknown>).LODESTAR_VAULT_KEY;
  const run = (args: string[], opts: { input?: string; key?: string | null } = {}) => {
    const env = opts.key === null ? base : { ...base, LODESTAR_VAULT_KEY: opts.key ?? key };
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: REPO, env, input: opts.input ?? '', encoding: 'utf8' });
    assert.ok(!`${r.stdout}${r.stderr}`.includes(FAKE), `${args.join(' ')}: the value is never printed`);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(key), `${args.join(' ')}: the key is never printed`);
    return r;
  };

  const noKey = run(['vault', 'put', 'linkedin', 'LINKEDIN_ACCESS_TOKEN', '--scope', 'read'], { input: FAKE, key: null });
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /LODESTAR_VAULT_KEY is not set; the vault stays closed/);
  const badKey = run(['vault', 'list'], { key: 'bm90LWEta2V5' });
  assert.equal(badKey.status, 1);
  assert.match(badKey.stderr, /LODESTAR_VAULT_KEY must hold 32 random bytes/);
  assert.ok(!badKey.stderr.includes('bm90LWEta2V5'));

  // A value given as an argument is refused, and not repeated.
  const asArg = run(['vault', 'put', 'linkedin', 'LINKEDIN_ACCESS_TOKEN', FAKE, '--scope', 'read']);
  assert.equal(asArg.status, 1);
  assert.match(asArg.stderr, /the value is never an argument/);

  const put = run(['vault', 'put', 'linkedin', 'LINKEDIN_ACCESS_TOKEN', '--scope', 'read'], { input: `${FAKE}\n` });
  assert.equal(put.status, 0, put.stderr);
  assert.match(put.stdout, /stored linkedin\/LINKEDIN_ACCESS_TOKEN for scope read/);
  const list = run(['vault', 'list']);
  assert.match(list.stdout, /linkedin\/LINKEDIN_ACCESS_TOKEN {2}scope read {2}key env-1/);
  assert.equal(run(['vault', 'grant', 'builder-cli', 'linkedin:read']).status, 0);
  assert.match(run(['vault', 'grants']).stdout, /builder-cli {2}linkedin:read/);

  // audit verify needs no key.
  const verify = run(['audit', 'verify'], { key: null });
  assert.equal(verify.status, 0, verify.stderr);
  const head = /^head (2:[0-9a-f]{64})$/m.exec(verify.stdout)?.[1];
  assert.ok(head, 'the head is printed as SEQ:HASH');
  assert.match(verify.stdout, /does not rule out a rewrite or a cut tail/);

  assert.equal(run(['vault', 'rm', 'linkedin', 'LINKEDIN_ACCESS_TOKEN', '--scope', 'read']).status, 0);
  const anchored = run(['audit', 'verify', '--expect', head!], { key: null });
  assert.equal(anchored.status, 0, anchored.stderr);
  assert.match(anchored.stdout, /^head 3:[0-9a-f]{64}$/m);
  assert.match(anchored.stdout, /still contains the recorded row 2/);
  const wrong = run(['audit', 'verify', '--expect', `2:${'ab'.repeat(32)}`], { key: null });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /FAILED\. row 2 is not the row that was recorded/);
  const beyond = run(['audit', 'verify', '--expect', `9:${'ab'.repeat(32)}`], { key: null });
  assert.equal(beyond.status, 1);
  assert.match(beyond.stderr, /rows were removed from the end, or this is another log/);
  assert.equal(run(['audit', 'verify', '--expect', 'nonsense'], { key: null }).status, 1);
  assert.deepEqual(filesHolding(dir, FAKE), [], 'after a put through the CLI the folder holds no plaintext');
});
