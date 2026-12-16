/**
 * The `confluence` docs source: reads the current pages of ONE space on a Confluence Cloud site
 * (decision 0030). It only reads. It can send exactly three GET requests, to one site, each with an
 * exact set of query parameters (`REQUESTS` below); anything else throws before a request leaves. A
 * redirect is refused, so the credentials never leave the site. The site, the account email and the
 * API token come from environment variables at the moment of each request; none of them is stored,
 * printed or put in an error. Neither is the space key, the root page id or a variable's name as the
 * caller gave it: every message here is fixed text.
 *
 * A read is whole or it is unknown. A page answer that is missing a field, or holds one of the wrong
 * type, is not read as "empty": `getDoc` throws a `doc`-scope error and the importer keeps what is
 * stored. The body is converted from storage format by `storageToMarkdown`
 * (src/docs/confluence-storage.ts); anything it does not understand marks the page partial.
 *
 * API ASSUMPTIONS. Source for all of them: the typings and request code of the npm package
 * `confluence.js` 3.3.1 (registry.npmjs.org, read on 2026-12-15; MIT), a COMMUNITY client, not
 * published by Atlassian. COMMUNITY PACKAGE ONLY, NOT VERIFIED LIVE: no site was contacted, and
 * Atlassian's developer documentation was not reachable while this was built. Parsing is tested on
 * invented responses shaped as that package's types describe.
 * 1. Endpoints: Confluence Cloud REST v2 under `https://<site>.atlassian.net/wiki/api/v2/`:
 *    `GET spaces?keys=KEY&limit=1`, `GET spaces/{id}/pages?limit=250&status=current[&cursor=C]`,
 *    `GET pages/{id}?body-format=storage`. Data Center/Server and REST v1 are not supported.
 * 2. Site: a host of the form `<name>.atlassian.net`. Any other host is refused.
 * 3. Authentication: HTTP Basic with `email:api_token` (UTF-8, base64).
 * 4. Space lookup: the answer is `{ results: [{ id, key, ... }] }`; the space whose `key` equals
 *    the one asked for is taken. An id is a string of digits.
 * 5. Paging: the listing answers `{ results, _links: { next? } }`. `next` is a path to the same
 *    listing with a `cursor` parameter; it is not followed as a URL: only its cursor is taken and the
 *    next request is built here. No `next` means the last page. 250 is assumed to be the largest
 *    `limit` allowed.
 * 6. Page object: `id`, `status` (`current`, `archived`, `trashed`, `deleted`), `title`,
 *    `parentId` and `parentType` (`page`, `folder`, `database`, `whiteboard`, `embed`),
 *    `version: { number, createdAt }`, `body.storage: { representation: 'storage', value }`,
 *    `_links: { base: 'https://<site>/wiki', webui: '/spaces/...' }`.
 * 7. Storage format: XHTML with `ac:` and `ri:` elements; the converter's list and what it misses
 *    are in docs/docs-connector.md.
 * 8. Root-page narrowing: the importer follows `parentId` among the listed pages, and only when
 *    `parentType` is `page`. A page under a folder, a database or anything else counts as outside
 *    the root.
 * 9. Archived pages: skipped like trashed ones (the listing asks for `status=current`; this matters
 *    only for a page archived between the listing and the read).
 * 10. Rate limits: unknown. Requests are sent one at a time and never retried; HTTP 429 is assumed to
 *    mean "slow down" and ends the import with a message to try later.
 * 11. Error codes: 401 for a refused token, 403 for no permission, 404 for a page that is gone or not
 *    visible, 429 for a rate limit. All assumed from common practice.
 * 12. Scopes: the token acts as the account that created it; that account needs View on the space.
 * The follow-up candidate filed with this source checks all of this against a real site.
 */
import { storageToMarkdown } from './confluence-storage.ts';
import { isEnvName } from './notion.ts';
import { VAULT_KEY_REFUSAL, credential, isVaultKeyName, type CredentialSource } from '../vault/credential.ts';
import { DocsSourceError, type DocsPage, type DocsSource, type SourceDoc, type SourceDocRef } from './types.ts';

/** The variables read when the caller names none. */
export const CONFLUENCE_SITE_ENV = 'CONFLUENCE_SITE';
export const CONFLUENCE_EMAIL_ENV = 'CONFLUENCE_EMAIL';
export const CONFLUENCE_TOKEN_ENV = 'CONFLUENCE_API_TOKEN';
const TIMEOUT_MS = 20_000;
export const PAGE_LIMIT = 250;

/** A Confluence Cloud host. Matched after lower-casing; a scheme, path, port or userinfo is refused. */
const SITE = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
const DIGITS = /^[1-9][0-9]{0,19}$/;
const SPACE_KEY = /^[A-Za-z0-9_~:-]{1,128}$/;
const CURSOR = /^[A-Za-z0-9_=+/.:-]{1,512}$/;

