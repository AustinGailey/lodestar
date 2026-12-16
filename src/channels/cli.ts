/**
 * `lodestar channels`: the registry, the new-channel flow and monitoring (docs/channels.md).
 * Nothing here creates an account, connects one or posts: a human signs up and authorizes, and
 * posts go through the publish gate (`lodestar posts queue`).
 */
import { fetchBus, type BusView } from '../bus/bus.ts';
import { requireAgent } from '../bus/agents.ts';
import { buildKit, writeKit } from './kit.ts';
import { withCredentials } from '../vault/cli.ts';
import { channelViews, checkChannels, listSnapshots } from './monitor.ts';
import { addChannel, CHANNELS_FILE, findChannel, loadChannels, setChannel } from './registry.ts';
import { CHANNEL_STATUSES, PLATFORMS, type Channel, type ChannelStatus, type ChannelView, type KitBrief, type Platform } from './types.ts';

type Flags = Record<string, string | boolean | undefined>;

export const CHANNELS_HELP = `Channels (the project's public channels: ${CHANNELS_FILE} on main, readings on the bus)
  channels list [--json]           The registry
  channels new --platform P --name N --purpose T [--owner O] [--tagline T] [--audience T] [--voice T]
               [--topics a,b,c] [--start YYYY-MM-DD] [--link URL]
                                   Plan a channel and write its launch kit: handle options, bio drafts, assets
                                   checklist, first-week plan, and the short steps only a human can do
  channels kit ID [same brief flags]   Write the launch kit again
  channels add --platform P --purpose T --status S [--handle H] [--owner O] [--adapter A]
                                   Register a channel that already exists
  channels set ID [--status S] [--handle H] [--url U] [--owner O] [--purpose T] [--adapter A [--token-env NAME]]
  channels check [ID...] [--dry-run]   Read live channels through their adapters and keep a snapshot on the bus
  channels status [--json]         Each channel's latest numbers and health (ok, watch, trouble, unknown)
                                   Platforms: ${PLATFORMS.join(', ')}`;

const str = (v: string | boolean | undefined): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

function registryOrDie(repo: string): Channel[] {
  const { channels, errors } = loadChannels(repo);
  if (errors.length) throw new Error(`${CHANNELS_FILE} is invalid (run \`lodestar validate\`):\n  ${errors.join('\n  ')}`);
  return channels;
}

function platformOf(flags: Flags): Platform {
  const p = str(flags.platform);
  if (!p || !(PLATFORMS as readonly string[]).includes(p)) throw new Error(`--platform must be one of: ${PLATFORMS.join(', ')}`);
  return p as Platform;
}

function statusOf(flags: Flags): ChannelStatus | undefined {
  const s = str(flags.status);
  if (s === undefined) return undefined;
  if (!(CHANNEL_STATUSES as readonly string[]).includes(s)) throw new Error(`--status must be one of: ${CHANNEL_STATUSES.join(', ')}`);
  return s as ChannelStatus;
}

function adapterOf(flags: Flags): Channel['adapter'] | undefined {
  const use = str(flags.adapter);
  const tokenEnv = str(flags['token-env']);
  if (!use) {
    if (tokenEnv) throw new Error('--token-env goes with --adapter');
    return undefined;
  }
  return tokenEnv ? { use, token_env: tokenEnv } : use;
}

