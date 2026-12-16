/**
 * The course panel's server side: read and set the heading, the automation level with its
 * per-check modes, and the hold windows from the Observatory (docs/course-panel.md). The CLI's
 * `lodestar heading set` and `lodestar autonomy set` write the same bus records.
 *
 * `settingsRoutes` is the one hook `server.ts` calls, after its localhost Host check. Writes keep
 * the safety of /api/command: the per-run page token, JSON bodies only, a 64 KB cap. Setting stays
 * human-only, and only for an identity the bus counts as human: a record from any other id is
 * written but then ignored by every reader, so the panel refuses instead of pretending it worked.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { humansOf, type Agent } from '../bus/agents.ts';
import { verifiedConfig } from '../autonomy/verified.ts';
import { headingUnknownLine, steeredHeading, type Steering } from '../autonomy/steer.ts';
import { BusConflict, fetchBus, type BusView } from '../bus/bus.ts';
import { claimsHeld, type Claim } from '../bus/claims.ts';
import {
  CHECK_INFO,
  CHECKS,
  HOLDABLE_CHECKS,
  LEVEL_INFO,
  LEVELS,
  MODES,
  PRESETS,
  Settings,
  currentPolicy,
  fileSettings,
  resolve,
  setLevel,
  validateSettings,
  type Check,
  type HoldableCheck,
  type Level,
  type Mode,
  type Policy,
} from '../autonomy/policy.ts';
import { Heading, currentHeading, describeHeading, fileHeading, setHeading, unknownIds, type CurrentHeading } from '../matrix/heading.ts';
import { loadMatrix } from '../matrix/load.ts';
import { loadMilestones } from '../matrix/milestones.ts';
import { nextReady, type Via } from '../matrix/next.ts';
import { EFFORT_POINTS, PILLARS, THEATERS, TYPES, type Opportunity } from '../matrix/schema.ts';
import { DemoWorld } from './demo.ts';
import { csp } from './server.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = join(HERE, 'settings.html');
const PANEL = join(HERE, 'settings-panel.js');
const MAX_HOLD_HOURS = 24 * 14;
const PICKS = 8;

export interface Pick {
  id: string;
  title: string;
  pillar: string;
  type: string;
  effort?: number;
  wsjf?: number;
  via: Via;
}

export interface SettingsView {
  ok: true;
  /** Demo mode: changes are in memory only. */
  demo: boolean;
  me: { id: string; role: string };
  /** False: the panel is read-only, and `canSetReason` says why. */
  canSet: boolean;
  canSetReason?: string;
  heading: {
    heading: Heading;
    source: CurrentHeading['source'];
    setBy?: string;
    setAt?: string;
    line: string;
    /** Why the heading the checks read is unknown (decision 0069), when it is: source is then `none` and the heading `{}`. Not `unknown`, which lists unknown item ids. */
    headingUnknown?: string;
    /** lodestar.yaml's heading: what "clear" goes back to. */
    file: Heading | null;
    unknown: string[];
    /** Does the heading select work at the current level? */
    selectAuto: boolean;
  };
  picks: Pick[];
  /** Ready, unclaimed, scored items the heading does not pick. */
  offCourse: number;
  autonomy: {
    level: Level;
    checks: Record<Check, Mode>;
    hold: Record<HoldableCheck, number>;
    source: Policy['source'];
    setBy?: string;
    setAt?: string;
    fileLevel: Level | null;
  };
  options: {
    pillars: string[];
    theaters: string[];
    types: string[];
    milestones: string[];
    efforts: number[];
    levels: { id: Level; info: string; preset: Record<Check, Mode> }[];
    checks: { id: Check; info: string; holdable: boolean }[];
    modes: Mode[];
    maxHoldHours: number;
    items: { id: string; title: string; status: string }[];
  };
}

export interface HeadingPreview {
  ok: true;
  picks: Pick[];
  offCourse: number;
  line: string;
  unknown: string[];
  /** False: a human selects work at the current level, so `picks` is what the heading *would* pick. */
  selectAuto: boolean;
}

export interface SaveResult {
  ok: true;
  message: string;
  settings: SettingsView;
}

