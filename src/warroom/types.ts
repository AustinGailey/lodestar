/** The Observatory's view of the world: one JSON snapshot the page renders and the CLI can export. */
import type { Theater } from '../matrix/schema.ts';
import type { Opportunity } from '../matrix/schema.ts';
import type { AgentRecord, Agent } from '../bus/agents.ts';
import type { Claim } from '../bus/claims.ts';
import type { Message } from '../bus/messages.ts';
import type { OpsEvent } from '../bus/events.ts';
import type { Incident } from '../bus/incidents.ts';
import type { QueuedPost } from '../bus/posts.ts';
import type { SpendRecord } from '../bus/spend.ts';
import type { ChannelView } from '../channels/types.ts';
import type { SignalView } from '../signals/signals.ts';
import type { Review, ReviewRequest, GateState } from '../review/review.ts';
import type { PublishConfig } from '../publish/config.ts';
import type { Portfolio, ProjectConfig, SkyProject, StarState } from './project.ts';

export type Mode = 'live' | 'demo' | 'snapshot';

/** A reliability-platform app, reduced to what the release gate needs. */
export interface AppStatus {
  app: string;
  name: string;
  slo: number | null;
  target: number | null;
  counts: { green: number; amber: number; red: number; grey: number };
  /** Release-critical journeys that are red or have never run. */
  blocking: { id: string; title: string; status: string; why: string }[];
  lastRelease: { at: string; verdict: string; version?: string | null; who?: string | null } | null;
  lockedBy: string | null;
  /** Can the Observatory run this app's publish command? (app.json release.command) */
  canShip: boolean;
}

export interface PrState {
  /** The PR number, always set. */
  pr: number;
  /**
   * The review request. Absent only when reviews/pr-N/request.json exists but cannot be read: the
   * PR is still shown, waiting (unreadableRequestGate), with no author, branch or item. A PR with
   * no request.json at all is not listed.
   */
  request?: ReviewRequest;
  reviews: Review[];
  /** Current head commit, if the remote could be read. */
  head: string | null;
  /**
   * Bus paths of this PR's review records that could not be read (never request.json). The gate
   * shown for the PR stays pending while any are listed, as `review status` decides (withUnreadable).
   */
  unreadable?: string[];
}

/** Everything the model needs, from the real repo or from the demo world. */
export interface WarInput {
  mode: Mode;
  source: string;
  now: number;
  me: Agent | null;
  opportunities: Opportunity[];
  agents: AgentRecord[];
  claims: Claim[];
  /** Items whose claim file on the bus could not be read: held by someone, nobody can say who. */
  unreadableClaims?: string[];
  messages: Message[];
  events: OpsEvent[];
  posts: QueuedPost[];
  /** Incidents on the bus, open and closed (docs/incidents.md). Absent means none. */
  incidents?: Incident[];
  /** The project's public channels with their latest readings (docs/channels.md). Absent means none. */
  channels?: ChannelView[];
  /** Declared product signals with their latest value and change (docs/signals.md). Absent means none. */
  signals?: SignalView[];
  prs: PrState[];
  apps: AppStatus[];
  warnings: string[];
  /** What the runs cost, as reported with `lodestar spend record` (docs/autonomy.md). Absent means none. The report reads it. */
  spend?: SpendRecord[];
  /** `project:` from lodestar.yaml: name, venture and categories. Absent means defaults. */
  project?: ProjectConfig;
  /** Shown when the project names none (the repo's name, live). */
  projectName?: string;
  /** Sibling projects for the sky, from a portfolio file. */
  portfolio?: Portfolio | null;
  /**
   * `publish:` from lodestar.yaml, for each post's legal state. Absent means the defaults (legal gate
   * off). When it could not be read, `publishError` says why and the legal state shows as unknown.
   */
  publish?: PublishConfig;
  publishError?: string;
  /**
   * The registered human identities (`humansOf` on the bus), so the page can say when its identity
   * may not give commands (OPP-0100) or decide a post (OPP-0060). Absent means not checked. When they
   * could not be read, `humansError` says why and every action is disabled. The server checks again
   * on every command.
   */
  humans?: string[];
  humansError?: string;
}

export interface Action {
  cmd: CommandName;
  label: string;
  args: Record<string, string>;
  /** Shown in an in-page confirmation before running; set on anything hard to undo. */
  confirm?: string;
  danger?: boolean;
  /** Why the action can't run right now (rendered disabled with this as the reason). */
  disabled?: string;
}

export const COMMANDS = [
  'message',
  'decide',
  'dispatch',
  'assign',
  'release-claim',
  'approve-post',
  'reject-post',
  'merge',
  'check-app',
  'ship',
] as const;
export type CommandName = (typeof COMMANDS)[number];

