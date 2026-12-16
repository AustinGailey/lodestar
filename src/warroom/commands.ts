/**
 * Commands from the Observatory. Every command goes through the same bus functions the CLI uses,
 * as the human's identity, so the bus history shows exactly who gave which order.
 *
 * Every command first re-checks who is giving it (OPP-0100), deny by default: the identity must be
 * registered as a human on the bus (`humansOf`), read fresh when the command runs. An identity that
 * only declares the human role is refused, and so is every command while the presence record can't be
 * read (fail closed). The check runs before anything else the command does: argument lookups, a
 * GitHub call or token read, the dispatch hook, a reliability subprocess. A command added later gets
 * it too; only approve-post and reject-post keep their own case-for-case rule below.
 *
 * The hard-to-undo ones re-check their gate at the moment they run, whatever the page showed:
 *  - merge: review gate SUCCESS on the current head, no human "changes requested" on GitHub,
 *    every check run on the head finished green, then a squash-merge pinned to that head.
 *  - ship: the reliability release gate itself (it reruns the critical journeys and refuses on red).
 *  - approve-post / reject-post: the same rule as `posts approve|reject` in the CLI, case for case.
 *    Each reads the bus fresh: an identity that declares the human role counts only when it is
 *    registered as a human (`humansOf`), and approve passes `approveVerdict` to `decidePost` as
 *    `allow`, so it is checked inside the bus transaction (the author never approves).
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fetchBus } from '../bus/bus.ts';
import { humansOf, type Agent } from '../bus/agents.ts';
import { noGithubRouteYet, verifiedConfig } from '../autonomy/verified.ts';
import { assign, branchFor, readClaim, recall, UNREADABLE_HOLDER } from '../bus/claims.ts';
import { post, KINDS, type Kind } from '../bus/messages.ts';
import { decidePost, type QueuedPost } from '../bus/posts.ts';
import { currentPolicy } from '../autonomy/policy.ts';
import { loadPublishConfig } from '../publish/config.ts';
import { approveVerdict, isHumanActor } from '../publish/rules.ts';
import { CommandLauncher, DISPATCH_CMD_ENV } from '../dispatch/launcher.ts';
import { api } from '../github.ts';
import { loadMatrix } from '../matrix/load.ts';
import { prHead } from '../review/review.ts';
import { reviewSettings } from '../review/config.ts';
import { judgeFor } from '../review/issue.ts';
import { loadDispatchConfig } from '../dispatch/config.ts';
import { appConfig, githubSlug, invalidateApps, reliabilityDir } from './sources.ts';
import { COMMANDS, type CommandName } from './types.ts';

export interface CommandResult {
  ok: boolean;
  message: string;
}

export interface Commander {
  run(cmd: CommandName, args: Record<string, string>): Promise<CommandResult>;
}

export class CommandError extends Error {}

const OPP = /^OPP-\d{4}$/;
const AGENT = /^[a-z0-9][a-z0-9-]{1,40}$/;
const APP = /^[a-z0-9][a-z0-9-]*$/;
const ROLE_TARGETS = new Set(['builder', 'reviewer', 'buddy', 'human', 'all']);
/** The two commands that keep OPP-0060's own rule (the author may reject; approve is checked in the transaction). */
const POST_DECISIONS: ReadonlySet<CommandName> = new Set(['approve-post', 'reject-post']);

/** Why `id` may not give commands from the Observatory: it declares the human role but is not registered as one. */
export const notRegisteredHuman = (id: string): string =>
  `${id} declares the human role but is not registered as a human on the bus; only a registered human gives commands from the Observatory. The human registers with \`lodestar hello --role human --id ${id}\`.`;

export function need(args: Record<string, string>, key: string, pattern?: RegExp): string {
  const v = (args[key] ?? '').trim();
  if (!v) throw new CommandError(`missing ${key}`);
  if (pattern && !pattern.test(v)) throw new CommandError(`invalid ${key}: ${v.slice(0, 40)}`);
  return v;
}

export function optional(args: Record<string, string>, key: string, pattern?: RegExp): string | undefined {
  const v = (args[key] ?? '').trim();
  if (!v) return undefined;
  if (pattern && !pattern.test(v)) throw new CommandError(`invalid ${key}: ${v.slice(0, 40)}`);
  return v;
}

