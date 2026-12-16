import { test } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import type { Agent } from '../src/bus/agents.ts';
import { DemoWorld } from '../src/warroom/demo.ts';
import { buildSnapshot } from '../src/warroom/model.ts';
import { csp, renderPage, serve } from '../src/warroom/server.ts';
import { importMap, loadVendor, relativeImports, threeDir, VENDOR_PREFIX, VENDOR_ROOTS, vendorFile } from '../src/warroom/vendor.ts';

const human: Agent = { id: 'human', role: 'human' };
const snap = () => {
  const w = new DemoWorld();
  w.tick();
  return buildSnapshot(w.input());
};
const scriptSrc = (policy: string) => /script-src ([^;]*)/.exec(policy)![1]!.trim().split(/\s+/);

/** A raw GET, so the test controls the exact path bytes (fetch() would normalise them). */
function rawGet(url: string, path: string): Promise<{ status: number; type: string; nosniff: string }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    request({ host: u.hostname, port: u.port, path, headers: { host: u.host } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), nosniff: String(res.headers['x-content-type-options'] ?? '') });
    }).on('error', reject).end();
  });
}

test('vendor: the allowlist is the closure of the roots, inside the three package only', () => {
  const vendor = loadVendor();
  assert.ok(vendor.version, 'three is installed');
  for (const root of VENDOR_ROOTS) assert.ok(vendor.files.has(root), root);
  assert.ok(vendor.files.has('build/three.core.js'), 'three.module.js imports three.core.js; it must be served too');
  const dir = threeDir()!;
  for (const [rel, abs] of vendor.files) {
    assert.ok(abs.startsWith(dir), `${rel} stays in the package`);
    assert.ok(rel.endsWith('.js') && !rel.includes('..'), rel);
    for (const spec of relativeImports(readFileSync(abs, 'utf8'))) {
      const next = posix.normalize(posix.join(posix.dirname(rel), spec));
      assert.ok(vendor.files.has(next), `${rel} imports ${spec}, which must be allowed too`);
    }
  }
  assert.equal(vendorFile(vendor, `${VENDOR_PREFIX}build/three.module.js`), vendor.files.get('build/three.module.js'));
  for (const bad of ['/vendor/three/../package.json', '/vendor/three/package.json', '/vendor/three/build/three.cjs', '/vendor/three/build%2Fthree.module.js', '/vendor/three//build/three.module.js', '/vendor/threebuild/three.module.js']) {
    assert.equal(vendorFile(vendor, bad), null, bad);
  }
  assert.equal(loadVendor(null).files.size, 0, 'no three installed: nothing is served and the page stays 2D');
  assert.deepEqual(relativeImports("import { a } from './a.js';\nexport * from \"../b.js\";\nimport 'three';\nimport './c.js';"), ['./a.js', '../b.js', './c.js']);
});

test('page: a snapshot is 2D only with the strict CSP; a served page adds only the vendor path', () => {
  const s = snap();
  const flat = renderPage({ ...s, mode: 'snapshot', canCommand: false }, null, 'N1');
  assert.ok(!flat.includes('type="importmap"') && !flat.includes('id="sky3d"'), 'no three.js in a static snapshot');
  assert.deepEqual(scriptSrc(flat), ["'nonce-N1'"]);
  assert.match(flat, /<title>Lodestar · Observatory<\/title>/);

  const live = renderPage(s, 'tok', 'N2', { vendor: 'http://127.0.0.1:4680' });
  assert.ok(live.includes(`<script type="importmap" nonce="N2">${importMap()}</script>`));
  assert.match(live, /<script type="module" nonce="N2" id="sky3d">/);
  assert.deepEqual(scriptSrc(live), ["'nonce-N2'", 'http://127.0.0.1:4680/vendor/three/'], "meta CSP: nonce plus the vendor path, never 'self'");
  assert.deepEqual(scriptSrc(csp('N3', { vendor: 'http://localhost:9' })), ["'nonce-N3'", 'http://localhost:9/vendor/three/']);
  assert.deepEqual(scriptSrc(csp('N4')), ["'nonce-N4'"]);
  for (const html of [flat, live]) {
    assert.ok(!/battle|war table|war master/i.test(html.replace(/__WAR__|x-war-token/g, '')), 'no war wording left in the page');
  }
});

test('server: serves the three.js allowlist and nothing else; CSP header matches the page', async () => {
  const { url, close } = await serve({ repo: process.cwd(), port: 0, demo: true, me: human, reliability: false, intervalMs: 60_000 });
  try {
    const res = await fetch(url);
    const origin = new URL(url).origin;
    const header = res.headers.get('content-security-policy')!;
    assert.deepEqual(scriptSrc(header), [scriptSrc(header)[0]!, `${origin}/vendor/three/`]);
    assert.match(header, /frame-ancestors 'none'/);
    const page = await res.text();
    assert.ok(page.includes('id="sky3d"'), 'the 3D module is offered');
    assert.deepEqual(scriptSrc(/http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(page)![1]!), scriptSrc(header), 'meta and header agree');

    const ok = await rawGet(url, '/vendor/three/build/three.module.js');
    assert.deepEqual(ok, { status: 200, type: 'text/javascript; charset=utf-8', nosniff: 'nosniff' });
    assert.equal((await rawGet(url, '/vendor/three/build/three.core.js')).status, 200);
    assert.equal((await rawGet(url, '/vendor/three/examples/jsm/controls/OrbitControls.js')).status, 200);
    for (const bad of ['/vendor/three/../../package.json', '/vendor/three/%2e%2e/package.json', '/vendor/three/..%2f..%2fpackage.json', '/vendor/three/build%2Fthree.module.js', '/vendor/three/package.json', '/vendor/three/build/three.cjs', '/vendor/three/examples/jsm/loaders/GLTFLoader.js', '/vendor/three/']) {
      assert.equal((await rawGet(url, bad)).status, 404, bad);
    }
    const api = await rawGet(url, '/api/snapshot');
    assert.match(api.type, /^application\/json/, 'API responses are never JavaScript');
    assert.equal(api.nosniff, 'nosniff');
  } finally {
    close();
  }
  const flat = await serve({ repo: process.cwd(), port: 0, demo: true, me: human, reliability: false, intervalMs: 60_000, three: false });
  try {
    const res = await fetch(flat.url);
    assert.deepEqual(scriptSrc(res.headers.get('content-security-policy')!).length, 1, '--2d: nonce only');
    assert.ok(!(await res.text()).includes('id="sky3d"'));
    assert.equal((await rawGet(flat.url, '/vendor/three/build/three.module.js')).status, 404);
  } finally {
    flat.close();
  }
});

test('cli: observatory is the command, warroom stays an alias', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { encoding: 'utf8' });
  const help = run('help');
  assert.match(help.stdout + help.stderr, /observatory \[--port N\]/);
  assert.doesNotMatch(help.stdout + help.stderr, /battle map|War Table/);
  for (const cmd of ['observatory', 'warroom']) {
    const out = join(tmpdir(), `lodestar-obs-${process.pid}-${cmd}.html`);
    const r = run(cmd, '--demo', '--out', out);
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(out, 'utf8'), /Lodestar · Observatory/);
  }
});
