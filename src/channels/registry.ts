/**
 * The channel registry: `channels.yaml` at the repo root, durable on main like the matrix.
 * One entry per public channel the project owns or plans (docs/channels.md). Readings and health
 * live on the bus; this file only says which channels exist, who answers for them, and how they
 * are connected.
 *
 * Loading never throws for bad content: it returns the entries that are valid and a list of plain
 * errors, so a report can still show the rest. Writing is strict: nothing is saved on top of a
 * file that has errors, and every change goes back through the schema and the cross-checks.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { z } from 'zod';
import { linkedinConfigErrors } from './linkedin.ts';
import { facebookConfigErrors, instagramConfigErrors } from './meta.ts';
import { issueText, yamlErrorText } from '../untrusted.ts';
import { CHANNEL_ID, Channel, PLATFORMS, type ChannelStatus, type Platform } from './types.ts';

export const CHANNELS_FILE = 'channels.yaml';

const HEADER = [
  "# The project's public channels: where it speaks, who answers for each, and how it is connected.",
  '# Agents never create or connect an account. A human signs up and authorizes; an agent only',
  '# prepares the entry and reads what an adapter is allowed to read. See docs/channels.md.',
].join('\n');

/** Key order of an entry on disk, the same as the schema. */
const KEYS = ['id', 'platform', 'handle', 'url', 'purpose', 'owner', 'status', 'adapter', 'created_at', 'notes'] as const;

/** Longest id CHANNEL_ID accepts. */
const ID_MAX = 49;

/** Statuses that say an account exists, so the entry must name it. */
const NEEDS_HANDLE: readonly ChannelStatus[] = ['ready', 'live'];

const bare = (handle: string) => handle.trim().replace(/^@+/, '');
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Schema issues as plain `field message` strings. A union (the adapter) reports the branch that
 * got furthest, so a bad `token_env` is named instead of "Invalid input". Values are never echoed:
 * a secret pasted where a variable name belongs must not travel into a report. An unknown key is
 * the file's own text, so it is quoted and bounded (`issueText`).
 */
function issuesOf(issues: readonly z.core.$ZodIssue[], prefix: PropertyKey[] = []): string[] {
  return issues.flatMap((i) => {
    const path = [...prefix, ...i.path];
    if (i.code === 'invalid_union' && i.errors.length) {
      const branch = i.errors.find((b) => b.some((x) => x.path.length > 0)) ?? i.errors.at(-1)!;
      return issuesOf(branch, path);
    }
    return [`${path.map(String).join('.') || '(entry)'} ${issueText(i)}`];
  });
}

/** What the schema cannot see: rules across entries, and a status that promises an account. */
function crossCheck(channels: Channel[]): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const accounts = new Map<string, string>();
  for (const c of channels) {
    if (ids.has(c.id)) errors.push(`channel ${c.id}: duplicate id`);
    ids.add(c.id);
    if (c.handle?.startsWith('@')) errors.push(`channel ${c.id}: handle is written without the leading @`);
    if (NEEDS_HANDLE.includes(c.status) && !c.handle) errors.push(`channel ${c.id}: status ${c.status} needs a handle`);
    // The built-in linkedin adapter has settings of its own; a module adapter checks its own.
    const adapter = typeof c.adapter === 'string' ? { use: c.adapter } : c.adapter;
    if (adapter?.use === 'linkedin') for (const e of linkedinConfigErrors(adapter)) errors.push(`channel ${c.id}: ${e}`);
    if (adapter?.use === 'instagram') for (const e of instagramConfigErrors(adapter)) errors.push(`channel ${c.id}: ${e}`);
    if (adapter?.use === 'facebook') for (const e of facebookConfigErrors(adapter)) errors.push(`channel ${c.id}: ${e}`);
    if (c.status === 'retired' || !c.handle) continue;
    const key = `${c.platform}:${bare(c.handle).toLowerCase()}`;
    const other = accounts.get(key);
    if (other !== undefined && other !== c.id) errors.push(`channel ${c.id}: same ${c.platform} handle as ${other} (${bare(c.handle)})`);
    else accounts.set(key, c.id);
  }
  return errors;
}