export function recipients(raw: string): string[] {
  const to = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!to.length) throw new CommandError('missing to');
  for (const t of to) if (!AGENT.test(t) && !OPP.test(t) && !ROLE_TARGETS.has(t)) throw new CommandError(`invalid recipient ${t.slice(0, 40)}`);
  return to;
}

export const isCommand = (c: string): c is CommandName => (COMMANDS as readonly string[]).includes(c);

/** Body for a `decision` message, shared with the demo world. */
export function decisionBody(verdict: string, text: string | undefined): string {
  const head = verdict === 'approve' ? 'Approved. Go ahead.' : 'Not yet. Revise the plan and ask again.';
  return text?.trim() ? `${head}\n\n${text.trim()}` : head;
}

/** Body for a dispatch order. */
export function orderBody(opp: string, to: string, note: string | undefined): string {
  return `Dispatch: take ${opp}${ROLE_TARGETS.has(to) ? ` (first free ${to})` : ''}.${note?.trim() ? `\n\n${note.trim()}` : ''}`;
}

function runToEnd(command: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: process.env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out: out.slice(-4000) });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 1, out: String(e) });
    });
  });
}

/** GitHub and git access the merge needs; swappable so the preconditions can be tested offline. */
export interface MergeDeps {
  api: (token: string, path: string, init?: RequestInit) => Promise<unknown>;
  prHead: (repo: string, pr: number) => string;
  token: () => string;
  slug: (repo: string) => string | null;
}

const liveDeps: MergeDeps = { api, prHead, token: () => process.env.GITHUB_TOKEN ?? '', slug: githubSlug };

/** Branches the Observatory must never delete after a merge, whatever the PR's head is called. */
const PROTECTED_BRANCHES = new Set(['main', 'master', 'lodestar-bus', process.env.LODESTAR_BUS_BRANCH ?? 'lodestar-bus']);

/** `dispatch.max_agents` on this checkout, for the gate's waiting message; an invalid `dispatch:` key reads as off. */
function maxAgentsOf(repo: string): number {
  try {
    return loadDispatchConfig(repo).maxAgents;
  } catch {
    return 0;
  }
}

export class LiveCommander implements Commander {
  constructor(
    readonly repo: string,
    readonly me: Agent,
    readonly deps: MergeDeps = liveDeps,
  ) {
    if (me.role !== 'human') throw new Error('the Observatory gives commands only as a human identity');
  }

  private oppTitle(opp: string): string {
    const o = loadMatrix(this.repo).opportunities.find((x) => x.id === opp);
    if (!o) throw new CommandError(`${opp} is not in the matrix on this checkout`);
    return o.title;
  }