export interface SettingsContext {
  repo: string;
  me: Agent;
  demo: boolean;
  /** The per-run page token; POSTs must carry it in `x-war-token`. */
  token: string;
  /** Responder override; the default writes the same headers as server.ts. */
  send?: (code: number, body: string, type?: string) => void;
  /** Called after a successful save, so the Observatory can rebuild its snapshot. */
  onChange?: () => unknown;
  /**
   * Steering by reply's read (decision 0069), for `GET /api/settings` only: `lodestar observatory`
   * passes the CLI's own read, which calls nothing unless verified mode on main is on. Absent: the
   * checkout's heading, as before. Tests inject fixtures.
   */
  steering?: (repo: string) => Promise<Steering>;
}

/** A request the panel got wrong (400), or one this identity may not make (403). */
export class SettingsError extends Error {
  constructor(
    readonly status: 400 | 403,
    message: string,
  ) {
    super(message);
  }
}

/** Everything a view is computed from. Live reads it from the repo and the bus; demo keeps it in memory. */
interface World {
  opportunities: Opportunity[];
  claims: Claim[];
  /** The human identities (`humansOf`): a claim one of them holds is never stale, so its item is not a pick (decision 0043). */
  humans: Set<string>;
  heading: CurrentHeading;
  /** Set when steering can't read the heading (decision 0069): it then selects nothing. */
  headingUnknown?: string;
  fileHeading: Heading | null;
  policy: Policy;
  fileLevel: Level | null;
  milestones: string[];
  canSet: boolean;
  canSetReason?: string;
}

/** Same rule as the CLI (src/bus/agents.ts); re-exported for the callers that import it from here. */
export { humansOf };

/** A broken lodestar.yaml key is the validator's to report; the panel just shows no file default. */
const quiet = <T>(read: () => T | null): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

function liveWorld(ctx: SettingsContext, steering?: Steering): World {
  let view: BusView | null = null;
  let unreachable = '';
  try {
    view = fetchBus(ctx.repo);
  } catch (e) {
    unreachable = (e as Error).message.split('\n')[0]!;
  }
  const humans = humansOf(view);
  // Who decides (decision 0049): nobody on the bus in verified mode, so the course shown is the one checks use.
  const verified = verifiedConfig(ctx.repo);
  const deciding = verified ? new Set<string>() : humans;
  const { opportunities } = loadMatrix(ctx.repo);
  // Readers (listHeadings, listOverrides) drop records whose author is not in `humans`, while
  // setHeading/setLevel only look at the role. So an unregistered id could write, and nothing
  // would change: read-only, with the way out.
  const reason =
    verified
      ? `Read-only: verified mode is on (humans.verified in lodestar.yaml), so the heading and the automation level come from lodestar.yaml on main. Change them in a PR a listed GitHub login approves.`
      : ctx.me.role !== 'human'
      ? `Read-only: ${ctx.me.id} is a ${ctx.me.role}. Only a human sets the heading and the automation level.`
      : !view
        ? `Read-only: the bus can't be reached (${unreachable}), so nothing can be saved.`
        : !humans.has(ctx.me.id)
          ? `Read-only: "${ctx.me.id}" is not registered as a human on the bus, so anything it set would be ignored. Run \`npx lodestar hello --role human --id ${ctx.me.id}\` first, then reload.`
          : undefined;
  // The heading the checks read (`next`, dispatch, `heading show`): GitHub's in verified mode with a
  // decisions issue, or unknown. Without a steering read (preview, save): the checkout's, as before.
  const steered = steering ? steeredHeading(steering, () => currentHeading(ctx.repo, view, deciding)) : { current: currentHeading(ctx.repo, view, deciding) };
  return {
    opportunities,
    claims: view ? claimsHeld(view).claims : [],
    humans,
    heading: steered.current,
    ...('unknown' in steered && steered.unknown !== undefined ? { headingUnknown: steered.unknown } : {}),
    fileHeading: quiet(() => fileHeading(ctx.repo)),
    policy: currentPolicy(ctx.repo, view, deciding),
    fileLevel: quiet(() => fileSettings(ctx.repo))?.level ?? null,
    milestones: Object.keys(loadMilestones(ctx.repo).milestones),
    canSet: !reason,
    ...(reason ? { canSetReason: reason } : {}),
  };
}

