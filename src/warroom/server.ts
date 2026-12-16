/**
 * `lodestar observatory` (alias `warroom`): serves the Observatory on 127.0.0.1 with live updates (server-sent events)
 * and a command endpoint, or writes a static snapshot with `--out`.
 *
 * Safety for a local server that can merge PRs:
 *  - binds to 127.0.0.1 only, and refuses requests whose Host header isn't localhost (DNS rebinding);
 *  - commands need a random per-run token that is only ever embedded in the page itself, so another
 *    site open in the same browser can't forge an order (it can't read the page cross-origin);
 *  - commands must be JSON POSTs, which a plain HTML form on another site can't send;
 *  - the 3D chart's three.js files come from an allowlist built at startup (see vendor.ts), and the
 *    page's CSP admits scripts only by nonce or from that one vendor path on this origin.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Agent } from '../bus/agents.ts';
import { buildSnapshot } from './model.ts';
import { DemoWorld } from './demo.ts';
import { fingerprint, readLive } from './sources.ts';
import { isCommand, LiveCommander, type Commander } from './commands.ts';
import { settingsRoutes } from './settings.ts';
import type { Steering } from '../autonomy/steer.ts';
import type { Snapshot } from './types.ts';
import { importMap, loadVendor, VENDOR_PREFIX, vendorFile } from './vendor.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = join(HERE, 'page.html');
const SKY3D = join(HERE, 'sky3d.js');

/**
 * Content-Security-Policy for a page whose inline scripts carry `nonce`. With `vendor` (an origin
 * like http://127.0.0.1:4680), module scripts may also load from that origin's /vendor/three/ path,
 * and from nowhere else: not even the server's other routes.
 */
export const csp = (nonce: string, { meta = false, vendor = null as string | null } = {}) =>
  `default-src 'self'; script-src 'nonce-${nonce}'${vendor ? ` ${vendor}${VENDOR_PREFIX}` : ''}; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'${meta ? '' : "; frame-ancestors 'none'"}`;

/**
 * The page with a snapshot (and, when serving, the command token) baked in. The snapshot holds text
 * any agent wrote, so: `<` is escaped so it can't close the script, the substitutions use replacer
 * functions (a replacement *string* would expand `$'`, `` $` `` and `$&` found in that text), and
 * the page carries a nonce CSP so a future injection still can't run script.
 */
export function renderPage(snapshot: Snapshot, token: string | null, nonce = randomBytes(16).toString('base64'), { vendor = null as string | null } = {}): string {
  const boot = JSON.stringify({ token, snapshot }).replace(/</g, '\\u003c');
  // The 3D chart only exists where a server can hand out three.js; a static snapshot is 2D only.
  const three = vendor
    ? `<script type="importmap" nonce="${nonce}">${importMap()}</script>\n<script type="module" nonce="${nonce}" id="sky3d">\n${readFileSync(SKY3D, 'utf8')}\n</script>`
    : '';
  return readFileSync(PAGE, 'utf8')
    .replace('__NONCE__', () => nonce)
    .replace('__CSP__', () => csp(nonce, { meta: true, vendor }))
    .replace('<!--__THREE__-->', () => three)
    .replace('/*__BOOT__*/', () => `window.__WAR__ = ${boot};`);
}

export interface WarroomOptions {
  repo: string;
  port: number;
  demo: boolean;
  me: Agent;
  reliability: boolean;
  /** Live: how often to look for bus/matrix changes. Demo: tick length. */
  intervalMs?: number;
  /** Offer the 3D chart (default true; it also needs `three` installed). */
  three?: boolean;
  /** A portfolio file listing sibling projects for the sky (see docs/observatory.md). */
  portfolio?: string;
  /** Steering by reply's read, for the course panel's GET (decision 0069). Absent: the panel reads the checkout, as before. */
  steering?: (repo: string) => Promise<Steering>;
}

export async function snapshotOnce(opts: Omit<WarroomOptions, 'port'>): Promise<Snapshot> {
  if (opts.demo) {
    const world = new DemoWorld();
    for (let i = 0; i < 6; i++) world.tick();
    return { ...buildSnapshot(world.input()), mode: 'snapshot', canCommand: false };
  }
  const input = await readLive(opts.repo, opts.me, { reliability: opts.reliability, portfolio: opts.portfolio });
  return buildSnapshot({ ...input, mode: 'snapshot' });
}

export function writeSnapshot(file: string, snapshot: Snapshot) {
  writeFileSync(file, renderPage(snapshot, null));
}

