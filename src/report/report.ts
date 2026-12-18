/**
 * The log: a plain-language report of what happened in a repo and what needs a human.
 * `lodestar report` renders it for the morning log (last day) or the weekly report (last week).
 * It only reads: the matrix on this checkout, the bus, and open review requests.
 */
import { isStaleFor, UNREADABLE_HOLDER } from '../bus/claims.ts';
import { isIncidentEvent, openIncidents, resolutionLine, withoutClosedIncidentAsks } from '../bus/incidents.ts';
import type { Policy } from '../autonomy/policy.ts';
import { daysUntil, describeDays, dueItems, type DueItem } from '../matrix/due.ts';
import { nextReady } from '../matrix/next.ts';
import { CONFIG_FILE, describeHeading, fits, pinned, type CurrentHeading } from '../matrix/heading.ts';
import { evaluate, withUnreadable } from '../review/review.ts';
import { UNITS, describeCap, describeTotals, spendBetween, type SpendStatus, type Totals } from '../bus/spend.ts';
import { openAsks } from '../warroom/model.ts';
import type { WarInput } from '../warroom/types.ts';
import type { ChannelView } from '../channels/types.ts';
import { kitPath } from '../channels/kit.ts';
import { pickupPause, postName, steerFooter, type SteerFooter, type Steering } from '../autonomy/steer.ts';
import { flagTitle, quietTitle, signalLine, type SignalView } from '../signals/signals.ts';
import { visible } from '../bus/render.ts';

export interface RepoReport {
  source: string;
  since: string;
  until: string;
  level: string;
  publish: string;
  /** Who selects work (`human` or `auto`), and the heading line when the heading selects. */
  select: string;
  heading?: string;
  /** Progress against the heading: the heading itself, what shipped on and off it, what it picks next. */
  course: Course;
  shipped: { id: string; title: string; pr?: string }[];
  published: { id: string; channel: string; url?: string }[];
  wins: { title: string; link?: string }[];
  needsYou: { what: string; detail: string }[];
  inProgress: { opp: string; title: string; agent: string; heartbeatHoursAgo: number; stale: boolean }[];
  openPrs: { pr: number; opp?: string; state: string }[];
  trouble: { severity: string; title: string; link?: string }[];
  /** Incidents closed in the period: over, so not under To watch, but the write-up is still owed. */
  closedIncidents: { id: string; check: string; resolution: string; closedBy: string; writeup: string; owner: string; due: string }[];
  /** Open items with a due date, soonest first. */
  due: DueItem[];
  nextUp: { id: string; title: string; wsjf: number | null; selected: boolean; via: string }[];
  /** The project's public channels with their latest readings and health (docs/channels.md). */
  channels: ChannelView[];
  /** Declared product signals: the latest value, the change since the previous period, and flags (docs/signals.md). */
  signals: SignalView[];
  /** What the runs cost in the period, cost per shipped item, and the weekly cap's state. */
  spend: Spend;
  /** Steering by reply (decision 0050): the commands that apply today, and what was steered. Absent when verified mode is off. */
  steer?: SteerFooter;
  warnings: string[];
}

export interface Spend {
  /** Spend recorded in the report's period, per unit. */
  totals: Totals;
  /** Period total divided by the items shipped in the period. Absent when nothing shipped. */
  perShipped?: Totals;
  /** The weekly cap in words, when one is set. */
  cap?: string;
  /** This ISO week's spend (UTC), which is what the cap counts. Absent when the caller gave no status. */
  weekSpent?: Totals;
  /** Is agent pickup paused in this project right now? */
  paused: boolean;
  pausedReason?: string;
  /** A human lifted the pause this week: who, when, and what has been spent since. */
  lift?: { by: string; at: string; spentSince: Totals };
}

type Shipped = RepoReport['shipped'][number];