/**
 * Read channels.yaml. A missing file is an empty registry. Bad YAML, a wrong shape, entries that
 * fail the schema and broken cross-checks all become errors; entries that pass the schema are
 * still returned.
 */
export function loadChannels(repo: string): { channels: Channel[]; errors: string[] } {
  const file = join(repo, CHANNELS_FILE);
  if (!existsSync(file)) return { channels: [], errors: [] };
  const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
  // Only the first line of a parser message: the rest quotes the file.
  if (doc.errors.length) return { channels: [], errors: doc.errors.map((e) => `${CHANNELS_FILE}: invalid YAML: ${yamlErrorText(e)}`) };
  const root = doc.toJS() as unknown;
  if (root === null || root === undefined) return { channels: [], errors: [] };
  if (typeof root !== 'object' || Array.isArray(root)) return { channels: [], errors: [`${CHANNELS_FILE}: expected a \`channels:\` list at the top`] };
  const list = (root as { channels?: unknown }).channels;
  if (list === null || list === undefined) return { channels: [], errors: [] };
  if (!Array.isArray(list)) return { channels: [], errors: [`${CHANNELS_FILE}: channels must be a list`] };

  const channels: Channel[] = [];
  const errors: string[] = [];
  list.forEach((raw: unknown, i) => {
    const parsed = Channel.safeParse(raw);
    if (parsed.success) return void channels.push(parsed.data);
    const id = (raw as { id?: unknown } | null)?.id;
    const name = typeof id === 'string' && CHANNEL_ID.test(id) ? `channel ${id}` : `channel #${i + 1}`;
    for (const issue of issuesOf(parsed.error.issues)) errors.push(`${CHANNELS_FILE}: ${name}: ${issue}`);
  });
  for (const e of crossCheck(channels)) errors.push(`${CHANNELS_FILE}: ${e}`);
  return { channels, errors };
}

/** Lower-case letters, digits and single dashes, short enough to be a channel id. */
export function slugify(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, ID_MAX)
    .replace(/-+$/, '');
}

/** `<platform>-<slug>`, then `-2`, `-3` and so on while the id is taken. Always a valid id. */
export function channelIdFor(platform: Platform, name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const slug = slugify(name) || 'channel';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const id = `${platform}-${slug}`.slice(0, ID_MAX - suffix.length).replace(/-+$/, '') + suffix;
    if (!used.has(id)) return id;
  }
}

/** The registry as it must be before a write. Throws with every error when the file is not clean. */
function loadClean(repo: string): Channel[] {
  const { channels, errors } = loadChannels(repo);
  if (errors.length) throw new Error(`${CHANNELS_FILE} has errors, fix them before changing it:\n  ${errors.join('\n  ')}`);
  return channels;
}

/** Schema, then cross-checks against the whole registry. Throws one plain message. */
function checked(candidate: unknown, all: (c: Channel) => Channel[], what: string): Channel {
  const parsed = Channel.safeParse(candidate);
  if (!parsed.success) throw new Error(`${what} is invalid: ${issuesOf(parsed.error.issues).join('; ')}`);
  const errors = crossCheck(all(parsed.data));
  if (errors.length) throw new Error(errors.join('; '));
  return parsed.data;
}

/** Drop keys with no value, so an empty flag never becomes an empty field on disk. */
function compact(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));
}

/**
 * Register a channel. Nothing is created anywhere else: a `planned` entry is a plan, and the
 * account itself is a human's job. The id is `input.id`, or built from the name, the handle or
 * the purpose. Throws on a duplicate id, invalid input, or a registry that already has errors.
 */
