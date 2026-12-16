/**
 * The demo world: a simulated quarter across all four theaters, so the Observatory is alive before
 * real business, community and social agents exist. It is fiction from end to end (every company,
 * channel and agent below is made up) and the page labels it DEMO.
 *
 * Commands given in demo mode change this world in memory only, using the same gate rules as the
 * live bus (posts.ts transitions, review.ts evaluate), and the simulated agents react to them.
 */
import type { AgentRecord, Agent } from '../bus/agents.ts';
import type { Claim } from '../bus/claims.ts';
import type { Kind, Message } from '../bus/messages.ts';
import type { OpsEvent, Severity as EventSeverity } from '../bus/events.ts';
import type { ChannelView } from '../channels/types.ts';
import { decideTransition, publishTransition, type QueuedPost } from '../bus/posts.ts';
import { branchFor } from '../bus/claims.ts';
import { evaluate, type Review, type ReviewRequest } from '../review/review.ts';
import type { Opportunity, Theater } from '../matrix/schema.ts';
import { CommandError, decisionBody, need, optional, orderBody, recipients, type Commander, type CommandResult } from './commands.ts';
import type { Portfolio, StarState } from './project.ts';
import type { PublishConfig } from '../publish/config.ts';
import type { AppStatus, CommandName, PrState, WarInput } from './types.ts';

const HOUR = 3600_000;

