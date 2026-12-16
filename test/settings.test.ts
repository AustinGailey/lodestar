import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { serve } from '../src/warroom/server.ts';
import { parseHeading, previewHeading, readSettings, readSettingsLive, saveAutonomy, saveHeading, type HeadingPreview, type SaveResult, type SettingsView } from '../src/warroom/settings.ts';
import { makeRemote, OPP_YAML, registerHuman } from './helpers.ts';
import { headingUnknownLine, readSteering, steerSetup, type Steering } from '../src/autonomy/steer.ts';
import type { Fetcher } from '../src/autonomy/verified.ts';

const human: Agent = { id: 'human', role: 'human' };
const builder: Agent = { id: 'builder-a', role: 'builder' };

/** A clone whose matrix has one selected item (OPP-0001) and three scored ones in different pillars. */
function repoWithItems(): string {
  const { clones: [repo] } = makeRemote(1);
  // The page's identity is the default id "human": a human only once registered (decision 0061).
  registerHuman(repo!);
  const item = (id: string, over: Record<string, string>) =>
    Object.entries({ id, status: 'scored', ...over }).reduce((y, [k, v]) => y.replace(new RegExp(`^${k}: .*$`, 'm'), `${k}: ${v}`), OPP_YAML);
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0002.yaml'), item('OPP-0002', { title: 'Governance item', pillar: 'governance' }));
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0003.yaml'), item('OPP-0003', { title: 'Risk item' }));
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0004.yaml'), item('OPP-0004', { title: 'Automation item', type: 'automation' }));
  return repo!;
}