/** Demo state: fictional items and a course that only ever lives in this process. */
interface DemoStore {
  opportunities: Opportunity[];
  heading: CurrentHeading;
  policy: Policy;
}
const DEMO_HEADING: Heading = { note: 'Fictional course: platform and communities first', theaters: ['platform', 'communities'] };
/** One store per running server (keyed by its token), so two demo servers never share a course. */
const demoStores = new Map<string, DemoStore>();

function demoStore(ctx: SettingsContext): DemoStore {
  let store = demoStores.get(ctx.token);
  if (!store) {
    // The demo world's seed items, read once: the panel's picks don't follow the simulation.
    store = { opportunities: new DemoWorld().opportunities, heading: { heading: DEMO_HEADING, source: 'file' }, policy: resolve({ level: 'autopilot' }, 'file') };
    demoStores.set(ctx.token, store);
  }
  return store;
}

function demoWorld(ctx: SettingsContext): World {
  const store = demoStore(ctx);
  const canSet = ctx.me.role === 'human';
  return {
    opportunities: store.opportunities,
    claims: [],
    humans: new Set<string>(),
    heading: store.heading,
    fileHeading: DEMO_HEADING,
    policy: store.policy,
    fileLevel: 'autopilot',
    milestones: [],
    canSet,
    ...(canSet ? {} : { canSetReason: `Read-only: ${ctx.me.id} is a ${ctx.me.role}. Only a human sets the heading and the automation level.` }),
  };
}

const worldOf = (ctx: SettingsContext) => (ctx.demo ? demoWorld(ctx) : liveWorld(ctx));

function picksOf(w: World, heading: Heading, selectAuto: boolean, limit = PICKS): Pick[] {
  return nextReady(w.opportunities, w.claims, { limit, selectAuto, heading, humans: w.humans }).map((r) => ({
    id: r.opp.id,
    title: r.opp.title,
    pillar: r.opp.pillar,
    type: r.opp.type,
    ...(r.opp.scores ? { effort: r.opp.scores.effort } : {}),
    ...(r.wsjf !== null ? { wsjf: r.wsjf } : {}),
    via: r.via,
  }));
}

/**
 * Ready, unclaimed, scored items the heading leaves alone. Counted as if the heading selects
 * (even where a human does today), so the number always describes the course itself.
 */
const offCourseOf = (w: World, heading: Heading) =>
  nextReady(w.opportunities, w.claims, { any: true, limit: Infinity, selectAuto: true, heading, humans: w.humans }).filter((r) => r.via === 'any').length;

function viewOf(ctx: SettingsContext, w: World): SettingsView {
  const { heading, policy } = w;
  const selectAuto = policy.checks.select === 'auto';
  const used = w.opportunities.flatMap((o) => (o.milestone ? [o.milestone] : []));
  return {
    ok: true,
    demo: ctx.demo,
    me: { id: ctx.me.id, role: ctx.me.role },
    canSet: w.canSet,
    ...(w.canSetReason ? { canSetReason: w.canSetReason } : {}),
    heading: {
      heading: heading.heading,
      source: heading.source,
      ...(heading.setBy ? { setBy: heading.setBy } : {}),
      ...(heading.setAt ? { setAt: heading.setAt } : {}),
      line: w.headingUnknown !== undefined ? headingUnknownLine(w.headingUnknown) : describeHeading(heading),
      ...(w.headingUnknown !== undefined ? { headingUnknown: w.headingUnknown } : {}),
      file: w.fileHeading,
      unknown: unknownIds(heading.heading, w.opportunities.map((o) => o.id)),
      selectAuto,
    },
    // An unknown heading selects nothing: only a human's selections, as `next` does.
    picks: picksOf(w, heading.heading, selectAuto && w.headingUnknown === undefined),
    offCourse: offCourseOf(w, heading.heading),
    autonomy: {
      level: policy.level,
      checks: policy.checks,
      hold: policy.hold,
      source: policy.source,
      ...(policy.setBy ? { setBy: policy.setBy } : {}),
      ...(policy.setAt ? { setAt: policy.setAt } : {}),
      fileLevel: w.fileLevel,
    },
    options: {
      pillars: [...PILLARS],
      theaters: [...THEATERS],
      types: [...TYPES],
      milestones: [...new Set([...w.milestones, ...used, ...(heading.heading.milestones ?? [])])],
      efforts: [...EFFORT_POINTS],
      levels: LEVELS.map((id) => ({ id, info: LEVEL_INFO[id], preset: PRESETS[id] })),
      checks: CHECKS.map((id) => ({ id, info: CHECK_INFO[id], holdable: (HOLDABLE_CHECKS as readonly string[]).includes(id) })),
      modes: [...MODES],
      maxHoldHours: MAX_HOLD_HOURS,
      items: w.opportunities.filter((o) => o.status !== 'done' && o.status !== 'rejected').map((o) => ({ id: o.id, title: o.title, status: o.status })),
    },
  };
}

