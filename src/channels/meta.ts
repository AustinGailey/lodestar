/**
 * The built-in `instagram` and `facebook` adapters: they read an Instagram professional account
 * and a Facebook Page through Meta's Graph API. They only read: three GET requests each to
 * graph.facebook.com, no publish method, nothing created. The access token comes from the
 * environment variable the channel names; it is never stored, printed, put in a URL or put in an
 * error.
 *
 * Checked against Meta's documentation on 2026-12-15 (not against the live API: no token exists
 * yet, so the parsing is tested on responses shaped like the documented samples only). The pages
 * were read through a fetch tool that served stored copies, most of them dated 2026-10-26 or
 * 2026-10-27, some undated.
 *
 * Version
 * - v26.0, released 2026-07-29, is the newest row of the version table:
 *   https://developers.facebook.com/docs/graph-api/changelog/versions
 *
 * Instagram (Instagram API with Facebook Login, host graph.facebook.com)
 * - Account fields, `GET /{version}/{ig-user-id}?fields=followers_count,media_count`. Permissions
 *   instagram_basic and pages_read_engagement (plus ads_management or ads_read when the person's
 *   role on the Page comes through a Business Manager):
 *   https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/
 * - Account insights, `GET /{version}/{ig-user-id}/insights?metric=..&period=day&metric_type=total_value&since=..&until=..`,
 *   returning `data[].total_value.value`. Needs instagram_manage_insights as well. `impressions`
 *   was removed in April 2025; `views` ("times content was played or displayed") replaces it and
 *   is what fills `impressions` here. `total_interactions` is the documented interaction total.
 *   Data can be up to 48 hours late, and an account under 100 followers gets some metrics withheld:
 *   https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights
 * - Media, `GET /{version}/{ig-user-id}/media`, a `data` array:
 *   https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
 *   and the `timestamp` field, ISO 8601 in UTC, sample `2019-09-26T22:36:43+0000`:
 *   https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media
 *
 * Facebook
 * - Page fields, `GET /{version}/{page-id}?fields=followers_count` ("Number of page followers"),
 *   and the `published_posts` edge ("All published posts by this page"):
 *   https://developers.facebook.com/docs/graph-api/reference/page/
 * - Page insights, `GET /{version}/{page-id}/insights?metric=..&period=days_28`, permissions
 *   read_insights and pages_read_engagement, a Page access token from someone who can do the
 *   ANALYZE task. In v26.0 `page_media_view` ("times content was played or displayed") and
 *   `page_post_engagements` are listed with periods day, week and days_28 and no deprecation mark;
 *   `page_impressions_unique` is marked deprecated above v25:
 *   https://developers.facebook.com/docs/graph-api/reference/v26.0/insights
 *   The response shape, `data[] { name, period, values[] { value, end_time } }`:
 *   https://developers.facebook.com/documentation/pages-api/platforminsights/page
 * - Post fields, `created_time` like `2019-05-17T16:24:04+0000`, at most 100 posts per request:
 *   https://developers.facebook.com/docs/graph-api/reference/page/feed
 *
 * Tokens and errors
 * - A long-lived User access token lasts about 60 days. A Page access token made from one has no
 *   expiration date, though Meta can still invalidate it:
 *   https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived
 * - The error body `{ error: { message, type, code, error_subcode, fbtrace_id } }`; 190 and 102
 *   are a token that expired, was revoked or is invalid; 10 and 200 to 299 are a missing permission:
 *   https://developers.facebook.com/docs/graph-api/guides/error-handling
 * - Rate limit codes 4, 17, 32, 613, and 80001 (Pages) and 80002 (Instagram):
 *   https://developers.facebook.com/docs/graph-api/overview/rate-limiting
 *
 * Could not be reached, so nothing here relies on it:
 * - The list of Page Insights metrics deprecated on 2026-06-15:
 *   https://developers.facebook.com/documentation/pages-api/platforminsights/page/deprecated-metrics
 *   The two Page metrics used here are taken from the v26.0 reference above, in a copy stored
 *   after that date.
 *
 * engagementRate is interactions divided by views over the same 28 days: `total_interactions /
 * views` for Instagram, `page_post_engagements / page_media_view` for Facebook. Both numbers are
 * documented; the ratio is Lodestar's, not a figure Meta publishes. It is left out when either
 * number is missing, when views are zero, when the two Facebook numbers end on different days, or
 * when the result is above 1.
 *
 * Not confirmed by those pages, so treat as assumptions until a live read works:
 * - The token is sent as `Authorization: Bearer`. Every documented sample puts it in an
 *   `access_token` query parameter instead; the header is used so that the token cannot end up in
 *   a URL. If Meta refuses the header, the read fails with the token message.
 * - The pages give no HTTP status codes. 400 with an error body is assumed; 401, 403 and 429 are
 *   handled as a token, a permission and a rate limit when no error code is given.
 * - The Instagram pages name a User access token. A Page access token of the linked Page is
 *   assumed to work as well, but that was not read anywhere.
 * - `views` and `total_interactions` are asked for in one request. The page allows a
 *   comma-separated list and both support period=day with metric_type=total_value, but it shows
 *   no sample with the two together, and it marks `views` as in development.
 * - No maximum since/until range is stated for Instagram insights; 28 days is assumed to be allowed.
 * - The media page documents neither `fields` nor `limit` nor an order. `fields=timestamp&limit=10`
 *   is the general Graph API convention, and the newest timestamp among the items returned is used.
 * - `published_posts` is listed without its parameters or permissions. `fields=created_time&limit=10`
 *   and the feed's permissions are assumed.
 * - With period=days_28, the last value in `values` is taken to be the most recent 28 days.
 * - An app with "Require App Secret" switched on needs an `appsecret_proof` on every call. None is
 *   sent, because the adapter never holds the app secret.
 *
 * Not provided: mentions, repliesWaiting, oldestWaitingHours and failedPosts. The Page fields
 * `unread_message_count` and `unread_notif_count` exist, but unread is not the same as unanswered.
 */