/** Every request this source may send. Each allows an exact set of query parameters. */
export const REQUESTS: readonly { method: 'GET'; path: RegExp; query: readonly string[]; optional: readonly string[]; what: string }[] = [
  { method: 'GET', path: /^\/wiki\/api\/v2\/spaces$/, query: ['keys', 'limit'], optional: [], what: 'find the space by its key' },
  { method: 'GET', path: /^\/wiki\/api\/v2\/spaces\/[1-9][0-9]{0,19}\/pages$/, query: ['limit', 'status'], optional: ['cursor'], what: 'list the current pages of the space' },
  { method: 'GET', path: /^\/wiki\/api\/v2\/pages\/[1-9][0-9]{0,19}$/, query: ['body-format'], optional: [], what: 'read one page with its body in storage format' },
];

/** True for a space key in the accepted charset and length. */
export const isSpaceKey = (value: unknown): value is string => typeof value === 'string' && SPACE_KEY.test(value);
/** A Confluence page id in its one spelling (digits), or null. */
export const confluencePageId = (value: unknown): string | null => (typeof value === 'string' && DIGITS.test(value) ? value : null);
/** The site host from a variable's value, lower-cased, or null when it is not `<name>.atlassian.net`. */
export function confluenceSite(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return SITE.test(v) ? v : null;
}

/** The one line for an `--*-env` option that is not a name. Fixed text: it does not repeat what was passed. */
export const ENV_NAME_REFUSED = '--site-env, --email-env and --token-env take the NAME of an environment variable (upper-case letters, digits and underscores), never the value itself. What was passed is not repeated here';
const VARS = 'the environment variables for the Confluence site, account email and API token (CONFLUENCE_SITE, CONFLUENCE_EMAIL, CONFLUENCE_API_TOKEN, or those named by --site-env, --email-env and --token-env)';

const refuse = (): never => {
  throw new DocsSourceError('refused: the confluence source may send only its three read requests to the configured site, and this is not one of them');
};

/** Checks one `name=value` query value for the request it belongs to. Values are compared as sent, encoded. */
function allowedValue(name: string, raw: string): boolean {
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return false;
  }
  if (encodeURIComponent(value) !== raw) return false;
  switch (name) {
    case 'keys':
      return isSpaceKey(value);
    case 'limit':
      return value === '1' || value === String(PAGE_LIMIT);
    case 'status':
      return value === 'current';
    case 'cursor':
      return CURSOR.test(value);
    case 'body-format':
      return value === 'storage';
    default:
      return false;
  }
}

/** Throws unless `method` and `url` are one of the three allowed requests to `https://<site>`. Nothing given is echoed. */
export function assertAllowedRequest(site: string, method: string, url: string): void {
  const host = confluenceSite(site);
  if (!host || host !== site) refuse();
  const origin = `https://${host}`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return refuse();
  }
  // `href` is compared as well, so a URL that only normalises to an allowed one (userinfo, dot segments, a port, case) is refused too.
  if (u.origin !== origin || u.hash || u.username || u.password || u.port || url !== u.href || !url.startsWith(`${origin}/`)) refuse();
  const rule = REQUESTS.find((r) => r.method === method && r.path.test(u.pathname));
  if (!rule) return refuse();
  const pairs = u.search ? u.search.slice(1).split('&') : [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) refuse();
    const name = pair.slice(0, eq);
    if (seen.has(name) || !(rule.query.includes(name) || rule.optional.includes(name))) refuse();
    if (!allowedValue(name, pair.slice(eq + 1))) refuse();
    seen.add(name);
  }
  if (!rule.query.every((q) => seen.has(q))) refuse();
  // The space lookup asks for one space; the listing asks for the largest page.
  if (rule.query.includes('keys') && u.searchParams.get('limit') !== '1') refuse();
  if (rule.query.includes('status') && u.searchParams.get('limit') !== String(PAGE_LIMIT)) refuse();
}

export interface ConfluenceDeps {
  /** The key of the one space to read. Checked against a fixed charset; never printed. */
  space: string;
  /** Injected in tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Where the site and credentials are read from. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  siteEnv?: string;
  emailEnv?: string;
  tokenEnv?: string;
  /** The audited credential path (docs/vault.md). Absent: the three variables are read from the environment, unaudited. */
  credentials?: CredentialSource;
}

/** Fixed text for credentials the vault did not hand over. It names the grant and never a value. */
export const CONFLUENCE_NOT_RELEASED = 'the vault did not release the Confluence credentials: the agent running the import needs the grant confluence:read (`lodestar vault grant`), and the vault must be readable. Nothing was sent';

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

interface Credentials {
  site: string;
  auth: string;
}

