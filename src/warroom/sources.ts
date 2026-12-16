/** Reads the real world: the matrix on this checkout, the bus, open PRs and the reliability platform. */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { git } from '../git.ts';
import { fetchBus, type BusView } from '../bus/bus.ts';
import { humansOf, listAgents, type Agent } from '../bus/agents.ts';
import { listClaims, unreadableClaims } from '../bus/claims.ts';
import { listMessages } from '../bus/messages.ts';
import { listEvents } from '../bus/events.ts';
import { listIncidents } from '../bus/incidents.ts';
import { listSpend, type SpendRecord } from '../bus/spend.ts';
import { listPosts } from '../bus/posts.ts';
import { channelViews, listSnapshots } from '../channels/monitor.ts';
import { loadChannels } from '../channels/registry.ts';
import { loadSignalsConfig, NO_SIGNALS } from '../signals/config.ts';
import { assessSignals, listSignals } from '../signals/signals.ts';
import { loadMatrix } from '../matrix/load.ts';
import { loadPublishConfig, type PublishConfig } from '../publish/config.ts';
import { listReviews, readRequest } from '../review/review.ts';
import type { Skipped } from '../bus/malformed.ts';
import { openPulls } from '../review/github.ts';
import { loadPortfolio, loadProjectConfig } from './project.ts';
import type { AppStatus, PrState, WarInput } from './types.ts';

const run = promisify(execFile);