import type { AdapterConfig, ChannelAdapter, ChannelReading } from './types.ts';

/** The only origin these adapters talk to. */
export const META_API_ORIGIN = 'https://graph.facebook.com';
/** The Graph API version used when the channel names none. Meta keeps a version for about two years. */
export const META_API_VERSION = 'v26.0';
const TIMEOUT_MS = 20_000;
/** How many recent posts are looked at to find the last published one. */
const POSTS = 10;
/** The window for views and interactions, in days. */
const WINDOW_DAYS = 28;
const DAY_MS = 86_400_000;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VERSION = /^v\d{1,3}\.\d{1,2}$/;

/** A Meta object id as digits, from a digits-only string or a number small enough to be exact. Null for anything else. */
function metaId(value: unknown): string | null {
  // Instagram ids have 17 digits: YAML reads an unquoted one as a number that has already lost its last digits.
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value !== 'string') return null;
  const s = value.trim();
  return /^[1-9]\d{0,24}$/.test(s) ? s : null;
}

function versionOf(value: unknown): string | null {
  if (value === undefined || value === null) return META_API_VERSION;
  const s = typeof value === 'string' ? value.trim() : '';
  return VERSION.test(s) ? s : null;
}

interface Flavour {
  /** The adapter name and the `use` value. */
  name: 'instagram' | 'facebook';
  label: string;
  /** The config field that holds the id. */
  field: 'account' | 'page';
  /** What the id names, for messages. */
  thing: string;
  scopes: string;
}

const INSTAGRAM: Flavour = { name: 'instagram', label: 'Instagram', field: 'account', thing: 'Instagram professional account', scopes: 'instagram_basic, instagram_manage_insights and pages_read_engagement' };
const FACEBOOK: Flavour = { name: 'facebook', label: 'Facebook', field: 'page', thing: 'Facebook Page', scopes: 'pages_show_list, pages_read_engagement and read_insights' };

/** What is wrong with an entry, as plain `field message` strings. Values are never echoed. */
function configErrors(f: Flavour, config: AdapterConfig): string[] {
  const errors: string[] = [];
  const id = config[f.field];
  if (id === undefined || id === null || id === '') errors.push(`adapter.${f.field} is required: the numeric id of the ${f.thing}`);
  else if (!metaId(id)) errors.push(`adapter.${f.field} must be the numeric id of the ${f.thing}, digits only; put a long id in quotes`);
  if (config.token_env === undefined || config.token_env === null || config.token_env === '') errors.push('adapter.token_env is required: the name of the environment variable that holds the access token');
  else if (typeof config.token_env !== 'string' || !ENV_NAME.test(config.token_env)) errors.push('adapter.token_env must be the name of an environment variable, not a value');
  if (!versionOf(config.version)) errors.push('adapter.version must be a Graph API version written like v26.0');
  return errors;
}

/** What is wrong with an instagram adapter entry: `{ use: instagram, account, token_env, version? }`. */
export function instagramConfigErrors(config: AdapterConfig): string[] {
  return configErrors(INSTAGRAM, config);
}

