/**
 * The built-in `notion` docs source: reads the pages a Notion integration can see. It only reads.
 * It can send exactly three requests, all to api.notion.com (`REQUESTS` below); anything else
 * throws before a request leaves. The search request is a POST because that is how Notion takes a
 * query; it changes nothing. A redirect is refused, so the token never leaves that origin. The
 * token comes from an environment variable at the moment of each request; it is never stored,
 * printed or put in an error.
 *
 * API ASSUMPTIONS. Source for all of them: the official SDK package `@notionhq/client` 5.35.2 as
 * published on registry.npmjs.org, read on 2026-12-15. SDK PACKAGE ONLY, NOT VERIFIED LIVE: no
 * workspace was contacted and Notion's documentation site was not reachable while this was built.
 * Parsing is tested on invented responses shaped as the SDK's types describe.
 * 1. Endpoints: base `https://api.notion.com/v1/`; `POST search`; `GET pages/{page_id}`;
 *    `GET pages/{page_id}/markdown`.
 * 2. Version header: `Notion-Version`, sent as `2025-09-03` (the SDK's default).
 * 3. Authentication: `Authorization: Bearer <integration token>`.
 * 4. Search body: `filter: { property: 'object', value: 'page' }`, `sort: { direction, timestamp:
 *    'last_edited_time' }`, `page_size` (100 assumed to be the most allowed), `start_cursor`.
 * 5. Paging: the answer is `{ results, has_more, next_cursor }`; `next_cursor` goes back as
 *    `start_cursor`. Assumed: search returns each page the integration can see once.
 * 6. Page object: `id` (a UUID), `url`, `last_edited_time` (ISO), `in_trash`, `parent` as
 *    `{ type: 'page_id', page_id }` for a page under a page, and `properties` holding one entry
 *    with `type: 'title'` whose `title` is a list of `{ plain_text }`.
 * 7. Markdown response shape: `{ markdown, truncated, unknown_block_ids }`. `truncated: true` is
 *    taken to mean the text is incomplete; so is a non-empty `unknown_block_ids`.
 * 8. Root-page narrowing: search has no "under this page" filter (assumed), so the importer
 *    narrows by following `parent.page_id` among the listed pages. A page whose chain passes
 *    through something that is not a listed page (a database, a block, an unshared page) is
 *    treated as outside the root.
 * 9. Rate limits: unknown. Requests are sent one at a time and never retried; HTTP 429 is assumed
 *    to mean "slow down" and ends the import with a message to try later.
 * 10. Error codes: 401 for a refused token, 403 for a missing capability, 404 for a page that is
 *    not shared with the integration, 429 for a rate limit. All assumed from common practice.
 * 11. Scopes: an internal integration with the "read content" capability, with each page (or a
 *    parent of it) shared with the integration by the workspace owner. Assumed.
 * OPP-0075 is the item that checks all of this against a real workspace.
 */
import { DocsSourceError, type DocsPage, type DocsSource, type SourceDoc, type SourceDocRef } from './types.ts';

/** The only origin this source talks to. */
export const NOTION_API_ORIGIN = 'https://api.notion.com';
export const NOTION_API_VERSION = '2025-09-03';
/** The variable read for the token when the caller names none. */
export const NOTION_TOKEN_ENV = 'NOTION_TOKEN';
const TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;

const UUID = '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}';
/** Every request this source may send: method and exact path pattern. No query string is ever allowed. */
export const REQUESTS: readonly { method: 'GET' | 'POST'; path: RegExp; what: string }[] = [
  { method: 'POST', path: /^\/v1\/search$/, what: 'list pages (a query; it changes nothing)' },
  { method: 'GET', path: new RegExp(`^/v1/pages/${UUID}$`), what: 'read one page object' },
  { method: 'GET', path: new RegExp(`^/v1/pages/${UUID}/markdown$`), what: 'read one page as markdown' },
];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A page id in its one stored spelling: lower-case with dashes. Null when it is not a UUID. */
export function notionPageId(value: unknown): string | null {
  if (typeof value !== 'string' || !new RegExp(`^${UUID}$`, 'i').test(value.trim())) return null;
  const hex = value.trim().toLowerCase().replaceAll('-', '');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Throws unless `method` and `url` are one of the three allowed requests. Nothing given is echoed. */
export function assertAllowedRequest(method: string, url: string): void {
  const refuse = (): never => {
    throw new DocsSourceError('refused: the notion source may send only its three read requests to api.notion.com, and this is not one of them');
  };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return refuse();
  }
  // `href` is compared as well, so a URL that only normalises to an allowed one (userinfo, dot segments, a port) is refused too.
  if (u.origin !== NOTION_API_ORIGIN || u.search || u.hash || u.username || u.password || u.href !== `${NOTION_API_ORIGIN}${u.pathname}` || url !== u.href) refuse();
  if (!REQUESTS.some((r) => r.method === method && r.path.test(u.pathname))) refuse();
}

export interface NotionDeps {
  /** Injected in tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Where the token is read from. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** The name of the environment variable that holds the integration token. */
  tokenEnv?: string;
}

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/**
 * Sends one allowed request and returns the parsed JSON object. Every failure is a
 * `DocsSourceError` whose text was written here: never the fetch error's own text and never the
 * response body, since either could carry the token or what Notion echoed.
 */