export interface Course {
  /** False when no heading is set anywhere (open water): nothing below is split then. */
  set: boolean;
  /** The heading as written, with where it came from and when it was set. */
  line: string;
  note?: string;
  source: CurrentHeading['source'];
  setBy?: string;
  setAt?: string;
  /** Is the heading picking work here (the `select` check is auto), or does a human select? */
  selects: boolean;
  /** Shipped in the period, split by whether the heading covers the item (it fits or is pinned). */
  onHeading: Shipped[];
  offHeading: Shipped[];
  onCount: number;
  offCount: number;
  /** What the heading picks next, from the function `lodestar next` uses. Empty where a human selects. */
  next: { id: string; title: string; wsjf: number | null; via: string }[];
  /** With no heading: how to set one. */
  hint?: string;
}

export const HEADING_HINT = `set one with \`lodestar heading set --note "..." --pillar ...\` or a \`heading:\` key in ${CONFIG_FILE}`;

const hoursBetween = (from: string, now: number) => Math.max(0, (now - Date.parse(from)) / 3600_000);
const describeHours = (h: number) => (h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`);

/**
 * Timestamps must fall inside the window. A date-only value (completed_at '2026-12-14') counts when
 * the end of that UTC day falls inside it, so with a daily log each item appears exactly once: in
 * the first log after its day ends.
 */
function withinWindow(at: string | undefined, since: number, until: number): boolean {
  if (!at) return false;
  const t = /^\d{4}-\d{2}-\d{2}$/.test(at) ? Date.parse(`${at}T23:59:59.999Z`) : Date.parse(at);
  return Number.isFinite(t) && t >= since && t <= until;
}

export function buildReport(
  input: WarInput,
  policy: Policy,
  humans: Set<string>,
  {
    days = 1,
    heading = { heading: {}, source: 'none' } as CurrentHeading,
    spend: spendNow,
    steering,
    headingUnknown,
    postIds,
  }: {
    days?: number;
    heading?: CurrentHeading;
    spend?: SpendStatus;
    steering?: Steering;
    headingUnknown?: string;
    /** Every post id on the bus (`busPostIds`), malformed records included: a post's handle is shown only when it is unique there (decision 0067). */
    postIds?: readonly string[];
  } = {},
): RepoReport {
  const now = input.now;
  const since = now - days * 24 * 3600_000;
  const opps = new Map(input.opportunities.map((o) => [o.id, o]));
  const closed = new Set(input.opportunities.filter((o) => o.status === 'done' || o.status === 'rejected').map((o) => o.id));

  const shipped = input.opportunities
    .filter((o) => o.status === 'done' && withinWindow(o.actuals?.completed_at, since, now))
    .map((o) => ({ id: o.id, title: o.title, ...(o.actuals?.pr ? { pr: o.actuals.pr } : {}) }));

  // Against the heading: a shipped item is on heading when the heading covers it, the same test
  // (`fits` or `pinned`) that makes an item pickable.
  const hasHeading = heading.source !== 'none';
  const onHeading = hasHeading ? shipped.filter((s) => pinned(heading.heading, s.id) || fits(heading.heading, opps.get(s.id)!)) : [];
  const offHeading = hasHeading ? shipped.filter((s) => !onHeading.includes(s)) : [];

  const published = input.posts
    .filter((p) => p.state === 'published' && withinWindow(p.publishedAt, since, now))
    .map((p) => ({ id: p.id, channel: p.channel, ...(p.url ? { url: p.url } : {}) }));

  const inWindow = input.events.filter((e) => Date.parse(e.at) >= since);
  const wins = inWindow.filter((e) => e.severity === 'win').map((e) => ({ title: e.title, ...(e.link ? { link: e.link } : {}) }));
  const trouble = inWindow
    .filter((e) => e.severity === 'warning' || e.severity === 'incident')
    .map((e) => ({ severity: e.severity, title: e.title, ...(e.link ? { link: e.link } : {}) }));

  // Open incidents, straight from the bus: each is listed once, first, for as long as it is open,
  // however old. The event `incident open` logged is dropped while the incident itself is listed.
  // A closed incident is over: its event is not shown as trouble and its blocker no longer needs
  // the human, whether or not its fix item ever reached main (a false alarm never does). The ones
  // closed in the period get one line of their own, with who owes the write-up.
  const incidents = openIncidents(input.incidents ?? []);
  const closedIncidents = (input.incidents ?? []).filter((i) => i.state === 'closed');
  for (const i of closedIncidents) for (let n = trouble.length - 1; n >= 0; n--) if (isIncidentEvent(i, trouble[n]!)) trouble.splice(n, 1);
  const paused = spendNow?.paused ?? false;
  const claimOn = new Map(input.claims.map((c) => [c.opp, c]));
  // Who has the fix, as the reaper sees a claim: a human's is theirs whatever its heartbeat, and a
  // stale one that carries a human decision is never released. Any other stale claim holds nothing
  // (`next` offers the item), so say that and how to take it over; `claim --steal` obeys the spend
  // pause like any pickup.
  const unreadable = new Set(input.unreadableClaims ?? []);
  const holderOf = (opp: string): string => {
    const c = claimOn.get(opp);
    // A claim the bus has but nobody can read still holds the item: it is not free to take.
    if (!c && unreadable.has(opp)) return `${opp}: its claim record cannot be read, a human repairs or removes claims/${opp}.json`;
    if (!c) return `${opp} unclaimed${paused ? ', agent pickup is paused' : ''}`;
    if (!isStaleFor(c, humans, now)) return `${opp} held by ${c.agent}`;
    const quiet = `no heartbeat for ${Math.round(hoursBetween(c.heartbeatAt, now) * 10) / 10}h`;
    if (c.humanDecision) return `${opp} held by ${c.agent} for a human decision, ${quiet}`;
    return `${opp}: the claim by ${c.agent} is stale (${quiet}), take it over with \`lodestar claim ${opp} --steal\`${paused ? ', agent pickup is paused' : ''}`;
  };
  for (const i of [...incidents].reverse()) {
    const prefix = `incident ${i.id}:`;
    for (let n = trouble.length - 1; n >= 0; n--) if (isIncidentEvent(i, trouble[n]!)) trouble.splice(n, 1);
    const fix = opps.get(i.opp)?.status === 'done' ? `${i.opp} is done, close it with \`lodestar incident close ${i.id}\`` : holderOf(i.opp);
    trouble.unshift({ severity: 'incident', title: `${prefix} the ${i.check} check failed, open for ${describeHours(hoursBetween(i.openedAt, now))} (fix ${fix})`, link: i.url });
  }

  const needsYou: RepoReport['needsYou'] = [];
  for (const m of withoutClosedIncidentAsks(openAsks(input.messages, closed, humans), closedIncidents)) {
    const firstLine = m.body.split('\n').find((l) => l.trim()) ?? '';
    needsYou.push({ what: `${m.kind}${m.opp ? ` on ${m.opp}` : ''} from ${m.from}`, detail: firstLine.slice(0, 160) });
  }
  for (const p of input.posts.filter((p) => p.state === 'queued')) {
    if (policy.checks.publish === 'auto') continue;
    const mode = policy.checks.publish === 'hold' ? `goes out after the ${policy.hold.publish}h hold unless you stop it` : 'waiting for your approval';
    // With steering on, the short handle a `post <handle>: hold` line can name (decision 0067), when it is unique.
    const name = steering?.setup.state === 'on' ? postName(p.id, postIds) : p.id;
    needsYou.push({ what: `post ${p.id}${name !== p.id ? ` (handle ${name})` : ''} to ${p.channel}`, detail: mode });
  }
  for (const o of input.opportunities.filter((o) => o.agent_mode === 'human-led' && o.status === 'selected')) {
    const when = o.due ? `due ${o.due} (${describeDays(daysUntil(o.due, now))})` : 'no due date';
    needsYou.push({ what: `${o.id} is yours (human-led)`, detail: [o.title, when, ...(o.owner ? [`owner ${o.owner}`] : [])].join(' · ') });
  }

  // Spend: the period's total beside what shipped in it, and the weekly cap. A paused project
  // goes first in needs-you, because nothing new starts there until a human acts or the week ends.
  const totals = spendBetween(input.spend ?? [], since, now + 1);
  const perShipped: Totals = {};
  if (shipped.length) for (const u of UNITS) if (totals[u]) perShipped[u] = Math.round((totals[u]! / shipped.length) * 100) / 100;
  const spend: Spend = {
    totals,
    ...(Object.keys(perShipped).length ? { perShipped } : {}),
    ...(spendNow?.cap ? { cap: describeCap(spendNow.cap) } : {}),
    ...(spendNow ? { weekSpent: spendNow.spent } : {}),
    paused: spendNow?.paused ?? false,
    ...(spendNow?.paused ? { pausedReason: spendNow.reason } : {}),
    ...(spendNow?.lift ? { lift: spendNow.lift } : {}),
  };
  if (spendNow?.paused) {
    needsYou.unshift({
      what: 'agent pickup is paused',
      detail: `${spendNow.reason}. ${spendNow.liftable ? 'Lift it with `lodestar spend resume`, raise the cap with `lodestar spend cap N`, or leave it until the week ends' : 'Agents pick up nothing until this is fixed'}`,
    });
  }

  // A pickup pause a listed login set on GitHub (decision 0050): its own state next to the spend pause.
  const steerPause = steering ? pickupPause(steering) : undefined;
  if (steerPause?.paused) needsYou.unshift({ what: 'agent pickup is paused on GitHub', detail: `${steerPause.reason}. ${steerPause.how}` });

  // Past its day and still open, whoever it belongs to: a human-led one is also in needs-you above.
  const due = dueItems(input.opportunities, now);
  for (const d of due.filter((d) => d.state === 'overdue')) {
    trouble.push({ severity: 'warning', title: `${d.id} is ${describeDays(d.daysLeft)} (due ${d.due}${d.owner ? `, owner ${d.owner}` : ''})` });
  }

  // Channels: a planned one waits on the human's sign-up, a troubled one is something to watch.
  // The warning event `channels check` logged when a channel turned is dropped while the channel
  // itself is listed, so the same trouble is not shown twice.
  const channels = input.channels ?? [];
  for (const c of channels.filter((c) => c.status === 'planned')) {
    needsYou.push({ what: `channel ${c.id} is prepared (${c.platform})`, detail: `sign up and authorize, then mark it ready. Steps: ${kitPath(c.id)} (\`lodestar channels kit ${c.id}\` writes it)` });
  }
  const troubled = channels.filter((c) => c.health.level === 'trouble');
  for (const c of troubled) {
    const prefix = `channel ${c.id}:`;
    for (let i = trouble.length - 1; i >= 0; i--) if (trouble[i]!.severity === 'warning' && trouble[i]!.title.startsWith(prefix)) trouble.splice(i, 1);
    trouble.push({ severity: 'warning', title: `${prefix} ${c.health.reasons.join('; ')}`, ...(c.url ? { link: c.url } : {}) });
  }

  // Signals: a flagged one is something to watch. As with channels, the warning event that
  // `signal record` logged when it turned is dropped while the signal itself is listed.
  const signals = input.signals ?? [];
  for (const v of signals.filter((v) => v.flags.length)) {
    const prefix = `signal ${v.name}:`;
    for (let i = trouble.length - 1; i >= 0; i--) if (trouble[i]!.severity === 'warning' && trouble[i]!.title.startsWith(prefix)) trouble.splice(i, 1);
    trouble.push({ severity: 'warning', title: flagTitle(v) });
  }
  // A quiet one too: its last value is old, however healthy it looks. Nothing logs an event for it.
  for (const v of signals.filter((v) => v.quiet)) trouble.push({ severity: 'warning', title: quietTitle(v) });

  const inProgress = input.claims.map((c) => ({
    opp: c.opp,
    title: opps.get(c.opp)?.title ?? '',
    agent: c.agent,
    heartbeatHoursAgo: Math.round(hoursBetween(c.heartbeatAt, now) * 10) / 10,
    // A human's claim is never stale (decision 0043): people do not heartbeat.
    stale: isStaleFor(c, humans, now),
  }));
  for (const c of inProgress.filter((c) => c.stale)) trouble.push({ severity: 'warning', title: `claim on ${c.opp} by ${c.agent} is stale (no heartbeat for ${c.heartbeatHoursAgo}h)` });

  // Same rule as the review gate and the Observatory: only the current head's reviews by someone
  // other than the author or the claim holder count, and any request-changes blocks.
  const holder = new Map(input.claims.map((c) => [c.opp, c.agent]));
  const openPrs = input.prs.map((p) => {
    // gateOf keeps such a PR pending; no item and no bus path is shown (decision 0021).
    if (!p.request) return { pr: p.pr, state: 'waiting for review (review request unreadable)' };
    const authors = [p.request.author, ...(p.request.opp && holder.get(p.request.opp) ? [holder.get(p.request.opp)!] : [])];
    // As `review status` decides (gateOf): an unreadable review record keeps an approval pending.
    // Only a count is shown, never a path (decision 0021: nothing about where a project lives).
    const unreadable = p.unreadable ?? [];
    const evaluated = p.head ? evaluate(p.request, p.reviews, p.head, authors) : null;
    const gate = evaluated ? withUnreadable(evaluated, p.request.pr, unreadable) : null;
    const held = evaluated?.state === 'success' && gate?.state === 'pending';
    const state = !gate
      ? 'head unknown'
      : gate.state === 'success'
        ? 'approved, ready to merge'
        : gate.state === 'failure'
          ? 'changes requested'
          : held
            ? `waiting for review (${unreadable.length} review record(s) unreadable)`
            : 'waiting for review';
    return { pr: p.request.pr, ...(p.request.opp ? { opp: p.request.opp } : {}), state };
  });

  // What `lodestar next` offers. Where a human selects and nothing selected is ready, the best
  // scored ones instead, so a human can see what to select.
  // A heading that can't be read from GitHub selects nothing (decision 0050), as in `lodestar next`.
  const selectAuto = policy.checks.select === 'auto' && !headingUnknown;
  // As `next` reads claims (`claimsHeld`): an unreadable claim still holds its item, so it is not offered.
  const held = [...input.claims, ...[...unreadable].filter((opp) => !claimOn.has(opp)).map((opp) => ({ opp, agent: UNREADABLE_HOLDER, branch: '', claimedAt: new Date(now).toISOString(), heartbeatAt: new Date(now).toISOString() }))];
  const offered = nextReady(input.opportunities, held, { limit: 3, now, selectAuto, heading: heading.heading, incidents, humans });
  const ready = offered.length || selectAuto ? offered : nextReady(input.opportunities, held, { limit: 3, now, any: true, incidents, humans });
  const nextUp = ready.map((r) => ({ id: r.opp.id, title: r.opp.title, wsjf: r.wsjf, selected: r.opp.status === 'selected', via: r.via }));
  // The heading's own picks, in `lodestar next` order, past any items a human selected outright.
  const headingNext = selectAuto
    ? nextReady(input.opportunities, held, { limit: Infinity, now, selectAuto, heading: heading.heading, humans })
        .filter((r) => r.via === 'pinned' || r.via === 'heading')
        .slice(0, 3)
        .map((r) => ({ id: r.opp.id, title: r.opp.title, wsjf: r.wsjf, via: r.via }))
    : [];
  const course: Course = {
    set: hasHeading || !!headingUnknown,
    line: headingUnknown ? `unknown (${headingUnknown}); it selects nothing until it can be read` : describeHeading(heading).replace(/^heading: /, ''),
    ...(heading.heading.note ? { note: heading.heading.note } : {}),
    source: heading.source,
    ...(heading.setBy ? { setBy: heading.setBy } : {}),
    ...(heading.setAt ? { setAt: heading.setAt } : {}),
    selects: selectAuto,
    onHeading,
    offHeading,
    onCount: onHeading.length,
    offCount: offHeading.length,
    next: headingNext,
    ...(hasHeading ? {} : { hint: HEADING_HINT }),
  };

  return {
    source: input.source,
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    level: policy.level,
    publish: policy.checks.publish,
    select: policy.checks.select,
    ...(selectAuto ? { heading: describeHeading(heading) } : {}),
    course,
    shipped,
    published,
    wins,
    needsYou,
    inProgress,
    openPrs,
    trouble,
    closedIncidents: closedIncidents
      .filter((i) => withinWindow(i.closedAt, since, now))
      .map((i) => ({ id: i.id, check: i.check, resolution: resolutionLine(i), closedBy: i.closedBy ?? '', writeup: i.writeup ?? '', owner: i.owner ?? '', due: i.due ?? '' })),
    due,
    nextUp,
    channels,
    signals,
    spend,
    ...(steering
      ? (() => {
          const plans = [...new Set(openAsks(input.messages, closed, humans).filter((m) => m.kind === 'decision-request' && m.opp && /^OPP-\d{4,}$/.test(m.opp)).map((m) => m.opp!))];
          const footer = steerFooter(steering, { posts: input.posts, ...(postIds ? { postIds } : {}), plans, heading: heading.heading, paused: !!steerPause?.paused, since, until: now });
          return footer ? { steer: footer } : {};
        })()
      : {}),
    warnings: input.warnings.map((w) => w.split('\n')[0]!.trim()),
  };
}

