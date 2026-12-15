# Channels

Prepare a new social channel for any project, then watch whether it is healthy.

```mermaid
flowchart TD
    A["Agent: lodestar channels new"] --> B["Launch kit<br/>channels/&lt;id&gt;/launch-kit.md"]
    B --> H["HUMAN: sign up and authorize<br/>(the only human step)"]
    H --> C["lodestar channels set &lt;id&gt; --status ready"]
    C --> D["live"]
    D --> E["lodestar channels check<br/>on a schedule"]
    E --> F["Snapshots on the bus"]
    F --> G["Health: ok / watch / trouble / unknown"]
    G --> R["lodestar report"]
    G --> W["Observatory"]

    classDef human fill:#ffd166,stroke:#b35c00,stroke-width:3px,color:#000
    class H human
```

The agent does everything except the yellow box. Nothing on this page posts.

## Quick start

```bash
npx lodestar channels new --platform x --name "Acme Tea" --purpose "Daily brewing tips for home tea drinkers"
# the human follows channels/<id>/launch-kit.md, then:
npx lodestar channels set x-acme-tea --status ready --handle acmetea --adapter ./tools/x-adapter.mjs
npx lodestar channels check          # read every ready and live channel, record snapshots
npx lodestar channels status         # health per channel, with the reason
```

All commands:

| Command | What it does |
|---|---|
| `channels new --platform P --name N --purpose "..."` | Adds a `planned` channel and writes its launch kit. Optional: `--owner`, `--tagline`, `--audience`, `--topics a,b,c`, `--start 2027-01-04`, `--link URL`. |
| `channels kit <id>` | Writes the launch kit again. |
| `channels add ...` | Registers a channel that already exists. No kit. |
| `channels set <id> [--status S] [--handle H] [--url U] [--owner O] [--purpose P] [--adapter A]` | Changes one channel. |
| `channels list [--json]` | The registry. |
| `channels check [--dry-run] [ID...]` | Reads channels through their adapters and records snapshots. |
| `channels status [--json]` | Latest numbers and health. |

## The registry: `channels.yaml`

It lives at the repo root, on `main`, and changes by PR like the matrix. `lodestar validate` checks it.

```yaml
channels:
  - id: x-acme-tea
    platform: x
    handle: acmetea                # no leading @; empty until one is chosen
    url: https://x.example/acmetea
    purpose: Daily brewing tips for home tea drinkers
    owner: human                   # a person, or an agent role
    status: live
    adapter: { use: ./tools/x-adapter.mjs, token_env: X_BEARER_TOKEN }
    notes: Replies are answered within one working day.
  - id: acme-tea-newsletter
    platform: newsletter
    purpose: Monthly letter to wholesale buyers
    owner: human
    status: planned                # no adapter: not connected
```

Platforms: `x`, `linkedin`, `instagram`, `facebook`, `tiktok`, `youtube`, `threads`, `bluesky`,
`reddit`, `discord`, `newsletter`, `other`.

| Status | Meaning | Checked? |
|---|---|---|
| `planned` | Prepared. No account yet. Waiting on the human's sign-up. | no |
| `ready` | The human created the account. Not announced. | yes |
| `live` | In use and monitored. | yes |
| `paused` | Kept, not posting. | no |
| `retired` | Closed or abandoned. | no |

The usual path is `planned → ready → live`.

## The launch kit

`channels new` writes `channels/<id>/launch-kit.md`. It is a scaffold: the CLI has no model, so the
agent refines the drafts before the human reads them.

| Section | What is in it |
|---|---|
| Your part | The human's steps, first: sign up with the business email, turn on two-factor, claim the handle, upload the assets, authorize, then run `lodestar channels set <id> --status ready --handle <handle>`. |
| Handle options | Names that fit the platform's rules. Whether one is free can only be seen by a person at sign-up. |
| Bio drafts | Three, each inside the platform's limit, with its length. |
| Branding assets | A checklist with sizes. |
| First week | A seven-day content plan, dated when `--start` is given. |

Platform limits were checked on 2026-12-14. They change. Confirm them at sign-up.

## Monitoring

