/**
 * The built-in `linkedin` adapter: reads a LinkedIn company page through the Community Management
 * API. It only reads: three GET requests to api.linkedin.com, no publish method, nothing created.
 * The access token comes from the environment variable the channel names; it is never stored,
 * printed or put in an error.
 *
 * Checked against LinkedIn's documentation on 2026-12-15 (not against the live API: no token
 * exists yet, so the parsing is tested on the documented sample responses only):
 * - Follower count, `GET /rest/networkSizes/{organization urn}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`
 *   returning `{ firstDegreeSize }`:
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-lookup-api?view=li-lms-2026-11#retrieve-organization-follower-count
 * - Share statistics, `GET /rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity={urn}`,
 *   `elements[0].totalShareStatistics`, organic only, rolling 12 months, scope rw_organization_admin:
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/share-statistics?view=li-lms-2026-06
 * - Posts, `GET /rest/posts?q=author&author={urn}&count=..&sortBy=CREATED`, scope r_organization_social:
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api?view=li-lms-2026-08
 * - Follower statistics no longer return a total ("This endpoint no longer returns
 *   totalFollowerCounts"), so there is no fallback for followers:
 *   https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/follower-statistics
 * - Versioning, the `Linkedin-Version: YYYYMM` header and the `/rest/` base path:
 *   https://learn.microsoft.com/en-us/linkedin/marketing/versioning?view=li-lms-2026-06
 *   The latest version, 202611: https://learn.microsoft.com/en-us/linkedin/marketing/integrations/recent-changes?view=li-lms-2026-10
 * - Scopes and the Development tier (500 calls per app per day):
 *   https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access?view=li-lms-2026-06
 * - Tokens last 60 days: https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow
 *
 * Not confirmed by those pages, so treat as assumptions until a live read works:
 * - The network size sample shows the URN unescaped in the path. It is sent percent-encoded here,
 *   as the Posts and share statistics samples do and as Rest.li protocol 2.0.0 expects.
 * - The scope for networkSizes is not stated on its page; rw_organization_admin is assumed.
 * - The pages give no status codes for a refused token, a missing scope or a rate limit. The usual
 *   401, 403 and 429 are assumed.
 * - `publishedAt` and `createdAt` are epoch milliseconds in the sample; their schema text was not read.
 */
import { credential } from '../vault/credential.ts';
import type { AdapterConfig, ChannelAdapter, ChannelReading } from './types.ts';

/** The only origin this adapter talks to. */
export const LINKEDIN_API_ORIGIN = 'https://api.linkedin.com';
/** The Marketing API version sent when the channel names none. LinkedIn keeps a version for at least a year. */
export const LINKEDIN_API_VERSION = '202611';
const TIMEOUT_MS = 20_000;
/** How many recent posts are looked at to find the last published one. */
const POSTS = 10;
const SCOPES = 'rw_organization_admin and r_organization_social';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VERSION = /^20\d{2}(0[1-9]|1[0-2])$/;

/** `urn:li:organization:<id>` from a number, a digits-only string or a full URN. Null for anything else. */
export function organizationUrn(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? `urn:li:organization:${value}` : null;
  if (typeof value !== 'string') return null;
  const m = /^(?:urn:li:organization:)?(\d{1,20})$/.exec(value.trim());
  return m ? `urn:li:organization:${m[1]}` : null;
}

/** The version as YYYYMM, the default when none is given, null when malformed. YAML reads a bare 202611 as a number. */
function versionOf(value: unknown): string | null {
  if (value === undefined || value === null) return LINKEDIN_API_VERSION;
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  return VERSION.test(s) ? s : null;
}

/** What is wrong with a linkedin adapter entry, as plain `field message` strings. Values are never echoed. */
export function linkedinConfigErrors(config: AdapterConfig): string[] {
  const errors: string[] = [];
  if (config.organization === undefined || config.organization === null || config.organization === '') errors.push('adapter.organization is required: the numeric id of the LinkedIn page');
  else if (!organizationUrn(config.organization)) errors.push('adapter.organization must be the numeric id of the LinkedIn page, or urn:li:organization:<id>');
  if (config.token_env === undefined || config.token_env === null || config.token_env === '') errors.push('adapter.token_env is required: the name of the environment variable that holds the access token');
  else if (typeof config.token_env !== 'string' || !ENV_NAME.test(config.token_env)) errors.push('adapter.token_env must be the name of an environment variable, not a value');
  if (!versionOf(config.version)) errors.push('adapter.version must be a LinkedIn API version written YYYYMM');
  return errors;
}

type Got = { ok: true; body: Record<string, unknown> } | { ok: false; status?: number; reason: string };

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const first = (v: unknown): Record<string, unknown> | undefined => (Array.isArray(v) ? record(v[0]) : undefined);