const HEALTH_MARK: Record<string, string> = { ok: 'ok', watch: 'watch', trouble: 'TROUBLE', unknown: 'not read' };

/** One line per channel: who it is, how it is doing, the numbers we have, and why when it is not ok. */
function channelLine(c: ChannelView): string {
  const who = `${c.platform}${c.handle ? ` @${c.handle}` : ''} (${c.id})`;
  if (c.status === 'planned') return `${who}: planned, waiting for sign-up`;
  if (c.status === 'paused') return `${who}: paused`;
  const delta = c.followersDelta === undefined ? '' : ` (${c.followersDelta > 0 ? '+' : ''}${c.followersDelta} in 7 days)`;
  const numbers = [
    c.followers !== undefined ? `${c.followers} followers${delta}` : '',
    c.engagementRate !== undefined ? `${(c.engagementRate * 100).toFixed(1)}% engagement` : '',
    c.mentions !== undefined ? `${c.mentions} mentions` : '',
    c.repliesWaiting !== undefined ? `${c.repliesWaiting} replies waiting` : '',
  ].filter(Boolean);
  const why = c.health.reasons.length ? `: ${c.health.reasons.join('; ')}` : '';
  return `${who}: ${HEALTH_MARK[c.health.level] ?? c.health.level}${why}${numbers.length ? ` · ${numbers.join(', ')}${c.adapter === 'mock' ? ' (mock data)' : ''}` : ''}`;
}