`channels check` reads each `ready` and `live` channel through its adapter. It writes one snapshot
per channel on the bus at `channels/<channel-id>/<snapshot-id>.json`. Snapshots are never edited.

| Read | Meaning |
|---|---|
| Followers | Compared with the reading closest to seven days earlier. |
| Engagement rate | Interactions divided by impressions, 0 to 1. |
| Mentions | New since the last reading. |
| Replies waiting | Unanswered replies, comments or messages, and how long the oldest has waited. |
| Last post time | When the channel last posted. |
| Failed posts | Posts the platform rejected, removed or flagged. |

Every number is optional. A platform that does not give one leaves it empty.

### Health rules

| Signal | Watch | Trouble |
|---|---|---|
| Replies waiting | oldest 4h or more, or 10 or more waiting | oldest 24h or more |
| Failed or removed posts | | any |
| No post (live channels only) | 7 days | 21 days |
| Followers down in a week | 5% | 15% |
| Engagement | under half its 30-day average | |
| Last read failed | once | three in a row |
| Not checked | 48 hours | |
| No adapter | `unknown`: "not connected" | |

Otherwise the channel is `ok`. Each level comes with a plain reason, worst first.

| Where it shows | What |
|---|---|
| `lodestar report` | A Channels section. Trouble is listed under "To watch". A `planned` channel waiting on sign-up is listed under "Needs you". |
| Observatory | The channels and their health. When a channel turns to trouble, a `warning` event is logged in the social theater. |

## Adapters

One interface serves reading and posting. An adapter implements `read`, `publish`, or both.

```ts
interface ChannelAdapter {
  name: string;
  dryRun?: boolean;                 // true for an adapter that sends nothing
  read?(channel: Channel, ctx: AdapterContext): Promise<ChannelReading>;
  publish?(post: QueuedPost, ctx: AdapterContext): Promise<{ url?: string }>;
}
```