export const readSettings = (ctx: SettingsContext): SettingsView => viewOf(ctx, worldOf(ctx));

/**
 * `GET /api/settings`: the view with the heading the checks read (decision 0069). The one path that
 * reads GitHub, once per request, and only with verified mode on main on (or unknown). Demo, preview
 * and save keep the synchronous `readSettings`.
 */
export async function readSettingsLive(ctx: SettingsContext): Promise<SettingsView> {
  if (ctx.demo || !ctx.steering) return readSettings(ctx);
  return viewOf(ctx, liveWorld(ctx, await ctx.steering(ctx.repo)));
}

const issues = (e: { issues: { path: PropertyKey[]; message: string }[] }) => e.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ');

/**
 * The panel's form, as a Heading. Blank fields (empty text, empty lists, null) are dropped first so
 * the panel can send its whole form; `{}` is valid and means open water.
 */
export function parseHeading(raw: unknown): Heading {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SettingsError(400, 'heading must be an object (or null to clear it)');
  const filled = Object.fromEntries(
    Object.entries(raw)
      .map(([k, v]) => [k, typeof v === 'string' ? v.trim() : Array.isArray(v) ? v.filter((x) => x !== '' && x !== null) : v] as const)
      .filter(([, v]) => v !== '' && v !== null && v !== undefined && !(Array.isArray(v) && !v.length)),
  );
  const parsed = Heading.safeParse(filled);
  if (!parsed.success) throw new SettingsError(400, `heading is invalid: ${issues(parsed.error)}`);
  return parsed.data;
}

function parseAutonomy(raw: unknown): Settings {
  const parsed = Settings.safeParse(raw);
  if (!parsed.success) throw new SettingsError(400, `autonomy is invalid: ${issues(parsed.error)}`);
  const problem = validateSettings(parsed.data);
  if (problem) throw new SettingsError(400, problem);
  return parsed.data;
}

function mustSet(w: World) {
  if (!w.canSet) throw new SettingsError(403, w.canSetReason ?? 'read-only');
}

/** What a candidate heading would pick, without writing anything. */
export function previewHeading(ctx: SettingsContext, raw: unknown): HeadingPreview {
  const w = worldOf(ctx);
  const heading = raw === null ? (w.fileHeading ?? {}) : parseHeading(raw);
  return {
    ok: true,
    // As if the heading selects: a preview of the course is useless if it only lists a human's picks.
    picks: picksOf(w, heading, true),
    offCourse: offCourseOf(w, heading),
    line: describeHeading({ heading, source: 'none' }).replace(/ \(none set\)$/, ''),
    unknown: unknownIds(heading, w.opportunities.map((o) => o.id)),
    selectAuto: w.policy.checks.select === 'auto',
  };
}

/** Set the heading, or clear it (`null`) back to lodestar.yaml. */
export function saveHeading(ctx: SettingsContext, raw: unknown): SaveResult {
  const heading = raw === null ? null : parseHeading(raw);
  mustSet(worldOf(ctx));
  const at = new Date().toISOString();
  if (ctx.demo) demoStore(ctx).heading = heading ? { heading, source: 'bus', setBy: ctx.me.id, setAt: at } : { heading: DEMO_HEADING, source: 'file' };
  else setHeading(ctx.repo, ctx.me, heading);
  const settings = readSettings(ctx);
  return { ok: true, message: `${heading ? 'Heading set' : 'Heading cleared'}${ctx.demo ? ' (demo: in memory only)' : ''}. ${settings.heading.line}`, settings };
}