/**
 * Reads the site and credentials, now, through the one credential helper: with a vault open each of
 * the three needs the grant confluence:read and is recorded before it is handed over (docs/vault.md).
 * Every failure is fixed text.
 */
async function credentials(deps: ConfluenceDeps): Promise<Credentials> {
  const names = [deps.siteEnv ?? CONFLUENCE_SITE_ENV, deps.emailEnv ?? CONFLUENCE_EMAIL_ENV, deps.tokenEnv ?? CONFLUENCE_TOKEN_ENV];
  if (!names.every((n) => isEnvName(n))) throw new DocsSourceError(ENV_NAME_REFUSED);
  if (names.some((n) => isVaultKeyName(n))) throw new DocsSourceError(VAULT_KEY_REFUSAL);
  const ctx = { env: (deps.env ?? process.env) as NodeJS.ProcessEnv, credentials: deps.credentials };
  const values: string[] = [];
  for (const name of names) {
    try {
      values.push(((await credential(ctx, { connector: 'confluence', scope: 'read', name })) ?? '').trim());
    } catch (e) {
      // Fixed text either way: the helper's own errors are not passed on.
      throw new DocsSourceError(e instanceof Error && e.message === VAULT_KEY_REFUSAL ? VAULT_KEY_REFUSAL : CONFLUENCE_NOT_RELEASED);
    }
  }
  const [siteRaw, email, token] = values as [string, string, string];
  if (!siteRaw || !email || !token) throw new DocsSourceError(`one of ${VARS} is not set; the site owner creates an API token for a read-only account and sets them where \`lodestar docs import\` runs`);
  const site = confluenceSite(siteRaw);
  if (!site) throw new DocsSourceError('the Confluence site variable must hold only a host of the form <name>.atlassian.net (no scheme, path or port); set it again');
  if (email.length > 254 || !/^[\x21-\x7e]+$/.test(email) || email.includes(':') || !email.includes('@')) throw new DocsSourceError('the Confluence email variable does not look like an account email; set it again');
  if (token.length > 2048 || !/^[\x21-\x7e]+$/.test(token)) throw new DocsSourceError('the Confluence API token variable does not look like an API token; set it again');
  return { site, auth: `Basic ${Buffer.from(`${email}:${token}`, 'utf8').toString('base64')}` };
}

/**
 * Sends one allowed request and returns the parsed JSON object. `pathAndQuery` is joined to the site
 * read from the environment. Every failure is a `DocsSourceError` whose text was written here: never
 * the fetch error's own text and never the response body.
 */
export async function confluenceRequest(deps: ConfluenceDeps, pathAndQuery: string, scope404: 'run' | 'doc' = 'run', onSite?: (site: string) => void): Promise<Record<string, unknown>> {
  const { site, auth } = await credentials(deps);
  onSite?.(site);
  const url = `https://${site}${pathAndQuery}`;
  assertAllowedRequest(site, 'GET', url);
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Authorization: auth, Accept: 'application/json' } });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new DocsSourceError(`Confluence read failed: ${timedOut ? `no answer in ${TIMEOUT_MS / 1000}s` : 'network error'}`);
  }
  const s = res.status;
  if ((s >= 300 && s < 400) || res.type === 'opaqueredirect') throw new DocsSourceError('Confluence read failed: the site answered with a redirect, which is refused so that the credentials never leave it');
  if (s === 401) throw new DocsSourceError('Confluence refused the credentials (HTTP 401): the token may be revoked or mistyped, or the email may not match it. The site owner creates a new token and sets the variables again');
  if (s === 403) throw new DocsSourceError('Confluence refused the read (HTTP 403): the account needs View permission on the space');
  if (s === 404) throw new DocsSourceError('Confluence read failed: HTTP 404. A page or the space is gone or not visible to this account', scope404);
  if (s === 429) throw new DocsSourceError('Confluence read failed: rate limit reached (HTTP 429). Nothing is retried; run the import again later');
  if (s !== 200) throw new DocsSourceError(`Confluence read failed: HTTP ${s}`);
  try {
    const parsed = record(await res.json());
    if (parsed) return parsed;
  } catch {
    // falls through
  }
  throw new DocsSourceError('Confluence read failed: unexpected response', scope404);
}

/** The listing is not what was expected: nothing can be trusted, so the run ends. */
const unexpected = (): never => {
  throw new DocsSourceError('Confluence read failed: unexpected response');
};
/** One page's answer is not what was expected: that page is unknown, the others are read. */
const unexpectedDoc = (): never => {
  throw new DocsSourceError('Confluence read failed: unexpected response', 'doc');
};

const TRASHED = new Set(['trashed', 'deleted', 'archived']);