This is the only adapter interface: it is defined once, in `src/channels/types.ts`, and the
publishing pipeline uses it too ([publishing.md](publishing.md#adapters)). `channels check` calls
`read`; `posts run` calls `publish`. `ctx` is `{ env, repo }`. There is no method that creates an
account, on purpose.

| `adapter:` value | What it is |
|---|---|
| absent | Not connected. Health is `unknown`. Numbers are never made up. |
| `mock` | Built in. Deterministic made-up numbers, labelled as mock data. For demos and tests. Sends nothing. |
| `{ use: linkedin, organization: "12345678", token_env: LINKEDIN_ACCESS_TOKEN }` | Built in. Reads a LinkedIn company page. Read only. See [LinkedIn](#linkedin). |
| `{ use: instagram, account: "17841400000000000", token_env: META_ACCESS_TOKEN }` | Built in. Reads an Instagram professional account. Read only. See [Instagram and Facebook](#instagram-and-facebook). |
| `{ use: facebook, page: "100000000000000", token_env: META_ACCESS_TOKEN }` | Built in. Reads a Facebook Page. Read only. See [Instagram and Facebook](#instagram-and-facebook). |
| `./tools/x-adapter.mjs` | A module inside the repo. Its default export is an adapter, or a factory that returns one. |
| `{ use: ./tools/x-adapter.mjs, token_env: X_BEARER_TOKEN }` | The same, with settings. Settings name environment variables, never values. |

A project's own adapter, `tools/x-adapter.mjs`:

```js
export default {
  name: 'acme-x',
  async read(channel, ctx) {
    const base = ctx.env.ACME_STATS_URL;       // for example https://stats.example
    const token = ctx.env.X_BEARER_TOKEN;
    if (!base || !token) throw new Error('set ACME_STATS_URL and X_BEARER_TOKEN');
    const res = await fetch(`${base}/accounts/${channel.handle}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`read failed: ${res.status}`);
    const data = await res.json();
    return {
      followers: data.followers,
      repliesWaiting: data.unanswered,
      lastPostAt: data.last_post_at,
    };
  },
};
```

### One module for reading and posting

A module that has both `read` and `publish` serves both commands. Reading is switched on by the
channel's `adapter:` entry. Posting is a separate decision, made in `lodestar.yaml`: name the
channel under `publish.adapters` with `use: channel`, and `posts run` sends that channel's posts
through the adapter the channel names here.

```yaml
# channels.yaml
channels:
  - { id: forum-acme-tea, platform: other, handle: acme-tea, purpose: Talk about tea, owner: human, status: live,
      adapter: { use: ./tools/forum-adapter.mjs, room: general } }
```

```yaml
# lodestar.yaml
publish:
  adapters:
    forum-acme-tea: channel   # posts queued with --channel forum-acme-tea go out through tools/forum-adapter.mjs
```

Without that line nothing changes: a channel's adapter is only read from, and its posts stay a dry
run. With it, `posts run` refuses to send, and says why, when the post's channel is not a channel
id in `channels.yaml`, the channel is not `ready` or `live`, it names no adapter, its adapter has no
`publish` (the built-in `linkedin`, `instagram` and `facebook` adapters only read), or
`channels.yaml` has errors. `mock` has a `publish` that sends nothing, so its posts are a dry run.
Every post still passes the publish gate first ([publishing.md](publishing.md)).

### LinkedIn

The built-in `linkedin` adapter reads a company page through LinkedIn's Community Management API.
It only reads: three GET requests to `api.linkedin.com`, no `publish`.

```yaml
adapter: { use: linkedin, organization: "12345678", token_env: LINKEDIN_ACCESS_TOKEN }
```

| Setting | Meaning |
|---|---|
| `organization` | The page's numeric id (the number in the admin URL, `linkedin.com/company/12345678/admin/`), or `urn:li:organization:12345678`. Required. |
| `token_env` | The name of the environment variable that holds the access token. Required. |
| `version` | The LinkedIn API version, `YYYYMM`. Optional, defaults to `202611`. LinkedIn keeps a version for at least a year. |

`lodestar validate` rejects an entry with no `organization` or no `token_env`.

What a human sets up, once:

| # | Step |
|---|---|
| 1 | Create an app in the LinkedIn developer portal and link it to the company page. A page administrator does this. |
| 2 | Request the Community Management API product for the app. LinkedIn reviews the request. The Development tier (500 calls a day) is enough for a daily check, which makes three calls per page. LinkedIn grants that tier for building and testing, for twelve months; apply for the Standard tier before then. |
| 3 | As a page administrator, generate an access token with the scopes `rw_organization_admin` and `r_organization_social` (the developer portal has a token generator). |
| 4 | Store the token as a secret or environment variable where `lodestar channels check` runs. Give Lodestar only the variable's name. Tokens last about 60 days: create a new one before it expires. |

| Read | From |
|---|---|
| Followers | The page's follower count. |
| Engagement rate, impressions | Organic share statistics. LinkedIn reports these over a rolling 12 months, not a recent week. |
| Last post time | The newest published post. |

Not read: mentions, replies waiting and failed posts. A later item could read comments. One
number that fails leaves the others, with a note such as "followers not read: HTTP 403". A missing,
refused or expired token and a rate limit each give one plain line that names the variable.

The adapter has been tested against LinkedIn's documented response shapes only, not the live API,
until a token exists. Expect the first real check to need a fix or two.

### Instagram and Facebook

The built-in `instagram` and `facebook` adapters read an Instagram professional account and a
Facebook Page through Meta's Graph API. They only read: three GET requests each to
`graph.facebook.com`, no `publish`. The token travels in a request header, never in a URL.

```yaml
# Instagram: keep the quotes. The id has 17 digits, too many for an unquoted YAML number.
adapter: { use: instagram, account: "17841400000000000", token_env: META_ACCESS_TOKEN }
# Facebook
adapter: { use: facebook, page: "100000000000000", token_env: META_ACCESS_TOKEN }
```

| Setting | Meaning |
|---|---|
| `account` | Instagram only. The numeric id of the Instagram professional account (not the handle). Required. |
| `page` | Facebook only. The numeric id of the Page. Required. |
| `token_env` | The name of the environment variable that holds the access token. Required. Both channels may name the same variable. |
| `version` | The Graph API version, written like `v26.0`. Optional, defaults to `v26.0`. Meta keeps a version for about two years. |

What a human sets up, once. Agents never sign in, create apps or handle tokens.

| # | Step |
|---|---|
| 1 | The Instagram account must be a professional account (business or creator) linked to a Facebook Page. You need a role on that Page that can see its insights. |
| 2 | Create an app in the Meta developer dashboard (`developers.facebook.com`), of a kind that offers Facebook Login for Business. While only people with a role on the app use it, the permissions below work without App Review. |
| 3 | Sign in through the app (the Graph API Explorer in the dashboard can do this) and grant these permissions. For Facebook: `pages_show_list`, `pages_read_engagement`, `read_insights`. For Instagram, add `instagram_basic` and `instagram_manage_insights`. If your role on the Page comes through a business portfolio, Meta also asks for `ads_read` or `business_management`. Meta's Page reference also names `pages_read_user_content` for reading a Page's own posts; add it if the last post time is refused. |
| 4 | Exchange the short-lived token for a long-lived User access token (`GET /oauth/access_token` with `grant_type=fb_exchange_token`, the app id and the app secret). It lasts about 60 days. |
| 5 | With that token, read `GET /{your-user-id}/accounts`. Each Page in the answer has its `id` (the `page` setting) and its own `access_token`, a Page access token with no expiry date. Meta can still cancel it, for example when you lose your role. |
| 6 | For Instagram, read `GET /{page-id}?fields=instagram_business_account` with the Page token. The `id` inside is the `account` setting. |
| 7 | Store the Page access token as a secret or environment variable where `lodestar channels check` runs. Give Lodestar only the variable's name. |

Leave the app setting "Require App Secret" off: the adapters never hold the app secret, so they
cannot sign their calls. Meta's Instagram pages name a User access token; the Page token of the
linked Page is expected to work too. If it does not, use the long-lived User token from step 4 for
the Instagram channel and renew it every 60 days.

| Read | Instagram | Facebook |
|---|---|---|
| Followers | The account's follower count. | The Page's follower count. |
| Posts | The account's media count. | Not read. |
| Impressions | `views` over the last 28 days. Meta removed `impressions` in 2025. | `page_media_view`, Meta's latest 28-day figure. |
| Engagement rate | `total_interactions` divided by `views`, same 28 days. | `page_post_engagements` divided by `page_media_view`, same 28 days. |
| Last post time | The newest of the last ten media items. | The newest of the last ten published posts. |

The engagement rate is computed by Lodestar from two numbers Meta documents. Meta does not publish
it. It is left out when either number is missing, views are zero, interactions exceed views, or
(Facebook) the two numbers do not cover the same 28 days. Instagram insights can be up
to 48 hours late, and Meta withholds some of them from accounts under 100 followers.

Not read: mentions, replies waiting and failed posts. One number that fails leaves the others,
with a note such as "followers not read: HTTP 403". A missing, refused or expired token, a missing
permission and a rate limit each give one plain line that names the variable.

Both adapters were checked against Meta's documentation only and are untested against the live
API until a token exists. Expect the first real check to need a fix or two.

### Credentials

- Adapters name environment variables. The human sets them where `lodestar channels check` runs.
- Never in the repo. Never on the bus. Never printed. An adapter's error text is cleaned before it is kept: environment values are replaced by their variable's name and credentials inside a URL are dropped.
- What a platform sends back is sanitized before it is stored.

## What agents never do

- Create an account.
- Connect or authorize an account.
- Post from here. Posting goes through the publish gate (`lodestar posts queue`, [autonomy](autonomy.md)).
- Invent numbers for a channel that is not connected.
- Put a credential in a file, a message or a log.
- Put the real name of a private venture in a public repo. Each project's `channels.yaml` lives in that project's own repo.

## Scheduling

Run `channels check` on a schedule, for example daily just before the morning report. A channel not
checked for 48 hours turns to watch, so a missed run shows up by itself.

```bash
# crontab: every day at 06:30, in the project's checkout, with the credentials in that environment
30 6 * * *  cd /srv/acme-tea && npx lodestar channels check && npx lodestar report
```

Design choices are in [decision 0012](decisions/0012-channels.md).