/** Small seeded PRNG (mulberry32) so tests and screenshots are reproducible. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Seed = [id: string, theater: Theater, title: string, status: Opportunity['status'], mode: Opportunity['agent_mode'], scores: [number, number, number, number, number] | null, deps: string[]];

const SEEDS: Seed[] = [
  ['OPP-0101', 'business', 'Close the pilot with Northwind Freight (fictional)', 'selected', 'agent+review', [9, 8, 5, 7, 5], []],
  ['OPP-0102', 'business', 'Invoice automation for consulting retainers', 'scored', 'autonomous', [6, 4, 4, 9, 3], []],
  ['OPP-0103', 'business', 'Pricing page experiment: annual vs monthly', 'scored', 'agent+review', [7, 5, 2, 8, 3], ['OPP-0101']],
  ['OPP-0104', 'business', 'Weekly revenue and pipeline digest', 'done', 'autonomous', [5, 3, 3, 9, 2], []],
  ['OPP-0111', 'platform', 'Agent runtime harness (Agent SDK + MCP)', 'selected', 'agent+review', [8, 6, 6, 6, 8], []],
  ['OPP-0112', 'platform', 'Stale-claim reaper and bus hygiene', 'selected', 'autonomous', [5, 4, 7, 9, 3], []],
  ['OPP-0113', 'platform', 'Discovery: GitHub read-only connector', 'scored', 'autonomous', [7, 5, 4, 7, 5], ['OPP-0111']],
  ['OPP-0114', 'platform', 'Existing Systems report v0', 'scored', 'agent+review', [8, 4, 6, 5, 8], ['OPP-0113']],
  ['OPP-0115', 'platform', 'Review gate and lodestar-review skill', 'done', 'agent+review', [8, 7, 8, 8, 5], []],
  ['OPP-0121', 'communities', 'Discord onboarding flow for new members', 'selected', 'autonomous', [6, 5, 3, 8, 3], []],
  ['OPP-0122', 'communities', "Monthly builders' AMA: agenda and recap", 'scored', 'agent+review', [5, 6, 2, 9, 2], []],
  ['OPP-0123', 'communities', 'Moderation triage agent', 'scored', 'agent+review', [6, 3, 7, 6, 5], ['OPP-0111']],
  ['OPP-0124', 'communities', 'Community health score', 'candidate', 'autonomous', null, ['OPP-0123']],
  ['OPP-0131', 'social', 'Launch thread for the Observatory', 'selected', 'agent+review', [7, 8, 2, 9, 2], []],
  ['OPP-0132', 'social', 'Daily build-in-public posts from merged PRs', 'scored', 'autonomous', [6, 5, 2, 8, 3], []],
  ['OPP-0133', 'social', 'Turn decision records into explainer posts', 'scored', 'autonomous', [4, 2, 2, 9, 2], ['OPP-0132']],
  ['OPP-0134', 'social', 'Newsletter: December recap', 'done', 'autonomous', [4, 5, 1, 9, 2], []],
];

type AgentSeed = [id: string, role: AgentRecord['role'], note: string, holds: string | null, lastSeenHoursAgo: number];
const AGENTS: AgentSeed[] = [
  ['human', 'human', 'watching from the Observatory', null, 0],
  ['builder-a1f0', 'builder', 'platform engineer', 'OPP-0111', 0.2],
  ['builder-b7c2', 'builder', 'sales ops', 'OPP-0101', 0.5],
  ['builder-c3d9', 'builder', 'community steward', 'OPP-0121', 0.1],
  ['herald-e4a1', 'builder', 'social herald: drafts and queues posts', 'OPP-0131', 0.3],
  ['buddy-f5b6', 'buddy', 'Opportunity Buddy: intake and scoring', null, 0.4],
  ['reviewer-0a7e', 'reviewer', 'independent reviewer', null, 0.6],
  ['scout-9d21', 'builder', 'idle, waiting for work', null, 1.2],
  ['builder-77ee', 'builder', 'went quiet mid-task', 'OPP-0112', 30],
];

const CHANNELS = ['linkedin', 'x', 'bluesky', 'discord:#announcements', 'newsletter'];
/** What each demo channel's posts are, so the publish gate shows a kind. */
const KIND_OF: Record<string, string> = { linkedin: 'carousel', x: 'thread', bluesky: 'post', 'discord:#announcements': 'announcement', newsletter: 'email' };
/** The demo project's publish settings: an agent other than the author must pass the legal gate. */
const DEMO_PUBLISH: PublishConfig = { legal: { gate: 'agent', humanKinds: [] }, holdHours: {}, adapters: {} };
const POST_LINES = [
  'Agents claim work by pushing a file to a git branch. Two agents race, git picks one. No server. Here is how the claim race works →',
  'Today an agent tried to ship with a red booking journey. The release gate said no. That is the whole point.',
  'We put every agent, gate and message on one map. Think star chart, not Jira board. Screenshots inside.',
  'New in Lodestar: a publish gate. Agents draft, a human approves, then it goes out. No surprise posts.',
  'Office hours this Thursday: bring an agent workflow that keeps breaking and we will map its gates live.',
  "December recap: 6 items shipped, 2 reviewers, 0 merges without an independent approval.",
];
const CHATTER: [Kind, string][] = [
  ['question', 'Is the connector page in scope for this item, or a follow-up?'],
  ['answer', 'Follow-up. I created a candidate for it so this PR stays narrow.'],
  ['fyi', 'Pushed a fix for the flaky claim-race test; heartbeat sent.'],
  ['handoff', 'Releasing my claim mid-way: branch has the schema and tests, UI not started.'],
  ['question', 'Which Discord role should new members land in after onboarding?'],
  ['fyi', 'Pipeline digest is out: 3 qualified leads this week, 1 stalled at legal.'],
  ['answer', 'Members role, then the bot DMs the welcome guide.'],
  ['blocker', 'Need API access to the CRM sandbox before I can test the invoice flow.'],
];
const WINS: [Theater, EventSeverity, string][] = [
  ['business', 'win', 'Northwind Freight (fictional) moved the pilot to legal review'],
  ['business', 'info', 'Invoice draft generated for 3 retainers'],
  ['business', 'warning', 'Two invoices are 30 days overdue'],
  ['communities', 'win', '14 new members completed onboarding today'],
  ['communities', 'warning', 'Spam wave in #general: 9 messages held for moderation'],
  ['communities', 'info', 'AMA agenda drafted from the top 5 forum questions'],
  ['social', 'win', 'Launch thread passed 10k impressions'],
  ['social', 'info', 'Scheduled 3 posts for next week, all waiting at the publish gate'],
  ['platform', 'info', 'CI green on main after the bus hygiene merge'],
  ['platform', 'warning', 'Bus history passed 5,000 commits; pruning is due'],
];