/** Turn the dial: level, per-check modes, hold windows. Replaces the previous override as a whole. */
export function saveAutonomy(ctx: SettingsContext, raw: unknown): SaveResult {
  const s = parseAutonomy(raw);
  mustSet(worldOf(ctx));
  if (ctx.demo) demoStore(ctx).policy = resolve(s, 'bus', { setBy: ctx.me.id, setAt: new Date().toISOString() });
  else setLevel(ctx.repo, ctx.me, s);
  return { ok: true, message: `Automation level set to ${s.level}${ctx.demo ? ' (demo: in memory only)' : ''}.`, settings: readSettings(ctx) };
}

/** Built-in host page, for when settings.html isn't there: the element, inline, and nothing else. */
const FALLBACK_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lodestar · course</title>
</head>
<body>
<script nonce="__NONCE__">/*__BOOT__*/</script>
<lodestar-course inline></lodestar-course>
<script nonce="__NONCE__" src="/settings/panel.js"></script>
</body>
</html>
`;

/** The standalone page with the token baked in, substituted the way `renderPage` does it. */
export function renderSettingsPage(token: string, nonce = randomBytes(16).toString('base64')): string {
  const boot = JSON.stringify({ token, snapshot: null }).replace(/</g, '\\u003c');
  return (existsSync(PAGE) ? readFileSync(PAGE, 'utf8') : FALLBACK_PAGE)
    .replaceAll('__NONCE__', () => nonce)
    .replace('__CSP__', () => csp(nonce, { meta: true }))
    .replace('/*__BOOT__*/', () => `window.__WAR__ = ${boot};`);
}

/**
 * Handles the course panel's routes; false means "not mine". The caller has already refused
 * non-localhost Host headers.
 */
export async function settingsRoutes(req: IncomingMessage, res: ServerResponse, ctx: SettingsContext): Promise<boolean> {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path !== '/settings' && path !== '/settings/panel.js' && !path.startsWith('/api/settings')) return false;
  const send =
    ctx.send ??
    ((code: number, body: string, type = 'application/json') => {
      res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      res.end(body);
    });
  const refuse = (code: number, message: string) => send(code, JSON.stringify({ ok: false, message }));
  try {
    if (req.method === 'GET') {
      if (path === '/settings') {
        const nonce = randomBytes(16).toString('base64');
        res.setHeader('content-security-policy', csp(nonce));
        send(200, renderSettingsPage(ctx.token, nonce), 'text/html');
      } else if (path === '/settings/panel.js') {
        if (existsSync(PANEL)) send(200, readFileSync(PANEL, 'utf8'), 'text/javascript');
        else refuse(404, 'the course panel script is missing from this build');
      } else if (path === '/api/settings') send(200, JSON.stringify(await readSettingsLive(ctx)));
      else refuse(404, 'not found');
      return true;
    }
    const action = req.method === 'POST' ? /^\/api\/settings\/(preview|heading|autonomy)$/.exec(path)?.[1] : undefined;
    if (!action) return refuse(404, 'not found'), true;
    const given = Buffer.from(String(req.headers['x-war-token'] ?? ''));
    const expected = Buffer.from(ctx.token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return refuse(403, 'bad or missing command token; reload the page'), true;
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return refuse(415, 'JSON only'), true;
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 64_000) return refuse(413, 'too large'), true;
    }
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      body = parsed as Record<string, unknown>;
    } catch {
      return refuse(400, 'the body must be a JSON object'), true;
    }
    if (action === 'preview') return send(200, JSON.stringify(previewHeading(ctx, body.heading))), true;
    // `heading` must be there: a missing key is a panel bug, not a request to clear the course.
    if (action === 'heading' && body.heading === undefined) return refuse(400, 'heading is required: an object, or null to clear it'), true;
    const result = action === 'heading' ? saveHeading(ctx, body.heading) : saveAutonomy(ctx, body);
    console.log(`warroom: ${ctx.me.id} ${action} ${raw.slice(0, 160)} -> ok${ctx.demo ? ' (demo)' : ''}`);
    await ctx.onChange?.();
    send(200, JSON.stringify(result));
  } catch (e) {
    const status = e instanceof SettingsError ? e.status : e instanceof BusConflict ? 409 : 500;
    refuse(status, (e as Error).message.split('\n')[0]!);
  }
  return true;
}
