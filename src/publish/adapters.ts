/**
 * Posting adapters: the only code that talks to the outside world. There is one adapter interface,
 * `ChannelAdapter` in src/channels/types.ts; the pipeline uses the ones that have `publish`
 * (`PostingAdapter`). An adapter gets an approved post and sends it; the pipeline (run.ts) decides whether it may. Credentials come from the
 * environment of whoever runs `lodestar posts run`, which a human sets up. They are never written
 * to the repo or the bus, and never printed.
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { kindOf, SAFE_ID, type QueuedPost } from '../bus/posts.ts';
import { isModuleUse, loadChannelAdapter, loadModuleAdapter } from '../channels/adapters.ts';
import { CHANNELS_FILE, loadChannels } from '../channels/registry.ts';
import { canPublish, type AdapterConfig, type ChannelAdapter, type PostingAdapter } from '../channels/types.ts';
import { CHANNEL_ADAPTER, DRY_RUN } from './config.ts';
import { credential } from '../vault/credential.ts';
import { linkedinPostingAdapter } from './linkedin.ts';

/** What `posts run` prints in front of a failure whose send may have gone out. The hold itself is `sendHeld` on the post. */
export const UNCERTAIN_PREFIX = 'UNCERTAIN: ';

/**
 * Thrown by an adapter that cannot tell whether the post went out (no answer, a dropped
 * connection, a server error after the request was sent). The runner does not send such a post
 * again: a second send could put the same post up twice. A human checks and settles it.
 */
export class UncertainSendError extends Error {
  readonly uncertain = true;
  constructor(message: string) {
    super(message);
    this.name = 'UncertainSendError';
  }
}

export const isUncertain = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { uncertain?: unknown }).uncertain === true;

export const OUTBOX_DIR = join('.lodestar', 'outbox');
export { SAFE_ID } from '../bus/posts.ts';

/** Sends nothing. Writes what would go out to `.lodestar/outbox/<id>.json` (gitignored). */
export const dryRunAdapter: PostingAdapter = {
  name: 'dry-run',
  dryRun: true,
  async publish(post, ctx) {
    if (!SAFE_ID.test(post.id)) throw new Error('post id is not safe to use as a file name');
    const dir = join(ctx.repo, OUTBOX_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${post.id}.json`), JSON.stringify({ ...post, wouldSendAt: new Date().toISOString() }, null, 2) + '\n');
    return {};
  },
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const WEBHOOK_TIMEOUT_MS = 30_000;

/** What a webhook receives. `id` and `ref` let the receiver drop a repeat. */
export function webhookPayload(post: QueuedPost) {
  return { id: post.id, ref: post.ref ?? null, channel: post.channel, kind: kindOf(post), body: post.body, scheduledFor: post.scheduledFor ?? null };
}

export const signatureOf = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/**
 * POSTs the post as JSON to the URL held in the `url_env` environment variable, signed with
 * the secret in `secret_env` when set (`x-lodestar-signature: sha256=<hex hmac of the body>`).
 * Errors name the variable, never the URL or the secret.
 */
export function webhookAdapter(config: AdapterConfig): PostingAdapter {
  const urlEnv = config.url_env;
  if (!urlEnv) throw new Error('a webhook adapter needs url_env');
  return {
    name: 'webhook',
    async publish(post, ctx) {
      const raw = await credential(ctx, { connector: 'webhook', scope: 'publish', name: urlEnv });
      if (!raw) throw new Error(`environment variable ${urlEnv} is not set; a human connects the account by setting it where \`lodestar posts run\` runs`);
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        throw new Error(`environment variable ${urlEnv} does not hold a valid URL`);
      }
      const local = LOCAL_HOSTS.has(url.hostname);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error(`the URL in ${urlEnv} must be https (plain http is allowed for localhost only)`);
      const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'lodestar-publish' };
      const body = JSON.stringify(webhookPayload(post));
      if (config.secret_env) {
        const secret = await credential(ctx, { connector: 'webhook', scope: 'publish', name: config.secret_env });
        if (!secret) throw new Error(`environment variable ${config.secret_env} is not set; it holds the webhook's signing secret`);
        headers['x-lodestar-signature'] = signatureOf(secret, body);
      }
      let res: Response;
      try {
        // No redirects: a signed body goes only to the address the human configured.
        res = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
      } catch (e) {
        const err = e as { name?: string; cause?: { code?: string } };
        const why = err.name === 'TimeoutError' ? `no answer within ${WEBHOOK_TIMEOUT_MS / 1000}s` : (err.cause?.code ?? 'network error');
        throw new Error(`webhook (${urlEnv}) could not be reached: ${why}`);
      }
      if (!res.ok) throw new Error(`webhook (${urlEnv}) answered HTTP ${res.status}`);
      try {
        const data = (await res.json()) as { url?: unknown } | null;
        if (data && typeof data.url === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(data.url)) return { url: data.url };
      } catch {
        // an empty or non-JSON answer is fine: the post went out, we just have no link
      }
      return {};
    },
  };
}

/** The adapter, if it can post. One that only reads is refused with a plain reason. */
function posting(adapter: ChannelAdapter, what: string): PostingAdapter {
  if (!canPublish(adapter)) throw new Error(`${what} has no publish: it only reads, so it cannot send a post`);
  return adapter;
}

/** Statuses a channel can be posted to through `use: channel`: the ones `channels check` reads. */
const POSTABLE = new Set(['ready', 'live']);

/**
 * `use: channel`: the adapter the post's channel names in channels.yaml, so one entry there serves
 * `channels check` and `posts run`. The post's channel must be a channel id. Anything unclear is
 * refused: a registry with errors, an unknown id, a channel that is not ready or live, no adapter,
 * or an adapter that only reads.
 */
export async function channelPostingAdapter(repo: string, channel: string | undefined): Promise<PostingAdapter> {
  const id = (channel ?? '').trim().toLowerCase();
  const { channels, errors } = loadChannels(repo);
  if (errors.length) throw new Error(`${CHANNELS_FILE} has problems; fix them first (\`lodestar channels validate\`)`);
  const entry = id ? channels.find((c) => c.id === id) : undefined;
  if (!entry) throw new Error(`\`use: channel\` needs the post's channel to be a channel id in ${CHANNELS_FILE}; there is no such channel`);
  if (!POSTABLE.has(entry.status)) throw new Error(`channel ${entry.id} is ${entry.status}; posts go out to a ready or live channel only`);
  const adapter = await loadChannelAdapter(repo, entry);
  if (!adapter) throw new Error(`channel ${entry.id} names no adapter in ${CHANNELS_FILE}`);
  return posting(adapter, `the adapter of channel ${entry.id} ("${adapter.name}")`);
}

/**
 * The adapter for a `publish.adapters` entry. `channel` is the post's channel, which `use: channel`
 * looks up in channels.yaml. A project's own module is loaded by the same loader `channels check`
 * uses, so one module with `read` and `publish` serves both.
 */
export async function loadAdapter(repo: string, config: AdapterConfig = DRY_RUN, channel?: string): Promise<PostingAdapter> {
  if (config.use === 'dry-run') return dryRunAdapter;
  if (config.use === 'webhook') return webhookAdapter(config);
  if (config.use === 'linkedin') return linkedinPostingAdapter(config);
  if (config.use === CHANNEL_ADAPTER) return channelPostingAdapter(repo, channel);
  if (isModuleUse(config.use)) return posting(await loadModuleAdapter(repo, config), `adapter module "${config.use}"`);
  throw new Error(`unknown adapter "${config.use}"`);
}