/**
 * Reads followers, engagementRate, impressions and lastPostAt. Each is fetched on its own, so one
 * failure leaves the others, with a short note saying what was not read. A number LinkedIn did not
 * give is left out.
 *
 * engagementRate and impressions are organic only and cover LinkedIn's rolling 12 months, not a
 * recent week. mentions, repliesWaiting, oldestWaitingHours and failedPosts are not provided: a
 * follow-up could read comments.
 */
export function linkedinAdapter(config: AdapterConfig, deps: { fetch?: typeof fetch } = {}): ChannelAdapter {
  return {
    name: 'linkedin',
    async read(_channel, ctx) {
      const problems = linkedinConfigErrors(config);
      if (problems.length) throw new Error(`linkedin ${problems.join('; ')}`);
      const urn = encodeURIComponent(organizationUrn(config.organization)!);
      const version = versionOf(config.version)!;
      const name = config.token_env!;
      const token = ((await credential(ctx, { connector: 'linkedin', scope: 'read', name })) ?? '').trim();
      if (!token) throw new Error(`environment variable ${name} is not set; a human sets it where \`lodestar channels check\` runs`);
      if (!/^[\x21-\x7e]+$/.test(token)) throw new Error(`the value of ${name} does not look like a LinkedIn access token; create a new one and set ${name} again`);
      const doFetch = deps.fetch ?? fetch;

      // Never the error's own text and never the body: either could carry the token or what LinkedIn echoed.
      const get = async (path: string): Promise<Got> => {
        let res: Response;
        try {
          res = await doFetch(`${LINKEDIN_API_ORIGIN}${path}`, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: { Authorization: `Bearer ${token}`, 'LinkedIn-Version': version, 'X-Restli-Protocol-Version': '2.0.0', Accept: 'application/json' },
          });
        } catch (e) {
          const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
          return { ok: false, reason: timedOut ? `no answer in ${TIMEOUT_MS / 1000}s` : 'network error' };
        }
        if (res.status !== 200) return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
        try {
          const body = record(await res.json());
          return body ? { ok: true, body } : { ok: false, reason: 'unexpected response' };
        } catch {
          return { ok: false, reason: 'unexpected response' };
        }
      };

      const reading: ChannelReading = {};
      const metrics: { what: string; path: string; take: (body: Record<string, unknown>) => void }[] = [
        {
          what: 'followers',
          path: `/rest/networkSizes/${urn}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`,
          take: (body) => {
            const n = count(body.firstDegreeSize);
            if (n !== undefined) reading.followers = n;
          },
        },
        {
          what: 'engagement',
          path: `/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${urn}`,
          take: (body) => {
            const total = record(first(body.elements)?.totalShareStatistics);
            const rate = count(total?.engagement);
            const impressions = count(total?.impressionCount);
            if (rate !== undefined) reading.engagementRate = rate;
            if (impressions !== undefined) reading.impressions = impressions;
          },
        },
        {
          what: 'last post',
          path: `/rest/posts?q=author&author=${urn}&count=${POSTS}&sortBy=CREATED`,
          take: (body) => {
            // Drafts and failed posts are not posts the public saw.
            const times = (Array.isArray(body.elements) ? body.elements : [])
              .map(record)
              .filter((p) => p?.lifecycleState === 'PUBLISHED')
              .map((p) => count(p!.publishedAt) ?? count(p!.createdAt))
              .filter((t): t is number => t !== undefined && t > 0 && t <= Date.now() + 86_400_000);
            if (times.length) reading.lastPostAt = new Date(Math.max(...times)).toISOString();
          },
        },
      ];

      const settled = await Promise.allSettled(metrics.map((m) => get(m.path)));
      const failed: { what: string; status?: number; reason: string }[] = [];
      settled.forEach((s, i) => {
        const m = metrics[i]!;
        const got: Got = s.status === 'fulfilled' ? s.value : { ok: false, reason: 'network error' };
        if (got.ok) m.take(got.body);
        else failed.push({ what: m.what, status: got.status, reason: got.reason });
      });

      if (failed.length === metrics.length) {
        const has = (status: number) => failed.some((f) => f.status === status);
        if (has(401)) throw new Error(`LinkedIn refused the token in ${name}: it is wrong or has expired (LinkedIn tokens last about 60 days). Create a new one and set ${name} again`);
        if (has(429)) throw new Error(`LinkedIn rate limit reached for the token in ${name}; try again later`);
        if (has(403)) throw new Error(`LinkedIn denied access: the app or the token in ${name} lacks access to this page. The token needs the scopes ${SCOPES}, from a page administrator`);
        throw new Error(`LinkedIn read failed: ${[...new Set(failed.map((f) => f.reason))].join(', ')}`);
      }
      if (failed.length) reading.note = failed.map((f) => `${f.what} not read: ${f.reason}`).join('; ');
      return reading;
    },
  };
}