function briefOf(flags: Flags, fallbackName: string): KitBrief {
  const topics = str(flags.topics)?.split(',').map((t) => t.trim()).filter(Boolean);
  const start = str(flags.start);
  if (start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) throw new Error('--start takes a date as YYYY-MM-DD');
  const link = str(flags.link);
  if (link && !/^https?:\/\/[^\s"'<>]+$/i.test(link)) throw new Error('--link must be an http(s) URL');
  return {
    name: str(flags.name) ?? fallbackName,
    ...(str(flags.tagline) ? { tagline: str(flags.tagline) } : {}),
    ...(str(flags.audience) ? { audience: str(flags.audience) } : {}),
    ...(str(flags.voice) ? { voice: str(flags.voice) } : {}),
    ...(topics?.length ? { topics } : {}),
    ...(start ? { startDate: start } : {}),
    ...(link ? { link } : {}),
  };
}

/** Handles other channels on the same platform already use, so the kit never offers them again. */
const takenOn = (channels: Channel[], c: Channel) => channels.filter((o) => o.id !== c.id && o.platform === c.platform && o.handle).map((o) => o.handle!);

const pct = (n: number | undefined) => (n === undefined ? '' : `${(n * 100).toFixed(1)}%`);
const signed = (n: number | undefined) => (n === undefined ? '' : n > 0 ? `+${n}` : String(n));

export function statusTable(views: ChannelView[]): string {
  if (!views.length) return `No channels yet. Plan one with \`lodestar channels new\`.`;
  const rows = views.map((v) => [
    v.id,
    v.platform,
    v.handle ? `@${v.handle}` : '',
    v.status,
    v.health.level,
    v.followers === undefined ? '' : `${v.followers}${v.followersDelta !== undefined ? ` (${signed(v.followersDelta)})` : ''}`,
    pct(v.engagementRate),
    v.repliesWaiting === undefined ? '' : String(v.repliesWaiting),
    v.health.reasons[0] ?? (v.adapter === 'mock' ? 'mock data' : ''),
  ]);
  return table([['ID', 'PLATFORM', 'HANDLE', 'STATUS', 'HEALTH', 'FOLLOWERS (7D)', 'ENGAGEMENT', 'WAITING', 'WHY'], ...rows]);
}

/** Channels with their latest numbers. The bus is optional: without it everything connected reads as never checked. */
export function viewsOf(repo: string, view: BusView | null, now = Date.now()): { views: ChannelView[]; errors: string[] } {
  const { channels, errors } = loadChannels(repo);
  return { views: channelViews(channels, view ? listSnapshots(view) : [], now), errors };
}

export async function channelsCommand(repo: string, sub: string | undefined, positionals: string[], flags: Flags): Promise<void> {
  switch (sub ?? 'list') {
    case 'list': {
      const channels = registryOrDie(repo);
      if (flags.json) return void console.log(JSON.stringify(channels, null, 2));
      if (!channels.length) return void console.log('No channels yet. Plan one with `lodestar channels new`.');
      return void console.log(table([['ID', 'PLATFORM', 'HANDLE', 'STATUS', 'OWNER', 'CONNECTED', 'PURPOSE'], ...channels.map((c) => [c.id, c.platform, c.handle ? `@${c.handle}` : '', c.status, c.owner, c.adapter ? 'yes' : 'no', c.purpose])]));
    }

    case 'new': {
      const platform = platformOf(flags);
      const name = str(flags.name);
      const purpose = str(flags.purpose);
      if (!name || !purpose) throw new Error('channels new requires --platform, --name and --purpose');
      const channel = addChannel(repo, { platform, name, purpose, owner: str(flags.owner) ?? 'human', status: 'planned', ...(str(flags.handle) ? { handle: str(flags.handle) } : {}) });
      const kit = buildKit(channel, briefOf(flags, name), { taken: takenOn(registryOrDie(repo), channel) });
      const path = writeKit(repo, kit);
      console.log(`planned ${channel.id} in ${CHANNELS_FILE}; wrote ${path}`);
      console.log(`Next: refine the kit, commit both in your PR, and ask the human to do "Your part" (${kit.humanSteps.length} steps). Agents never create the account.`);
      return;
    }

    case 'kit': {
      const [ref] = positionals;
      if (!ref) throw new Error('channels kit requires a channel id');
      const channels = registryOrDie(repo);
      const channel = findChannel(channels, ref);
      if (!channel) throw new Error(`no channel "${ref}" in ${CHANNELS_FILE}`);
      const kit = buildKit(channel, briefOf(flags, channel.handle ?? channel.id), { taken: takenOn(channels, channel) });
      return void console.log(`wrote ${writeKit(repo, kit)}`);
    }

    case 'add': {
      const platform = platformOf(flags);
      const purpose = str(flags.purpose);
      if (!purpose || !statusOf(flags)) throw new Error(`channels add requires --platform, --purpose and --status (${CHANNEL_STATUSES.join(', ')}); to prepare a channel that does not exist yet, use channels new`);
      const adapter = adapterOf(flags);
      const channel = addChannel(repo, {
        platform,
        purpose,
        owner: str(flags.owner) ?? 'human',
        ...(str(flags.id) ? { id: str(flags.id) } : {}),
        ...(str(flags.name) ? { name: str(flags.name) } : {}),
        ...(str(flags.handle) ? { handle: str(flags.handle) } : {}),
        ...(str(flags.url) ? { url: str(flags.url) } : {}),
        ...(statusOf(flags) ? { status: statusOf(flags) } : {}),
        ...(adapter ? { adapter } : {}),
      });
      return void console.log(`added ${channel.id} (${channel.status}) to ${CHANNELS_FILE}; commit it in your PR`);
    }

    case 'set': {
      const [ref] = positionals;
      if (!ref) throw new Error('channels set requires a channel id');
      const found = findChannel(registryOrDie(repo), ref);
      if (!found) throw new Error(`no channel "${ref}" in ${CHANNELS_FILE}`);
      const adapter = adapterOf(flags);
      const patch = {
        ...(statusOf(flags) ? { status: statusOf(flags) } : {}),
        ...(str(flags.handle) ? { handle: str(flags.handle) } : {}),
        ...(str(flags.url) ? { url: str(flags.url) } : {}),
        ...(str(flags.owner) ? { owner: str(flags.owner) } : {}),
        ...(str(flags.purpose) ? { purpose: str(flags.purpose) } : {}),
        ...(adapter ? { adapter } : {}),
      };
      if (!Object.keys(patch).length) throw new Error('channels set needs something to change: --status, --handle, --url, --owner, --purpose or --adapter');
      const c = setChannel(repo, found.id, patch);
      return void console.log(`${c.id}: ${c.platform}${c.handle ? ` @${c.handle}` : ''}, ${c.status}, ${c.adapter ? 'connected' : 'not connected'}; commit ${CHANNELS_FILE} in your PR`);
    }

    case 'check': {
      const agent = requireAgent(repo);
      const all = registryOrDie(repo);
      const picked = positionals.length
        ? positionals.map((ref) => findChannel(all, ref) ?? (() => { throw new Error(`no channel "${ref}" in ${CHANNELS_FILE}`); })())
        : all;
      const dryRun = !!flags['dry-run'];
      // With LODESTAR_VAULT_DIR set, credentials go through the vault and each use is recorded (docs/vault.md).
      const { snapshots, skipped, warnings } = await withCredentials(process.env, agent.id, (credentials) => checkChannels(repo, agent, picked, { dryRun, credentials }));
      for (const s of snapshots) console.log(`${s.channel}: ${s.ok ? `read through ${s.adapter}` : `could not be read (${s.error})`}`);
      for (const s of skipped.filter((s) => positionals.length || !/^status is (planned|paused|retired)$/.test(s.why))) console.log(`${s.id}: skipped, ${s.why}`);
      for (const w of warnings) console.log(`warning logged: ${w.title}`);
      if (!snapshots.length) return void console.log('Nothing to read: no ready or live channel is connected.');
      console.log(dryRun ? `dry run: ${snapshots.length} read, nothing written` : `${snapshots.length} snapshot(s) on the bus`);
      const now = Date.now();
      const stored = dryRun ? snapshots : listSnapshots(fetchBus(repo));
      console.log('\n' + statusTable(channelViews(picked, stored, now)));
      return;
    }

    case 'status': {
      let view: BusView | null = null;
      try {
        view = fetchBus(repo);
      } catch (e) {
        console.error(`warning: could not reach the bus (${(e as Error).message.split('\n')[0]})`);
      }
      const { views, errors } = viewsOf(repo, view);
      if (errors.length) throw new Error(`${CHANNELS_FILE} is invalid (run \`lodestar validate\`):\n  ${errors.join('\n  ')}`);
      if (flags.json) return void console.log(JSON.stringify(views, null, 2));
      console.log(statusTable(views));
      for (const v of views.filter((v) => v.health.reasons.length > 1)) console.log(`\n${v.id}:\n  ${v.health.reasons.join('\n  ')}`);
      return;
    }

    default:
      throw new Error('channels subcommands: list, new, kit, add, set, check, status');
  }
}
