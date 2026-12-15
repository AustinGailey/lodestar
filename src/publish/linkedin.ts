/**
 * The built-in `linkedin` posting adapter: creates one text-only post on a LinkedIn company page
 * through the Posts API. One POST request to api.linkedin.com per post, nothing else. It only
 * receives posts that passed the publish gate (run.ts). The access token comes from the
 * environment variable the adapter entry names; it is never stored, printed or put in an error.
 *
 * Checked against LinkedIn's documentation on 2026-12-15 (not against the live API: no token
 * exists yet, so the request is tested against a fake fetch only):
 * - Create a post, `POST /rest/posts` with `author`, `commentary`, `visibility`, `distribution`,
 *   `lifecycleState` and `isReshareDisabledByAuthor`; the answer is 201 with the new post's id in
 *   the `x-restli-id` header (`urn:li:share:<id>` or `urn:li:ugcPost:<id>`); scope
 *   w_organization_social, for a member who is ADMINISTRATOR, DIRECT_SPONSORED_CONTENT_POSTER or
 *   CONTENT_ADMIN of the page; the error table (400, 401, 403, 404, 409, 422, 429, 500, 503):
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api?view=li-lms-2026-11
 * - The post schema: `commentary`, `visibility` and `lifecycleState` are required, `author` and
 *   `distribution` are required on create, `content` is optional ("Optional content indicates a
 *   post with only commentary"), PUBLISHED is the only lifecycle state accepted on create:
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/post-api-schema?view=li-lms-2026-11#post-schema
 * - `commentary` is "little text format". The reserved characters | { } @ [ ] ( ) < > # \ * _ ~
 *   must each be escaped with a backslash to be read as plain text:
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format?view=li-lms-2026-11
 * - Versioning, the `Linkedin-Version: YYYYMM` header, tokens that last 60 days: see the links at
 *   the top of src/channels/linkedin.ts.
 *
 * Not confirmed by those pages, so treat as assumptions until a live post works:
 * - No page states a maximum length for `commentary` (only that a too long one is refused with
 *   400 FIELD_LENGTH_TOO_LONG), so no length is enforced here. A post that is too long fails with
 *   the "refused the post" error.
 * - The create sample shows no header block. `Authorization: Bearer` and
 *   `Content-Type: application/json` are assumed, as in the page's other samples.
 * - 401 is documented only for an empty or missing token. A wrong or expired one is assumed to
 *   answer 401 too.
 * - The post's public address is assumed to be `https://www.linkedin.com/feed/update/<urn>/`. No
 *   page reached gives it.
 * - Whether LinkedIn refuses a second post with the same text is not documented. Assume it does not.
 * - A newline in `commentary` is sent as it is (the little text page's samples do the same).
 *
 * Plain text only. Every reserved character is escaped, so `#tea` and `@Acme Tea` go out as the
 * characters typed: they do not become a hashtag or a mention.
 *
 * No retry, ever. LinkedIn's error table says to retry a 409, 500 or 503, but a create request
 * that is sent twice can post twice, and this API has no idempotency key. So a timeout, a network
 * error or a 5xx is reported as "may or may not have gone out" and a human checks the page.
 * Such an error carries `uncertain: true`, so `lodestar posts run` holds the post instead of
 * sending it again. A human records it by hand (`lodestar posts published ID --link URL`) or
 * rejects it and queues it again.
 */
import { LINKEDIN_API_ORIGIN, LINKEDIN_API_VERSION, organizationUrn } from '../channels/linkedin.ts';
import { kindOf } from '../bus/posts.ts';
import type { PostingAdapter } from './adapters.ts';
import type { AdapterConfig } from './config.ts';

const TIMEOUT_MS = 30_000;
const SCOPE = 'w_organization_social';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VERSION = /^20\d{2}(0[1-9]|1[0-2])$/;
/** The id LinkedIn gives a new post. Anything else in the header is not turned into a link. */
const POST_URN = /^urn:li:(share|ugcPost):\d{1,30}$/;
/** Kinds that name something other than text. This adapter cannot send them, and will not send half of one. */
const NOT_TEXT = new Set(['carousel', 'image', 'images', 'multi-image', 'video', 'document', 'poll', 'article', 'link', 'reshare', 'email']);