function refOf(page: Record<string, unknown>, bad: () => never): SourceDocRef {
  const id = confluencePageId(page.id) ?? bad();
  const status = typeof page.status === 'string' ? page.status : bad();
  if (status !== 'current' && !TRASHED.has(status)) bad();
  // Only a page under a page has a parent the importer can follow; a folder or database does not.
  const parentId = page.parentType === 'page' ? (confluencePageId(page.parentId) ?? undefined) : undefined;
  return { id, ...(parentId ? { parentId } : {}), trashed: TRASHED.has(status) };
}

/** The cursor carried by a listing's `_links.next`, which must point back at the same listing on the same site. */
function cursorOf(next: unknown, site: string, listingPath: string): string {
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//')) unexpected();
  let u: URL;
  try {
    u = new URL(next as string, `https://${site}`);
  } catch {
    return unexpected();
  }
  if (u.origin !== `https://${site}` || u.pathname !== listingPath || u.searchParams.getAll('cursor').length !== 1) unexpected();
  const cursor = u.searchParams.get('cursor')!;
  return CURSOR.test(cursor) ? cursor : unexpected();
}

/** The current pages of one space, read with the credentials in the named environment variables. */
export function confluenceSource(deps: ConfluenceDeps): DocsSource {
  let spaceId: string | undefined;
  const space = async (): Promise<string> => {
    if (spaceId) return spaceId;
    if (!isSpaceKey(deps.space)) throw new DocsSourceError('refused: --space takes a Confluence space key (letters, digits, _ ~ : -, at most 128)');
    const answer = await confluenceRequest(deps, `/wiki/api/v2/spaces?keys=${encodeURIComponent(deps.space)}&limit=1`);
    if (!Array.isArray(answer.results)) unexpected();
    const match = (answer.results as unknown[]).map((r) => record(r) ?? unexpected()).filter((r) => r.key === deps.space);
    if (match.length !== 1) throw new DocsSourceError('Confluence read failed: the space was not found or is not visible to this account');
    spaceId = confluencePageId(match[0]!.id) ?? unexpected();
    return spaceId;
  };
  return {
    name: 'confluence',
    async listDocs(cursor?: string): Promise<DocsPage> {
      if (cursor !== undefined && !CURSOR.test(cursor)) unexpected();
      const id = await space();
      const listingPath = `/wiki/api/v2/spaces/${id}/pages`;
      // The site this request went to, kept so the answer's links are checked against it without
      // reading (and, with a vault, recording) the credentials a second time.
      let site = '';
      const answer = await confluenceRequest(deps, `${listingPath}?limit=${PAGE_LIMIT}&status=current${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, 'run', (s) => (site = s));
      if (!Array.isArray(answer.results)) unexpected();
      const docs = (answer.results as unknown[]).map((r) => refOf(record(r) ?? unexpected(), unexpected));
      const links = answer._links === undefined ? {} : (record(answer._links) ?? unexpected());
      if (links.next === undefined) return { docs };
      const next = cursorOf(links.next, site, listingPath);
      // A listing that hands back the cursor it was given would never end.
      if (next === cursor) unexpected();
      return { docs, next };
    },
    async getDoc(id: string): Promise<SourceDoc> {
      const pageId = confluencePageId(id);
      if (!pageId) throw new DocsSourceError('refused: that is not a Confluence page id', 'doc');
      let site = '';
      const page = await confluenceRequest(deps, `/wiki/api/v2/pages/${pageId}?body-format=storage`, 'doc', (s) => (site = s));
      // Every field below must be there and of the right type, or the page counts as not read.
      const ref = refOf(page, unexpectedDoc);
      if (ref.id !== pageId) unexpectedDoc();
      const title = typeof page.title === 'string' ? page.title.trim() : unexpectedDoc();
      const version = record(page.version) ?? unexpectedDoc();
      const number = Number.isInteger(version.number) && (version.number as number) >= 0 ? String(version.number) : unexpectedDoc();
      const created = typeof version.createdAt === 'string' && !Number.isNaN(Date.parse(version.createdAt)) ? version.createdAt : unexpectedDoc();
      const links = record(page._links) ?? unexpectedDoc();
      if (links.base !== `https://${site}/wiki` || typeof links.webui !== 'string' || !/^\/[\x21-\x7e]*$/.test(links.webui) || links.webui.startsWith('//')) unexpectedDoc();
      const storage = record(record(page.body)?.storage) ?? unexpectedDoc();
      if (typeof storage.value !== 'string') unexpectedDoc();
      const converted = storageToMarkdown(storage.value as string);
      return {
        ...ref,
        url: `${links.base as string}${links.webui as string}`,
        title,
        version: number,
        editedAt: new Date(created).toISOString(),
        body: converted.markdown,
        truncated: converted.partial || storage.representation !== 'storage',
      };
    },
  };
}