export async function notionRequest(deps: NotionDeps, method: string, url: string, body?: unknown): Promise<Record<string, unknown>> {
  assertAllowedRequest(method, url);
  const name = deps.tokenEnv ?? NOTION_TOKEN_ENV;
  if (!ENV_NAME.test(name)) throw new DocsSourceError('--token-env takes the name of an environment variable, not a value');
  const env = deps.env ?? process.env;
  const token = ((Object.hasOwn(env, name) ? env[name] : undefined) ?? '').trim();
  if (!token) throw new DocsSourceError(`environment variable ${name} is not set; the workspace owner creates a read-only integration token and sets it where \`lodestar docs import\` runs`);
  if (!/^[\x21-\x7e]+$/.test(token)) throw new DocsSourceError(`the value of ${name} does not look like a Notion integration token; set ${name} again`);
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(url, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, 'Notion-Version': NOTION_API_VERSION, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new DocsSourceError(`Notion read failed: ${timedOut ? `no answer in ${TIMEOUT_MS / 1000}s` : 'network error'}`);
  }
  const s = res.status;
  if ((s >= 300 && s < 400) || res.type === 'opaqueredirect') throw new DocsSourceError('Notion read failed: the API answered with a redirect, which is refused so that the token never leaves api.notion.com');
  if (s === 401) throw new DocsSourceError(`Notion refused the token in ${name} (HTTP 401): it may be revoked or mistyped. The workspace owner creates a new one and sets ${name} again`);
  if (s === 403) throw new DocsSourceError(`Notion refused the read (HTTP 403): the integration behind ${name} needs the "read content" capability`);
  if (s === 404) throw new DocsSourceError('Notion read failed: HTTP 404. A page is gone or is not shared with the integration');
  if (s === 429) throw new DocsSourceError('Notion read failed: rate limit reached (HTTP 429). Nothing is retried; run the import again later');
  if (s !== 200) throw new DocsSourceError(`Notion read failed: HTTP ${s}`);
  try {
    const parsed = record(await res.json());
    if (parsed) return parsed;
  } catch {
    // falls through
  }
  throw new DocsSourceError('Notion read failed: unexpected response');
}

const unexpected = (): never => {
  throw new DocsSourceError('Notion read failed: unexpected response');
};

function refOf(page: Record<string, unknown>): SourceDocRef {
  const id = notionPageId(page.id) ?? unexpected();
  const parent = record(page.parent);
  const parentId = parent?.type === 'page_id' ? (notionPageId(parent.page_id) ?? undefined) : undefined;
  return { id, ...(parentId ? { parentId } : {}), trashed: page.in_trash === true || page.archived === true };
}

function titleOf(page: Record<string, unknown>): string {
  for (const prop of Object.values(record(page.properties) ?? {})) {
    const p = record(prop);
    if (p?.type !== 'title' || !Array.isArray(p.title)) continue;
    return p.title.map((t) => (typeof record(t)?.plain_text === 'string' ? (record(t)!.plain_text as string) : '')).join('').trim();
  }
  return '';
}

/** The pages shared with the integration whose token is in the named environment variable. */
export function notionSource(deps: NotionDeps = {}): DocsSource {
  return {
    name: 'notion',
    async listDocs(cursor?: string): Promise<DocsPage> {
      const answer = await notionRequest(deps, 'POST', `${NOTION_API_ORIGIN}/v1/search`, {
        filter: { property: 'object', value: 'page' },
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        page_size: PAGE_SIZE,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      if (!Array.isArray(answer.results)) unexpected();
      const docs = (answer.results as unknown[]).map((r) => {
        const page = record(r) ?? unexpected();
        return page.object === 'page' ? refOf(page) : null;
      });
      const more = answer.has_more === true;
      if (more && (typeof answer.next_cursor !== 'string' || !answer.next_cursor)) unexpected();
      return { docs: docs.filter((d): d is SourceDocRef => d !== null), ...(more ? { next: answer.next_cursor as string } : {}) };
    },
    async getDoc(id: string): Promise<SourceDoc> {
      const pageId = notionPageId(id);
      if (!pageId) throw new DocsSourceError('refused: that is not a Notion page id');
      const page = await notionRequest(deps, 'GET', `${NOTION_API_ORIGIN}/v1/pages/${pageId}`);
      const ref = refOf(page);
      if (ref.id !== pageId) unexpected();
      const edited = typeof page.last_edited_time === 'string' && !Number.isNaN(Date.parse(page.last_edited_time)) ? page.last_edited_time : undefined;
      const text = await notionRequest(deps, 'GET', `${NOTION_API_ORIGIN}/v1/pages/${pageId}/markdown`);
      if (typeof text.markdown !== 'string') unexpected();
      return {
        ...ref,
        url: typeof page.url === 'string' ? page.url : '',
        title: titleOf(page),
        version: edited ?? '',
        ...(edited ? { editedAt: new Date(edited).toISOString() } : {}),
        body: text.markdown as string,
        truncated: text.truncated === true || (Array.isArray(text.unknown_block_ids) && text.unknown_block_ids.length > 0),
      };
    },
  };
}