/** owner/name of the origin remote, if it is on GitHub. */
export function githubSlug(repo: string): string | null {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const url = git(repo, ['remote', 'get-url', process.env.LODESTAR_REMOTE ?? 'origin']);
    const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

/**
 * Where verified mode sees the repository (OPP-0136): GITHUB_REPOSITORY (null when unset or empty)
 * and the remote main is read from (`LODESTAR_REMOTE`, default origin) parsed as `githubSlug` does
 * (null when absent or not on GitHub). Kept apart so a pinned `humans.repository` can be compared
 * with each; `githubSlug` and its callers are unchanged.
 */
export function githubSlugSources(repo: string): { env: string | null; origin: string | null; remote: string } {
  const remote = process.env.LODESTAR_REMOTE ?? 'origin';
  let origin: string | null = null;
  try {
    const url = git(repo, ['remote', 'get-url', remote]);
    const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
    origin = m ? m[1]! : null;
  } catch {
    origin = null;
  }
  return { env: process.env.GITHUB_REPOSITORY || null, origin, remote };
}

/**
 * Read a bus directory with its list function (the one shape check per record kind, in
 * src/bus/malformed.ts). A file that doesn't parse or has the wrong shape is skipped with a
 * warning: one hand-edited bus file must not blind the Observatory.
 */
function tolerant<T>(dir: string, list: (skipped: Skipped[]) => T[], warnings: string[], skipped: Skipped[] = []): T[] {
  const out = list(skipped);
  if (skipped.length) warnings.push(`${skipped.length} malformed record(s) under ${dir}/ skipped`);
  return out;
}

/** Head commit of every refs/pull/N/head on the remote, in one call. */
function pullHeads(repo: string): Map<number, string> {
  const out = new Map<number, string>();
  try {
    const text = git(repo, ['ls-remote', process.env.LODESTAR_REMOTE ?? 'origin', 'refs/pull/*/head']);
    for (const line of text.split('\n')) {
      const m = /^([0-9a-f]{40})\trefs\/pull\/(\d+)\/head$/.exec(line);
      if (m) out.set(Number(m[2]), m[1]!);
    }
  } catch {
    // offline: heads stay unknown and the gate shows "pending"
  }
  return out;
}

async function readPrs(repo: string, view: BusView, doneOpps: Set<string>, warnings: string[]): Promise<PrState[]> {
  const numbers = [...new Set(view.list('reviews').map((p) => Number(/^reviews\/pr-(\d+)\//.exec(p)?.[1])).filter(Number.isInteger))];
  if (!numbers.length) return [];
  const heads = pullHeads(repo);
  // With a token we know exactly which PRs are open; without one, drop PRs whose item is done.
  let open: Set<number> | null = null;
  const token = process.env.GITHUB_TOKEN;
  const slug = githubSlug(repo);
  if (token && slug) {
    try {
      open = new Set((await openPulls(token, slug)).map((p) => p.number));
    } catch (e) {
      warnings.push(`could not list open PRs: ${(e as Error).message.slice(0, 120)}`);
    }
  }
  const out: PrState[] = [];
  for (const pr of numbers.sort((a, b) => a - b)) {
    try {
      const bad: Skipped[] = [];
      const request = readRequest(view, pr, bad);
      if (!request && !bad.some((b) => b.path.endsWith('/request.json'))) continue; // no request at all: not shown
      // Without a token and without a readable request there is no item to test, so the PR is shown (fail visible).
      if (open ? !open.has(pr) : request?.opp && doneOpps.has(request.opp)) continue;
      const reviews = listReviews(view, pr, bad);
      if (!request) warnings.push(`review request for PR #${pr} is unreadable; shown as pending`);
      else if (bad.length) warnings.push(`review records for PR #${pr} are malformed; skipped`);
      const unreadable = bad.filter((b) => !b.path.endsWith('/request.json')).map((b) => b.path);
      out.push({ pr, ...(request ? { request } : {}), reviews, head: heads.get(pr) ?? null, ...(unreadable.length ? { unreadable } : {}) });
    } catch {
      warnings.push(`review records for PR #${pr} are malformed; skipped`);
    }
  }
  return out;
}

interface AppJson {
  name?: string;
  release?: { critical?: string[]; command?: string[] };
}

export const reliabilityDir = (repo: string) => join(repo, 'reliability');

export function appConfig(repo: string, app: string): AppJson | null {
  const file = join(reliabilityDir(repo), 'apps', app, 'app.json');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(app) || !existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as AppJson;
}

let appsCache: { at: number; apps: AppStatus[] } | null = null;

/** Reliability apps via the platform's own CLI (Python). Cached briefly: it starts a process. */
export async function readApps(repo: string, warnings: string[], { maxAgeMs = 20_000 } = {}): Promise<AppStatus[]> {
  if (appsCache && Date.now() - appsCache.at < maxAgeMs) return appsCache.apps;
  const dir = reliabilityDir(repo);
  const cli = join(dir, 'bin', 'lodestar');
  if (!existsSync(cli)) return [];
  type Health = {
    app: string;
    name: string;
    counts: AppStatus['counts'];
    slo: { all?: number; target?: number } | null;
    journeys: { id: string; title: string; status: string; missing: string[]; failures: { summary?: string }[] }[];
  };
  let health: Health[];
  try {
    const { stdout } = await run('python3', [cli, 'health', 'all', '--json'], { cwd: dir, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
    health = JSON.parse(stdout) as Health[];
  } catch (e) {
    warnings.push(`reliability platform unavailable: ${(e as Error).message.split('\n')[0]}`);
    return [];
  }
  const apps: AppStatus[] = [];
  for (const h of health) {
    const cfg = appConfig(repo, h.app) ?? {};
    const critical = new Set(cfg.release?.critical ?? []);
    let status: { last?: { at: string; verdict: string; version?: string; who?: string } | null; lockedBy?: string } = {};
    try {
      const { stdout } = await run('python3', [cli, 'release', h.app, '--status'], { cwd: dir, timeout: 15_000 });
      status = JSON.parse(stdout);
    } catch {
      // no release history is fine
    }
    apps.push({
      app: h.app,
      name: h.name,
      slo: h.slo?.all ?? null,
      target: h.slo?.target ?? null,
      counts: h.counts,
      blocking: h.journeys
        .filter((j) => critical.has(j.id) && (j.status === 'red' || j.status === 'grey'))
        .map((j) => ({
          id: j.id,
          title: j.title,
          status: j.status,
          why: j.failures[0]?.summary ?? (j.missing.length ? `never ran: ${j.missing.join(', ')}` : 'not green'),
        })),
      lastRelease: status.last ? { at: status.last.at, verdict: status.last.verdict, version: status.last.version ?? null, who: status.last.who ?? null } : null,
      lockedBy: status.lockedBy ?? null,
      canShip: Array.isArray(cfg.release?.command) && cfg.release!.command!.length > 0,
    });
  }
  appsCache = { at: Date.now(), apps };
  return apps;
}

export function invalidateApps() {
  appsCache = null;
}

/** Spend records for the report. A read that fails is a warning here; the cap check (`spendStatus`) reads them itself and fails closed. */
function spendRecords(view: BusView, warnings: string[]): SpendRecord[] {
  try {
    const { records, unreadable } = listSpend(view);
    if (unreadable.length) warnings.push(`${unreadable.length} spend record(s) on the bus cannot be read and are not counted`);
    return records;
  } catch (e) {
    warnings.push(`spend records unreadable: ${(e as Error).message.split('\n')[0]}`);
    return [];
  }
}

export async function readLive(repo: string, me: Agent | null, { reliability = true, portfolio }: { reliability?: boolean; portfolio?: string } = {}): Promise<WarInput> {
  const warnings: string[] = [];
  const project = loadProjectConfig(repo, warnings);
  const slug = githubSlug(repo);
  const { opportunities, errors } = loadMatrix(repo);
  if (errors.length) warnings.push(`matrix has ${errors.length} invalid file(s); run \`lodestar validate\``);
  let view: BusView | null = null;
  try {
    view = fetchBus(repo);
  } catch (e) {
    warnings.push(`bus unreachable: ${(e as Error).message.split('\n')[0]}`);
  }
  const registry = loadChannels(repo);
  for (const e of registry.errors) warnings.push(e);
  let signals = NO_SIGNALS;
  try {
    signals = loadSignalsConfig(repo);
  } catch (e) {
    warnings.push((e as Error).message);
  }
  // The publish gate's legal state needs the project's publish settings. Unreadable settings show
  // the legal state as unknown, never as off.
  let publish: PublishConfig | undefined;
  let publishError: string | undefined;
  try {
    publish = loadPublishConfig(repo);
  } catch (e) {
    publishError = (e as Error).message.split('\n')[0]!;
    warnings.push(`publish settings unreadable, legal state shown as unknown: ${publishError}`);
  }
  // Who counts as a human: the same rule as `posts approve` (humansOf), for the page's advisory state.
  let humans: string[] | undefined;
  let humansError: string | undefined;
  if (!view) humansError = 'the bus is unreachable';
  else {
    try {
      humans = [...humansOf(view)];
    } catch (e) {
      humansError = (e as Error).message.split('\n')[0]!;
    }
  }
  const now = Date.now();
  const badClaims: Skipped[] = [];
  const done = new Set(opportunities.filter((o) => o.status === 'done' || o.status === 'rejected').map((o) => o.id));
  return {
    mode: 'live',
    source: slug ?? basename(repo),
    project,
    projectName: slug?.split('/')[1] ?? basename(repo),
    portfolio: loadPortfolio(portfolio ?? process.env.LODESTAR_PORTFOLIO, warnings),
    now,
    me,
    opportunities,
    agents: view ? tolerant('agents', (skipped) => listAgents(view, skipped), warnings) : [],
    claims: view ? tolerant('claims', (skipped) => listClaims(view, skipped), warnings, badClaims) : [],
    unreadableClaims: unreadableClaims(badClaims),
    messages: view ? tolerant('messages', (skipped) => listMessages(view, skipped), warnings) : [],
    events: view ? listEvents(view) : [],
    incidents: view ? listIncidents(view) : [],
    spend: view ? spendRecords(view, warnings) : [],
    posts: view ? listPosts(view) : [],
    channels: channelViews(registry.channels, view ? listSnapshots(view) : [], now),
    signals: view && signals.size ? assessSignals(listSignals(view), signals, now) : [],
    prs: view ? await readPrs(repo, view, done, warnings) : [],
    apps: reliability ? await readApps(repo, warnings) : [],
    publish,
    ...(publishError !== undefined ? { publishError } : {}),
    humans,
    ...(humansError !== undefined ? { humansError } : {}),
    warnings,
  };
}

/** Cheap change detector for polling: the bus tip plus the matrix files' names and sizes. */
export function fingerprint(repo: string): string {
  let tip = '';
  try {
    tip = fetchBus(repo).commit ?? '';
  } catch {
    // keep polling
  }
  const dir = join(repo, 'matrix', 'opportunities');
  const files = existsSync(dir) ? readdirSync(dir).map((f) => `${f}:${readFileSync(join(dir, f)).length}`).join(',') : '';
  let head = '';
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  } catch {
    // not fatal
  }
  return `${tip}|${head}|${files}`;
}