/**
 * The rest of the demo sky: made-up ventures and projects around the demo project, so the zoomable
 * sky has somewhere to go. [venture, [project, state, score, open, done, needsYou, agents, note][]]
 */
type SkySeed = [name: string, state: StarState, score: number, open: number, done: number, needsYou: number, agents: number, note: string, cats: [string, string, number, number][]];
const SKY: [venture: string, projects: SkySeed[]][] = [
  ['Polaris Collective', [
    ['Quillmark', 'steady', 92, 7, 21, 0, 3, 'docs-as-code publishing', [['Product', '#338ced', 4, 12], ['Docs', '#9887ef', 2, 7], ['Growth', '#e76624', 1, 2]]],
  ]],
  ['Tidewater Studio', [
    ['Harbor Bikes', 'strained', 48, 11, 9, 2, 2, 'bike rental bookings; release blocked', [['Booking', '#4fc3d9', 5, 4], ['Payments', '#d9b45a', 3, 3], ['Support', '#00a888', 3, 2]]],
    ['Ledgerleaf', 'steady', 88, 5, 30, 0, 2, 'bookkeeping for freelancers', [['Ledger', '#8fbf4d', 2, 14], ['Invoices', '#e0875f', 2, 11], ['Onboarding', '#e24d8b', 1, 5]]],
    ['Paper Lantern', 'busy', 67, 9, 4, 1, 4, 'event invitations, pre-launch', [['Product', '#338ced', 5, 3], ['Launch', '#e24d8b', 3, 1], ['Partners', '#e76624', 1, 0]]],
  ]],
  ['Juniper & Vale', [
    ['Saltmarsh CRM', 'busy', 71, 14, 17, 1, 5, 'client pipeline for a small agency', [['Pipeline', '#6f8fe8', 6, 8], ['Reporting', '#c46bd6', 4, 5], ['Integrations', '#4fc3d9', 4, 4]]],
    ['Cinder Docs', 'dormant', 60, 3, 12, 0, 0, 'paused until the next quarter', [['Product', '#338ced', 2, 9], ['Content', '#d96b8f', 1, 3]]],
  ]],
];
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const DEMO_PORTFOLIO: Portfolio = {
  ventures: SKY.map(([venture, projects]) => ({
    id: slug(venture),
    name: `${venture} (fictional)`,
    projects: projects.map(([name, state, score, open, done, needsYou, agents, note, cats]) => ({
      id: slug(name),
      name,
      state,
      score,
      open,
      done,
      needsYou,
      agents,
      note,
      categories: cats.map(([n, color, o, d]) => ({ id: slug(n), name: n, color, open: o, done: d })),
    })),
  })),
};

export class DemoWorld implements Commander {
  readonly me: Agent = { id: 'human', role: 'human' };
  now: number;
  private rand: () => number;
  private seq = 0;
  opportunities: Opportunity[];
  agents: AgentRecord[];
  claims: Claim[];
  messages: Message[] = [];
  events: OpsEvent[] = [];
  posts: QueuedPost[] = [];
  prs: (PrState & { request: ReviewRequest; merged?: boolean })[] = [];
  apps: AppStatus[];
  /** Reactions the simulated agents owe the human, run on the next ticks. */
  private pending: (() => void)[] = [];

