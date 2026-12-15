/**
 * Posting adapters: the only code that talks to the outside world. An adapter gets an approved
 * post and sends it; the pipeline (run.ts) decides whether it may. Credentials come from the
 * environment of whoever runs `lodestar posts run`, which a human sets up. They are never written
 * to the repo or the bus, and never printed.
 */
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { kindOf, type QueuedPost } from '../bus/posts.ts';
import { DRY_RUN, isModuleAdapter, type AdapterConfig } from './config.ts';
import { credential, type CredentialSource } from '../vault/credential.ts';
import { linkedinPostingAdapter } from './linkedin.ts';

export interface AdapterContext {
  env: NodeJS.ProcessEnv;
  /** The repo root. */
  repo: string;
  /** The audited credential path, set when a database is open and the vault is unlocked (docs/vault.md). */
  credentials?: CredentialSource;
}

export interface PostingAdapter {
  name: string;
  /** True for an adapter that sends nothing: the post stays approved instead of being marked published. */
  dryRun?: boolean;
  publish(post: QueuedPost, ctx: AdapterContext): Promise<{ url?: string }>;
}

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
/** A post id that is safe to use as a file name. Ids come from bus records, which agents write. */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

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

const isAdapter = (x: unknown): x is PostingAdapter => !!x && typeof (x as PostingAdapter).name === 'string' && typeof (x as PostingAdapter).publish === 'function';

/** Resolve a module adapter's path. It must be a file inside the repo, symlinks included. */
export function modulePath(repo: string, use: string): string {
  const root = realpathSync(repo);
  const target = resolvePath(root, use);
  const inside = (p: string) => {
    const rel = relative(root, p);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  if (!inside(target)) throw new Error(`adapter module "${use}" is outside the repo; adapters load from inside the repo only`);
  if (!existsSync(target)) throw new Error(`adapter module "${use}" does not exist`);
  const real = realpathSync(target);
  if (!inside(real)) throw new Error(`adapter module "${use}" points outside the repo; adapters load from inside the repo only`);
  return real;
}

/** A project's own adapter: the module's default export is a PostingAdapter, or a factory given the config entry. */
export async function moduleAdapter(repo: string, config: AdapterConfig): Promise<PostingAdapter> {
  const file = modulePath(repo, config.use);
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  const made = typeof mod.default === 'function' ? await (mod.default as (c: AdapterConfig) => unknown)(config) : mod.default;
  if (!isAdapter(made)) throw new Error(`adapter module "${config.use}" must default-export a PostingAdapter ({ name, publish }) or a function that returns one`);
  return made;
}

export async function loadAdapter(repo: string, config: AdapterConfig = DRY_RUN): Promise<PostingAdapter> {
  if (config.use === 'dry-run') return dryRunAdapter;
  if (config.use === 'webhook') return webhookAdapter(config);
  if (config.use === 'linkedin') return linkedinPostingAdapter(config);
  if (isModuleAdapter(config.use)) return moduleAdapter(repo, config);
  throw new Error(`unknown adapter "${config.use}"`);
}