/** Little text format's reserved characters, each with a backslash in front, so the text is read as plain text. */
export function escapeLittleText(text: string): string {
  return text.replace(/[|{}@[\]()<>#\\*_~]/g, '\\$&');
}

/** The version as YYYYMM, the default when none is given, null when malformed. YAML reads a bare 202611 as a number. */
function versionOf(value: unknown): string | null {
  if (value === undefined || value === null) return LINKEDIN_API_VERSION;
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  return VERSION.test(s) ? s : null;
}

/** What is wrong with a linkedin posting adapter entry, as plain `field message` strings. Values are never echoed. */
export function linkedinPostingConfigErrors(config: AdapterConfig): string[] {
  const errors: string[] = [];
  if (config.organization === undefined || config.organization === null || config.organization === '') errors.push('organization is required: the numeric id of the LinkedIn page');
  else if (!organizationUrn(config.organization)) errors.push('organization must be the numeric id of the LinkedIn page, or urn:li:organization:<id>');
  if (config.token_env === undefined || config.token_env === null || config.token_env === '') errors.push('token_env is required: the name of the environment variable that holds the access token');
  else if (typeof config.token_env !== 'string' || !ENV_NAME.test(config.token_env)) errors.push('token_env must be the name of an environment variable, not a value');
  if (!versionOf(config.version)) errors.push('version must be a LinkedIn API version written YYYYMM');
  return errors;
}

/** The JSON body of the create request: a public, text-only post by the organization, on the main feed. */
export function linkedinPostBody(author: string, text: string) {
  return {
    author,
    commentary: escapeLittleText(text),
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };
}

/**
 * Sends `post.body` as one public text post by the page named in `organization`. Exactly one
 * request per call and no retry (see the top of this file). Errors name the environment variable
 * and the HTTP status, never the token, the response body or the thrown error's text.
 */
export function linkedinPostingAdapter(config: AdapterConfig, deps: { fetch?: typeof fetch } = {}): PostingAdapter {
  return {
    name: 'linkedin',
    async publish(post, ctx) {
      const problems = linkedinPostingConfigErrors(config);
      if (problems.length) throw new Error(`linkedin adapter: ${problems.join('; ')}`);
      const author = organizationUrn(config.organization)!;
      const version = versionOf(config.version)!;
      const name = config.token_env as string;

      if (NOT_TEXT.has(kindOf(post).trim().toLowerCase())) throw new Error('the linkedin adapter sends text posts only; this post is of a kind it cannot send, so nothing was sent');
      if (typeof post.body !== 'string' || !post.body.trim()) throw new Error('the post has no text; nothing was sent');

      // Only a variable the environment itself holds: never one inherited from Object (`__proto__`, `constructor`).
      const held = Object.hasOwn(ctx.env, name) ? ctx.env[name] : undefined;
      const token = typeof held === 'string' ? held.trim() : '';
      if (!token) throw new Error(`environment variable ${name} is not set; a human connects the account by setting it where \`lodestar posts run\` runs`);
      if (!/^[\x21-\x7e]+$/.test(token)) throw new Error(`the value of ${name} does not look like a LinkedIn access token; a human creates a new one and sets ${name} again`);

      // `uncertain` makes `posts run` hold the post instead of sending it again (see UncertainSendError in adapters.ts).
      const unsure = (why: string) => Object.assign(new Error(`LinkedIn ${why}: the post may or may not have gone out. It is held and will not be sent again. A human checks the page, then records it with \`lodestar posts published\` or rejects it`), { uncertain: true });
      let res: Response;
      try {
        // One request, no redirects, no retry: a second create request could post twice.
        res = await (deps.fetch ?? fetch)(`${LINKEDIN_API_ORIGIN}/rest/posts`, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { Authorization: `Bearer ${token}`, 'LinkedIn-Version': version, 'X-Restli-Protocol-Version': '2.0.0', 'Content-Type': 'application/json' },
          body: JSON.stringify(linkedinPostBody(author, post.body)),
        });
      } catch (e) {
        // Never the error's own text: it could carry the token.
        const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
        throw unsure(timedOut ? `gave no answer in ${TIMEOUT_MS / 1000}s` : 'could not be reached (network error)');
      }
      // The body is never read: on a failure it could echo the token or the post.
      void res.body?.cancel().catch(() => {});
      const { status } = res;
      if (status >= 200 && status < 300) {
        const id = (res.headers.get('x-restli-id') ?? '').trim();
        return POST_URN.test(id) ? { url: `https://www.linkedin.com/feed/update/${id}/` } : {};
      }
      if (status === 401) throw new Error(`LinkedIn refused the token in ${name}: it is wrong or has expired (LinkedIn tokens last about 60 days). A human creates a new one and sets ${name} again. Nothing was posted`);
      if (status === 403) throw new Error(`LinkedIn denied access: the token in ${name} lacks the scope ${SCOPE}, or the member who granted it is not an administrator of this page. Nothing was posted`);
      if (status === 429) throw new Error(`LinkedIn rate limit reached for the token in ${name}; try again later. Nothing was posted`);
      if (status === 400 || status === 422) throw new Error(`LinkedIn refused the post (HTTP ${status}): its text or a field was not accepted, for example a text that is too long. Nothing was posted`);
      // 409: LinkedIn says to retry, and does not say whether the post was created.
      if (status >= 500 || status === 409) throw unsure(`answered HTTP ${status}`);
      throw new Error(`LinkedIn answered HTTP ${status}; the post was not accepted`);
    },
  };
}
