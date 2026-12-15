import { transact, BusConflict, type BusView } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';
import { missingString, parseJson, readRecords, type Skipped } from './malformed.ts';

export const CLAIM_TTL_HOURS = Number(process.env.LODESTAR_CLAIM_TTL_HOURS ?? 24);

export interface Claim {
  opp: string;
  agent: string;
  branch: string;
  claimedAt: string;
  heartbeatAt: string;
  note?: string;
  /**
   * Set when an agent carries a human's decision on a human-led item (`claim --for-human`):
   * what the human decided and where. Written once by the claim that takes the item; heartbeats
   * and re-claims by the holder never change it, unlike `note`.
   */
  humanDecision?: string;
}

export const claimPath = (opp: string) => `claims/${opp}.json`;
const json = (c: Claim) => JSON.stringify(c, null, 2) + '\n';

export function isStale(claim: Claim, now = Date.now()): boolean {
  return now - Date.parse(claim.heartbeatAt) > CLAIM_TTL_HOURS * 3600_000;
}

const CLAIM_FIELDS = ['opp', 'agent', 'branch', 'claimedAt', 'heartbeatAt'] as const;

/**
 * Every readable claim. A malformed file is skipped and reported (src/bus/malformed.ts), never
 * thrown. Whatever hands out work reads `claimsHeld` instead, where a skipped claim still counts.
 */
export function listClaims(view: BusView, skipped?: Skipped[]): Claim[] {
  return readRecords<Claim>(view, view.list('claims'), parseJson, (c) => missingString(c, CLAIM_FIELDS), skipped);
}

/** Who a stand-in claim (`claimsHeld`) is held by. Not a valid agent id, so no agent ever matches it. */
export const UNREADABLE_HOLDER = '(unreadable claim)';

/**
 * Claims as everything that hands out work must see them: every readable claim, plus a stand-in
 * for each claim file that was skipped. Nobody can tell who holds such an item or since when, so
 * it counts as held and live (never offered by `next`, never launched for by dispatch, a session
 * slot stays taken) until a human repairs or removes the file.
 */
export function claimsHeld(view: BusView, now = Date.now()): Claim[] {
  const skipped: Skipped[] = [];
  const claims = listClaims(view, skipped);
  const at = new Date(now).toISOString();
  return [...claims, ...unreadableClaims(skipped).map((opp) => ({ opp, agent: UNREADABLE_HOLDER, branch: '', claimedAt: at, heartbeatAt: at }))];
}

/** The items whose claim file is among `skipped`. */
export function unreadableClaims(skipped: Skipped[]): string[] {
  return skipped.flatMap((s) => /^claims\/(.+)\.json$/.exec(s.path)?.[1] ?? []);
}

export function branchFor(opp: string, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
    .replace(/-$/, '');
  return `opp/${opp}-${slug}`;
}

/**
 * Why `agent` may not claim an item in `mode`, or null if it may. Human-led items are for
 * humans; an agent may carry one only with `forHuman`, plus a note saying what the human
 * decided and where, so the claim records whose call it was.
 */
export function claimRefusal(
  opp: string,
  mode: string,
  agent: Agent,
  { forHuman = false, note }: { forHuman?: boolean; note?: string } = {},
): string | null {
  if (forHuman) {
    if (agent.role === 'human') return 'humans claim human-led items directly; --for-human is for agents';
    if (mode !== 'human-led') return `--for-human is only for human-led items; ${opp} is ${mode}`;
    if (!note?.trim()) return '--for-human requires --note: what the human decided, and where';
    return null;
  }
  if (mode === 'human-led' && agent.role !== 'human') {
    return `${opp} is human-led; post a message offering help, or carry a decision the human made with --for-human --note "..."`;
  }
  return null;
}

/**
 * Claim an opportunity. Succeeds only if nobody holds a live claim; a stale
 * claim can be taken over with `steal`. Re-claiming your own is a heartbeat.
 */