async function served(opts: { repo?: string; demo?: boolean; me?: Agent }) {
  const { url, close } = await serve({ repo: opts.repo ?? process.cwd(), port: 0, demo: opts.demo ?? false, me: opts.me ?? human, reliability: false, intervalMs: 600_000 });
  const page = await fetch(`${url}settings`);
  const html = await page.text();
  const token = /"token":"([0-9a-f]{48})"/.exec(html)?.[1] ?? '';
  const get = async () => (await (await fetch(`${url}api/settings`)).json()) as SettingsView;
  const post = (path: string, body: unknown, headers: Record<string, string> = { 'x-war-token': token, 'content-type': 'application/json' }) =>
    fetch(`${url}api/settings/${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { url, close, page, html, token, get, post };
}

const ids = (picks: { id: string }[]) => picks.map((p) => p.id);

test('settings: the view has the heading, the picks, the policy and the options a panel needs', async () => {
  const s = await served({ repo: repoWithItems() });
  try {
    const v = await s.get();
    assert.equal(v.ok, true);
    assert.equal(v.demo, false);
    assert.deepEqual(v.me, { id: 'human', role: 'human' });
    assert.equal(v.canSet, true);
    assert.equal(v.canSetReason, undefined);
    assert.deepEqual(v.heading.heading, {});
    assert.deepEqual([v.heading.source, v.heading.file, v.heading.unknown, v.heading.selectAuto], ['none', null, [], false]);
    assert.match(v.heading.line, /open water/);
    // guided: a human selects, so only the selected item is offered, and nothing is off an open course.
    assert.deepEqual(v.picks, [{ id: 'OPP-0001', title: 'Example opportunity', pillar: 'risks-opportunities', type: 'build', effort: 3, wsjf: 5, via: 'selected' }]);
    assert.equal(v.offCourse, 0);
    assert.deepEqual([v.autonomy.level, v.autonomy.source, v.autonomy.fileLevel], ['guided', 'default', null]);
    assert.deepEqual(v.autonomy.hold, { plan: 4, merge: 4, publish: 4 });
    assert.equal(v.autonomy.checks.merge, 'auto');
    assert.deepEqual(v.options.levels.map((l) => l.id), ['manual', 'assisted', 'guided', 'autopilot', 'full']);
    assert.equal(v.options.levels[3]!.preset.publish, 'hold');
    assert.deepEqual(v.options.checks.filter((c) => c.holdable).map((c) => c.id), ['plan', 'merge', 'publish']);
    assert.deepEqual(v.options.modes, ['human', 'hold', 'auto']);
    assert.deepEqual([v.options.maxHoldHours, v.options.efforts.at(-1)], [336, 20]);
    assert.ok(v.options.pillars.includes('governance') && v.options.theaters.includes('platform') && v.options.types.includes('build'));
    assert.deepEqual(v.options.items.map((i) => [i.id, i.status]), [['OPP-0001', 'selected'], ['OPP-0002', 'scored'], ['OPP-0003', 'scored'], ['OPP-0004', 'scored']]);
  } finally {
    s.close();
  }
});

test('settings: writes need the page token, JSON, a small body and a valid one', async () => {
  const repo = repoWithItems();
  const s = await served({ repo });
  try {
    const json = { 'content-type': 'application/json' };
    assert.equal((await s.post('heading', { heading: {} }, json)).status, 403, 'no token');
    assert.equal((await s.post('heading', { heading: {} }, { ...json, 'x-war-token': 'nope' })).status, 403, 'wrong token');
    assert.equal((await s.post('preview', { heading: {} }, json)).status, 403, 'a preview needs the token too');
    assert.equal((await s.post('heading', 'heading=x', { 'x-war-token': s.token, 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await s.post('heading', { heading: { note: 'x'.repeat(70_000) } })).status, 413);
    assert.equal((await s.post('heading', '{nope')).status, 400, 'broken JSON');
    assert.equal((await s.post('heading', {})).status, 400, 'a missing heading is not a clear');
    const bad = await s.post('heading', { heading: { pillars: ['marketing'], bogus: 1 } });
    assert.equal(bad.status, 400);
    const body = (await bad.json()) as { ok: boolean; message: string };
    assert.equal(body.ok, false);
    assert.match(body.message, /heading is invalid/);
    assert.equal((await s.post('heading', { heading: { include: ['nope'] } })).status, 400);
    assert.equal((await s.post('autonomy', { level: 'ludicrous' })).status, 400);
    assert.equal((await s.post('autonomy', { level: 'guided', hold_hours: 9999 })).status, 400);
    assert.equal((await fetch(`${s.url}api/settings/heading`)).status, 404, 'GET never writes');
    assert.deepEqual(fetchBus(repo).list('heading'), [], 'nothing refused reached the bus');
    assert.deepEqual(fetchBus(repo).list('autonomy'), []);
  } finally {
    s.close();
  }
});

test('settings: a human sets and clears the heading, and the view follows the bus', async () => {
  const repo = repoWithItems();
  const s = await served({ repo });
  try {
    // Blank form fields are dropped, so the panel can post its whole form.
    const res = await s.post('heading', { heading: { note: ' Governance first ', pillars: ['governance'], theaters: [], types: [], milestones: [], include: ['OPP-0099'], exclude: [], max_effort: null } });
    assert.equal(res.status, 200);
    const set = (await res.json()) as SaveResult;
    assert.equal(set.ok, true);
    assert.match(set.message, /Heading set/);
    assert.deepEqual(set.settings.heading.heading, { note: 'Governance first', pillars: ['governance'], include: ['OPP-0099'] });
    assert.deepEqual([set.settings.heading.source, set.settings.heading.setBy], ['bus', 'human']);
    assert.ok(set.settings.heading.setAt);
    assert.deepEqual(set.settings.heading.unknown, ['OPP-0099']);
    assert.equal(set.settings.offCourse, 2, 'the two scored items outside governance');
    assert.equal(fetchBus(repo).list('heading').length, 1);
    assert.deepEqual((await s.get()).heading.heading, set.settings.heading.heading);

    // `{}` is a real course: open water, set explicitly.
    const open = (await (await s.post('heading', { heading: {} })).json()) as SaveResult;
    assert.deepEqual([open.settings.heading.heading, open.settings.heading.source, open.settings.offCourse], [{}, 'bus', 0]);

    const cleared = (await (await s.post('heading', { heading: null })).json()) as SaveResult;
    assert.match(cleared.message, /Heading cleared/);
    assert.deepEqual([cleared.settings.heading.heading, cleared.settings.heading.source, cleared.settings.heading.setBy], [{}, 'none', undefined]);
  } finally {
    s.close();
  }
});

test('settings: the level, a per-check mode and the hold windows are set together; the heading then selects', async () => {
  const repo = repoWithItems();
  const s = await served({ repo });
  try {
    const refused = await s.post('autonomy', { level: 'autopilot', checks: { release: 'hold' } });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { message: string }).message, /release can't be on hold/);
    assert.deepEqual(fetchBus(repo).list('autonomy'), []);

    const res = await s.post('autonomy', { level: 'autopilot', checks: { merge: 'hold' }, hold_hours: { merge: 2, publish: 12 } });
    assert.equal(res.status, 200);
    const { settings: v, message } = (await res.json()) as SaveResult;
    assert.match(message, /autopilot/);
    assert.deepEqual([v.autonomy.level, v.autonomy.source, v.autonomy.setBy], ['autopilot', 'bus', 'human']);
    assert.deepEqual([v.autonomy.checks.merge, v.autonomy.checks.select, v.autonomy.checks.publish], ['hold', 'auto', 'hold']);
    assert.deepEqual(v.autonomy.hold, { plan: 4, merge: 2, publish: 12 });
    assert.equal(v.heading.selectAuto, true);
    assert.deepEqual(v.picks.map((p) => p.via), ['selected', 'heading', 'heading', 'heading']);

    const one = (await (await s.post('autonomy', { level: 'guided', hold_hours: 6 })).json()) as SaveResult;
    assert.deepEqual([one.settings.autonomy.level, one.settings.autonomy.checks.merge, one.settings.autonomy.hold], ['guided', 'auto', { plan: 6, merge: 6, publish: 6 }]);
    assert.deepEqual(ids(one.settings.picks), ['OPP-0001']);
  } finally {
    s.close();
  }
});

test('settings: a preview shows what a heading would pick and writes nothing', async () => {
  const repo = repoWithItems();
  const s = await served({ repo });
  try {
    const res = await s.post('preview', { heading: { types: ['automation'], include: ['OPP-0003', 'OPP-0077'], exclude: [] } });
    assert.equal(res.status, 200);
    const p = (await res.json()) as HeadingPreview;
    assert.deepEqual(p.picks.map((x) => [x.id, x.via]), [['OPP-0001', 'selected'], ['OPP-0003', 'pinned'], ['OPP-0004', 'heading']]);
    assert.equal(p.offCourse, 1);
    assert.deepEqual(p.unknown, ['OPP-0077']);
    assert.match(p.line, /^heading: types automation; first OPP-0003, OPP-0077$/);
    assert.equal(p.selectAuto, false, 'at guided a human still selects: the panel can say so');
    assert.equal((await s.post('preview', { heading: { types: ['nope'] } })).status, 400);
    assert.deepEqual(fetchBus(repo).list('heading'), []);
    assert.deepEqual((await s.get()).heading.heading, {});
  } finally {
    s.close();
  }
});

test('settings: only an identity the bus counts as human may set; others get a read-only panel', async () => {
  const repo = repoWithItems();
  // A live server refuses to start for a non-human, so over HTTP this is the demo; live is checked directly.
  const live = { repo, me: builder, demo: false, token: 't' };
  assert.equal(readSettings(live).canSet, false);
  assert.throws(() => saveAutonomy(live, { level: 'full' }), /Only a human/);
  assert.deepEqual(fetchBus(repo).list('autonomy'), []);
  const asBuilder = await served({ repo, me: builder, demo: true });
  try {
    const v = await asBuilder.get();
    assert.equal(v.canSet, false);
    assert.match(v.canSetReason ?? '', /Only a human/);
    for (const [path, body] of [['heading', { heading: {} }], ['autonomy', { level: 'full' }]] as const) {
      const res = await asBuilder.post(path, body);
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as { ok: boolean }).ok, false);
    }
  } finally {
    asBuilder.close();
  }

  // `warroom --as riley`: a human role, but the bus has no such human, so readers would drop its records.
  const riley: Agent = { id: 'riley', role: 'human' };
  const s = await served({ repo, me: riley });
  try {
    const before = await s.get();
    assert.equal(before.canSet, false);
    assert.match(before.canSetReason ?? '', /npx lodestar hello --role human --id riley/);
    const res = await s.post('heading', { heading: { note: 'ignored' } });
    assert.equal(res.status, 403);
    assert.match(((await res.json()) as { message: string }).message, /hello --role human --id riley/);
    assert.deepEqual(fetchBus(repo).list('heading'), [], 'no record that every reader would ignore');

    hello(repo, 'human', 'riley');
    assert.equal((await s.get()).canSet, true);
    const set = (await (await s.post('heading', { heading: { note: 'counts now' } })).json()) as SaveResult;
    assert.deepEqual([set.settings.heading.heading.note, set.settings.heading.setBy], ['counts now', 'riley']);
  } finally {
    s.close();
  }
});

test('settings: demo mode saves in memory, per server, and never touches the repo or the bus', async () => {
  const repo = repoWithItems();
  const s = await served({ repo, demo: true });
  const other = await served({ repo, demo: true });
  try {
    const v = await s.get();
    assert.equal(v.demo, true);
    assert.equal(v.canSet, true);
    assert.deepEqual([v.autonomy.level, v.heading.source, v.heading.selectAuto], ['autopilot', 'file', true]);
    assert.ok(v.heading.heading.note && v.picks.length > 0 && v.offCourse > 0, 'the fictional course picks some items and leaves some');
    assert.ok(v.options.items.length > 4 && !v.options.items.some((i) => i.title === 'Governance item'), 'fictional items, not the repo matrix');

    const set = (await (await s.post('heading', { heading: { note: 'Demo course', theaters: ['social'] } })).json()) as SaveResult;
    assert.match(set.message, /demo/);
    assert.deepEqual([set.settings.heading.heading, set.settings.heading.source], [{ note: 'Demo course', theaters: ['social'] }, 'bus']);
    const dial = (await (await s.post('autonomy', { level: 'manual', hold_hours: 8 })).json()) as SaveResult;
    assert.deepEqual([dial.settings.autonomy.level, dial.settings.autonomy.hold.plan, dial.settings.heading.selectAuto], ['manual', 8, false]);
    assert.equal((await s.get()).heading.heading.note, 'Demo course');
    assert.equal((await other.get()).heading.heading.note, v.heading.heading.note, 'another demo server keeps its own course');
    assert.equal((await s.post('autonomy', { level: 'full', checks: { work: 'hold' } })).status, 400);
    const cleared = (await (await s.post('heading', { heading: null })).json()) as SaveResult;
    assert.deepEqual(cleared.settings.heading.heading, v.heading.heading);

    const view = fetchBus(repo);
    assert.deepEqual([view.list('heading'), view.list('autonomy')], [[], []]);
  } finally {
    s.close();
    other.close();
  }
});

test('settings: /settings and the panel script are served under the nonce CSP', async () => {
  const s = await served({ demo: true });
  try {
    const policy = s.page.headers.get('content-security-policy') ?? '';
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    assert.ok(nonce, 'the page carries the CSP header');
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(s.page.headers.get('content-type') ?? '', /^text\/html/);
    assert.ok(s.html.includes(`nonce="${nonce}"`), 'its scripts carry the header\'s nonce');
    assert.ok(!s.html.includes('__NONCE__') && !s.html.includes('/*__BOOT__*/') && !s.html.includes('__CSP__'), 'every placeholder is filled');
    assert.match(s.html, /window\.__WAR__ = \{"token":"[0-9a-f]{48}","snapshot":null\}/);
    assert.match(s.html, /lodestar-course/);
    const js = await fetch(`${s.url}settings/panel.js`);
    // The script is another file of this change; until it lands the route answers 404 as JSON.
    if (js.status === 200) {
      assert.match(js.headers.get('content-type') ?? '', /^text\/javascript/);
      assert.match(await js.text(), /lodestar-course/);
    } else assert.equal(js.status, 404);
    assert.equal(js.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(js.headers.get('cache-control'), 'no-store');
    const main = await (await fetch(s.url)).text();
    assert.ok(main.includes(s.token), 'the settings page and the dashboard share one token');
  } finally {
    s.close();
  }
});

test('settings: the functions work without a server, and blank fields never become filters', () => {
  assert.deepEqual(parseHeading({ note: '  ', pillars: [], include: [''], max_effort: 5 }), { max_effort: 5 });
  assert.throws(() => parseHeading('governance'), /must be an object/);
  assert.throws(() => parseHeading({ max_effort: 99 }), /heading is invalid/);
  const ctx = { repo: process.cwd(), me: human, demo: true, token: 'direct' };
  const before = readSettings(ctx);
  assert.equal(previewHeading(ctx, {}).offCourse, 0, 'open water leaves nothing off course');
  assert.deepEqual(readSettings(ctx).heading, before.heading);
  assert.throws(() => saveHeading({ ...ctx, me: builder }, {}), /Only a human/);
  assert.equal(saveHeading(ctx, {}).settings.heading.source, 'bus');
});

test('settings: the "what next" preview never lists an item whose claim cannot be read', () => {
  const repo = repoWithItems();
  const live = { repo, me: builder, demo: false, token: 't' };
  assert.ok(ids(previewHeading(live, {}).picks).includes('OPP-0003'), 'the control');
  // A claim of OPP-0003 that lost its heartbeat, filed under another name.
  const claim = { opp: 'OPP-0003', agent: 'builder-z', branch: 'opp/OPP-0003-x', claimedAt: new Date().toISOString() };
  transact(repo, 'hand edit', identityOf(builder), () => [{ path: 'claims/OPP-0099.json', content: JSON.stringify(claim) }]);
  assert.ok(!ids(previewHeading(live, {}).picks).includes('OPP-0003'));
  assert.ok(!ids(readSettings(live).picks).includes('OPP-0003'));
});

test('the Course panel names the Observatory when its server does not answer', () => {
  const panel = readFileSync(new URL('../src/warroom/settings-panel.js', import.meta.url), 'utf8');
  assert.match(panel, /the Observatory server did not answer/);
  assert.doesNotMatch(panel, /dashboard server/);
});

test('settings (0069): GET reads the heading the checks read: GitHub\'s, or unknown with why and only human picks; off is unchanged', async () => {
  const repo = repoWithItems();
  writeFileSync(join(repo, 'lodestar.yaml'), 'autonomy:\n  level: autopilot\n');
  const ctx = { repo, me: human, demo: false, token: 'x' };
  const on = { state: 'on' as const, cfg: { logins: new Set(['octocat']), decisionsIssue: 7 }, issue: 7 };
  const fixture = (read: Steering['read']) => async () => ({ setup: on, read }) as Steering;

  // ok: a listed login's heading line, as `next` and `heading show` read it.
  const gh = await readSettingsLive({
    ...ctx,
    steering: fixture({ issue: 7, state: 'ok', slug: 'acme/app', logins: new Set(['octocat']), comments: [{ id: 1, login: 'octocat', body: 'heading: pillar=governance', createdAt: '2026-12-15T10:00:00Z', edited: false }] }),
  });
  assert.deepEqual([gh.heading.source, gh.heading.setBy, gh.heading.heading], ['github', 'octocat', { pillars: ['governance'] }]);
  assert.match(gh.heading.line, /set on GitHub by octocat at 2026-12-15T10:00:00Z/);
  assert.equal(gh.heading.headingUnknown, undefined);
  assert.deepEqual(ids(gh.picks), ['OPP-0001', 'OPP-0002']);

  // missing: unknown, never a wider heading; only what a human selected.
  const reason = 'no GITHUB_TOKEN is set';
  const unknown = await readSettingsLive({ ...ctx, steering: fixture({ issue: 7, state: 'missing', reason, logins: new Set(['octocat']), comments: [] }) });
  assert.deepEqual([unknown.heading.source, unknown.heading.heading, unknown.heading.unknown], ['none', {}, []], '`unknown` still lists unknown item ids only');
  assert.equal(unknown.heading.line, headingUnknownLine(reason));
  assert.equal(unknown.heading.headingUnknown, reason);
  assert.deepEqual(unknown.picks.map((p) => [p.id, p.via]), [['OPP-0001', 'selected']]);
  assert.ok(readSettings(ctx).picks.length > 1, 'the sync path (preview, save) is unchanged and selects with the open heading');

  // Off: the view equals today's, and GitHub is never called.
  const calls: string[] = [];
  const trap: Fetcher = async (path) => {
    calls.push(path);
    throw new Error('no network in these tests');
  };
  const off = await readSettingsLive({ ...ctx, steering: (r) => readSteering(steerSetup(r), { token: 't', slug: 'acme/app', fetcher: () => trap }) });
  assert.deepEqual(off, readSettings(ctx));
  assert.deepEqual(await readSettingsLive(ctx), readSettings(ctx), 'the default read, off: the same');
  assert.deepEqual(calls, []);
  // Demo never reads GitHub either.
  assert.deepEqual(await readSettingsLive({ ...ctx, demo: true, steering: async () => { throw new Error('not called'); } }), readSettings({ ...ctx, demo: true }));
});