const ids = (items: { id: string; title: string }[]) => items.map((i) => `${i.id} ${i.title}`).join('; ');

/** The heading section: the heading, what shipped on and off it, and what it picks next. One line when none is set. */
function courseLines(c: Course, level: string): string[] {
  if (!c.set) return [`- No heading is set, so every ready item fits: ${c.hint ?? HEADING_HINT}`];
  const picks = !c.selects
    ? `a human selects work at level ${level}, so the heading does not pick yet`
    : c.next.length
      ? c.next.map((n) => `${n.id} ${n.title}${n.wsjf !== null ? ` (WSJF ${n.wsjf.toFixed(1)})` : ''}`).join('; ')
      : 'nothing ready fits it';
  return [
    `- Course: ${c.line}`,
    `- Shipped: ${c.onCount} on heading, ${c.offCount} off heading`,
    ...(c.onCount ? [`- On heading: ${ids(c.onHeading)}`] : []),
    ...(c.offCount ? [`- Off heading: ${ids(c.offHeading)}`] : []),
    `- Picks next: ${picks}`,
  ];
}

/** The log's footer (decision 0050): what was steered, then the reply commands that apply today. */
function steerLines(f: SteerFooter): string[] {
  const steered = f.steered.length ? [`- Steered since the last log: ${f.steered.join('; ')}`] : [];
  if (f.note) return ['**Steering by reply**', ...steered, `- ${f.note}`];
  return [`**Reply on #${f.issue} to steer**`, ...steered, ...f.commands.map((c) => `- \`${c}\``), ...(f.more ? [`- ${f.more}`] : [])];
}