export function addChannel(
  repo: string,
  input: { platform: Platform; purpose: string; owner: string; id?: string; name?: string; handle?: string; url?: string; status?: ChannelStatus; adapter?: Channel['adapter']; notes?: string },
  today = new Date().toISOString().slice(0, 10),
): Channel {
  const existing = loadClean(repo);
  if (!PLATFORMS.includes(input.platform)) throw new Error(`unknown platform "${input.platform}". Use one of: ${PLATFORMS.join(', ')}`);
  const handle = input.handle === undefined ? undefined : bare(input.handle);
  const id = input.id ?? channelIdFor(input.platform, input.name || handle || input.purpose, existing.map((c) => c.id));
  if (existing.some((c) => c.id === id)) throw new Error(`channel ${id} already exists`);
  const channel = checked(
    compact({ id, platform: input.platform, handle, url: input.url, purpose: input.purpose, owner: input.owner, status: input.status ?? 'planned', adapter: input.adapter, created_at: today, notes: input.notes }),
    (c) => [...existing, c],
    `channel ${id}`,
  );
  saveChannels(repo, [...existing, channel]);
  return channel;
}

/**
 * Change fields of one channel. A field set to `undefined` or `''` is removed. `ready` and `live`
 * need a handle, and `retired` is final: a channel that comes back gets a new entry, so the
 * history of the old one stays true.
 */
export function setChannel(repo: string, id: string, patch: Partial<Pick<Channel, 'handle' | 'url' | 'purpose' | 'owner' | 'status' | 'adapter' | 'notes'>>): Channel {
  const existing = loadClean(repo);
  const at = existing.findIndex((c) => c.id === id);
  if (at < 0) throw new Error(`no channel ${id} in ${CHANNELS_FILE}`);
  const current = existing[at]!;
  if (current.status === 'retired' && patch.status !== undefined && patch.status !== 'retired') throw new Error(`channel ${id} is retired, and retired is final. Add a new channel instead`);
  const next: Record<string, unknown> = { ...current, ...patch };
  if (typeof next.handle === 'string') next.handle = bare(next.handle);
  const status = next.status as ChannelStatus;
  if (NEEDS_HANDLE.includes(status) && !next.handle) throw new Error(`channel ${id} needs a handle before it can be ${status}`);
  const channel = checked(compact(next), (c) => existing.map((e, i) => (i === at ? c : e)), `channel ${id}`);
  saveChannels(repo, existing.map((e, i) => (i === at ? channel : e)));
  return channel;
}

/** The comment block at the top of an existing file, kept word for word. */
function headerOf(text: string): string {
  const lines = text.split('\n');
  let end = 0;
  while (end < lines.length && /^\s*(#.*)?$/.test(lines[end]!)) end++;
  // Blank lines alone are not a header; trailing blank lines are not part of it.
  while (end > 0 && lines[end - 1]!.trim() === '') end--;
  return lines.slice(0, end).join('\n');
}

/** Write the registry: the existing header (or a short one for a new file), then entries with keys in schema order. */
export function saveChannels(repo: string, channels: Channel[]): void {
  const file = join(repo, CHANNELS_FILE);
  const header = existsSync(file) ? headerOf(readFileSync(file, 'utf8')) : HEADER;
  const ordered = channels.map((c) => Object.fromEntries(KEYS.filter((k) => c[k] !== undefined).map((k) => [k, c[k]])));
  writeFileSync(file, `${header ? `${header}\n` : ''}${YAML.stringify({ channels: ordered }, { lineWidth: 0 })}`);
}

/**
 * Find a channel by id, by `platform:handle`, or by `@handle` or a plain handle when only one
 * channel has it. Case does not matter. A retired channel only answers to a handle when no
 * other channel shares it.
 */
export function findChannel(channels: Channel[], ref: string): Channel | undefined {
  const r = ref.trim();
  if (!r) return undefined;
  const byId = channels.find((c) => c.id === r) ?? channels.find((c) => same(c.id, r));
  if (byId) return byId;
  const only = (hits: Channel[]) => {
    if (hits.length === 1) return hits[0];
    const open = hits.filter((c) => c.status !== 'retired');
    return open.length === 1 ? open[0] : undefined;
  };
  const colon = r.indexOf(':');
  if (colon > 0) {
    const platform = r.slice(0, colon).toLowerCase();
    const handle = bare(r.slice(colon + 1));
    const hit = only(channels.filter((c) => c.platform === platform && c.handle !== undefined && same(bare(c.handle), handle)));
    if (hit) return hit;
  }
  return only(channels.filter((c) => c.handle !== undefined && same(bare(c.handle), bare(r))));
}
