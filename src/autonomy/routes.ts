/**
 * GitHub comment routes for human decisions in verified mode (decision 0049, decision 0050): the
 * grammar of a decision line, shared by every route.
 *
 * A comment is split into lines first. A line is a command only when its raw text starts with a
 * keyword (`post`, `pickup`, `heading`, `plan`, and decision 0070's `order`, `release`, `pi`, `sprint`), so a quoted `> pickup: pause` or a line that
 * mentions a command mid-sentence never matches. The line is then bounded and stripped of control
 * and bidi characters (`oneLineText`) before anything in it is read, and every id and value must
 * match a strict pattern or enum before it is used (a post is named by its full id or by its short
 * handle, decision 0067). Nothing here reads GitHub or the bus: these
 * are pure functions over comment text.
 *
 * Which lines count, and the newest-wins rule, live in src/autonomy/steer.ts (`post`, `pickup`,
 * `heading`) and src/autonomy/verified.ts (`plan`, unchanged from decision 0049).
 */
import { createHash } from 'node:crypto';
import { APPROVE } from './policy.ts';
import { Heading } from '../matrix/heading.ts';
import { EFFORT_POINTS, PILLARS, THEATERS, TYPES } from '../matrix/schema.ts';
import { PI_ID } from '../matrix/pi.ts';
import { SPRINT_ID } from '../matrix/sprint.ts';