/** The spend section: the period's cost beside what shipped, the week against the cap, and the pause. */
function spendLines(s: Spend, shipped: number): string[] {
  const any = Object.keys(s.totals).length > 0;
  const per = s.perShipped ? ` · ${describeTotals(s.perShipped)} per shipped item (${shipped} shipped)` : any ? ' · nothing shipped to set it against' : '';
  return [
    any ? `- ${describeTotals(s.totals)} this period${per}` : '- No spend recorded this period (`lodestar spend record` logs what a run cost)',
    ...(s.cap ? [`- This week: ${describeTotals(s.weekSpent ?? {})} of the ${s.cap} cap`] : []),
    ...(s.lift ? [`- Pause lifted by ${s.lift.by} at ${s.lift.at}; ${describeTotals(s.lift.spentSince)} spent since`] : []),
    ...(s.paused ? [`- Pickup is PAUSED: ${(s.pausedReason ?? '').replace(/^pickup is paused: /, '')}`] : []),
  ];
}

/**
 * One line of the text report as written out: hidden characters as tokens and a line break inside
 * a field as `␊` (`visible`, decision 0074), so nothing read from the bus acts on a terminal and no
 * field starts a line or a section of its own. Every line `renderReport` builds from a report goes
 * through here once, before the lines are joined.
 */