  async run(cmd: CommandName, args: Record<string, string>): Promise<CommandResult> {
    try {
      return await this.dispatchCommand(cmd, args);
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  /**
   * Refuses unless `me` is registered as a human on a fresh bus read. An unreadable bus or presence
   * record refuses too, with the reason. Writes nothing.
   */
  private requireRegisteredHuman(): void {
    let humans: Set<string>;
    try {
      humans = humansOf(fetchBus(this.repo));
    } catch (e) {
      throw new CommandError(`Refused: who is a registered human can't be read (${(e as Error).message.split('\n')[0]})`);
    }
    if (!isHumanActor(this.me, humans)) throw new CommandError(notRegisteredHuman(this.me.id));
  }

  private async dispatchCommand(cmd: CommandName, args: Record<string, string>): Promise<CommandResult> {
    const { repo, me } = this;
    // Verified mode (decision 0049): the Observatory gives commands as a bus identity, which decides nothing there.
    if (verifiedConfig(repo)) throw new CommandError(`Refused: ${noGithubRouteYet('An Observatory command')}`);
    // Deny by default: every command but the two post decisions (which check the same rule their own way).
    if (!POST_DECISIONS.has(cmd)) this.requireRegisteredHuman();
    switch (cmd) {
      case 'message': {
        const kind = (optional(args, 'kind') ?? 'fyi') as Kind;
        if (!KINDS.includes(kind)) throw new CommandError(`kind must be one of ${KINDS.join(', ')}`);
        const m = post(repo, me, {
          to: recipients(need(args, 'to')),
          kind,
          body: need(args, 'body').slice(0, 8000),
          opp: optional(args, 'opp', OPP),
          replyTo: optional(args, 'replyTo'),
        });
        return { ok: true, message: `sent ${m.kind} to ${m.to.join(', ')}` };
      }
      case 'decide': {
        const verdict = need(args, 'verdict', /^(approve|revise)$/);
        const m = post(repo, me, {
          to: recipients(need(args, 'to')),
          kind: 'decision',
          body: decisionBody(verdict, args.body),
          opp: optional(args, 'opp', OPP),
          replyTo: need(args, 'replyTo'),
        });
        return { ok: true, message: `decision sent to ${m.to.join(', ')}` };
      }
      case 'dispatch': {
        const opp = need(args, 'opp', OPP);
        const to = need(args, 'to', AGENT);
        const title = this.oppTitle(opp);
        const note = optional(args, 'note');
        let assigned = '';
        if (!ROLE_TARGETS.has(to)) {
          assign(repo, me, opp, to, branchFor(opp, title), `dispatched by ${me.id}`);
          assigned = ` and assigned ${opp} to ${to}`;
        }
        post(repo, me, { to: [to], kind: 'order', opp, body: orderBody(opp, to, note) });
        // Optional hook to actually start a session (e.g. a script that launches a cloud agent).
        // The same launcher `lodestar dispatch` uses: values go through the environment, never
        // through a shell. This stays a human's order: no limit applies and no slot is reserved.
        const hook = process.env[DISPATCH_CMD_ENV];
        if (hook) {
          const env = { LODESTAR_DISPATCH_OPP: opp, LODESTAR_DISPATCH_TO: to, LODESTAR_DISPATCH_NOTE: note ?? '', LODESTAR_DISPATCH_BY: me.id };
          void new CommandLauncher(hook, repo).launch({ opp, agentId: to, role: 'builder', prompt: orderBody(opp, to, note), env }).catch(() => {});
        }
        return { ok: true, message: `sent ${to} onto ${opp}${assigned}${hook ? '; dispatch hook started' : ''}` };
      }
      case 'assign': {
        const opp = need(args, 'opp', OPP);
        const agent = need(args, 'agent', AGENT);
        if (ROLE_TARGETS.has(agent)) throw new CommandError(`assign needs an agent id, not the role "${agent}"; use dispatch for a role`);
        const c = assign(repo, me, opp, agent, branchFor(opp, this.oppTitle(opp)));
        post(repo, me, { to: [agent], kind: 'order', opp, body: orderBody(opp, agent, `${c.note}. Branch: ${c.branch}`) });
        return { ok: true, message: `${opp} assigned to ${agent}` };
      }
      case 'release-claim': {
        const opp = need(args, 'opp', OPP);
        const held = recall(repo, me, opp, optional(args, 'holder', AGENT));
        if (!held) return { ok: true, message: `${opp} was not claimed` };
        if (held.agent === UNREADABLE_HOLDER) {
          post(repo, me, { to: [opp], kind: 'fyi', opp, body: `${me.id} removed the unreadable claim on ${opp} (${held.note}) from the Observatory.${args.note ? `\n\n${args.note}` : ''}` });
          return { ok: true, message: `released ${opp} (the claim was unreadable: ${held.note})` };
        }
        post(repo, me, { to: [held.agent], kind: 'fyi', opp, body: `${me.id} released your claim on ${opp} from the Observatory.${args.note ? `\n\n${args.note}` : ''}` });
        return { ok: true, message: `released ${opp} (was ${held.agent})` };
      }
      case 'approve-post':
      case 'reject-post': {
        const id = need(args, 'id', /^[0-9TZ]+-[a-z0-9-]+$/);
        const verdict = cmd === 'approve-post' ? 'approve' : 'reject';
        // As `posts approve|reject` does: a fresh read of who is a human (it refuses on an unreadable
        // presence record), and the human role only for an identity registered with it.
        const view = fetchBus(repo);
        const humans = humansOf(view);
        const actor: Agent = isHumanActor(me, humans) || me.role !== 'human' ? me : { ...me, role: 'builder' };
        if (actor !== me && verdict === 'reject') {
          throw new CommandError(`${me.id} declares the human role but is not registered as a human on the bus (\`lodestar hello --role human\`); only a human rejects a post`);
        }
        let allow: ((p: QueuedPost) => { ok: boolean; reason: string }) | undefined;
        if (verdict === 'approve') {
          const config = loadPublishConfig(repo);
          const policy = currentPolicy(repo, view, humans);
          allow = (p) => approveVerdict(policy, config, me, p, Date.now(), humans);
        }
        const p = decidePost(repo, actor, id, verdict, optional(args, 'reason'), allow);
        // An fyi, not a `decision`: a decision about the opp would close that opp's open plan.
        post(repo, me, { to: [p.author], kind: 'fyi', opp: p.opp, body: `Post ${p.id} for ${p.channel} ${p.state} at the publish gate${p.reason ? `: ${p.reason}` : '.'}` });
        return { ok: true, message: `post ${p.state}` };
      }
      case 'merge':
        return this.merge(Number(need(args, 'pr', /^\d+$/)));
      case 'check-app': {
        const app = need(args, 'app', APP);
        if (!appConfig(repo, app)) throw new CommandError(`unknown app ${app}`);
        const dir = reliabilityDir(repo);
        const r = await runToEnd('python3', [join(dir, 'bin', 'lodestar'), 'run', app], dir, 300_000);
        invalidateApps();
        return { ok: r.code === 0, message: r.code === 0 ? `${app}: checks ran` : `${app}: checks reported failures\n${r.out.slice(-800)}` };
      }
      case 'ship': {
        const app = need(args, 'app', APP);
        const cfg = appConfig(repo, app) ?? (() => { throw new CommandError(`unknown app ${app}`); })();
        const command = cfg.release?.command;
        if (!command?.length) throw new CommandError(`${app} has no release.command in app.json; ship it from the CLI`);
        const dir = reliabilityDir(repo);
        const note = (optional(args, 'note') ?? 'shipped from the Observatory').slice(0, 200);
        const r = await runToEnd('python3', [join(dir, 'bin', 'lodestar'), 'release', app, '--who', me.id, '--note', note, '--', ...command], dir, 900_000);
        invalidateApps();
        const verdict = r.code === 0 ? 'published' : r.code === 2 ? 'REFUSED by the release gate' : `failed (exit ${r.code})`;
        return { ok: r.code === 0, message: `${app}: ${verdict}\n${r.out.slice(-800)}` };
      }
    }
  }

  /** Every merge precondition from CLAUDE.md, rechecked now, then a squash-merge pinned to the head. */
  private async merge(pr: number): Promise<CommandResult> {
    const { repo, me } = this;
    const { api, prHead } = this.deps;
    const token = this.deps.token();
    const slug = this.deps.slug(repo);
    if (!token || !slug) throw new CommandError('merging needs GITHUB_TOKEN and a GitHub origin (or GITHUB_REPOSITORY)');
    const head = prHead(repo, pr);
    const view = fetchBus(repo);
    // The same gate as `lodestar review status`: under `review.reviewers: issued` only issued reviewers and humans count.
    const { request, gate } = judgeFor(view, pr, head, reviewSettings(repo), () => humansOf(view), maxAgentsOf(repo));
    if (gate.state !== 'success') throw new CommandError(`review gate is ${gate.state.toUpperCase()}: ${gate.description}`);
    const holderAtGate = request?.opp ? readClaim(view, request.opp)?.agent : undefined;

    const pull = (await api(token, `/repos/${slug}/pulls/${pr}`)) as {
      state: string;
      merged: boolean;
      draft?: boolean;
      head: { sha: string; ref: string; repo: { full_name: string } | null };
      base: { ref: string };
    };
    if (pull.state !== 'open' || pull.merged) throw new CommandError(`PR #${pr} is not open`);
    if (pull.head.sha !== head) throw new CommandError(`PR #${pr} head moved to ${pull.head.sha.slice(0, 7)}; the approval was for ${head.slice(0, 7)}`);
    if (pull.draft) throw new CommandError(`PR #${pr} is still a draft; mark it ready for review first`);

    // A human's "changes requested" on GitHub is a veto. Reviews are paged; deleted accounts have no user.
    const latest = new Map<string, string>();
    for (let page = 1; ; page++) {
      const reviews = (await api(token, `/repos/${slug}/pulls/${pr}/reviews?per_page=100&page=${page}`)) as { user: { login: string; type: string } | null; state: string }[];
      for (const r of reviews) if (r.user && r.user.type !== 'Bot' && r.state !== 'COMMENTED') latest.set(r.user.login, r.state);
      if (reviews.length < 100) break;
    }
    const vetoes = [...latest].filter(([, s]) => s === 'CHANGES_REQUESTED').map(([u]) => u);
    if (vetoes.length) throw new CommandError(`vetoed on GitHub by ${vetoes.join(', ')}`);

    // CI must have run on this exact head and be green. No runs at all is not green: CI exists
    // (.github/workflows/ci.yml), so an empty list means it hasn't started or the PR broke it.
    type CheckRun = { name: string; status: string; conclusion: string | null };
    const checks = { check_runs: [] as CheckRun[] };
    for (let page = 1; ; page++) {
      const batch = (await api(token, `/repos/${slug}/commits/${head}/check-runs?per_page=100&page=${page}`)) as { check_runs: CheckRun[] };
      checks.check_runs.push(...batch.check_runs);
      if (batch.check_runs.length < 100) break;
    }
    if (!checks.check_runs.length) throw new CommandError(`no CI has run on ${head.slice(0, 7)} yet; wait for it`);
    const bad = checks.check_runs.filter((c) => c.status !== 'completed' || !['success', 'neutral', 'skipped'].includes(c.conclusion ?? ''));
    if (bad.length) throw new CommandError(`CI not green on ${head.slice(0, 7)}: ${bad.map((c) => `${c.name} (${c.conclusion ?? c.status})`).join(', ')}`);
    if (!checks.check_runs.some((c) => c.conclusion === 'success')) throw new CommandError(`no check succeeded on ${head.slice(0, 7)}`);
    // The CI jobs this repo requires (.github/workflows/ci.yml) must each be among them and green.
    const required = (process.env.LODESTAR_REQUIRED_CHECKS ?? 'check,reliability').split(',').map((x) => x.trim()).filter(Boolean);
    const missing = required.filter((name) => !checks.check_runs.some((c) => c.name === name && c.conclusion === 'success'));
    if (missing.length) throw new CommandError(`required CI not green on ${head.slice(0, 7)}: ${missing.join(', ')}`);

    await api(token, `/repos/${slug}/pulls/${pr}/merge`, { method: 'PUT', body: JSON.stringify({ merge_method: 'squash', sha: head }) });
    const notes = [`merged PR #${pr} @ ${head.slice(0, 7)}`];
    if (request?.opp) {
      try {
        const removed = holderAtGate ? recall(repo, me, request.opp, holderAtGate) : null;
        notes.push(removed ? `released ${request.opp}` : `${request.opp} was not claimed`);
      } catch (e) {
        notes.push(`claim not released: ${(e as Error).message}`);
      }
    }
    // Delete the head branch only if it lives in this repository (a fork's branch name can collide
    // with ours) and isn't one we depend on.
    const sameRepo = pull.head.repo?.full_name.toLowerCase() === slug.toLowerCase();
    if (sameRepo && !PROTECTED_BRANCHES.has(pull.head.ref) && pull.head.ref !== pull.base.ref) {
      try {
        await api(token, `/repos/${slug}/git/refs/heads/${pull.head.ref.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' });
        notes.push(`deleted ${pull.head.ref}`);
      } catch {
        notes.push(`branch ${pull.head.ref} left in place`);
      }
    } else {
      notes.push(`branch ${pull.head.ref} left in place (${sameRepo ? 'protected' : 'not in this repository'})`);
    }
    post(repo, me, { to: [request?.author ?? 'all'], kind: 'fyi', opp: request?.opp, body: `Merged PR #${pr} from the Observatory (${notes.join('; ')}).` });
    return { ok: true, message: notes.join('; ') };
  }
}