export function claim(
  repo: string,
  agent: Agent,
  opp: string,
  branch: string,
  { steal = false, note, forHuman = false }: { steal?: boolean; note?: string; forHuman?: boolean } = {},
): Claim {
  let result!: Claim;
  transact(repo, `claim: ${opp} by ${agent.id}`, identityOf(agent), (view) => {
    const now = new Date().toISOString();
    const held = view.readJson<Claim>(claimPath(opp));
    if (held && held.agent !== agent.id) {
      if (!isStale(held)) {
        throw new BusConflict(`${opp} is claimed by ${held.agent} (last heartbeat ${held.heartbeatAt})`);
      }
      if (!steal) {
        throw new BusConflict(
          `${opp} has a stale claim by ${held.agent} (last heartbeat ${held.heartbeatAt}). ` +
            'Message them first, then re-run with --steal.',
        );
      }
    }
    const mine = held?.agent === agent.id;
    const humanDecision = mine && held.humanDecision ? held.humanDecision : forHuman ? note : undefined;
    result = {
      opp,
      agent: agent.id,
      branch: held?.agent === agent.id ? held.branch : branch,
      claimedAt: held?.agent === agent.id ? held.claimedAt : now,
      heartbeatAt: now,
      // With --for-human the note is the decision, never a progress note.
      ...(note && !forHuman ? { note } : {}),
      ...(humanDecision ? { humanDecision } : {}),
    };
    return [{ path: claimPath(opp), content: json(result) }];
  });
  return result;
}

/** Refresh the heartbeat on claims you hold (all of them, or just `opp`). */
export function heartbeat(repo: string, agent: Agent, opp?: string, note?: string): Claim[] {
  let touched: Claim[] = [];
  transact(repo, `heartbeat: ${agent.id}`, identityOf(agent), (view) => {
    const now = new Date().toISOString();
    touched = listClaims(view)
      .filter((c) => c.agent === agent.id && (!opp || c.opp === opp))
      .map((c) => ({ ...c, heartbeatAt: now, ...(note ? { note } : {}) }));
    if (opp && touched.length === 0) throw new BusConflict(`you do not hold a claim on ${opp}`);
    return touched.map((c) => ({ path: claimPath(c.opp), content: json(c) }));
  });
  return touched;
}

export function release(repo: string, agent: Agent, opp: string, { force = false } = {}): void {
  transact(repo, `release: ${opp} by ${agent.id}`, identityOf(agent), (view) => {
    const held = view.readJson<Claim>(claimPath(opp));
    if (!held) return [];
    if (held.agent !== agent.id && !force) {
      throw new BusConflict(`${opp} is claimed by ${held.agent}, not you (use --force to override)`);
    }
    return [{ path: claimPath(opp), delete: true }];
  });
}

/**
 * A human puts an agent on an item (the Observatory's "assign"). Overwrites any existing claim,
 * live or not: a human reassigning work is the one case where that's the point. The new holder
 * gets a fresh heartbeat so the claim doesn't look stale before they've seen it.
 */
export function assign(repo: string, human: Agent, opp: string, target: string, branch: string, note?: string): Claim {
  if (human.role !== 'human') throw new BusConflict('only a human can assign work to another agent');
  let result!: Claim;
  transact(repo, `assign: ${opp} to ${target} by ${human.id}`, identityOf(human), (view) => {
    const now = new Date().toISOString();
    const held = view.readJson<Claim>(claimPath(opp));
    result = {
      opp,
      agent: target,
      branch: held?.agent === target ? held.branch : branch,
      claimedAt: held?.agent === target ? held.claimedAt : now,
      heartbeatAt: now,
      note: note ?? `assigned by ${human.id}${held && held.agent !== target ? ` (was ${held.agent})` : ''}`,
    };
    return [{ path: claimPath(opp), content: json(result) }];
  });
  return result;
}

/**
 * A human takes a claim back. Reads and deletes inside one transaction, so a claim that changed
 * hands in between is never removed by mistake: pass `expected` to remove only that holder's claim.
 * Returns the claim it removed, or null if there was none.
 */
export function recall(repo: string, human: Agent, opp: string, expected?: string): Claim | null {
  if (human.role !== 'human') throw new BusConflict('only a human can recall another agent\'s claim');
  let removed: Claim | null = null;
  transact(repo, `recall: ${opp} by ${human.id}`, identityOf(human), (view) => {
    removed = null;
    const held = view.readJson<Claim>(claimPath(opp));
    if (!held) return [];
    if (expected && held.agent !== expected) throw new BusConflict(`${opp} is now held by ${held.agent}, not ${expected}; left in place`);
    removed = held;
    return [{ path: claimPath(opp), delete: true }];
  });
  return removed;
}