const shown = (line: string) => visible(line);

const list = <T>(items: T[], line: (t: T) => string, empty: string) => (items.length ? items.map((i) => shown(`- ${line(i)}`)).join('\n') : `- ${empty}`);

/** Warnings that are fixed text plus a count or a bus directory: they can carry nothing of where a project lives. */
const PLAIN_WARNINGS = [
  /^matrix has \d+ invalid file\(s\); run `lodestar validate`$/,
  /^\d+ malformed record\(s\) under [a-z-]+\/ skipped$/,
  /^review records for PR #\d+ are malformed; skipped$/,
  /^\d+ spend record\(s\) on the bus cannot be read and are not counted$/,
];

/**
 * The warnings of a project that came from the portfolio index (decision 0021). A read that fails
 * quotes what it tried to read: a git error names the remote URL, a file error the path. So nothing
 * of the original text survives unless the whole warning matches a fixed form; every other warning
 * becomes a status with no detail. The report then says that something is wrong, never where the
 * project lives.
 */
export function indexSafeWarnings(warnings: string[]): string[] {
  const safe = warnings.map((w) => {
    const line = w.split('\n')[0]!.trim();
    if (PLAIN_WARNINGS.some((re) => re.test(line))) return line;
    if (line.startsWith('bus unreachable')) return 'bus unreachable';
    if (line.startsWith('could not list open PRs')) return 'open PRs could not be listed';
    if (line.startsWith('reliability platform unavailable')) return 'reliability platform unavailable';
    return 'a setting or record could not be read';
  });
  return [...new Set(safe)];
}