/** What is wrong with a facebook adapter entry: `{ use: facebook, page, token_env, version? }`. */
export function facebookConfigErrors(config: AdapterConfig): string[] {
  return configErrors(FACEBOOK, config);
}

type Got = { ok: true; body: Record<string, unknown> } | { ok: false; status?: number; code?: number; reason: string };
interface Metric {
  what: string;
  path: string;
  take: (body: Record<string, unknown>, reading: ChannelReading, now: number) => void;
}

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(record).filter((r): r is Record<string, unknown> => r !== undefined) : []);

/** Milliseconds for one of Meta's timestamps (`2019-09-26T22:36:43+0000`), or undefined. */
function when(v: unknown): number | undefined {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(v)) return undefined;
  const t = Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(t) ? t : undefined;
}

/** The newest timestamp among the items, ignoring any more than a day ahead of the clock. */
function newest(items: Record<string, unknown>[], key: string, now: number): string | undefined {
  const times = items.map((p) => when(p[key])).filter((t): t is number => t !== undefined && t > 0 && t <= now + DAY_MS);
  return times.length ? new Date(Math.max(...times)).toISOString() : undefined;
}

/** engagementRate and impressions from two documented totals. A rate is given only when it can be computed honestly. */
function engagement(reading: ChannelReading, interactions: number | undefined, views: number | undefined): void {
  if (views !== undefined) reading.impressions = views;
  if (interactions !== undefined && views !== undefined && views > 0 && interactions <= views) reading.engagementRate = interactions / views;
}

function instagramMetrics(base: string, now: number): Metric[] {
  const until = Math.floor(now / 1000);
  const since = until - WINDOW_DAYS * 86_400;
  return [
    {
      what: 'followers',
      path: `${base}?fields=followers_count,media_count`,
      take: (body, reading) => {
        const followers = count(body.followers_count);
        const posts = count(body.media_count);
        if (followers !== undefined) reading.followers = followers;
        if (posts !== undefined) reading.posts = posts;
      },
    },
    {
      what: 'engagement',
      path: `${base}/insights?metric=views,total_interactions&period=day&metric_type=total_value&since=${since}&until=${until}`,
      take: (body, reading) => {
        const total = (name: string) => count(record(list(body.data).find((d) => d.name === name)?.total_value)?.value);
        engagement(reading, total('total_interactions'), total('views'));
      },
    },
    {
      what: 'last post',
      path: `${base}/media?fields=timestamp&limit=${POSTS}`,
      take: (body, reading, at) => {
        const last = newest(list(body.data), 'timestamp', at);
        if (last) reading.lastPostAt = last;
      },
    },
  ];
}

function facebookMetrics(base: string): Metric[] {
  return [
    {
      what: 'followers',
      path: `${base}?fields=followers_count`,
      take: (body, reading) => {
        const followers = count(body.followers_count);
        if (followers !== undefined) reading.followers = followers;
      },
    },
    {
      what: 'engagement',
      path: `${base}/insights?metric=page_media_view,page_post_engagements&period=days_28`,
      take: (body, reading) => {
        // The most recent value of a metric, with the day it ends on.
        const latest = (name: string): { value?: number; end?: unknown } => {
          const values = list(list(body.data).find((d) => d.name === name && d.period === 'days_28')?.values);
          let best: Record<string, unknown> | undefined;
          for (const v of values) if (!best || (when(v.end_time) ?? -Infinity) >= (when(best.end_time) ?? -Infinity)) best = v;
          return { value: count(best?.value), end: best?.end_time };
        };
        const views = latest('page_media_view');
        const engaged = latest('page_post_engagements');
        engagement(reading, when(views.end) !== undefined && views.end === engaged.end ? engaged.value : undefined, views.value);
      },
    },
    {
      what: 'last post',
      path: `${base}/published_posts?fields=created_time&limit=${POSTS}`,
      take: (body, reading, at) => {
        const last = newest(list(body.data), 'created_time', at);
        if (last) reading.lastPostAt = last;
      },
    },
  ];
}

const TOKEN_CODES = new Set([102, 190]);
const RATE_CODES = new Set([4, 17, 32, 341, 613, 80001, 80002]);
const isPermission = (code: number) => code === 10 || (code >= 200 && code <= 299);