  constructor({ seed = 7, now = Date.now() }: { seed?: number; now?: number } = {}) {
    this.now = now;
    this.rand = rng(seed);
    const iso = (h: number) => new Date(now - h * HOUR).toISOString();
    this.opportunities = SEEDS.map(([id, theater, title, status, mode, s, deps]) => ({
      id,
      title,
      theater,
      type: 'build' as const,
      pillar: 'risks-opportunities' as const,
      status,
      summary: `Demo item in the ${theater} theater. ${title}.`,
      source: ['demo'],
      ...(s ? { scores: { value: s[0], time_criticality: s[1], risk_reduction: s[2], feasibility: s[3], effort: s[4], toil_hours_per_week: 0 } } : {}),
      depends_on: deps,
      agent_mode: mode,
      acceptance: status === 'candidate' ? [] : ['demo'],
      ...(status === 'done' ? { actuals: { effort: s?.[4] ?? 2, completed_at: iso(72) } } : {}),
    }));
    this.agents = AGENTS.map(([id, role, note, , ago]) => ({ id, role, note, startedAt: iso(ago + 6), lastSeenAt: iso(ago), readCursor: null }));
    this.claims = AGENTS.filter((a) => a[3]).map(([id, , , opp, ago]) => ({
      opp: opp!,
      agent: id,
      branch: branchFor(opp!, this.opportunities.find((o) => o.id === opp)!.title),
      claimedAt: iso(ago + 3),
      heartbeatAt: iso(ago),
    }));

    // A short history so the ledger and couriers have something to replay.
    const back = (h: number, from: string, to: string[], kind: Kind, body: string, opp?: string, replyTo?: string) =>
      this.push({ from, to, kind, body, opp, replyTo }, now - h * HOUR);
    back(5, 'buddy-f5b6', ['all'], 'fyi', 'Scored 6 new items from Friday intake: 2 business, 2 communities, 2 social.');
    back(4.5, 'builder-a1f0', ['human'], 'decision-request', 'Plan for OPP-0111: run agents with the Agent SDK inside the runner, MCP for every connector, one sandbox per claim. Approve?', 'OPP-0111');
    const d = this.messages.at(-1)!;
    back(4.2, 'human', ['builder-a1f0'], 'decision', 'Approved. Go ahead.', 'OPP-0111', d.id);
    back(3, 'builder-c3d9', ['builder-a1f0'], 'question', 'Can the moderation triage agent reuse your sandbox pattern?', 'OPP-0121');
    back(2.8, 'builder-a1f0', ['builder-c3d9'], 'answer', 'Yes: one sandbox per claim, same harness. I will expose it as a skill.', 'OPP-0121');
    back(2, 'herald-e4a1', ['human'], 'decision-request', 'Plan for OPP-0131: a 5-post thread on LinkedIn and X, one screenshot per gate, launch Tuesday 9am. Approve?', 'OPP-0131');
    back(1.5, 'builder-b7c2', ['human'], 'question', 'Northwind (fictional) asked for SSO in the pilot. Offer it, or keep the pilot scope fixed?', 'OPP-0101');
    back(1, 'builder-a1f0', ['reviewer'], 'review', 'Review requested for PR #41 on opp/OPP-0111-agent-runtime-harness. Use the lodestar-review skill.', 'OPP-0111');
    back(0.6, 'reviewer-0a7e', ['builder-a1f0', 'human'], 'review', 'PR #41 @ 9f3c2a1: **approve** (0 blocking)\n\nHarness is isolated per claim; tests cover the sandbox teardown.', 'OPP-0111');

    const head41 = '9f3c2a1e5b7d4c3a2b1f0e9d8c7b6a5f4e3d2c1b';
    this.prs.push({
      pr: 41,
      request: { pr: 41, author: 'builder-a1f0', branch: 'opp/OPP-0111-agent-runtime-harness', opp: 'OPP-0111', at: iso(1) },
      reviews: [{ pr: 41, sha: head41, reviewer: 'reviewer-0a7e', verdict: 'approve', blocking: 0, at: iso(0.6), body: 'Looks good.' }],
      head: head41,
    });
    this.prs.push({
      pr: 43,
      request: { pr: 43, author: 'builder-c3d9', branch: 'opp/OPP-0121-discord-onboarding-flow', opp: 'OPP-0121', at: iso(0.4) },
      reviews: [],
      head: 'c0ffee1234567890abcdef1234567890abcdef12',
    });

    this.posts.push({
      id: this.id(now - 0.8 * HOUR, 'herald-e4a1'),
      author: 'herald-e4a1',
      theater: 'social',
      channel: 'linkedin',
      kind: 'carousel',
      body: POST_LINES[2]!,
      opp: 'OPP-0131',
      state: 'queued',
      queuedAt: iso(0.8),
      legal: { verdict: 'pass', by: 'reviewer-0a7e', at: iso(0.5) },
    });
    this.posts.push({
      id: this.id(now - 0.3 * HOUR, 'builder-c3d9'),
      author: 'builder-c3d9',
      theater: 'communities',
      channel: 'discord:#announcements',
      kind: 'announcement',
      body: POST_LINES[4]!,
      opp: 'OPP-0122',
      state: 'queued',
      queuedAt: iso(0.3),
    });
    this.posts.push({
      id: this.id(now - 0.25 * HOUR, 'herald-e4a1'),
      author: 'herald-e4a1',
      theater: 'social',
      channel: 'x',
      kind: 'thread',
      body: POST_LINES[5]!,
      opp: 'OPP-0131',
      state: 'queued',
      queuedAt: iso(0.25),
      legal: { verdict: 'fail', by: 'reviewer-0a7e', at: iso(0.1), note: 'names a reviewer count we cannot verify yet' },
    });
    for (const [h, [t, sev, title]] of [[6, WINS[0]!], [3.5, WINS[3]!], [2.2, WINS[4]!], [1.2, WINS[6]!]] as const) {
      this.events.push({ id: this.id(now - h * HOUR, 'demo'), from: this.ownerOf(t), theater: t, severity: sev, title, at: new Date(now - h * HOUR).toISOString() });
    }
    this.events.push({ id: this.id(now - 0.2 * HOUR, 'demo'), from: 'builder-c3d9', theater: 'communities', severity: 'incident', title: 'Raid in #general: 40 spam accounts joined in 5 minutes', detail: 'Slow mode is on. Ban list drafted, waiting for a human to confirm.', at: new Date(now - 0.2 * HOUR).toISOString() });

    this.apps = [
      { app: 'harborbikes', name: 'Harbor Bikes (sample)', slo: 91.7, target: 99, counts: { green: 9, amber: 0, red: 1, grey: 2 }, blocking: [{ id: 'j.no-double-booking', title: 'A booked bike cannot be booked twice', status: 'red', why: 'second booking for the same bike and day returned 201' }], lastRelease: { at: iso(0.7), verdict: 'refused', version: '1.4.1', who: 'builder-a1f0' }, lockedBy: null, canShip: true },
      { app: 'ledgerleaf', name: 'Ledgerleaf (sample)', slo: 100, target: 99, counts: { green: 8, amber: 0, red: 0, grey: 2 }, blocking: [], lastRelease: { at: iso(20), verdict: 'published', version: '2.2.0', who: 'builder-b7c2' }, lockedBy: null, canShip: true },
    ];
  }