/** Markdown, written to be read on a phone: what shipped, what needs you, then the rest. */
export function renderReport(reports: RepoReport[], { days = 1 } = {}): string {
  const title = days >= 7 ? `Weekly report (last ${days} days)` : days === 1 ? 'Morning log (last 24 hours)' : `Report (last ${days} days)`;
  const totals = {
    shipped: reports.reduce((n, r) => n + r.shipped.length, 0),
    needs: reports.reduce((n, r) => n + r.needsYou.length, 0),
    trouble: reports.reduce((n, r) => n + r.trouble.length, 0),
  };
  const head = [
    `# ${title}`,
    '',
    `${totals.shipped} shipped · ${totals.needs} need you · ${totals.trouble} to watch · ${reports.length} project${reports.length === 1 ? '' : 's'}`,
  ];
  const body = reports.map((r) =>
    [
      shown(`## ${r.source}`),
      shown(`Automation level: ${r.level} (publish: ${r.publish})`),
      '',
      '**Heading**',
      ...courseLines(r.course, r.level).map(shown),
      '',
      '**Needs you**',
      list(r.needsYou, (n) => `${n.what}: ${n.detail}`, 'nothing'),
      '',
      '**Spend**',
      ...spendLines(r.spend, r.shipped.length).map(shown),
      ...(r.due.length ? ['', '**Due dates**', list(r.due, (d) => `${d.id} ${d.title}: due ${d.due} (${describeDays(d.daysLeft)})${d.owner ? `, owner ${d.owner}` : ''}`, '')] : []),
      '',
      '**Shipped**',
      list([...r.shipped.map((s) => `${s.id} ${s.title}${s.pr ? ` (${s.pr})` : ''}`), ...r.published.map((p) => `post ${p.id} on ${p.channel}${p.url ? ` (${p.url})` : ''}`), ...r.wins.map((w) => w.title + (w.link ? ` (${w.link})` : ''))], (s) => s, 'nothing yet'),
      '',
      '**In progress**',
      list(r.inProgress, (c) => `${c.opp} ${c.title}: ${c.agent}, heartbeat ${c.heartbeatHoursAgo}h ago${c.stale ? ' (stale)' : ''}`, 'no active claims'),
      ...(r.openPrs.length ? ['', '**Open PRs**', list(r.openPrs, (p) => `#${p.pr}${p.opp ? ` (${p.opp})` : ''}: ${p.state}`, '')] : []),
      ...(r.channels.length ? ['', '**Channels**', list(r.channels, channelLine, '')] : []),
      ...(r.signals.length ? ['', '**Signals**', list(r.signals, signalLine, '')] : []),
      '',
      '**To watch**',
      list(r.trouble, (t) => `${t.severity}: ${t.title}${t.link ? ` (${t.link})` : ''}`, 'nothing'),
      ...(r.closedIncidents.length
        ? ['', '**Incidents closed**', list(r.closedIncidents, (i) => `${i.id}: the ${i.check} check, closed by ${i.closedBy}: ${i.resolution} (write-up ${i.writeup}, owner ${i.owner}, due ${i.due})`, '')]
        : []),
      '',
      '**Next up**',
      list(r.nextUp, (n) => `${n.id} ${n.title}${n.wsjf !== null ? ` (WSJF ${n.wsjf.toFixed(1)})` : ''}${n.via === 'any' ? ' (not selected yet)' : n.via === 'incident' ? ' (fixes an open incident)' : ''}`, r.heading ? 'nothing ready fits the heading' : 'nothing is ready'),
      ...(r.steer ? ['', ...steerLines(r.steer).map(shown)] : []),
      ...(r.warnings.length ? ['', shown(`_Warnings: ${r.warnings.join('; ')}_`)] : []),
    ].join('\n'),
  );
  return [...head, '', ...body.flatMap((b) => [b, ''])].join('\n').trimEnd() + '\n';
}
