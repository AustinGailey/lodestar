import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLATFORMS, type Channel, type KitBrief } from '../src/channels/types.ts';
import { PLATFORM_SPECS, SPECS_CHECKED_ON, specFor, validateHandle } from '../src/channels/platforms.ts';
import { bioDrafts, buildKit, firstWeek, handleOptions, kitPath, renderKit, writeKit } from '../src/channels/kit.ts';

const brief: KitBrief = { name: 'Acme Tea', tagline: 'Loose-leaf tea, blended in small batches.', audience: 'people who take their tea seriously', voice: 'warm, plain', topics: ['brewing temperature', 'storing tea'], startDate: '2026-12-14', link: 'https://acmetea.example' };
const channel = (over: Partial<Channel> = {}): Channel => ({ id: 'acme-x', platform: 'x', purpose: 'Talk with tea drinkers.', owner: 'human', status: 'planned', ...over });
const NAMES = ['Acme Tea', 'Al', 'Acme Tea & Biscuit Trading Company of the Northern Hills', 'Café Zoë!', "O'Brien's  Tea-Room (est. 1999)", '茶', '   ', 'A.C.M.E.', '42'];

test('platforms: every platform has a complete spec', () => {
  assert.equal(SPECS_CHECKED_ON, '2026-12-14');
  assert.deepEqual(Object.keys(PLATFORM_SPECS).sort(), [...PLATFORMS].sort());
  for (const p of PLATFORMS) {
    const s = specFor(p);
    assert.equal(s.platform, p);
    assert.ok(s.label, p);
    assert.ok(s.assets.length >= 1 && s.assets.every((a) => a.name && /\d+ x \d+ px/.test(a.size)), `${p} assets`);
    assert.ok(s.humanSteps.length >= 3 && s.humanSteps.length <= 6, `${p} has 3 to 6 human steps`);
    assert.match(s.humanSteps.at(-1)!, /lodestar channels set <id> --status ready --handle /, `${p} ends by telling Lodestar`);
    assert.ok(s.humanSteps.some((x) => /environment variable names/.test(x)), `${p} names env vars, not values`);
    assert.ok(s.cadencePerWeek >= 1 && s.cadencePerWeek <= 7, `${p} cadence`);
    if (s.signupUrl) assert.match(s.signupUrl, /^https:\/\//);
    if (s.handle) assert.ok(s.handle.min >= 1 && s.handle.max >= s.handle.min && s.handle.rule.length > 10, `${p} handle rule`);
  }
  assert.equal(specFor('other').handle, null);
  assert.equal(specFor('newsletter').handle, null);
  assert.throws(() => specFor('myspace' as never), /unknown platform/);
});

test('platforms: validateHandle gives a plain reason or null', () => {
  assert.equal(validateHandle('x', '@acmetea'), null, 'a leading @ is ignored');
  assert.equal(validateHandle('x', 'acme_tea'), null);
  assert.match(validateHandle('x', 'acme.tea')!, /not allowed/);
  assert.match(validateHandle('x', 'abc')!, /too short/);
  assert.match(validateHandle('x', 'a'.repeat(16))!, /too long/);
  assert.match(validateHandle('x', ' @ ')!, /empty/);
  assert.equal(validateHandle('instagram', 'acme.tea'), null);
  assert.ok(validateHandle('instagram', '.acmetea'));
  assert.ok(validateHandle('instagram', 'acme..tea'));
  assert.ok(validateHandle('instagram', 'acmetea.'));
  assert.ok(validateHandle('linkedin', 'acme_tea'));
  assert.equal(validateHandle('linkedin', 'acme-tea'), null);
  assert.equal(validateHandle('bluesky', 'acmetea.bsky.social'), null);
  assert.ok(validateHandle('bluesky', '-acmetea'));
  assert.ok(validateHandle('facebook', 'acme'), 'too short for a Page username');
  assert.equal(validateHandle('newsletter', 'The Acme Tea Letter'), null);
  assert.ok(validateHandle('other', 'x'.repeat(101)));
});

test('handleOptions: five valid, distinct options for every platform and awkward name', () => {
  for (const p of PLATFORMS) {
    for (const name of NAMES) {
      const got = handleOptions(name, p);
      const where = `${p} / ${JSON.stringify(name)}: ${got.map((g) => g.handle).join(', ')}`;
      assert.equal(got.length, 5, where);
      assert.equal(new Set(got.map((g) => g.handle.toLowerCase())).size, 5, `distinct: ${where}`);
      for (const g of got) {
        assert.equal(validateHandle(p, g.handle), null, where);
        assert.match(g.handle, /^[a-z0-9._-]+$/, `plain ASCII: ${where}`);
        assert.ok(g.note.length > 5, where);
      }
      assert.deepEqual(handleOptions(name, p), got, 'deterministic');
    }
  }
});

test('handleOptions: the plain name first, then variants; taken ones never come back', () => {
  const first = handleOptions('Acme Tea', 'x');
  assert.deepEqual(first.map((h) => h.handle), ['acmetea', 'acme_tea', 'acmeteahq', 'getacmetea', 'acmeteaapp']);
  assert.match(first[0]!.note, /plain name/);
  assert.equal(handleOptions('Acme Tea', 'instagram')[1]!.handle, 'acme_tea');
  assert.equal(handleOptions('Acme Tea', 'facebook')[1]!.handle, 'acme.tea');
  assert.equal(handleOptions('Acme Tea', 'linkedin')[1]!.handle, 'acme-tea');
  assert.equal(handleOptions('Café Zoë!', 'x')[0]!.handle, 'cafezoe');

  const taken = ['AcmeTea', '@acme_tea', 'acmeteahq'];
  const rest = handleOptions('Acme Tea', 'x', { taken });
  assert.equal(rest.length, 5);
  for (const h of rest) assert.ok(!taken.map((t) => t.replace('@', '').toLowerCase()).includes(h.handle), h.handle);
  assert.equal(handleOptions('Acme Tea', 'x', { count: 8 }).length, 8);
  assert.equal(handleOptions('Acme Tea', 'x', { count: 0 }).length, 0);

  // Everything sensible taken: still five, from the numbered fallback.
  const all = handleOptions('Acme Tea', 'x', { count: 40 }).map((h) => h.handle);
  assert.equal(handleOptions('Acme Tea', 'x', { taken: all.slice(0, 20) }).length, 5);
});

test('handleOptions: a long name is shortened on a word boundary and says so', () => {
  const got = handleOptions('Acme Tea & Biscuit Trading Company', 'x');
  assert.equal(got[0]!.handle, 'acmeteaand');
  assert.match(got[0]!.note, /shortened/);
  for (const g of got) assert.ok(g.handle.length <= 15, g.handle);
  assert.ok(handleOptions('Supercalifragilisticexpialidocious', 'x').every((g) => g.handle.length <= 15));
  assert.match(handleOptions('茶', 'x')[0]!.note, /transliteration/);
});

test('bioDrafts: three styles, never over the limit, never cut mid-word', () => {
  const long: KitBrief = { ...brief, tagline: Array.from({ length: 120 }, (_, i) => `word${i}`).join(' '), audience: 'people who '.repeat(40).trim() };
  const briefs: KitBrief[] = [brief, long, { name: 'Acme Tea' }, { name: 'Acme Tea', tagline: 'Tea!', link: 'https://acmetea.example' }];
  for (const p of PLATFORMS) {
    const max = specFor(p).bioMax ?? 160;
    for (const b of briefs) {
      const drafts = bioDrafts(b, p);
      assert.deepEqual(drafts.map((d) => d.style), ['plain', 'benefit-led', 'personable']);
      for (const d of drafts) {
        assert.equal(d.length, d.text.length);
        assert.ok(d.length > 0 && d.length <= max, `${p} ${d.style}: ${d.length}/${max}`);
        assert.equal(d.text, d.text.trim());
        assert.ok(!/undefined|null/.test(d.text), d.text);
        const source = new Set(`${b.name} ${b.tagline ?? ''} ${b.audience ?? ''}`.toLowerCase().split(/[^a-z0-9]+/));
        const last = d.text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).at(-1)!;
        if (/^word\d+$/.test(last)) assert.ok(source.has(last), `${p} ${d.style} ends on a whole word, got "${last}"`);
      }
    }
  }
  const x = bioDrafts(brief, 'x');
  assert.match(x[0]!.text, /^Acme Tea: loose-leaf tea, blended in small batches\./);
  assert.ok(x.some((d) => d.text.includes('https://acmetea.example')), 'the link is kept when it fits');
  assert.equal(new Set(x.map((d) => d.text)).size, 3);
  assert.ok(bioDrafts(long, 'tiktok').every((d) => d.length <= 80));
  assert.ok(bioDrafts({ name: 'x'.repeat(400) }, 'tiktok').every((d) => d.length <= 80), 'one giant word is cut hard rather than overflow');
});