  private id(at: number, who: string) {
    return `${new Date(at).toISOString().replace(/[-:.]/g, '')}-${who}-${(this.seq++).toString(16).padStart(4, '0')}`;
  }

  private ownerOf(t: Theater): string {
    return { business: 'builder-b7c2', platform: 'builder-a1f0', communities: 'builder-c3d9', social: 'herald-e4a1' }[t];
  }

  private push(m: Omit<Message, 'id' | 'at'>, at = this.now): Message {
    const msg: Message = { ...m, id: this.id(at, m.from), at: new Date(at).toISOString() };
    if (!msg.opp) delete msg.opp;
    if (!msg.replyTo) delete msg.replyTo;
    this.messages.push(msg);
    this.messages.sort((a, b) => a.at.localeCompare(b.at));
    const agent = this.agents.find((a) => a.id === m.from);
    if (agent && agent.lastSeenAt < msg.at) agent.lastSeenAt = msg.at;
    return msg;
  }

  private pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.rand() * xs.length)]!;
  }

  input(): WarInput {
    return {
      mode: 'demo',
      source: 'demo quarter (fictional)',
      project: { name: 'Lodestar (demo)', venture: 'Polaris Collective (fictional)' },
      portfolio: DEMO_PORTFOLIO,
      now: this.now,
      me: this.me,
      opportunities: this.opportunities,
      agents: this.agents,
      claims: this.claims,
      messages: this.messages,
      events: this.events,
      posts: this.posts,
      channels: demoChannels(this.now),
      prs: this.prs.filter((p) => !p.merged),
      apps: this.apps,
      publish: DEMO_PUBLISH,
      humans: ['human'],
      warnings: [],
    };
  }

  /** Advance the simulation by `ms`: owed reactions first, then some ambient activity. */
  tick(ms = 4000): void {
    this.now += ms;
    const owed = this.pending.splice(0, 2);
    for (const f of owed) f();
    const roll = this.rand();
    const workers = this.agents.filter((a) => a.role !== 'human' && a.id !== 'builder-77ee');
    if (roll < 0.35) {
      const [kind, body] = this.pick(CHATTER);
      const from = this.pick(workers);
      const to = this.pick(workers.filter((a) => a.id !== from.id));
      const held = this.claims.find((c) => c.agent === from.id)?.opp;
      this.push({ from: from.id, to: [kind === 'blocker' ? 'human' : to.id], kind, body, opp: held });
    } else if (roll < 0.55) {
      const [theater, severity, title] = this.pick(WINS);
      this.events.push({ id: this.id(this.now, 'demo'), from: this.ownerOf(theater), theater, severity, title, at: new Date(this.now).toISOString() });
    } else if (roll < 0.6 && this.posts.filter((p) => p.state === 'queued').length < 5) {
      const author = this.rand() < 0.7 ? 'herald-e4a1' : 'builder-c3d9';
      this.posts.push({
        id: this.id(this.now, author),
        author,
        theater: author === 'herald-e4a1' ? 'social' : 'communities',
        channel: author === 'herald-e4a1' ? this.pick(CHANNELS.slice(0, 3)) : 'discord:#announcements',
        body: this.pick(POST_LINES),
        opp: author === 'herald-e4a1' ? 'OPP-0132' : 'OPP-0122',
        state: 'queued',
        queuedAt: new Date(this.now).toISOString(),
      });
      const added = this.posts.at(-1)!;
      added.kind = KIND_OF[added.channel] ?? 'post';
    } else if (roll < 0.8) {
      // heartbeats keep live claims alive (but not the one that went quiet)
      for (const c of this.claims) if (c.agent !== 'builder-77ee') c.heartbeatAt = new Date(this.now).toISOString();
      const pr = this.prs.find((p) => !p.merged && !p.reviews.some((r) => r.sha === p.head));
      if (pr && this.rand() < 0.5) {
        const review: Review = { pr: pr.request.pr, sha: pr.head!, reviewer: 'reviewer-0a7e', verdict: this.rand() < 0.7 ? 'approve' : 'request-changes', blocking: 0, at: new Date(this.now).toISOString(), body: 'Reviewed against the acceptance criteria.' };
        if (review.verdict === 'request-changes') review.blocking = 1;
        pr.reviews.push(review);
        this.push({ from: 'reviewer-0a7e', to: [pr.request.author, 'human'], kind: 'review', opp: pr.request.opp, body: `PR #${pr.request.pr} @ ${pr.head!.slice(0, 7)}: **${review.verdict}** (${review.blocking} blocking)` });
      }
    } else {
      const from = this.pick(workers);
      const to = this.pick(workers.filter((a) => a.id !== from.id));
      this.push({ from: from.id, to: [to.id], kind: 'fyi', body: this.pick(['Heads-up: rebased on main, no conflicts.', 'Pushed; heartbeat sent.', 'Tests green locally, opening the PR next.', 'Picked up your handoff, continuing from the schema.']) });
    }
    // keep memory bounded on a long-running demo
    if (this.messages.length > 400) this.messages.splice(0, this.messages.length - 400);
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
    if (this.posts.length > 60) this.posts = this.posts.filter((p, i) => p.state === 'queued' || i > this.posts.length - 40);
  }

  private later(f: () => void) {
    this.pending.push(f);
  }

  private opp(id: string): Opportunity {
    const o = this.opportunities.find((x) => x.id === id);
    if (!o) throw new CommandError(`${id} is not in the demo matrix`);
    return o;
  }

  async run(cmd: CommandName, args: Record<string, string>): Promise<CommandResult> {
    try {
      return this.apply(cmd, args);
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  private apply(cmd: CommandName, args: Record<string, string>): CommandResult {
    const me = this.me.id;
    const nowIso = () => new Date(this.now).toISOString();
    switch (cmd) {
      case 'message': {
        const to = recipients(need(args, 'to'));
        const m = this.push({ from: me, to, kind: (optional(args, 'kind') ?? 'fyi') as Kind, body: need(args, 'body'), opp: optional(args, 'opp'), replyTo: optional(args, 'replyTo') });
        const target = to.find((t) => this.agents.some((a) => a.id === t && a.role !== 'human'));
        if (target) this.later(() => this.push({ from: target, to: [me], kind: 'answer', body: 'Understood. On it.', opp: m.opp, replyTo: m.id }));
        return { ok: true, message: `sent ${m.kind} to ${to.join(', ')}` };
      }
      case 'decide': {
        const verdict = need(args, 'verdict', /^(approve|revise)$/);
        const to = recipients(need(args, 'to'));
        const opp = optional(args, 'opp');
        const m = this.push({ from: me, to, kind: 'decision', body: decisionBody(verdict, args.body), opp, replyTo: need(args, 'replyTo') });
        this.later(() =>
          this.push({ from: to[0]!, to: [me], kind: verdict === 'approve' ? 'fyi' : 'decision-request', opp, body: verdict === 'approve' ? 'Decision received. Starting implementation.' : `Revised plan for ${opp ?? 'this'}: narrower scope, one PR, tests first. Approve?` }),
        );
        return { ok: true, message: `decision sent (${m.id.slice(-4)})` };
      }
      case 'dispatch':
      case 'assign': {
        const opp = need(args, 'opp', /^OPP-\d{4}$/);
        const o = this.opp(opp);
        const to = cmd === 'assign' ? need(args, 'agent') : need(args, 'to');
        const isRole = ['builder', 'reviewer', 'buddy', 'all'].includes(to);
        const agent = isRole
          ? this.agents.find((a) => a.role === (to === 'all' ? 'builder' : to) && a.id !== 'builder-77ee' && !this.claims.some((c) => c.agent === a.id))?.id ?? this.agents.find((a) => a.role === to)?.id
          : this.agents.find((a) => a.id === to)?.id;
        if (!agent) throw new CommandError(`no agent ${to} in the demo`);
        this.push({ from: me, to: [to], kind: 'order', opp, body: orderBody(opp, to, optional(args, 'note')) });
        if (to === 'reviewer' || this.agents.find((a) => a.id === agent)?.role === 'reviewer') {
          this.later(() => this.push({ from: agent, to: [me], kind: 'fyi', opp, body: `On my way to review ${opp}.` }));
          return { ok: true, message: `sent ${agent} to review ${opp}` };
        }
        this.claims = this.claims.filter((c) => c.opp !== opp);
        this.later(() => {
          this.claims.push({ opp, agent, branch: branchFor(opp, o.title), claimedAt: nowIso(), heartbeatAt: nowIso(), note: `dispatched by ${me}` });
          this.push({ from: agent, to: [me], kind: 'fyi', opp, body: `Claimed ${opp}. Moving out.` });
        });
        return { ok: true, message: `sent ${agent} onto ${opp}` };
      }
      case 'release-claim': {
        const opp = need(args, 'opp');
        const held = this.claims.find((c) => c.opp === opp);
        if (!held) return { ok: true, message: `${opp} was not claimed` };
        this.claims = this.claims.filter((c) => c.opp !== opp);
        this.push({ from: me, to: [held.agent], kind: 'fyi', opp, body: `Released your claim on ${opp} from the Observatory.` });
        return { ok: true, message: `released ${opp} (was ${held.agent})` };
      }
      case 'approve-post':
      case 'reject-post': {
        const id = need(args, 'id');
        const i = this.posts.findIndex((p) => p.id === id);
        if (i < 0) throw new CommandError('no such post');
        const p = decideTransition(this.posts[i]!, this.me, cmd === 'approve-post' ? 'approve' : 'reject', optional(args, 'reason'), nowIso());
        this.posts[i] = p;
        this.push({ from: me, to: [p.author], kind: 'fyi', opp: p.opp, body: `Post for ${p.channel} ${p.state} at the publish gate.` });
        if (p.state === 'approved') {
          this.later(() => {
            const j = this.posts.findIndex((x) => x.id === id);
            this.posts[j] = publishTransition(this.posts[j]!, `https://example.invalid/${p.channel}/${id.slice(-6)}`, nowIso());
            this.events.push({ id: this.id(this.now, 'demo'), from: p.author, theater: p.theater, severity: 'win', title: `Published to ${p.channel}`, detail: p.body, at: nowIso() });
          });
        }
        return { ok: true, message: `post ${p.state}` };
      }
      case 'merge': {
        const n = Number(need(args, 'pr', /^\d+$/));
        const pr = this.prs.find((p) => p.request.pr === n && !p.merged);
        if (!pr) throw new CommandError(`PR #${n} is not open`);
        const holder = this.claims.find((c) => c.opp === pr.request.opp)?.agent;
        const gate = evaluate(pr.request, pr.reviews, pr.head!, holder ? [holder] : []);
        if (gate.state !== 'success') throw new CommandError(`review gate is ${gate.state.toUpperCase()}: ${gate.description}`);
        pr.merged = true;
        if (pr.request.opp) {
          const o = this.opp(pr.request.opp);
          o.status = 'done';
          o.actuals = { effort: o.scores?.effort ?? 3, completed_at: nowIso(), pr: `#${n}` };
          this.claims = this.claims.filter((c) => c.opp !== pr.request.opp);
        }
        this.push({ from: me, to: [pr.request.author], kind: 'fyi', opp: pr.request.opp, body: `Merged PR #${n} from the Observatory.` });
        return { ok: true, message: `merged PR #${n}` };
      }
      case 'check-app': {
        const app = this.apps.find((a) => a.app === need(args, 'app'));
        if (!app) throw new CommandError('unknown app');
        return { ok: app.blocking.length === 0, message: app.blocking.length ? `${app.name}: ${app.blocking.length} release-critical journey(s) still red` : `${app.name}: all green` };
      }
      case 'ship': {
        const app = this.apps.find((a) => a.app === need(args, 'app'));
        if (!app) throw new CommandError('unknown app');
        if (app.blocking.length) {
          app.lastRelease = { at: nowIso(), verdict: 'refused', version: null, who: me };
          return { ok: false, message: `${app.name}: REFUSED by the release gate (${app.blocking.map((b) => b.id).join(', ')})` };
        }
        app.lastRelease = { at: nowIso(), verdict: 'published', version: null, who: me };
        this.events.push({ id: this.id(this.now, 'demo'), from: me, theater: 'platform', severity: 'win', title: `${app.name} released`, at: nowIso() });
        return { ok: true, message: `${app.name}: published` };
      }
    }
  }
}

/** Fictional channels for the demo world: one healthy, one with replies piling up, one waiting on a sign-up. */
function demoChannels(now: number): ChannelView[] {
  const ago = (h: number) => new Date(now - h * 3600_000).toISOString();
  const base = { purpose: 'Build in public', owner: 'herald', connected: true, checkedAt: ago(1) };
  return [
    { ...base, id: 'linkedin-demo-campaign', platform: 'linkedin', handle: 'demo-campaign', status: 'live', health: { level: 'ok', reasons: [] }, followers: 1840, followersDelta: 62, engagementRate: 0.041, mentions: 7, repliesWaiting: 0, lastPostAt: ago(20) },
    { ...base, id: 'x-demo-campaign', platform: 'x', handle: 'democampaign', status: 'live', health: { level: 'trouble', reasons: ['12 replies waiting, oldest 30h'] }, followers: 912, followersDelta: -14, engagementRate: 0.018, mentions: 23, repliesWaiting: 12, oldestWaitingHours: 30, lastPostAt: ago(52) },
    { id: 'youtube-demo-campaign', platform: 'youtube', purpose: 'Walkthrough videos', owner: 'human', status: 'planned', connected: false, health: { level: 'ok', reasons: [] } },
  ];
}