function adapter(f: Flavour, config: AdapterConfig, deps: { fetch?: typeof fetch }): ChannelAdapter {
  return {
    name: f.name,
    async read(_channel, ctx) {
      const problems = configErrors(f, config);
      if (problems.length) throw new Error(`${f.name} ${problems.join('; ')}`);
      const id = metaId(config[f.field])!;
      const version = versionOf(config.version)!;
      const name = config.token_env!;
      // hasOwn: a name like __proto__ must read as unset, not as an inherited object.
      const raw = Object.hasOwn(ctx.env, name) ? ctx.env[name] : undefined;
      const token = (typeof raw === 'string' ? raw : '').trim();
      if (!token) throw new Error(`environment variable ${name} is not set; a human sets it where \`lodestar channels check\` runs`);
      if (!/^[\x21-\x7e]+$/.test(token)) throw new Error(`the value of ${name} does not look like a Meta access token; create a new one and set ${name} again`);
      const doFetch = deps.fetch ?? fetch;
      const now = Date.now();

      // Never the error's own text and never the body's message: either could carry the token or what Meta echoed.
      // From an error body only the numeric code is kept.
      const get = async (path: string): Promise<Got> => {
        let res: Response;
        try {
          res = await doFetch(`${META_API_ORIGIN}${path}`, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          });
        } catch (e) {
          const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
          return { ok: false, reason: timedOut ? `no answer in ${TIMEOUT_MS / 1000}s` : 'network error' };
        }
        let body: Record<string, unknown> | undefined;
        try {
          body = record(await res.json());
        } catch {
          body = undefined;
        }
        const code = count(record(body?.error)?.code);
        if (res.status !== 200 || body?.error !== undefined) {
          const http = res.status === 200 ? 'error in the response' : `HTTP ${res.status}`;
          return { ok: false, status: res.status, code, reason: code === undefined ? http : `${http}, Meta error code ${code}` };
        }
        return body ? { ok: true, body } : { ok: false, reason: 'unexpected response' };
      };

      const base = `/${version}/${id}`;
      const metrics = f.name === 'instagram' ? instagramMetrics(base, now) : facebookMetrics(base);
      const reading: ChannelReading = {};
      const settled = await Promise.allSettled(metrics.map((m) => get(m.path)));
      const failed: { what: string; status?: number; code?: number; reason: string }[] = [];
      settled.forEach((s, i) => {
        const m = metrics[i]!;
        const got: Got = s.status === 'fulfilled' ? s.value : { ok: false, reason: 'network error' };
        if (got.ok) m.take(got.body, reading, now);
        else failed.push({ what: m.what, status: got.status, code: got.code, reason: got.reason });
      });

      if (failed.length === metrics.length) {
        // Meta's own code says more than the HTTP status, which is 400 for most refusals.
        const any = (test: (code: number) => boolean, status: number) => failed.some((x) => (x.code !== undefined ? test(x.code) : x.status === status));
        if (any((c) => TOKEN_CODES.has(c), 401)) throw new Error(`Meta refused the token in ${name}: it is wrong, has expired or was revoked (a long-lived user token lasts about 60 days). Create a new one and set ${name} again`);
        if (any((c) => RATE_CODES.has(c), 429)) throw new Error(`Meta rate limit reached for the token in ${name}; try again later`);
        if (any(isPermission, 403)) throw new Error(`Meta denied access: the token in ${name} lacks a permission for this ${f.thing}. It needs ${f.scopes}, granted by someone with a role on the Page`);
        if (failed.every((x) => x.code === 100 || x.status === 404)) throw new Error(`Meta did not find the ${f.thing} named in adapter.${f.field}, or the token in ${name} cannot see it. Check the id and who created the token`);
        throw new Error(`${f.label} read failed: ${[...new Set(failed.map((x) => x.reason))].join(', ')}`);
      }
      if (failed.length) reading.note = failed.map((x) => `${x.what} not read: ${x.reason}`).join('; ');
      return reading;
    },
  };
}

/**
 * Reads followers, posts, engagementRate, impressions (Meta's `views`) and lastPostAt for an
 * Instagram professional account. Each is fetched on its own, so one failure leaves the others,
 * with a short note saying what was not read. A number Meta did not give is left out.
 * engagementRate and impressions cover the last 28 days.
 */
export function instagramAdapter(config: AdapterConfig, deps: { fetch?: typeof fetch } = {}): ChannelAdapter {
  return adapter(INSTAGRAM, config, deps);
}

/**
 * Reads followers, engagementRate, impressions (Meta's `page_media_view`) and lastPostAt for a
 * Facebook Page, on the same terms as the Instagram adapter. engagementRate and impressions cover
 * Meta's latest 28-day period.
 */
export function facebookAdapter(config: AdapterConfig, deps: { fetch?: typeof fetch } = {}): ChannelAdapter {
  return adapter(FACEBOOK, config, deps);
}