test('firstWeek: seven days, dated, spread to the platform cadence', () => {
  for (const p of PLATFORMS) {
    const week = firstWeek(brief, p);
    assert.equal(week.length, 7);
    assert.deepEqual(week.map((d) => d.day), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(week.map((d) => d.date), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
    const posts = week.filter((d) => d.kind !== 'listen');
    assert.equal(posts.length, specFor(p).cadencePerWeek, `${p} cadence`);
    assert.equal(week[0]!.kind, 'introduce', `${p} opens with an introduction`);
    assert.equal(new Set(posts.map((d) => d.kind)).size, posts.length, `${p} posts are varied`);
    assert.ok(week.every((d) => d.idea.length > 20));
    for (const d of week.filter((x) => x.kind === 'listen')) assert.match(d.idea, /^Listen:/);
  }
  const x = firstWeek(brief, 'x');
  assert.deepEqual(x.filter((d) => d.kind !== 'listen').map((d) => d.kind), ['introduce', 'show', 'tip', 'question', 'recap']);
  assert.equal(x[6]!.kind, 'recap');
  assert.match(x.find((d) => d.kind === 'tip')!.idea, /brewing temperature/);
  assert.match(x[6]!.idea, /https:\/\/acmetea\.example/);
  assert.equal(firstWeek(brief, 'linkedin')[6]!.kind, 'recap');

  for (const startDate of [undefined, 'soon', '2026-02-30', '14/12/2026']) assert.ok(firstWeek({ ...brief, startDate }, 'x').every((d) => !('date' in d)), String(startDate));
  assert.equal(firstWeek({ ...brief, startDate: '2026-12-29' }, 'x')[6]!.date, '2027-01-04');
  assert.ok(firstWeek({ name: 'Acme Tea' }, 'x').every((d) => !/undefined/.test(d.idea)));
});

test('buildKit: pure, fills every part, keeps a chosen handle first and names the adapter env vars', () => {
  const c = channel();
  const before = JSON.stringify(c);
  const kit = buildKit(c, brief, { taken: ['acmetea'] });
  assert.equal(JSON.stringify(c), before);
  assert.deepEqual(JSON.parse(JSON.stringify(buildKit(c, brief, { taken: ['acmetea'] }))), JSON.parse(JSON.stringify(kit)));
  assert.equal(kit.spec, specFor('x'));
  assert.equal(kit.handles.length, 5);
  assert.ok(!kit.handles.some((h) => h.handle === 'acmetea'));
  assert.equal(kit.bios.length, 3);
  assert.equal(kit.week.length, 7);
  assert.deepEqual(kit.assets, specFor('x').assets);
  assert.match(kit.humanSteps.at(-1)!, /lodestar channels set acme-x --status ready/);

  const chosen = buildKit(channel({ handle: '@AcmeTeaHQ', adapter: { use: './tools/x.mjs', token_env: 'ACME_X_TOKEN', secret_env: 'ACME_X_SECRET' } }), brief);
  assert.equal(chosen.handles[0]!.handle, 'AcmeTeaHQ');
  assert.equal(chosen.handles.length, 5);
  assert.equal(new Set(chosen.handles.map((h) => h.handle.toLowerCase())).size, 5);
  assert.ok(chosen.humanSteps.some((s) => s.includes('`ACME_X_TOKEN`, `ACME_X_SECRET`')));
  assert.equal(buildKit(channel({ handle: 'not valid!' }), brief).handles[0]!.handle, 'acmetea');
});

test('renderKit: sections in order, the human steps first', () => {
  const kit = buildKit(channel(), { ...brief, name: 'Acme | Tea' });
  const md = renderKit(kit);
  const order = ['# Launch kit:', '**Status: planned.**', '## Your part (about 25 minutes)', '## Handle options', '## Bio drafts', '## Branding assets', '## First week', '## Rules'];
  const at = order.map((h) => md.indexOf(h));
  assert.ok(at.every((i) => i >= 0), `missing section: ${order.filter((_, i) => at[i]! < 0).join(', ')}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'sections are in order');
  assert.deepEqual(md.match(/^## .+$/gm), order.slice(2), 'no other sections');

  const part = md.slice(at[2]!, at[3]!);
  kit.humanSteps.forEach((s, i) => assert.ok(part.includes(`${i + 1}. ${s}`), `step ${i + 1}`));
  assert.ok(md.indexOf(`1. ${kit.humanSteps[0]!}`) < md.indexOf('| # | Handle | Why |'));
  assert.match(part, /https:\/\/x\.com\//);
  assert.match(md, /\| 1 \| `acmetea` \|/);
  assert.match(md, /\*\*plain\*\* \(\d+\/160 characters\)/);
  assert.match(md, /- \[ \] Profile image: 400 x 400 px/);
  assert.match(md, /\| 1 \| 2026-12-14 \| introduce \|/);
  assert.match(md, /lodestar posts queue/);
  assert.match(md, /environment variable names/);
  assert.match(md, /starting point for the agent to refine/);
  assert.ok(md.includes(SPECS_CHECKED_ON));
  assert.match(md, /not checked for availability/);
  for (const row of md.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| #') && !l.startsWith('| Day'))) assert.equal(row.replace(/\\\|/g, '').split('|').length, row.includes('`') ? 5 : 6, row);
  assert.ok(!md.includes('—'), 'no em-dashes');
  for (const p of PLATFORMS) assert.ok(renderKit(buildKit(channel({ id: `acme-${p}`, platform: p }), brief)).includes('## Your part (about '), p);
});

test('writeKit: refuses an id that is not a channel id, writes the file otherwise', () => {
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-kit-'));
  for (const id of ['../escape', 'a/b', 'UPPER', '', '.', 'x']) {
    assert.throws(() => writeKit(repo, { ...buildKit(channel(), brief), channel: channel({ id }) }), /not a channel id/, id);
  }
  assert.ok(!existsSync(join(repo, 'channels')), 'nothing written on refusal');
  const kit = buildKit(channel(), brief);
  const rel = writeKit(repo, kit);
  assert.equal(rel, kitPath('acme-x'));
  assert.equal(rel, 'channels/acme-x/launch-kit.md');
  assert.equal(readFileSync(join(repo, rel), 'utf8'), renderKit(kit));
  assert.equal(writeKit(repo, kit), rel, 'writing again overwrites');
});