export async function serve(opts: WarroomOptions): Promise<{ url: string; close: () => void }> {
  const token = randomBytes(24).toString('hex');
  const expected = Buffer.from(token);
  const world = opts.demo ? new DemoWorld() : null;
  const commander: Commander = world ?? new LiveCommander(opts.repo, opts.me);
  const interval = opts.intervalMs ?? (opts.demo ? 2500 : 5000);
  const vendor = opts.three === false ? { files: new Map<string, string>(), version: null } : loadVendor();
  const vendorBodies = new Map<string, Buffer>();

  let snapshot: Snapshot;
  let lastPrint = '';
  let lastFull = 0;
  const clients = new Set<ServerResponse>();

  const rebuild = async () => {
    snapshot = world ? buildSnapshot(world.input()) : buildSnapshot(await readLive(opts.repo, opts.me, { reliability: opts.reliability, portfolio: opts.portfolio }));
    lastFull = Date.now();
    const data = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const c of clients) c.write(data);
  };
  await rebuild();

  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (world) {
        world.tick(interval);
        await rebuild();
      } else {
        const print = fingerprint(opts.repo);
        // Rebuild on any bus/matrix change, and at least every 30s so ages and staleness stay true.
        if (print !== lastPrint || Date.now() - lastFull > 30_000) {
          lastPrint = print;
          await rebuild();
        }
      }
      for (const c of clients) c.write(': keep-alive\n\n');
    } catch (e) {
      console.error(`warroom: refresh failed: ${(e as Error).message.split('\n')[0]}`);
    } finally {
      busy = false;
    }
  }, interval);

  const localHost = (req: IncomingMessage) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host ?? '');

  const server = createServer(async (req, res) => {
    const send = (code: number, body: string, type = 'application/json') => {
      res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      res.end(body);
    };
    if (!localHost(req)) return send(403, JSON.stringify({ ok: false, message: 'local only' }));
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    try {
      if (await settingsRoutes(req, res, { repo: opts.repo, me: opts.me, demo: opts.demo, token, onChange: rebuild, ...(opts.steering ? { steering: opts.steering } : {}) })) return;
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const nonce = randomBytes(16).toString('base64');
        // The Host header already passed localHost(), so it is a loopback name and port.
        const origin = vendor.files.size ? `http://${req.headers.host}` : null;
        res.setHeader('content-security-policy', csp(nonce, { vendor: origin }));
        return send(200, renderPage(snapshot, token, nonce, { vendor: origin }), 'text/html');
      }
      if (req.method === 'GET' && path.startsWith(VENDOR_PREFIX)) {
        const file = vendorFile(vendor, path);
        if (!file) return send(404, JSON.stringify({ ok: false, message: 'not found' }));
        let body = vendorBodies.get(file);
        if (!body) vendorBodies.set(file, (body = readFileSync(file)));
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
        return res.end(body);
      }
      if (req.method === 'GET' && path === '/api/snapshot') return send(200, JSON.stringify(snapshot));
      if (req.method === 'GET' && path === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'POST' && path === '/api/command') {
        const given = Buffer.from(String(req.headers['x-war-token'] ?? ''));
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) return send(403, JSON.stringify({ ok: false, message: 'bad or missing command token; reload the page' }));
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, JSON.stringify({ ok: false, message: 'JSON only' }));
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 64_000) return send(413, JSON.stringify({ ok: false, message: 'too large' }));
        }
        const body = JSON.parse(raw) as { cmd?: string; args?: Record<string, unknown> };
        if (!body.cmd || !isCommand(body.cmd)) return send(400, JSON.stringify({ ok: false, message: `unknown command ${String(body.cmd).slice(0, 30)}` }));
        const args = Object.fromEntries(Object.entries(body.args ?? {}).map(([k, v]) => [k, String(v ?? '')]));
        const result = await commander.run(body.cmd, args);
        console.log(`warroom: ${opts.me.id} ${body.cmd} ${JSON.stringify(args).slice(0, 160)} -> ${result.ok ? 'ok' : 'refused'}: ${result.message.split('\n')[0]}`);
        await rebuild();
        return send(result.ok ? 200 : 409, JSON.stringify(result));
      }
      return send(404, JSON.stringify({ ok: false, message: 'not found' }));
    } catch (e) {
      return send(500, JSON.stringify({ ok: false, message: (e as Error).message }));
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => {
      clearInterval(timer);
      for (const c of clients) c.end();
      server.close();
    },
  };
}
