import { transact, BusConflict, type BusView } from './bus.ts';
import { humansOf, identityOf, requireHuman, type Agent } from './agents.ts';
import { isHumanActor } from '../publish/rules.ts';
import { OPP_ID } from '../matrix/schema.ts';
import { MalformedRecord, missingString, parseJson, readOne, readRecords, type Skipped } from './malformed.ts';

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

/**
 * Whether a claim counts as stale, the one rule every reader uses (decision 0043). A claim held by
 * a human identity (`humans`, from `humansOf`) is never stale: people do not heartbeat, so a
 * person's claim holds its item until they release it. An agent's claim is stale once its last
 * heartbeat is older than the TTL. `humans` is required so that no reader can forget it.
 */
export function isStaleFor(claim: Claim, humans: ReadonlySet<string>, now = Date.now()): boolean {
  return !humans.has(claim.agent) && isStale(claim, now);
}

/** Why a claim held by a person cannot be taken, with or without `--steal` (decision 0043). */
export function humanClaimRefusal(held: Claim): string {
  return `${held.opp} is claimed by ${held.agent}, a person (last heartbeat ${held.heartbeatAt}). Claims held by people never go stale; ask them, or another human, to release it.`;
}

/** Why an agent's `release --force` cannot remove a claim held by a person (decision 0052). */
export function humanReleaseRefusal(held: Claim): string {
  return (
    `${held.opp} is claimed by ${held.agent}, a person (last heartbeat ${held.heartbeatAt}). ` +
    `release --force cannot remove a person's claim; ask them, or another human, to release it ` +
    `(\`lodestar release ${held.opp} --force\` run by a human, or Release in the Observatory).`
  );
}

const CLAIM_FIELDS = ['opp', 'agent', 'branch', 'claimedAt', 'heartbeatAt'] as const;

/** What is wrong with a claim's shape, or null. The one check for claims: list, single and Observatory reads. */
export const claimProblem = (c: Claim): string | null => missingString(c, CLAIM_FIELDS);

/**
 * Every readable claim. A malformed file is skipped and reported (src/bus/malformed.ts), never
 * thrown. Whatever hands out work reads `claimsHeld` instead, where a skipped claim still counts.
 */
export function listClaims(view: BusView, skipped?: Skipped[]): Claim[] {
  return readRecords<Claim>(view, view.list('claims'), parseJson, claimProblem, skipped);
}

/**
 * The claim on `opp`, read by path: null when there is none. A claim file that does not parse or
 * has the wrong shape throws `MalformedRecord`, naming the file and the repair.
 */
export function readClaim(view: BusView, opp: string): Claim | null {
  return readOne<Claim>(view, claimPath(opp), parseJson, claimProblem);
}

/**
 * The claim on `opp` for a human taking it over (`assign`, `recall`): a malformed claim reads as
 * `{ malformed }` when `human` is registered as a human on this view (a fresh `humansOf`), and
 * throws for anyone else. Nobody can tell who holds such a claim, so only a human clears it
 * (decision 0047).
 */
function claimForTakeover(view: BusView, human: Agent, opp: string): { held: Claim | null; malformed?: MalformedRecord } {
  try {
    return { held: readClaim(view, opp) };
  } catch (e) {
    if (!(e instanceof MalformedRecord)) throw e;
    if (human.role !== 'human' || !humansOf(view).has(human.id)) {
      throw new BusConflict(`${e.message}. Only a registered human may take over an unreadable claim; ${human.id} is not registered as a human on the bus`);
    }
    return { held: null, malformed: e };
  }
}

/** Who a stand-in claim (`claimsHeld`) is held by. Not a valid agent id, so no agent ever matches it. */
export const UNREADABLE_HOLDER = '(unreadable claim)';

/** Claims as everything that hands out work reads them (`claimsHeld`). */
export interface HeldClaims {
  /** Every readable claim, plus a stand-in held by `UNREADABLE_HOLDER` for each item a skipped claim file names. */
  claims: Claim[];
  /** The skipped claim files. Each is one session as far as the session limit is concerned, whatever it names. */
  unreadable: string[];
  /** The skipped claim files that name no item: any item may be the one they hold. */
  unnamed: string[];
}

/**
 * Claims as everything that hands out work must see them: every readable claim, plus a stand-in
 * for each item a skipped claim file names (`skippedClaimItems`). Nobody can tell who holds such
 * an item or since when, so it counts as held and live (never offered by `next`, never launched
 * for by dispatch, a session slot stays taken) until a human repairs or removes the file. While a
 * skipped file names no item at all, `next` offers nothing and dispatch launches nothing.
 */
export function claimsHeld(view: BusView, now = Date.now()): HeldClaims {
  const skipped: Skipped[] = [];
  const claims = listClaims(view, skipped);
  const at = new Date(now).toISOString();
  const { opps, unnamed } = skippedClaimItems(skipped);
  const stand = opps.map((opp) => ({ opp, agent: UNREADABLE_HOLDER, branch: '', claimedAt: at, heartbeatAt: at }));
  return { claims: [...claims, ...stand], unreadable: skipped.map((s) => s.path), unnamed };
}

/**
 * The items the skipped claim files in `skipped` may hold, and the files that name none. A file
 * names the item of its file name (`claims/OPP-0001.json`) and, when it parsed, the `opp` its
 * content gives: the two may differ, and main counted the content. A file with neither (a
 * truncated `claims/OPP-0001.tmp`, a `.bak`, an `opp` that is not an item id) names no item.
 */
