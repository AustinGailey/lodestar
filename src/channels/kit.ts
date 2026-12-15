/**
 * The launch kit: everything a new channel needs before a person signs up, so their part is a
 * short list (create the account, authorize, tell Lodestar). Handle options, bio drafts, the
 * branding checklist and a first week of post ideas.
 *
 * The CLI cannot call a model, so the kit is a deterministic scaffold: the agent that runs the
 * command refines the words. Nothing here creates an account, checks availability or posts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CHANNEL_ID, type Channel, type KitBrief, type LaunchKit, type Platform } from './types.ts';
import { SPECS_CHECKED_ON, specFor, validateHandle } from './platforms.ts';

/** Used where a platform has no handle rules of its own (a newsletter, a server, anything else). */
const LOOSE = { min: 2, max: 30, pattern: /^[a-z0-9]+(-[a-z0-9]+)*$/ };
const DEFAULT_BIO_MAX = 160;
const MINUTES_PER_STEP = 5;

const bare = (h: string) => h.trim().replace(/^@/, '').toLowerCase();

/** The name as lower-case ASCII words: accents folded, punctuation dropped, "&" read as "and". */
function wordsOf(name: string): string[] {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Handles worth trying, best first. Each is well formed for the platform, none is in `taken`.
 * They are options to check, not checked: only a person at the sign-up screen sees availability.
 */
export function handleOptions(name: string, platform: Platform, opts: { count?: number; taken?: string[] } = {}): { handle: string; note: string }[] {
  const count = Math.max(0, Math.floor(opts.count ?? 5));
  const spec = specFor(platform);
  const rules = spec.handle ?? LOOSE;
  const valid = (h: string) => (spec.handle ? validateHandle(platform, h) === null : h.length >= LOOSE.min && h.length <= LOOSE.max && LOOSE.pattern.test(h));
  const taken = new Set((opts.taken ?? []).map(bare));
  const found = wordsOf(name);
  const words = found.length ? found : ['brand'];
  const caveat = found.length ? '' : ' (the name has no Latin letters or digits: replace "brand" with a transliteration)';
  const joined = words.join('');
  const sep = ['_', '.', '-'].find((s) => rules.pattern.test(`ab${s}cd`));
  const sepName = sep === '_' ? 'an underscore' : sep === '.' ? 'a period' : 'a hyphen';

  /** The longest run of whole words that fits `room`, else the first word cut to it. */
  const stem = (room: number): string => {
    let out = '';
    for (const w of words) {
      if ((out + w).length > room) break;
      out += w;
    }
    return out || words[0]!.slice(0, Math.max(0, room));
  };
  const short = (s: string) => (s === joined ? '' : `, with the name shortened to fit ${rules.max} characters`);

  const out: { handle: string; note: string }[] = [];
  const seen = new Set<string>();
  const add = (handle: string, note: string) => {
    const key = handle.toLowerCase();
    if (out.length >= count || seen.has(key) || taken.has(key) || !valid(handle)) return;
    seen.add(key);
    out.push({ handle, note: note + caveat });
  };
  const suffix = (tail: string, note: string) => {
    const s = stem(rules.max - tail.length);
    if (s) add(s + tail, note + short(s));
  };
  const prefix = (head: string, note: string) => {
    const s = stem(rules.max - head.length);
    if (s) add(head + s, note + short(s));
  };

  if (joined.length <= rules.max) add(joined, 'the plain name: the easiest to remember, say and type');
  else add(stem(rules.max), `the name shortened on a word boundary: the full name is ${joined.length} characters and the limit is ${rules.max}`);
  if (sep && words.length > 1) add(words.join(sep), `the words split by ${sepName}: easier to read than one run of letters`);
  suffix('hq', 'the usual fallback when the plain name is gone: reads as the main account');
  prefix('get', 'a call to action: suits a product people sign up for');
  suffix('app', 'says it is a product, and often matches the web address');
  prefix('try', 'a call to action: suits something with a free trial');
  prefix('join', 'an invitation: suits a community or a newsletter');
  suffix('official', 'tells the real account from fan and copycat accounts');
  if (sep) suffix(`${sep}hq`, `the hq variant with ${sepName}`);
  prefix('the', 'reads naturally when the name is a common word');
  prefix('hello', 'friendly: suits a brand with a personable voice');
  suffix('team', 'puts the people in front: suits a small company');
  suffix('co', 'short: suits a company more than a product');
  if (sep) suffix(`${sep}app`, `the app variant with ${sepName}`);
  if (words.length > 2) add(words.map((w) => w[0]).join(''), 'the initials: short, but the display name has to explain them');
  if (words.length > 1 && joined.length > rules.max) add(words[0]!.slice(0, rules.max), 'the first word alone');
  // Last resort when the variants above are taken or do not fit: a numbered main account.
  for (let n = 2; out.length < count && n < 1000; n++) suffix(`hq${n}`, 'a numbered fallback: use only if nothing above is free');
  return out;
}

const sentence = (s: string) => {
  const t = s.trim().replace(/\s+/g, ' ').replace(/[.\s]+$/, '');
  return t ? `${t[0]!.toUpperCase()}${t.slice(1)}${/[!?]$/.test(t) ? '' : '.'}` : '';
};

/** Cut on a word boundary so the text fits. A single word longer than the limit is cut hard: nothing else fits. */
function trim(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const at = cut.search(/\s+\S*$/);
  if (at <= 0) return text.slice(0, max);
  return cut.slice(0, at).replace(/[\s,;:(–-]+$/, '');
}

/** The first part always goes in (trimmed if it must be); each later part only when it fits whole. */
function compose(parts: string[], max: number): string {
  const [first = '', ...rest] = parts.filter(Boolean);
  let out = trim(first, max);
  for (const p of rest) if (`${out} ${p}`.length <= max) out = `${out} ${p}`;
  return out;
}

/** Three bio drafts in different registers, each inside the platform's limit. A starting point to refine. */
export function bioDrafts(brief: KitBrief, platform: Platform): { text: string; length: number; style: string }[] {
  const max = specFor(platform).bioMax ?? DEFAULT_BIO_MAX;
  const name = brief.name.trim().replace(/\s+/g, ' ');
  const tagline = sentence(brief.tagline ?? '');
  const audience = (brief.audience ?? '').trim().replace(/\s+/g, ' ').replace(/[.\s]+$/, '');
  const forWhom = audience ? `For ${audience}.` : '';
  const link = (brief.link ?? '').trim();
  const lower = tagline ? `${tagline[0]!.toLowerCase()}${tagline.slice(1)}` : '';
  const drafts = [
    { style: 'plain', parts: [tagline ? `${name}: ${lower}` : `${name}. News, updates and answers from the team.`, forWhom, link] },
    { style: 'benefit-led', parts: [tagline || `Tips, updates and a look at what ${name} is making.`, forWhom, tagline ? `By ${name}.` : '', link] },
    { style: 'personable', parts: [`We are the people behind ${name}.`, audience ? `Here for ${audience}.` : tagline, 'Say hello, we read every reply.', link] },
  ];
  return drafts.map(({ style, parts }) => {
    const text = compose(parts, max);
    return { text, length: text.length, style };
  });
}

function addDays(start: string | undefined, n: number): string | undefined {
  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) return undefined;
  const t = Date.parse(`${start}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== start) return undefined;
  return new Date(t + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Seven days. The platform's weekly cadence decides how many are posting days, spread across the
 * week; the rest are for listening. With fewer posts than themes, the introduction and the recap
 * are kept first.
 */
export function firstWeek(brief: KitBrief, platform: Platform): LaunchKit['week'] {
  const spec = specFor(platform);
  const name = brief.name.trim();
  const topics = (brief.topics ?? []).map((t) => t.trim()).filter(Boolean);
  const audience = brief.audience?.trim() || 'the people you want to reach';
  const where = brief.link?.trim() ? ` Point to ${brief.link.trim()}.` : '';
  const themes = [
    { rank: 0, kind: 'introduce', idea: `Introduce ${name}: who is behind it, ${brief.tagline?.trim() ? `what it does (${brief.tagline.trim().replace(/[.\s]+$/, '')})` : 'what it does'}, and what this channel will share.` },
    { rank: 2, kind: 'show', idea: `Show the product or the work itself: one clear picture or short clip of ${name} in use, with a caption that says what is happening.` },
    { rank: 3, kind: 'tip', idea: topics[0] ? `Share one useful tip about ${topics[0]} that ${audience} can use today, with no pitch attached.` : `Share one useful tip that ${audience} can use today, with no pitch attached.` },
    { rank: 4, kind: 'question', idea: `Ask ${audience} one easy question${topics[1] ? ` about ${topics[1]}` : ''}, and answer every reply.` },
    { rank: 6, kind: 'behind-the-scenes', idea: `Go behind the scenes: how something at ${name} gets made, or a decision you made this week and why.` },
    { rank: 5, kind: 'proof', idea: `Give proof or tell a story: a customer's words (with permission), a number you can stand behind, or the moment that started ${name}.` },
    { rank: 1, kind: 'recap', idea: `Recap the week in a few lines and end with one call to action.${where}` },
  ];
  const posts = Math.min(7, Math.max(1, Math.round(spec.cadencePerWeek)));
  const keep = themes.filter((t) => [...themes].sort((a, b) => a.rank - b.rank).indexOf(t) < posts);
  const slots = new Map(keep.map((t, i) => [posts === 1 ? 0 : Math.round((i * 6) / (posts - 1)), t]));
  const listening = [
    'Listen: follow 10 accounts your audience already follows, and reply to two posts with something useful.',
    'Listen: answer every reply and message so far, and note the questions that come up more than once.',
    `Listen: search for people talking about ${topics[0] ?? 'your subject'}, and join one conversation without pitching.`,
    'Listen: look at what got a response this week, and write down one thing to repeat and one to drop.',
  ];
  let quiet = 0;
  return Array.from({ length: 7 }, (_, i) => {
    const theme = slots.get(i);
    const date = addDays(brief.startDate, i);
    return { day: i + 1, ...(date ? { date } : {}), kind: theme?.kind ?? 'listen', idea: theme?.idea ?? listening[quiet++ % listening.length]! };
  });
}

/** Env var names the channel's adapter reads, when it names any. Names only: values never pass through here. */
function envNames(channel: Channel): string[] {
  const a = channel.adapter;
  if (!a || typeof a === 'string') return [];
  return [a.token_env, a.url_env, a.secret_env].filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/** The whole kit for one planned channel. Pure: reads nothing, writes nothing. */
export function buildKit(channel: Channel, brief: KitBrief, opts: { taken?: string[] } = {}): LaunchKit {
  const spec = specFor(channel.platform);
  const chosen = channel.handle ? bare(channel.handle) : '';
  const keepChosen = chosen && validateHandle(channel.platform, chosen) === null && !(opts.taken ?? []).map(bare).includes(chosen);
  const options = handleOptions(brief.name, channel.platform, { taken: [...(opts.taken ?? []), ...(keepChosen ? [chosen] : [])], count: keepChosen ? 4 : 5 });
  const handles = keepChosen ? [{ handle: channel.handle!.trim().replace(/^@/, ''), note: 'already written in the channel registry: try this one first' }, ...options] : options;
  const env = envNames(channel);
  const humanSteps = spec.humanSteps.map((s) => {
    const step = s.replaceAll('<id>', channel.id);
    return env.length && step.includes('environment variable names') ? `${step} This channel's adapter reads: ${env.map((e) => `\`${e}\``).join(', ')}.` : step;
  });
  return { channel, brief, spec, handles, bios: bioDrafts(brief, channel.platform), assets: spec.assets, week: firstWeek(brief, channel.platform), humanSteps };
}

const cell = (s: string) => s.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();

/** The kit as markdown, made to be skimmed: the person's steps first, everything they paste or upload after. */
export function renderKit(kit: LaunchKit): string {
  const { channel, brief, spec } = kit;
  const minutes = Math.max(5, kit.humanSteps.length * MINUTES_PER_STEP);
  const bioMax = spec.bioMax ?? DEFAULT_BIO_MAX;
  const L: string[] = [];
  L.push(`# Launch kit: ${cell(brief.name)} on ${spec.label} (${channel.id})`, '');
  L.push(`**Status: ${channel.status}.** ${channel.status === 'planned' ? 'No account exists yet. An agent prepared this; a person signs up.' : 'Prepared by an agent; a person owns the account.'} Owner: ${cell(channel.owner)}. Purpose: ${cell(channel.purpose)}`, '');
  L.push(`> The drafts below are a deterministic starting point for the agent to refine in the project's voice${brief.voice ? ` (${cell(brief.voice)})` : ''} before a person uses them. Platform limits were checked on ${SPECS_CHECKED_ON} and can change: confirm them at sign-up.`, '');

  L.push(`## Your part (about ${minutes} minutes)`, '');
  if (spec.signupUrl) L.push(`Sign up here: ${spec.signupUrl}`, '');
  kit.humanSteps.forEach((s, i) => L.push(`${i + 1}. ${s}`));
  L.push('', 'Agents never create accounts or handle passwords. Everything below is ready to paste or upload.', '');

  L.push('## Handle options', '');
  L.push(spec.handle ? `Rule: ${spec.handle.rule}` : `${spec.label} has no fixed handle rules: these are name ideas.`, '');
  L.push('Options to try in order. They are well formed, not checked for availability: only the sign-up screen shows that.', '');
  L.push('| # | Handle | Why |', '|---|---|---|');
  kit.handles.forEach((h, i) => L.push(`| ${i + 1} | \`${h.handle}\` | ${cell(h.note)} |`));
  L.push('');

  L.push('## Bio drafts', '');
  for (const b of kit.bios) L.push(`- **${b.style}** (${b.length}/${bioMax} characters): ${cell(b.text)}`);
  if (spec.displayNameMax !== null) L.push('', `Display name: "${cell(brief.name)}" (${brief.name.trim().length}/${spec.displayNameMax} characters${brief.name.trim().length > spec.displayNameMax ? ', too long: shorten it' : ''}).`);
  L.push('');

  L.push('## Branding assets', '');
  for (const a of kit.assets) L.push(`- [ ] ${a.name}: ${a.size}${a.note ? ` (${a.note})` : ''}`);
  L.push('');

  L.push('## First week', '');
  L.push(`${spec.label} cadence for a new channel: about ${spec.cadencePerWeek} post${spec.cadencePerWeek === 1 ? '' : 's'} a week. Other days are for listening.`, '');
  L.push('| Day | Date | Kind | Idea |', '|---|---|---|---|');
  for (const d of kit.week) L.push(`| ${d.day} | ${d.date ?? ''} | ${d.kind} | ${cell(d.idea)} |`);
  L.push('');

  L.push('## Rules', '');
  L.push('- Every post goes through the publish gate: `lodestar posts queue`. Nothing is posted directly.');
  L.push('- Nothing is posted, created or reserved by this kit. It is a plan on paper until a person acts on it.');
  L.push('- Credentials appear only as environment variable names, never as values, in the repo, the bus or a message.');
  L.push(`- When the account exists: \`lodestar channels set ${channel.id} --status ready --handle <handle>\`.`);
  return `${L.join('\n')}\n`;
}

/** Repo-relative, with forward slashes on every system: it is shown in reports and docs. */
export const kitPath = (id: string) => `channels/${id}/launch-kit.md`;

/** Write the kit into the repo and return its relative path. The id becomes a directory name, so it must be a channel id. */
export function writeKit(repo: string, kit: LaunchKit): string {
  const id = kit.channel.id;
  if (typeof id !== 'string' || !CHANNEL_ID.test(id)) throw new Error(`"${String(id)}" is not a channel id (lower-case letters, digits and dashes): refusing to use it as a directory name`);
  const rel = kitPath(id);
  const file = join(repo, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderKit(kit));
  return rel;
}