export interface ItemPin {
  id: string;
  title: string;
  theater: Theater;
  /** The project category (planet) it belongs to. */
  category: string;
  /** How far along it is: 0 candidate, 1 scored, 2 selected, 3 in progress, 4 in review, 5 done; -1 rejected. */
  stage: number;
  status: string;
  wsjf: number | null;
  ready: boolean;
  blockedBy: string[];
  mode: string;
  holder: string | null;
  stale: boolean;
  effort: number | null;
  summary: string;
  dependsOn: string[];
  /** Open items that can't start until this one is done (transitively). */
  unblocks: number;
  /** The day it must be finished by (`YYYY-MM-DD`), and who is answerable for it, when set. */
  due: string | null;
  owner: string | null;
  /** Whole days to the due day while the item is open; negative = overdue. Null with no date or once closed. */
  daysLeft: number | null;
}

export type UnitState = 'active' | 'idle' | 'stale' | 'offline';

export interface Unit {
  id: string;
  role: string;
  theater: Theater | null;
  opp: string | null;
  holds: string[];
  lastSeenAt: string;
  state: UnitState;
  note: string | null;
  sent24h: number;
}

/** Where a post stands at the legal gate, as the page shows it. `unknown`: the publish settings could not be read. */
export type PostLegal = 'off' | 'pending' | 'pass' | 'fail' | 'unknown';

/** What the publish gate shows about one post. Every string here is agent-written text made one bounded line. */
export interface PostGateInfo {
  kind: string;
  legal: PostLegal;
  /** Does the recorded verdict clear the legal gate (a pass by someone allowed to give it)? */
  cleared: boolean;
  legalBy: string | null;
  legalNote: string | null;
  /** One line under the post: what holds it at the legal gate. Null when nothing does. */
  note: string | null;
}

export type GateId = 'plan' | 'review' | 'release' | 'publish';

export interface GateEntry {
  ref: string;
  label: string;
  detail: string;
  theater: Theater;
  /** The item this entry is about, when there is one. */
  opp: string | null;
  since: string | null;
  state: 'waiting' | 'blocked' | 'clear' | 'refused';
  actions: Action[];
  /** Publish gate only: the post's kind and legal state. */
  post?: PostGateInfo;
}

export interface Gate {
  id: GateId;
  name: string;
  rule: string;
  entries: GateEntry[];
  waiting: number;
}

export interface Courier {
  id: string;
  from: string;
  to: string[];
  kind: string;
  opp: string | null;
  theater: Theater | null;
  at: string;
  body: string;
  replyTo: string | null;
}

export interface LedgerEntry {
  id: string;
  type: 'message' | 'event' | 'post' | 'review';
  at: string;
  from: string;
  to: string[];
  kind: string;
  theater: Theater | null;
  opp: string | null;
  title: string;
  body: string;
}

export type Severity = 'critical' | 'serious' | 'warning' | 'info';

export interface OracleItem {
  id: string;
  severity: Severity;
  kind: string;
  title: string;
  detail: string;
  theater: Theater | null;
  /** The item it concerns, when there is one (the chart flies there). */
  opp: string | null;
  since: string | null;
  actions: Action[];
}

export interface TheaterView {
  id: Theater;
  name: string;
  motto: string;
  condition: 'calm' | 'contested' | 'burning';
  items: string[];
  units: string[];
  open: number;
  done: number;
  waitingAtGates: number;
  incidents24h: number;
}

/** One planet of the project's system: a category of its work. */
export interface CategoryView {
  id: string;
  name: string;
  color: string;
  items: string[];
  open: number;
  done: number;
  inFlight: number;
  waitingAtGates: number;
  condition: 'calm' | 'contested' | 'burning';
}

/** The star at the centre of a project's system: its AI crew, and how well it is running. */
export interface AiStar {
  state: StarState;
  /** 0–100; what was taken off, and why, is in `reasons`. */
  score: number;
  agents: { active: number; idle: number; stale: number };
  /** Items finished in the last 7 days. */
  shipped7d: number;
  reasons: string[];
}

export interface ProjectView {
  id: string;
  name: string;
  venture: string;
  categories: CategoryView[];
  star: AiStar;
}

export interface SkyVenture {
  id: string;
  name: string;
  projects: (SkyProject & { current: boolean })[];
}

export interface Snapshot {
  at: string;
  mode: Mode;
  source: string;
  me: Agent | null;
  canCommand: boolean;
  /**
   * Why no command runs from this identity, when it may command but is not registered as a human on
   * the bus (or who is can't be read). The page disables the actions it builds itself with this as the
   * reason; the server's own actions already carry it. Advisory: every command re-checks it.
   */
  commandBlock?: string;
  /** This project as a star system: the AI at the centre, a planet per category. */
  project: ProjectView;
  /** Every venture and project in view. Without a portfolio file: this project alone. */
  sky: { ventures: SkyVenture[] };
  theaters: TheaterView[];
  items: ItemPin[];
  units: Unit[];
  gates: Gate[];
  couriers: Courier[];
  ledger: LedgerEntry[];
  oracle: {
    needsYou: OracleItem[];
    prophecy: string[];
    burndown: { doneItems: number; openItems: number; donePoints: number; openPoints: number };
    nextUp: string[];
  };
  apps: AppStatus[];
  posts: QueuedPost[];
  channels: ChannelView[];
  warnings: string[];
}