/** One line, no control or bidi characters, bounded: the only shape GitHub text is shown in. */
export function oneLineText(s: string, max = 120): string {
  const flat = s
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/[؜​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A comment's lines, as GitHub stores them (`\n` or `\r\n`). */
export const linesOf = (body: string): string[] => body.split(/\r?\n/);

/** `plan OPP-XXXX: <say>`, matched on the raw line (decision 0049). */
export const PLAN_LINE = /^plan (OPP-\d{4,})\s*:(.*)$/i;

/** The longest command line read, in characters, before anything is stripped. A longer line is refused whole. */
export const MAX_LINE = 200;

/**
 * A post id as the bus writes it: `<stamp>-<agent id>-<4 hex>`, the stamp being an ISO time without
 * separators (`20261215T101500123Z`). Matched exactly: it is copied from the log, never typed.
 */
export const POST_ID = /^\d{8}T\d{9}Z-[a-z0-9][a-z0-9-]{0,40}-[0-9a-f]{4}$/;

/**
 * A short post handle (decision 0067): exactly 6 hex characters, read case-insensitively because
 * phones capitalize. It can never match `POST_ID`, so a `post` line names either a full id or a
 * handle, never both.
 */
export const HANDLE = /^[0-9a-f]{6}$/i;

/**
 * A post's handle: the first 6 hex characters of sha256(id). Derived, never stored, so every agent
 * computes the same one. A handle is resolved against every post on the bus (`resolvePostRef` in
 * src/autonomy/steer.ts), never trusted on its own.
 */
export const postHandle = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 6);

/** A milestone name in a `heading:` line: letters, digits, dot, dash and underscore. */
const MILESTONE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

const HEADING_KEYS = ['pillar', 'type', 'theater', 'milestone', 'max-effort'] as const;

export type Route =
  /** `post ID: <say>`: "Approved" approves the queued post; any other text holds it. */
  | { kind: 'post'; id: string; approve: boolean }
  /** `post <handle>: <say>`: the same, naming the post by its short handle (decision 0067). Lower case. */
  | { kind: 'post'; handle: string; approve: boolean }
  /** `pickup: pause` / `pickup: resume`. */
  | { kind: 'pickup'; pause: boolean }
  /** `heading: key=value ...` sets the course; `heading: clear` goes back to lodestar.yaml. */
  | { kind: 'heading'; heading: Heading | null }
  /** `plan OPP-XXXX: <say>`, read by the plan check (decision 0049). */
  | { kind: 'plan'; opp: string; approve: boolean }
  /** `order OPP-XXXX: Approved` orders the work; any other text withdraws it (decision 0070). */
  | { kind: 'order'; opp: string; approve: boolean }
  /** `release <full 40-hex sha>: Approved` approves releasing that commit; any other text is a no (decision 0070). Lower case. */
  | { kind: 'release'; sha: string; approve: boolean }
  /** `pi PI-NN: Approved` selects the PI; any other text rejects it (decision 0070). */
  | { kind: 'pi'; id: string; approve: boolean }
  /** `sprint SPRINT-NN: Approved` accepts the sprint; any other text is a no (decision 0070). */
  | { kind: 'sprint'; id: string; approve: boolean };

/** A command-shaped line: what it says, or why it can't be read. */
export interface CommandLine {
  /** Its 0-based line number in the comment. */
  index: number;
  /** The line, bounded and stripped: the only form it is stored or shown in. */
  text: string;
  route?: Route;
  /** Why the line was refused. Fixed text only (see `REFUSALS`), never the comment's own words. */
  refused?: Refusal;
}

/** Every reason a line can be refused for. Answers on GitHub use only these words. */
export const REFUSALS = {
  long: 'the line is too long',
  grammar: 'the line could not be read',
  postId: 'not a post id or handle',
  headingKey: 'an unknown heading key or value',
  unknownId: 'unknown or no longer waiting',
  ambiguous: 'the handle matches more than one post, so nothing is approved; use the full id',
  ambiguousHold: 'the handle matches more than one post, so every waiting match is held; use the full id',
  beforeAnchor: 'written before the post was queued',
  edited: 'an edited comment never approves or widens',
  shared: 'agents share a listed account, so only a hold or a pause counts',
  notListed: 'only a listed account can steer',
  oppId: 'not an item id',
  sha: 'not a full 40-character commit sha',
  piId: 'not a pi id',
  sprintId: 'not a sprint id',
} as const;
export type Refusal = keyof typeof REFUSALS;

const KEYWORD = /^(post|pickup|heading|plan|order|release|pi|sprint)\b/i;

/** The strict id each decision-line keyword of decision 0070 takes, and its refusal. */
const NAMED: Record<'order' | 'release' | 'pi' | 'sprint', { id: RegExp; norm: (s: string) => string; refused: Refusal }> = {
  order: { id: /^OPP-\d{4,}$/, norm: (s) => s.toUpperCase(), refused: 'oppId' },
  release: { id: /^[0-9a-f]{40}$/, norm: (s) => s.toLowerCase(), refused: 'sha' },
  pi: { id: PI_ID, norm: (s) => s.toUpperCase(), refused: 'piId' },
  sprint: { id: SPRINT_ID, norm: (s) => s.toUpperCase(), refused: 'sprintId' },
};

/** The heading a `heading:` line sets, or the refusal. Any unknown key or value refuses the whole line. */
export function parseHeadingLine(rest: string): { heading: Heading | null } | { refused: Refusal } {
  const words = rest.trim().split(/\s+/).filter(Boolean);
  if (words.length === 1 && words[0]!.toLowerCase() === 'clear') return { heading: null };
  if (!words.length) return { refused: 'grammar' };
  const raw: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const w of words) {
    const m = /^([a-z-]+)=([^=]+)$/i.exec(w);
    if (!m) return { refused: 'headingKey' };
    const key = m[1]!.toLowerCase();
    if (!(HEADING_KEYS as readonly string[]).includes(key) || seen.has(key)) return { refused: 'headingKey' };
    seen.add(key);
    const values = m[2]!.split(',');
    if (values.some((v) => !v)) return { refused: 'headingKey' };
    const inEnum = (allowed: readonly string[]) => values.every((v) => allowed.includes(v));
    switch (key) {
      case 'pillar':
        if (!inEnum(PILLARS)) return { refused: 'headingKey' };
        raw.pillars = values;
        break;
      case 'type':
        if (!inEnum(TYPES)) return { refused: 'headingKey' };
        raw.types = values;
        break;
      case 'theater':
        if (!inEnum(THEATERS)) return { refused: 'headingKey' };
        raw.theaters = values;
        break;
      case 'milestone':
        if (!values.every((v) => MILESTONE.test(v))) return { refused: 'headingKey' };
        raw.milestones = values;
        break;
      case 'max-effort': {
        const n = Number(values[0]);
        if (values.length !== 1 || !/^\d+$/.test(values[0]!) || !(EFFORT_POINTS as readonly number[]).includes(n)) return { refused: 'headingKey' };
        raw.max_effort = n;
        break;
      }
    }
  }
  const parsed = Heading.safeParse(raw);
  return parsed.success ? { heading: parsed.data } : { refused: 'headingKey' };
}

/**
 * Read one raw comment line. `null` when it is not command-shaped (ordinary chat, a quote, a line
 * that only mentions a command): such a line is ignored and gets no answer.
 */