export function skippedClaimItems(skipped: Skipped[]): { opps: string[]; unnamed: string[] } {
  const opps = new Set<string>();
  const unnamed: string[] = [];
  for (const s of skipped) {
    const named = [/^claims\/(.+)\.json$/.exec(s.path)?.[1], contentOpp(s.value)].filter((x): x is string => x !== undefined && OPP_ID.test(x));
    if (named.length) for (const opp of named) opps.add(opp);
    else unnamed.push(s.path);
  }
  return { opps: [...opps], unnamed };
}

function contentOpp(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const opp = (value as Record<string, unknown>).opp;
  return typeof opp === 'string' ? opp : undefined;
}

/** The items the skipped claim files in `skipped` may hold (`skippedClaimItems`). */
export function unreadableClaims(skipped: Skipped[]): string[] {
  return skippedClaimItems(skipped).opps;
}

/** Why nothing may be handed out while a skipped claim file names no item, or null. */
export function unnamedClaimRefusal(unnamed: string[]): string | null {
  if (!unnamed.length) return null;
  const files = unnamed.join(', ');
  return `${files} cannot be read and name${unnamed.length === 1 ? 's' : ''} no item, so any item may be held. A human repairs or removes ${unnamed.length === 1 ? 'it' : 'them'} on lodestar-bus (\`lodestar validate --bus\` lists ${unnamed.length === 1 ? 'it' : 'them'})`;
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
 * claim can be taken over with `steal`. A claim held by a person is never stale (decision 0043),
 * so it is never taken, with or without `steal`. Re-claiming your own is a heartbeat.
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
    // A malformed claim refuses, --steal or not: nobody can tell who holds it or how fresh it is.
    const held = readClaim(view, opp);
    if (held && held.agent !== agent.id) {
      // Who is a person is read from the same bus state this transaction writes to.
      const humans = humansOf(view);
      if (humans.has(held.agent)) throw new BusConflict(humanClaimRefusal(held));
      if (!isStaleFor(held, humans)) {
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
    // A malformed claim on the item named: say which file, rather than "you do not hold it".
    if (opp) readClaim(view, opp);
    touched = listClaims(view)
      .filter((c) => c.agent === agent.id && (!opp || c.opp === opp))
      .map((c) => ({ ...c, heartbeatAt: now, ...(note ? { note } : {}) }));
    if (opp && touched.length === 0) throw new BusConflict(`you do not hold a claim on ${opp}`);
    return touched.map((c) => ({ path: claimPath(c.opp), content: json(c) }));
  });
  return touched;
}

/**
 * Release a claim. Your own, or another's with `force`; a claim held by a person only by a
 * registered human (decision 0052). A malformed claim cannot be told to be yours, so
 * it is released only with `force`, which removes it as it removes any claim; the result says so.
 */
export function release(repo: string, agent: Agent, opp: string, { force = false } = {}): { malformed?: string } {
  let out: { malformed?: string } = {};
  transact(repo, `release: ${opp} by ${agent.id}`, identityOf(agent), (view) => {
    out = {};
    let held: Claim | null;
    try {
      held = readClaim(view, opp);
    } catch (e) {
      if (!(e instanceof MalformedRecord) || !force) throw e;
      out = { malformed: e.path };
      return [{ path: claimPath(opp), delete: true }];
    }
    if (!held) return [];
    if (held.agent !== agent.id) {
      if (!force) throw new BusConflict(`${opp} is claimed by ${held.agent}, not you (use --force to override)`);
      // A person's claim is dropped only by a registered human (decision 0052). Read only on this
      // path, so releasing your own claim never depends on presence records; an unreadable record
      // that may be about the holder or the caller throws RoleUnknown, which refuses and names it.
      const humans = humansOf(view);
      if (humans.has(held.agent) && !isHumanActor(agent, humans)) throw new BusConflict(humanReleaseRefusal(held));
    }
    return [{ path: claimPath(opp), delete: true }];
  });
  return out;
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
    const { held, malformed } = claimForTakeover(view, human, opp);
    requireHuman(view, human, 'assign work to another agent');
    const was = malformed ? ` (over the unreadable claim ${malformed.path})` : held && held.agent !== target ? ` (was ${held.agent})` : '';
    result = {
      opp,
      agent: target,
      branch: held?.agent === target ? held.branch : branch,
      claimedAt: held?.agent === target ? held.claimedAt : now,
      heartbeatAt: now,
      note: note ? `${note}${malformed ? was : ''}` : `assigned by ${human.id}${was}`,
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
    const { held, malformed } = claimForTakeover(view, human, opp);
    requireHuman(view, human, 'recall another agent\'s claim');
    if (malformed) {
      // Its holder cannot be read, so it cannot be told to be `expected`'s.
      if (expected) throw new BusConflict(`${malformed.message}. Its holder cannot be read, so it is not recalled as ${expected}'s; left in place`);
      removed = { opp, agent: UNREADABLE_HOLDER, branch: '', claimedAt: '', heartbeatAt: '', note: `unreadable claim ${malformed.path}` };
      return [{ path: claimPath(opp), delete: true }];
    }
    if (!held) return [];
    if (expected && held.agent !== expected) throw new BusConflict(`${opp} is now held by ${held.agent}, not ${expected}; left in place`);
    removed = held;
    return [{ path: claimPath(opp), delete: true }];
  });
  return removed;
}