export function parseLine(raw: string, index: number): CommandLine | null {
  if (!KEYWORD.test(raw)) return null;
  const text = oneLineText(raw, MAX_LINE);
  if (raw.length > MAX_LINE) return { index, text, refused: 'long' };
  const plan = PLAN_LINE.exec(raw);
  if (plan) return { index, text, route: { kind: 'plan', opp: plan[1]!.toUpperCase(), approve: APPROVE.test(oneLineText(plan[2]!)) } };
  const post = /^post\s+(\S+)\s*:(.*)$/i.exec(text);
  if (post) {
    const approve = APPROVE.test(oneLineText(post[2]!));
    if (POST_ID.test(post[1]!)) return { index, text, route: { kind: 'post', id: post[1]!, approve } };
    if (HANDLE.test(post[1]!)) return { index, text, route: { kind: 'post', handle: post[1]!.toLowerCase(), approve } };
    return { index, text, refused: 'postId' };
  }
  const named = /^(order|release|pi|sprint)\s+(\S+)\s*:(.*)$/i.exec(text);
  if (named) {
    const kind = named[1]!.toLowerCase() as keyof typeof NAMED;
    const rule = NAMED[kind];
    const id = rule.norm(named[2]!);
    if (!rule.id.test(id)) return { index, text, refused: rule.refused };
    // `text` is already bounded and stripped (`oneLineText` above), so the say is read as it stands.
    const approve = APPROVE.test(named[3]!);
    const route: Route = kind === 'order' ? { kind, opp: id, approve } : kind === 'release' ? { kind, sha: id, approve } : { kind, id, approve };
    return { index, text, route };
  }
  const pickup = /^pickup\s*:\s*(pause|resume)$/i.exec(text);
  if (pickup) return { index, text, route: { kind: 'pickup', pause: pickup[1]!.toLowerCase() === 'pause' } };
  const heading = /^heading\s*:(.*)$/i.exec(text);
  if (heading) {
    const h = parseHeadingLine(heading[1]!);
    return 'refused' in h ? { index, text, refused: h.refused } : { index, text, route: { kind: 'heading', heading: h.heading } };
  }
  return { index, text, refused: 'grammar' };
}

/** Every command-shaped line of a comment, in order. */
export function commandLines(body: string): CommandLine[] {
  return linesOf(body)
    .map((raw, i) => parseLine(raw, i))
    .filter((l): l is CommandLine => l !== null);
}

/**
 * Does this line widen what agents may do? Widening lines count only from an unedited comment by a
 * listed login while GitHub evidence is `ok` (decision 0049's edit rule). Narrowing lines (a hold, a
 * pause, a plan no) count even from an edited comment, and under shared credentials.
 */
export function widens(r: Route): boolean {
  switch (r.kind) {
    case 'post':
    case 'plan':
    case 'order':
    case 'release':
    case 'pi':
    case 'sprint':
      return r.approve;
    case 'pickup':
      return !r.pause;
    case 'heading':
      return true;
  }
}

/** The command in fixed words, for answers and receipts: never an id, a value or a login. */
export function routeName(r: Route): string {
  switch (r.kind) {
    case 'post':
      return r.approve ? 'post: approved' : 'post: hold';
    case 'plan':
      return r.approve ? 'plan: approved' : 'plan: stop';
    case 'pickup':
      return r.pause ? 'pickup: pause' : 'pickup: resume';
    case 'heading':
      return r.heading ? 'heading: set' : 'heading: clear';
    case 'order':
      return r.approve ? 'order: approved' : 'order: withdrawn';
    case 'release':
      return r.approve ? 'release: approved' : 'release: no';
    case 'pi':
      return r.approve ? 'pi: selected' : 'pi: rejected';
    case 'sprint':
      return r.approve ? 'sprint: accepted' : 'sprint: no';
  }
}

/** The heading as a `heading:` line, or null when it uses something a line can't say (a note, pins). */
export function headingLine(h: Heading): string | null {
  if (h.include?.length || h.exclude?.length) return null;
  const parts = [
    h.pillars && `pillar=${h.pillars.join(',')}`,
    h.types && `type=${h.types.join(',')}`,
    h.theaters && `theater=${h.theaters.join(',')}`,
    h.milestones && `milestone=${h.milestones.join(',')}`,
    h.max_effort !== undefined && `max-effort=${h.max_effort}`,
  ].filter(Boolean);
  return parts.length ? `heading: ${parts.join(' ')}` : null;
}
