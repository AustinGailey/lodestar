import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, resolve as resolvePath } from 'node:path';
import { parseArgs } from 'node:util';
import YAML from 'yaml';
import { git, repoRoot } from './git.ts';
import { BUS_BRANCH, BusConflict, fetchBus, transact, type BusView } from './bus/bus.ts';
import { ensureRegistered, readAgent, hello, humansOf, identityOf, reviewersOf, listAgents, requireAgent, currentAgent, ROLES, type Agent, type Role } from './bus/agents.ts';
import { branchFor, claim, claimRefusal, readClaim, claimsHeld, heartbeat, unnamedClaimRefusal, isStaleFor, listClaims, release, type Claim } from './bus/claims.ts';
import { inbox, listMessages, markRead, newMessage, post, thread, KINDS, type Kind, type Message } from './bus/messages.ts';
import { reserveId } from './bus/ids.ts';
import { bodyLines, fieldText, renderMessage, visible } from './bus/render.ts';
import { DEFAULT_TEMPLATE, INCIDENT_ID, TEMPLATE_FILE, closeIncident, createWriteup, listIncidents, openIncident, openIncidents, renderWriteup, writeupFile, writeupFolder, type Incident, type WriteupFile } from './bus/incidents.ts';
import { crossCheckExternal, loadMatrix, MATRIX_DIR } from './matrix/load.ts';
import { resolveExternal } from './matrix/external.ts';
import { blockLabel, isQualified, type ExternalDeps } from './matrix/ids.ts';
import { INDEX_ENV, loadIndex } from './matrix/index.ts';
import type { Opportunity } from './matrix/schema.ts';
import { quickItem } from './matrix/quick.ts';
import { legacyLine } from './matrix/rationale.ts';
import { ScoreProposal, applyScores, decide, openQuestions, questionText, scoreRefusal } from './matrix/scoring.ts';
import { buildMatcher, hasName, loadNames } from './privacy/privacy.ts';
import { DEFAULT_SIMILAR_LIMIT, DEFAULT_SIMILAR_THRESHOLD, findSimilar, renderSimilar, tokens } from './matrix/similar.ts';
import { githubBranches, prune } from './branches/prune.ts';
import { rank } from './matrix/score.ts';
import { renderGraph } from './matrix/graph.ts';
import { buildCountdown, checkCountdown, renderCountdown } from './matrix/countdown.ts';
import { DEFAULT_SOON_DAYS } from './matrix/due.ts';
import { loadMilestones } from './matrix/milestones.ts';
import { DEFAULT_WEEKS, buildVelocity, calibrate, calibrationLine, renderVelocity } from './matrix/velocity.ts';
import { nextReady, pickVerdict } from './matrix/next.ts';
import { buildDashboard, type DashboardInputs, type Privacy } from './dashboard/model.ts';
import { renderDashboard } from './dashboard/render.ts';
import { HistoryError, SPRINT_DIR, SPRINT_ID, buildBurndown, checkSprints, loadSprints, nextSprintId, planAcceptance, planDraft, readHistory, renderBurndown } from './matrix/sprint.ts';
import { errorLines, issueList, nameText, safeLine, yamlErrorText } from './untrusted.ts';
import { PI_DIR, PI_ID, buildProposal, checkPis, describeProposal, loadPis, nextPiId, oneLine, planRejection, planSelection, renderProposal, selectItemText } from './matrix/pi.ts';
import { CONFIG_FILE, Heading, currentHeading, describeHeading, fileHeading, setHeading, unknownIds } from './matrix/heading.ts';
import { closedOnMain, matrixOnMain, statusOnMain } from './matrix/durable.ts';
import { prHead, requestReview, submitReview, VERDICTS, type Gate, type Verdict } from './review/review.ts';
import { MalformedRecord, skippedRecords, type Skipped } from './bus/malformed.ts';
import { checkBus } from './bus/check.ts';
import { openPulls, setStatus } from './review/github.ts';
import { cannotIssue, describeReviewers, humanExits, loadReviewConfig, reviewSettings, type ReviewSettings } from './review/config.ts';
import { judgeFor, planVerdictFor } from './review/issue.ts';
import { api } from './github.ts';
import { githubIssues } from './sync/github-issues.ts';
import { applySync, duplicates, planSync } from './sync/tracker.ts';
import { AGENT_MODES, PILLARS, THEATERS, TYPES, day, type Theater } from './matrix/schema.ts';
import { logEvent, SEVERITIES, type Severity } from './bus/events.ts';
import { Cap, UNITS, describeCap, describeTotals, fileCap, liftPause, pickupVerdict, recordSpend, setCap, spendStatus, type SpendStatus, type Unit } from './bus/spend.ts';
import { decidePost, DuplicateRef, heldSince, kindOf, listPosts, recordText, markPublished, queuePost, recordLegal, type QueuedPost } from './bus/posts.ts';
import { adapterFor, loadPublishConfig } from './publish/config.ts';
import { approveVerdict, duePosts, heldNote, isHumanActor, legalCleared, legalGateFor, legalRecordVerdict, legalState, lockNote, scheduleProblem, stuckPosts } from './publish/rules.ts';
import { describeResult, heldSummary, runDue, runExitCode, shownChannel, shownId } from './publish/run.ts';
import { serve, snapshotOnce, writeSnapshot } from './warroom/server.ts';
import { githubSlugSources, readLive } from './warroom/sources.ts';
import { asMainConfig, mainSnapshot, trustedPolicy, verifiedMaybeOn } from './autonomy/provenance.ts';
import { effectiveVerified, humansSettings, decidingHumans, deciderOf, mergeEvidence, mergeInputs, noGithubRouteYet, oneLineText, openEvidence, publishInVerified, planEvidence, planWaits, repositoryPinWarning, verifiedAtMain, verifiedConfig, withVerifiedNote, VERIFIED_NOTE, type Access } from './autonomy/verified.ts';
import { buildReport, indexSafeWarnings, renderReport } from './report/report.ts';
import { init, pinWarning } from './init/init.ts';
import { CHANNELS_HELP, channelsCommand } from './channels/cli.ts';
import { loadChannels } from './channels/registry.ts';
import { PRIVACY_HELP, privacyCommand } from './privacy/cli.ts';
import { SIGNALS_HELP, signalCommand } from './signals/cli.ts';
import { loadSignalsConfig } from './signals/config.ts';
import { SignalRefused } from './signals/signals.ts';
import { DB_HELP, dbCommand } from './db/cli.ts';
import { VAULT_HELP, vaultCommand, withCredentials } from './vault/cli.ts';
import { DISCOVER_HELP, discoverCommand } from './discovery/cli.ts';
import { DOCS_HELP, docsCommand } from './docs/cli.ts';
import { reap, DEFAULT_ARCHIVE_DAYS, DEFAULT_GRACE_HOURS, DEFAULT_SIGNAL_DAYS, MIN_SIGNAL_DAYS, KEEP_PERIODS } from './bus/reaper.ts';
import { dispatchState, effectiveLimit, loadDispatchConfig } from './dispatch/config.ts';
import { dispatchPass, passLine, resetSlot } from './dispatch/dispatch.ts';
import { checkoutOf, decidedNotes, decisionNote, fileDecider, once, quickWork, rejectOnHold, releaseDecision, verifiedMaybe, workDecision } from './autonomy/github-decisions.ts';
import { busPostIds, headingUnknownLine, pickupPause, sendHold, steerSetup, steeredHeading, steeredPublish, steeringFor, type Steering } from './autonomy/steer.ts';
import { describePull, plansWaiting, pullRefusal, steerPull } from './autonomy/steer-pull.ts';
import { DISPATCH_CMD_ENV, DryRunLauncher, configuredLauncher } from './dispatch/launcher.ts';
import { CHECKS, HOLDABLE_CHECKS, LEVELS, MODES, currentPolicy, describe, mergeVerdict, selectVerdict, setLevel, workVerdict, type Check, type HoldableCheck, type Mode, type Policy } from './autonomy/policy.ts';

const HELP = `lodestar — Opportunity Matrix + agent coordination

Matrix (reads matrix/opportunities on your current checkout)
  validate [--bus]                 Schema + dependency checks (CI runs this). --bus: also fail on malformed
                                   claims, presence, messages and review records on the bus. Other commands
                                   skip such a record and name it in a warning on stderr
  rank [--all]                     Open opportunities by WSJF, with readiness and claims
                                   A dependency on another project's item (\`project/OPP-0001\`, docs/portfolio.md) is
                                   looked up through the portfolio index: --index FILE, else ${INDEX_ENV}, else
                                   ~/.lodestar/index.yaml. validate, rank, next, dispatch and \`autonomy check select\` take --index
  graph [--all]                    The dependency map as a Mermaid flowchart: filled by pillar, bordered by status,
                                   claimed items and blocking edges marked (--all: finished items too)
  next [--any] [--limit N]         Ready, unclaimed, agent-workable items: selected ones, plus scored ones that fit
                                   the heading where the select check is auto (--any: every ready item)
  dashboard --out FILE [--date YYYY-MM-DD] [--sprint SPRINT-NN] [--weeks N] [--no-bus]
                                   The static Matrix dashboard, a planning report (not the Observatory): one
                                   self-contained HTML file with the ranked matrix, dependency map, sprint burndown,
                                   velocity trend, and agents and claims. No script, no network request; reads well
                                   on a phone. Read-only. --date fixes the day, so the same inputs give the same file
  due [--soon N] [--json] [--check]   The countdown: dated milestones (lodestar.yaml), open items by due day with
                                   owner and days left, human-led items with no date. --check exits 1 when
                                   anything is overdue or due after its milestone, or a passed milestone
                                   still has open undated items
  velocity [--weeks N] [--json] [--estimate E [--type T] [--pillar P]]
                                   Points finished per week and estimate error (actual vs estimated effort) by type
                                   and pillar. --estimate corrects a raw effort guess by that history: scoring reads it
  pi propose --weeks N [--date YYYY-MM-DD] [--velocity-weeks M] [--dry-run]
                                   Write matrix/pis/PI-NN.yaml: objectives and items for a PI of N weeks, within
                                   estimated capacity (past velocity x N; an estimate, never a promise). Committed
                                   (already selected) items first, then ready scored items by WSJF at calibrated
                                   cost. Writes that one new file and nothing else, and decides nothing. Offline:
                                   no bus, no network, no model; the heading is not applied. --dry-run prints it
  pi select PI-NN [--only OPP,OPP] [--drop OPP,OPP] [--note TEXT]
                                   Human only. Record the decision in the PI file and set the chosen scored
                                   items to \`selected\` (their status line and nothing else)
  pi reject PI-NN [--note TEXT]    Human only. Record the rejection in the PI file; no item is touched
  sprint draft --start YYYY-MM-DD --end YYYY-MM-DD --items OPP,OPP [--goal TEXT] [--dry-run]
                                   Write matrix/sprints/SPRINT-NN.yaml: a draft sprint plan. Writes that one new
                                   file and nothing else, and decides nothing. --dry-run prints it
  sprint accept SPRINT-NN [--note TEXT] [--date YYYY-MM-DD]
                                   Human only. Record the acceptance in the sprint file; no item is touched
  sprint burndown [SPRINT-NN] [--date YYYY-MM-DD] [--ref REF] [--json]
                                   Points remaining per day of the sprint (default: the highest-numbered one),
                                   read from git history: an item's points are its estimate at REF (default HEAD)
                                   and its finish day is the commit on REF's first-parent history that set it to
                                   done. Read-only and offline: no bus, no network, no model, no manual tally
  new --title T --type T --pillar P [--summary S] [--source S] [--mode M]
                                   Reserve an id on the bus and write a candidate file
  score OPP --from FILE [--dry-run]   Score a candidate from a proposal file (per score: score, why, confidence,
                                   evidence). Writes all five scores with their rationale and \`status: scored\`, or,
                                   when any score is uncertain, writes nothing and posts one \`question\` per uncertain
                                   score (exit 3). Never your own draft or claim, never a human-led item as an agent,
                                   never anything but a candidate. It does not select, claim or change the heading
  similar --title T [--summary S] [--threshold N] [--limit N] [--json]
                                   Is this idea already in the matrix? Compares its words with every item, finished
                                   and rejected ones too, and lists the nearest. Offline: no model, no network.
                                   Exit 0: nothing at or over the threshold (0 to 1, default ${DEFAULT_SIMILAR_THRESHOLD}); 1: a match; 2: usage error
  quick WHAT... [--type T] [--pillar P]   A one-off ask in one step: register this session if needed, reserve
                                   an id, write a minimal valid item and claim it. Finish it like any other item
                                   Passes the same work check as claim: refused where a human assigns work

Coordination (reads/writes the ${'`lodestar-bus`'} branch)
  hello --role R [--id ID] [--note N]   Register this session (roles: ${ROLES.join(', ')})
  whoami
  status                           Agents, claims (with staleness) and your unread count
  claim OPP [--steal] [--note N]   Take an opportunity (atomic; fails if someone holds it)
        [--for-human --note N]     Carry a decision the human made on a human-led item
  heartbeat [OPP] [--note N]       Keep your claims alive (do this at least daily)
  release OPP [--force]            Give an opportunity back
  post --to A,B --kind K [--opp OPP] [--reply-to ID] BODY...   (BODY "-" reads stdin)
                                   Kinds: ${KINDS.join(', ')}
  inbox [--all] [--mark-read]      Messages for you, your role, "all", or opps you hold
  thread OPP                       Full conversation about an opportunity

Dispatch (docs/dispatch.md): start a builder session per ready item, up to dispatch.max_agents in lodestar.yaml
  dispatch [--limit N] [--dry-run] [--json]   One pass: launch sessions for what \`next\` offers while there is room.
                                   Off until max_agents is above 0, and a dry run until ${'`LODESTAR_DISPATCH_CMD`'} names
                                   a launch command. --limit lowers the limit for this pass, never raises it
                                   With dispatch.max_reviewers above 0 it also issues a reviewer per open review or plan request.
                                   --summary-line ends with one line of counts and item ids for a scheduler (exit 1 if a launch failed)
  dispatch enabled                 Read-only: \`on\` or \`off\` and why, from lodestar.yaml alone (no bus, no identity)
  dispatch reset OPP               Human only. Let dispatch try an item again after its sessions failed to claim it

Observatory (the live 3D star chart of agents, gates and comms; \`warroom\` is an alias)
  observatory [--port N] [--demo] [--as ID] [--no-reliability] [--2d] [--portfolio FILE]
                                   Serve it on 127.0.0.1 (commands are given as a human)
  observatory --out FILE [--demo]  Write a static, read-only snapshot page (2D, works on a phone)
  observatory --entry [--demo]     Print this project's entry for a portfolio file (JSON)
  reap [--grace-hours N] [--archive-days N] [--signal-days N] [--dry-run]
                                   Warn stale claims, release them after the grace period (default 24h), archive
                                   old messages about finished items (default 30 days) and signal records older
                                   than --signal-days (default ${DEFAULT_SIGNAL_DAYS}, at least ${MIN_SIGNAL_DAYS}) outside each name's latest ${KEEP_PERIODS} periods
                                   It also lists approved posts held by a send lock nobody finished; it never changes them
  init [--level LEVEL] [--dry-run]   Put this repo on Lodestar: backlog folder, lodestar.yaml, scripts/lodestar,
                                   review skill, a CLAUDE.md section. Writes only what is missing.
  report [PATH...] [--days N] [--json] [--out FILE] [--index [FILE]]
                                   The log: what shipped, what needs a human, what's next. --index: the projects
                                   of the portfolio index that have a local \`path\`, when no PATH is given
                                   (--days 1 = morning log, 7 = weekly report; PATHs: several repos in one report)

${CHANNELS_HELP}

${SIGNALS_HELP}

  event --theater T --title TEXT [--severity S] [--opp OPP] [--link URL] [DETAIL...]
                                   Report ops activity (theaters: ${THEATERS.join(', ')}; severities: ${SEVERITIES.join(', ')})

Incidents (docs/incidents.md): a failed check reaches the bus, the fix jumps the queue
  incident open --check NAME --url RUN_URL [DETAIL...]
                                   Record the incident, create its scored fix item (first in \`next\` until closed) and
                                   send the human one message. Safe to call again: a repeat attaches to the open incident
  incident close [ID | --check NAME] --resolution TEXT [--owner WHO] [--due YYYY-MM-DD]
                                   Record the resolution and write the write-up from ${TEMPLATE_FILE}
                                   (owner defaults to you, due in 5 days); commit the file in a PR
  incident list [--all] [--json]   Open incidents (--all: closed ones too)

Publishing (docs/publishing.md): queue, legal gate, approval, hold, schedule, send
  posts queue --channel C [--kind K] [--at ISO] [--ref R] [--theater T] [--opp OPP] BODY...   (BODY "-" reads stdin)
                                   Queue a public post. --ref is your own id: queueing it twice is a no-op
  posts list [--all] [--json]      Posts waiting at the gate, with kind, legal state and schedule (--all: history too)
  posts legal ID --pass|--fail [--note N]   The legal gate: someone other than the author records the verdict
  posts approve|reject ID [--reason R]   Pass or stop a post (agents may approve only when the automation level allows)
  posts due [--json]               Approved posts whose time has come
  posts run [--dry-run] [--limit N]   Send every due post through its channel's adapter and mark it published (exit 1: a send failed; 3: a post is held for a human)
  posts published ID [--link URL]  Record that an approved post went out by hand

Automation level (docs/autonomy.md): who passes each check, from human-in-the-loop to fully agentic
  autonomy [show]                  The effective level and what it means for each check
  autonomy set LEVEL [--check C=MODE,...] [--hold-hours N | C=N,...]   Human only. Levels: ${LEVELS.join(', ')}
                                   Checks: ${CHECKS.join(', ')}; modes: ${MODES.join(', ')}
  autonomy check work|select|plan|merge|release|publish [--opp OPP] [--pr N] [--post ID] [--issue N]
                                   Exits 0 only when that step may go ahead now

Heading (docs/autonomy.md): the direction a human sets; where select is auto, agents pick scored items that fit it
  heading [show]                   The effective heading and what it makes pickable
  heading set [--note TEXT] [--pillar A,B] [--theater A,B] [--type A,B] [--milestone A,B]
              [--include OPP,OPP] [--exclude OPP,OPP] [--max-effort N]   Human only. Replaces the heading
  heading clear                    Human only. Back to lodestar.yaml's heading (or none)

Steering by reply (docs/autonomy.md, verified mode with humans.decisions_issue): a listed login's comment lines on the
decisions issue: \`post ID: hold\`, \`post ID: Approved\`, \`pickup: pause\`, \`pickup: resume\`, \`heading: pillar=A type=T ...\`, \`heading: clear\`
  steer pull [--dry-run]           Answer new steering comments once: a receipt on the bus each (never evidence; the checks read GitHub)

Spend (docs/autonomy.md): what the runs cost, and the weekly cap that pauses pickup
  spend [show]                     This week's spend, the cap, and whether pickup is paused
  spend record --amount N --unit <${UNITS.join('|')}> [--opp OPP] [--note N]
                                   Report what a run cost (self-reported; any registered identity)
  spend cap N [--unit U]           Human only. Set the weekly cap on the bus (overrides lodestar.yaml's \`spend:\` key)
  spend cap --clear                Human only. Back to lodestar.yaml's cap (or none)
  spend resume                     Human only. Lift the pause for the rest of this week (ISO week, UTC)

${PRIVACY_HELP}

${DB_HELP}

${VAULT_HELP}

${DISCOVER_HELP}

${DOCS_HELP}

Issues sync (one-way: the matrix is canonical; needs GITHUB_TOKEN, GITHUB_REPOSITORY)
  issues sync [--dry-run]          Mirror scored/selected items to GitHub Issues; close done/rejected ones

Branches (needs GITHUB_TOKEN, GITHUB_REPOSITORY)
  branches prune [--dry-run]       Delete remote branches whose PR merged. Never the default branch, the bus,
                                   a protected branch, one with an open PR or a claim, or one that moved since

Review gate (a PR merges only when another agent approved its current head)
  review request --pr N [--opp OPP] [--url URL]          Claim holder: ask for review (opp from branch if omitted)
  review submit --pr N --sha SHA --verdict V [--blocking N] BODY...   (BODY "-" reads stdin)
                                   Reviewer. Verdicts: ${VERDICTS.join(', ')}
  review status --pr N [--sha SHA] Gate verdict for the PR's current head; exits 0 only when approved
  review gate-all                  CI: publish the gate as a commit status on every open PR
`;

/**
 * An error as printed: each of its lines through `safeLine`, so text from a bus record or a file
 * that reached the message shows as escapes. The line breaks are the caller's (a list of problems,
 * the help text). 4000, so that a line `validate` already cut at 1000 is not cut a second time.
 */
const errorText = (message: string) => `error: ${message}`.split('\n').map((line) => safeLine(line, 4000)).join('\n');

function fail(message: string): never {
  console.error(errorText(message));
  process.exit(1);
}

/** A decision that passed, or the command fails with its reason. */
function passed<T extends { ok: true }>(r: T | { ok: false; reason: string }): T {
  return r.ok ? r : fail(r.reason);
}

const ago = (iso: string) => {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return mins < 60 ? `${mins}m ago` : mins < 2880 ? `${Math.round(mins / 60)}h ago` : `${Math.round(mins / 1440)}d ago`;
};

/** A table for the terminal. Every cell is shown with `visible`, so no table prints a cell's hidden characters; widths are those of the cells as shown. */
function table(rows: string[][]): string {
  const shown = rows.map((r) => r.map((c) => visible(c)));
  const widths = shown[0]!.map((_, i) => Math.max(...shown.map((r) => (r[i] ?? '').length)));
  return shown.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

function matrixOrDie(repo: string) {
  const { opportunities, errors } = loadMatrix(repo);
  if (errors.length) fail(`matrix is invalid (run \`lodestar validate\`):\n  ${errorLines(errors)}`);
  return opportunities;
}

/**
 * What each cross-repo dependency resolves to, for the commands that decide readiness. Warnings go
 * to stderr. A matrix with no such dependency costs nothing: no index lookup, no git command.
 */
function externalOf(repo: string, opps: Opportunity[], index: string | undefined): ExternalDeps {
  const r = resolveExternal(opps, { flag: index, repo });
  for (const w of r.warnings) console.error(`warning: ${w}`);
  return r.statuses;
}

function publishConfigOrDie(repo: string) {
  try {
    return loadPublishConfig(repo);
  } catch (e) {
    fail((e as Error).message);
  }
}

/** The sprint the Matrix dashboard shows with its burndown, or one line saying why there is no chart. Never throws. */
function sprintForDashboard(repo: string, wanted: string | undefined, asOf: string): DashboardInputs['sprint'] {
  const loaded = loadSprints(repo);
  if (loaded.errors.length) return { note: 'A sprint file is invalid (`lodestar validate`), so no burndown is shown.' };
  if (!loaded.sprints.length) return { note: 'No sprint file yet (`lodestar sprint draft`), so there is no burndown to show.' };
  const number = (s: { sprint: { id: string } }) => Number(s.sprint.id.slice('SPRINT-'.length));
  const found = wanted === undefined ? [...loaded.sprints].sort((a, b) => number(b) - number(a))[0]! : loaded.sprints.find((s) => s.sprint.id === wanted);
  if (!found) return { note: 'That sprint is not on this checkout, so no burndown is shown.' };
  try {
    const history = readHistory(repo, 'HEAD', found.sprint.items);
    if (history.shallow) return { note: 'This clone is shallow, so finish days cannot be read from git history and no burndown is shown. Fetch the full history.' };
    return { sprint: found.sprint, burndown: buildBurndown(found.sprint, history, asOf) };
  } catch (e) {
    if (e instanceof HistoryError) return { note: 'The sprint history could not be read from git, so no burndown is shown.' };
    throw e;
  }
}

/**
 * The human identities for a display-only stale mark (`status`, `rank`, `graph`). Those lists
 * answer even while an unreadable presence record hides who is a human: the mark then falls back
 * to the heartbeat alone, and a warning says so.
 */
function humansForMarks(view: BusView | null): Set<string> {
  try {
    return humansOf(view);
  } catch (e) {
    console.error(safeLine(`warning: stale marks go by heartbeat alone, a human's claim may show as stale (${(e as Error).message.split('\n')[0]})`));
    return new Set();
  }
}

function tryBus(repo: string): BusView | null {
  try {
    return fetchBus(repo);
  } catch (e) {
    console.error(safeLine(`warning: could not reach the bus (${(e as Error).message.split('\n')[0]})`));
    return null;
  }
}

/** A message on stdout, with its bytes made safe for a terminal and its body framed (src/bus/render.ts). */
function printMessage(m: Message) {
  console.log(renderMessage(m, { when: ago(String(m.at)), columns: process.stdout.isTTY ? process.stdout.columns : undefined }));
}

function readBody(positionals: string[]): string {
  return positionals.join(' ') === '-' ? readFileSync(0, 'utf8') : positionals.join(' ');
}

async function review(repo: string, sub: string | undefined, positionals: string[], flags: Record<string, string | boolean | undefined>) {
  const pr = flags.pr ? Number(flags.pr) : NaN;
  if (sub !== 'gate-all' && !Number.isInteger(pr)) fail('review requires --pr <number>');
  switch (sub) {
    case 'request': {
      const branch = (flags.branch as string) ?? git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const opp = (flags.opp as string) ?? /^opp\/(OPP-\d{4})-/.exec(branch)?.[1];
      if (!opp) fail('review request needs --opp OPP-XXXX (or run it from an opp/OPP-XXXX-* branch)');
      const r = requestReview(repo, requireAgent(repo), { pr, branch, opp, url: flags.url as string });
      return console.log(`review requested for PR #${r.pr} (author ${r.author}); reviewers notified`);
    }
    case 'submit': {
      const sha = (flags.sha as string) ?? fail('submit requires --sha: the exact head commit you reviewed');
      const head = prHead(repo, pr);
      if (head !== sha) fail(`PR #${pr} head is now ${head.slice(0, 7)}, not ${sha.slice(0, 7)}. Review the new head.`);
      const r = submitReview(repo, requireAgent(repo), {
        pr,
        sha,
        verdict: flags.verdict as Verdict,
        blocking: Number(flags.blocking ?? 0),
        body: readBody(positionals),
      });
      return console.log(`recorded ${r.verdict} on PR #${pr} @ ${sha.slice(0, 7)}`);
    }
    case 'status': {
      const sha = prHead(repo, pr);
      if (flags.sha && flags.sha !== sha) fail(`PR #${pr} head is ${sha.slice(0, 7)}, not ${String(flags.sha).slice(0, 7)}: the gate only judges the current head`);
      const view = fetchBus(repo);
      let ctx: Awaited<ReturnType<typeof gateContext>>;
      try {
        ctx = await gateContext(repo, view);
      } catch (e) {
        // Fail closed, as the merge check does: without main, verified mode is unknown.
        console.log(`PENDING: ${gateUnknown(e)}`);
        process.exit(1);
      }
      const { settings } = ctx;
      const { reviews, gate } = judgeFor(view, pr, sha, settings, ctx.humans, maxAgentsOf(repo), await ctx.approval(pr, sha));
      for (const r of reviews) {
        console.log(`  ${fieldText(r.at)}  ${fieldText(r.reviewer).padEnd(16)} ${r.verdict.padEnd(16)} @ ${fieldText(r.sha.slice(0, 7))}${r.sha === sha ? '' : ' (outdated)'}`);
      }
      // Under `any` the output is what it always was; `issued` says so, and why nothing may be coming.
      if (settings.mode === 'issued') console.log(describeReviewers(settings, maxAgentsOf(repo)).join('\n'));
      console.log(`${gate.state.toUpperCase()}: ${visible(gate.description)}`);
      if (gate.state !== 'success') process.exit(1);
      return;
    }
    case 'gate-all': {
      const token = process.env.GITHUB_TOKEN ?? fail('GITHUB_TOKEN is required');
      const slug = process.env.GITHUB_REPOSITORY ?? fail('GITHUB_REPOSITORY is required');
      const view = fetchBus(repo);
      // The workflow checks out `main`, so the mode is read from `main` (and never from a PR's branch).
      let ctx: Awaited<ReturnType<typeof gateContext>> | null = null;
      let unknown = '';
      try {
        ctx = await gateContext(repo, view);
      } catch (e) {
        unknown = gateUnknown(e);
      }
      for (const p of await openPulls(token, slug)) {
        // Fail closed, as the merge check does: without main, verified mode is unknown and nothing passes.
        const gate: Gate = ctx ? judgeFor(view, p.number, p.sha, ctx.settings, ctx.humans, maxAgentsOf(repo), await ctx.approval(p.number, p.sha)).gate : { state: 'pending', description: unknown };
        await setStatus(token, slug, p.sha, gate, `https://github.com/${slug}/tree/${BUS_BRANCH}/reviews/pr-${p.number}`);
        console.log(`#${p.number} @ ${p.sha.slice(0, 7)}: ${gate.state} (${visible(gate.description)})`);
      }
      return;
    }
    default:
      fail('review subcommands: request, submit, status, gate-all');
  }
}

/**
 * What the review gate reads beyond the bus, exactly as `autonomy check merge` reads it: verified
 * mode from main (a branch can't switch it off, decision 0049), the humans who decide under it (none
 * from the bus when it is on), and in verified mode a listed login's GitHub approval of the head.
 * Throws when main can't be read; callers fail closed.
 */
async function gateContext(repo: string, view: BusView) {
  const verified = verifiedAtMain(repo);
  const settings: ReviewSettings = { ...reviewSettings(repo), ...(verified ? { verified: true } : {}) };
  const access = verified ? await githubAccess(repo, verified) : null;
  return {
    settings,
    humans: () => decidingHumans(repo, view, verified),
    approval: (pr: number, sha: string) => githubApprovalOf(access, pr, sha),
  };
}

const gateUnknown = (e: unknown) => `the review gate waits: verified mode on main could not be read (${oneLineText((e as Error).message)})`;

/**
 * A listed login's GitHub approval of `sha` (decision 0049), or undefined: only with a token that is
 * not a listed login's own (shared credentials prove nothing), and never past a listed login's objection.
 */
async function githubApprovalOf(access: Access | null, pr: number, sha: string): Promise<string | undefined> {
  if (access?.state !== 'ok') return undefined;
  try {
    const got = await mergeEvidence(access, pr, sha);
    return got.humans.objectedBy ? undefined : got.humans.approvedBy;
  } catch {
    return undefined;
  }
}

/** Whether this checkout turns verified mode on, without reaching main (validate stays offline); unreadable counts as on. */
function verifiedOffline(repo: string): boolean {
  try {
    return !!verifiedConfig(repo);
  } catch {
    return true;
  }
}

/** Review settings for text only (show, status, validate): flagged verified when main, else this checkout, has it on. */
function shownReviewSettings(repo: string): ReviewSettings {
  let verified: boolean;
  try {
    verified = !!(verifiedAtMain(repo) ?? verifiedConfig(repo));
  } catch {
    verified = verifiedOffline(repo);
  }
  return { ...reviewSettings(repo), ...(verified ? { verified: true } : {}) };
}

/** `--hold-hours 2` (every holdable check) or `--hold-hours publish=8,merge=1` (per check). */
function parseHoldHours(raw: string): number | Partial<Record<HoldableCheck, number>> {
  const positive = (v: string) => {
    const n = Number(v);
    if (!(n > 0) || n > 24 * 14) fail('--hold-hours takes hours between 0 and 336');
    return n;
  };
  if (!raw.includes('=')) return positive(raw);
  const out: Partial<Record<HoldableCheck, number>> = {};
  for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [c, v] = pair.split('=');
    if (!(HOLDABLE_CHECKS as readonly string[]).includes(c!)) fail(`--hold-hours checks: ${HOLDABLE_CHECKS.join(', ')}`);
    out[c as HoldableCheck] = positive(v ?? '');
  }
  return out;
}

/** `dispatch.max_agents` on this checkout; an invalid `dispatch:` key reads as off. */
function maxAgentsOf(repo: string): number {
  try {
    return loadDispatchConfig(repo).maxAgents;
  } catch {
    return 0;
  }
}

function policyOf(repo: string, view: BusView | null): Policy {
  return currentPolicy(repo, view, decidingHumans(repo, view));
}

/** GitHub, opened for verified evidence (only ever called with verified mode on). */
function githubAccess(repo: string, cfg: NonNullable<ReturnType<typeof verifiedConfig>>): Promise<Access> {
  return openEvidence(cfg, { token: process.env.GITHUB_TOKEN, seen: githubSlugSources(repo) });
}

/** Steering by reply (decision 0050): reads the decisions issue only when verified mode on main has one. */
function steering(repo: string): Promise<Steering> {
  return steeringFor(repo, steerEnvOf(repo));
}

const steerEnvOf = (repo: string) => ({ token: process.env.GITHUB_TOKEN, seen: githubSlugSources(repo) });

/** `lodestar autonomy` in verified mode: what counts, and whether agents share a listed account. */
async function describeVerified(repo: string): Promise<string | null> {
  const local = verifiedConfig(repo);
  if (!local) return null;
  // The settings the checks use: main's where main can be read (OPP-0136), else this checkout's.
  let cfg = local;
  try {
    cfg = verifiedAtMain(repo) ?? local;
  } catch {
    cfg = local;
  }
  const access = await githubAccess(repo, cfg);
  const lines = [
    `verified mode: on. Human decisions count only from GitHub logins ${[...cfg.logins].join(', ')}; bus identities with the human role pass no check.`,
    `  plan decisions: comment lines \`plan OPP-XXXX: Approved\` ${cfg.decisionsIssue ? `on issue #${cfg.decisionsIssue}` : '(set humans.decisions_issue, or pass --issue N)'}; merges: a review on the head or \`merge #N <head sha>: Approved\`.`,
    cfg.decisionsIssue
      ? `  steering by reply: comment lines \`post ID: hold\`, \`pickup: pause\`, \`pickup: resume\`, \`heading: ...\` on issue #${cfg.decisionsIssue} (docs/autonomy.md "Steering by reply").`
      : `  steering by reply: off until humans.decisions_issue is set.`,
    `  work orders, releases, PI and sprint decisions: comment lines \`order OPP-XXXX: Approved\`, \`release <full HEAD sha>: Approved\`, \`pi PI-NN: Approved\`, \`sprint SPRINT-NN: Approved\` on the decisions issue (decision 0070).`,
    `  rejecting a post: \`lodestar posts reject\` records a hold a listed login gave (\`post ID: hold\`), only from a read with an account agents don't share (decision 0070).`,
    `  the legal gate, the spend cap and its lift, and Observatory commands have no GitHub route yet (OPP-0149). The way out is always humans.verified: false in ${CONFIG_FILE} on main.`,
  ];
  const pin = repositoryPinWarning(cfg);
  if (pin) lines.push(`  ${pin}`);
  if (access.state !== 'ok') lines.push(`  WARNING: ${access.reason}`);
  return lines.join('\n');
}

/**
 * The policy a check uses (OPP-0120, decision 0071). Verified mode off, in this checkout and in main
 * as last fetched: exactly as before (the checkout's policy and the bus), with no fetch and no GitHub
 * call, unless `atMain` (the plan and merge checks, which always read verified mode from main).
 * Verified mode on: `autonomy:` and `humans:` come from one fetched origin/main commit, and count
 * only when that lodestar.yaml's provenance is proven; otherwise the check waits, saying why.
 */
type Gated = { wait: string } | { wait?: undefined; verified: ReturnType<typeof verifiedConfig>; policy: Policy; humans: Set<string>; provenance?: string };
async function gatedPolicy(repo: string, bus: BusView | null | (() => BusView | null), atMain = false): Promise<Gated> {
  const viewOf = () => (typeof bus === 'function' ? bus() : bus);
  const off = (verified: ReturnType<typeof verifiedConfig>): Gated => {
    const view = viewOf();
    const humans = decidingHumans(repo, view, verified);
    return { verified, policy: currentPolicy(repo, view, humans), humans };
  };
  if (!atMain && !verifiedMaybeOn(() => verifiedConfig(repo), mainSnapshot(repo, { fetch: false }))) return off(null);
  const snap = mainSnapshot(repo);
  let verified: ReturnType<typeof verifiedConfig>;
  try {
    verified = effectiveVerified(() => verifiedConfig(repo), asMainConfig(snap));
  } catch (e) {
    return { wait: (e as Error).message.split('\n')[0]! };
  }
  if (!verified) return off(null);
  const cfg = verified;
  const trusted = await trustedPolicy(snap, () => githubAccess(repo, cfg));
  if (!trusted.ok) return { wait: `${trusted.reason}. ${VERIFIED_NOTE}` };
  return { verified, policy: trusted.policy, humans: decidingHumans(repo, viewOf(), verified), provenance: trusted.reason };
}

async function autonomy(repo: string, sub: string | undefined, positionals: string[], flags: Record<string, string | boolean | undefined>) {
  switch (sub ?? 'show') {
    case 'show': {
      const view = tryBus(repo);
      const gated = await gatedPolicy(repo, view);
      console.log(describe(gated.wait === undefined ? gated.policy : policyOf(repo, view)));
      // Which reviewer mode the repo is in (docs/dispatch.md): a repo setting, not part of the level.
      console.log(describeReviewers(shownReviewSettings(repo), maxAgentsOf(repo)).join('\n'));
      const verified = await describeVerified(repo);
      if (verified) console.log(verified);
      // Verified mode: whether lodestar.yaml on main is proven, and so whether its policy counts (OPP-0120).
      if (gated.wait !== undefined) console.log(`  provenance: NOT proven, every check waits: ${gated.wait}`);
      else if (gated.provenance) console.log(`  provenance: proven: ${gated.provenance}`);
      return;
    }
    case 'set': {
      if (verifiedConfig(repo)) fail(`${VERIFIED_NOTE}. The automation level is the \`autonomy:\` key of ${CONFIG_FILE} on main: change it in a PR that a listed login approves (a review, or a comment line \`merge #N <head sha>: Approved\`).`);
      const level = positionals[0];
      if (!level || !(LEVELS as readonly string[]).includes(level)) fail(`autonomy set needs a level: ${LEVELS.join(', ')}`);
      const checks: Partial<Record<Check, Mode>> = {};
      for (const pair of String(flags.check ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
        const [c, m] = pair.split('=');
        if (!(CHECKS as readonly string[]).includes(c!) || !(MODES as readonly string[]).includes(m!)) fail(`--check takes CHECK=MODE pairs (checks: ${CHECKS.join(', ')}; modes: ${MODES.join(', ')})`);
        checks[c as Check] = m as Mode;
      }
      const hold = flags['hold-hours'] === undefined ? undefined : parseHoldHours(String(flags['hold-hours']));
      setLevel(repo, requireAgent(repo), {
        level: level as Policy['level'],
        ...(Object.keys(checks).length ? { checks } : {}),
        ...(hold !== undefined ? { hold_hours: hold } : {}),
      });
      return console.log(describe(policyOf(repo, fetchBus(repo))));
    }
    case 'check': {
      const check = positionals[0] as Check;
      if (!(CHECKS as readonly string[]).includes(check)) fail(`autonomy check needs one of: ${CHECKS.join(', ')}`);
      // Verified mode is read from main for every check, so a branch can't switch it off for itself
      // (decisions 0049, 0071); the plan and merge checks always fetch main. With verified mode on, the
      // policy is lodestar.yaml's on main, counted only once its provenance is proven (OPP-0120).
      // When main can't be read, or the provenance isn't proven, the check refuses.
      // The bus is fetched after main is read, so a check whose main can't be read refuses first.
      let busView: BusView | undefined;
      const bus = () => (busView ??= fetchBus(repo));
      const gated = await gatedPolicy(repo, bus, check === 'plan' || check === 'merge');
      if (gated.wait !== undefined) {
        console.log(`WAIT (${check}): ${gated.wait}`);
        process.exit(1);
      }
      const { verified, policy, humans } = gated;
      const view = bus();
      // In verified mode a bus identity with the human role is judged as an agent (decision 0049).
      const agent = deciderOf(repo, requireAgent(repo), verified);
      let v: { ok: boolean; reason: string };
      switch (check) {
        case 'work': {
          // In verified mode only a GitHub `order` line orders work (decision 0070). The decisions
          // issue is read once, for the order and for the pickup pause.
          const read = once(() => steering(repo));
          v = await workDecision({ verified }, policy, agent, read, { opp: flags.opp as string | undefined, messages: flags.opp ? thread(view, flags.opp as string) : [], humans });
          // The spend cap pauses pickup whatever the level says, and an order does not lift it.
          if (v.ok) {
            const holds = flags.opp ? listClaims(view).some((c) => c.opp === flags.opp && c.agent === agent.id) : false;
            const pickup = pickupVerdict(spendStatus(repo, view, humans), agent, { holds, steer: pickupPause(await read()) });
            if (!pickup.ok) v = pickup;
          }
          break;
        }
        case 'select': {
          v = selectVerdict(policy);
          const id = flags.opp as string | undefined;
          if (id) {
            const opps = matrixOrDie(repo);
            const incidents = openIncidents(listIncidents(view));
            // An open incident's fix item lives on the bus until its claimant's PR adds it to the matrix.
            const opp = opps.find((o) => o.id === id) ?? incidents.find((i) => i.item.id === id)?.item ?? fail(`${id} is not in the matrix on this checkout`);
            const steered = steeredHeading(await steering(repo), () => currentHeading(repo, view, humans));
            v = pickVerdict(opp, opps, { selectAuto: v.ok && !steered.unknown, heading: steered.current.heading, incidents, external: externalOf(repo, opps, flags.index as string | undefined) });
            if (steered.unknown) v = { ...v, reason: `${v.reason} (${headingUnknownLine(steered.unknown)})` };
          }
          break;
        }
        case 'plan': {
          const opp = (flags.opp as string) ?? fail('autonomy check plan needs --opp');
          const settings: ReviewSettings = { ...reviewSettings(repo), ...(verified ? { verified: true } : {}) };
          // Under `issued` an objection counts from whoever `any` would hear, and a waiting plan says why.
          if (verified) {
            const mode = policy.checks.plan;
            const issue = flags.issue ?? flags.pr;
            const n = issue === undefined ? undefined : Number(issue);
            if (n !== undefined && !(Number.isInteger(n) && n > 0)) fail('--issue takes an issue or PR number');
            const got = await planEvidence(await githubAccess(repo, verified), opp, n ? { issue: n } : {});
            // Only GitHub speaks for the human here; nothing on the bus may pose as it.
            const busOnly = thread(view, opp).filter((m) => !m.from.startsWith('github:'));
            // A failed read with a place to read could hide a "no": it waits even under auto (decision 0068).
            const waits = planWaits(got, mode);
            if (waits) {
              v = { ok: false, reason: waits };
            } else {
              const decisions = got.decisions ?? [];
              const merged = [...busOnly, ...decisions].sort((a, b) => a.at.localeCompare(b.at));
              v = planVerdictFor(policy, view, merged, opp, agent.id, new Set(decisions.map((m) => m.from)), settings, reviewersOf(view), Date.now(), maxAgentsOf(repo));
              if (!got.decisions) v = { ...v, reason: `${v.reason} (the human's say on GitHub was not read: ${got.reason})` };
            }
          } else {
            v = planVerdictFor(policy, view, thread(view, opp), opp, agent.id, humans, settings, reviewersOf(view), Date.now(), maxAgentsOf(repo));
          }
          // A skipped message might be a human's "Not yet", or a newer plan: it never lets a plan pass.
          const unread: Skipped[] = [];
          listMessages(view, unread);
          if (v.ok && unread.length) {
            v = { ok: false, reason: `unreadable message(s) on the bus might be a decision on this plan: ${unread.map((s) => s.path).join(', ')}. A human must repair or remove them (\`lodestar validate --bus\` lists every one)` };
          }
          break;
        }
        case 'merge': {
          const pr = Number(flags.pr);
          if (!Number.isInteger(pr)) fail('autonomy check merge needs --pr');
          const sha = prHead(repo, pr);
          const settings: ReviewSettings = { ...reviewSettings(repo), ...(verified ? { verified: true } : {}) };
          // In verified mode the human's say comes from GitHub only; it is read whatever the mode, since
          // a veto and a change to the guarded lodestar.yaml keys matter even under auto.
          const access = verified ? await githubAccess(repo, verified) : null;
          let got: Awaited<ReturnType<typeof mergeEvidence>> | { error: string } | null = null;
          if (access && access.state !== 'missing') {
            try {
              got = await mergeEvidence(access, pr, sha);
            } catch (e) {
              got = { error: (e as Error).message };
            }
          }
          // A listed login's approval of the head is the human's approval at the gate too, as `review status` counts it.
          const githubApproval = access?.state === 'ok' && got && !('error' in got) && !got.humans.objectedBy ? got.humans.approvedBy : undefined;
          const judged = judgeFor(view, pr, sha, settings, humans, maxAgentsOf(repo), githubApproval);
          const { request, gate } = judged;
          const reviews = judged.reviews.filter((r) => r.sha === sha && r.verdict !== 'comment');
          // Each human's newest verdict on this head counts; a later approval lifts their own objection.
          const humanLatest = new Map(reviews.filter((r) => humans.has(r.reviewer)).map((r) => [r.reviewer, r.verdict]));
          const approvedAt = reviews.filter((r) => r.verdict === 'approve').at(-1)?.at;
          if (verified && access) {
            const inputs = mergeInputs(access, policy.checks.merge, got);
            v = 'ok' in inputs ? { ok: false, reason: `${inputs.reason}. ${VERIFIED_NOTE}` } : mergeVerdict(policy, { gate: gate.state, approvedAt, ...inputs });
          } else {
            v = mergeVerdict(policy, {
              gate: gate.state,
              approvedAt,
              humanApproved: [...humanLatest.values()].includes('approve'),
              humanObjected: [...humanLatest.values()].includes('request-changes'),
            });
          }
          // Under `issued` a waiting gate says why, and what a human can do about it.
          if (!v.ok && settings.mode === 'issued' && gate.state === 'pending') v = { ok: false, reason: `${v.reason}. ${gate.description}` };
          break;
        }
        case 'release':
          // In verified mode a `release <HEAD sha>: Approved` line approves this clean checkout (decision 0070).
          v = await releaseDecision(verified, policy, agent, () => steering(repo), () => checkoutOf(repo));
          break;
        case 'publish': {
          const id = (flags.post as string) ?? fail('autonomy check publish needs --post ID');
          const p = listPosts(view).find((x) => x.id === id) ?? fail(`no post ${id}`);
          const config = publishConfigOrDie(repo);
          v = steeredPublish(await steering(repo), { policy, config, agent, post: p, postIds: busPostIds(view), humans }, () => publishInVerified(repo, policy, config, p, approveVerdict(policy, config, agent, p, Date.now(), humans)));
          break;
        }
      }
      console.log(`${v.ok ? 'GO' : 'WAIT'} (${check}: ${policy.checks[check]}, level ${policy.level}): ${v.reason}`);
      if (!v.ok) process.exit(1);
      return;
    }
    default:
      fail('autonomy subcommands: show, set, check');
  }
}

const csv = (v: string | boolean | undefined) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

/** In verified mode with a decisions issue, where the heading is set instead of the bus. */
function headingOnGithub(repo: string): string | null {
  const setup = steerSetup(repo);
  if (setup.state !== 'on') return null;
  return `${VERIFIED_NOTE}. The heading is set on GitHub: a listed login writes a comment line \`heading: pillar=A,B type=T theater=T milestone=M max-effort=N\` (any of them) or \`heading: clear\` on issue #${setup.issue} (docs/autonomy.md "Steering by reply")`;
}

async function heading(repo: string, sub: string | undefined, flags: Record<string, string | boolean | undefined>) {
  const show = async (view: BusView | null) => {
    const humans = decidingHumans(repo, view);
    const steered = steeredHeading(await steering(repo), () => currentHeading(repo, view, humans));
    const current = steered.current;
    const policy = currentPolicy(repo, view, humans);
    console.log(steered.unknown ? headingUnknownLine(steered.unknown) : describeHeading(current));
    console.log(
      policy.checks.select === 'auto'
        ? `  select is auto (level ${policy.level}): agents pick selected items first, then scored items that fit this heading`
        : `  select is human (level ${policy.level}): agents pick only items a human marked selected; the heading takes over at autopilot or with \`--check select=auto\``,
    );
    const unknown = unknownIds(current.heading, loadMatrix(repo).opportunities.map((o) => o.id));
    if (unknown.length) console.log(`  warning: not in the matrix on this checkout: ${unknown.join(', ')}`);
  };
  switch (sub ?? 'show') {
    case 'show':
      return show(tryBus(repo));
    case 'set': {
      const raw = {
        ...(typeof flags.note === 'string' ? { note: flags.note } : {}),
        ...(flags.pillar ? { pillars: csv(flags.pillar) } : {}),
        ...(flags.theater ? { theaters: csv(flags.theater) } : {}),
        ...(flags.type ? { types: csv(flags.type) } : {}),
        ...(flags.milestone ? { milestones: csv(flags.milestone) } : {}),
        ...(flags.include ? { include: csv(flags.include) } : {}),
        ...(flags.exclude ? { exclude: csv(flags.exclude) } : {}),
        ...(flags['max-effort'] !== undefined ? { max_effort: Number(flags['max-effort']) } : {}),
      };
      if (verifiedConfig(repo)) fail(headingOnGithub(repo) ?? noGithubRouteYet('Setting the heading on the bus'));
      if (!Object.keys(raw).length) fail('heading set needs at least one of --note, --pillar, --theater, --type, --milestone, --include, --exclude, --max-effort');
      const parsed = Heading.safeParse(raw);
      if (!parsed.success) fail(`heading is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
      setHeading(repo, requireAgent(repo), parsed.data);
      return show(fetchBus(repo));
    }
    case 'clear':
      if (verifiedConfig(repo)) fail(headingOnGithub(repo) ?? noGithubRouteYet('Clearing the heading on the bus'));
      setHeading(repo, requireAgent(repo), null);
      return show(fetchBus(repo));
    default:
      fail('heading subcommands: show, set, clear');
  }
}

/**
 * `similar` answers with its exit code (0 none, 1 match), so nothing else may end it with 1: a
 * mistyped flag or a matrix that cannot be read is exit 2 with one line, and never reads as "a match".
 */
function usage(message: string): never {
  console.error(errorText(message));
  process.exit(2);
}

function spendLines(s: SpendStatus): string[] {
  const cap = s.cap
    ? `${describeCap(s.cap)} (${s.capSource === 'bus' ? `set by ${s.capSetBy} at ${s.capSetAt}` : `from ${CONFIG_FILE}`})`
    : `none set (a \`spend:\` key in ${CONFIG_FILE}, or \`lodestar spend cap N\` as a human)`;
  return [
    `spend this week (from ${s.weekStart.slice(0, 10)}, UTC): ${describeTotals(s.spent)}`,
    `  weekly cap: ${cap}`,
    ...(s.lift ? [`  pause lifted by ${s.lift.by} at ${s.lift.at}; ${describeTotals(s.lift.spentSince)} spent since`] : []),
    s.paused ? `  PAUSED: ${s.reason}` : `  pickup is open: ${s.reason}`,
  ];
}

async function spend(repo: string, sub: string | undefined, positionals: string[], flags: Record<string, string | boolean | undefined>) {
  const show = (view: BusView | null) => console.log(spendLines(spendStatus(repo, view, decidingHumans(repo, view))).join('\n'));
  const unitOf = (fallback?: Unit): Unit => {
    const unit = (flags.unit as string | undefined) ?? fallback ?? fail(`--unit is required: ${UNITS.join(' or ')}`);
    if (!(UNITS as readonly string[]).includes(unit)) fail(`--unit must be one of: ${UNITS.join(', ')}`);
    return unit as Unit;
  };
  const amountOf = (raw: string | boolean | undefined, what: string): number => {
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!(Number.isFinite(n) && n > 0)) fail(`${what} takes a number above 0`);
    return n;
  };
  switch (sub ?? 'show') {
    case 'show':
      return show(tryBus(repo));
    case 'record': {
      const agent = requireAgent(repo);
      const amount = amountOf(flags.amount, '--amount');
      const unit = unitOf();
      const opp = flags.opp as string | undefined;
      if (opp !== undefined && !/^OPP-\d{4}$/.test(opp)) fail('--opp must look like OPP-0001');
      if (unit === 'tokens' && !Number.isInteger(amount)) fail('a token count is a whole number');
      const r = recordSpend(repo, agent, { amount, unit, opp, note: flags.note as string | undefined });
      console.log(`recorded ${describeTotals({ [r.unit]: r.amount })}${r.opp ? ` on ${r.opp}` : ''} from ${r.from}`);
      const view = fetchBus(repo);
      const s = spendStatus(repo, view, decidingHumans(repo, view));
      if (s.paused) console.log(`PAUSED: ${s.reason}`);
      return;
    }
    case 'cap': {
      // Raising or removing the cap is a human's call: no agent identity gets past this line.
      const agent = requireAgent(repo);
      if (agent.role !== 'human') fail('only a human can set the spend cap. Ask the human; an agent never raises or removes it.');
      if (verifiedConfig(repo)) fail(noGithubRouteYet(`Setting the spend cap on the bus`) + ` (the \`spend:\` key of ${CONFIG_FILE} still applies)`);
      if (flags.clear) {
        if (positionals.length) fail('spend cap takes an amount or --clear, not both');
        setCap(repo, agent, null);
      } else {
        const parsed = Cap.safeParse({ weekly_cap: amountOf(positionals[0], 'spend cap'), unit: unitOf('usd') });
        if (!parsed.success) fail(`cap is invalid: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
        setCap(repo, agent, parsed.data);
      }
      return show(fetchBus(repo));
    }
    case 'resume': {
      const agent = requireAgent(repo);
      if (agent.role !== 'human') fail('only a human can lift the spend pause. Ask the human; work already claimed continues meanwhile.');
      if (verifiedConfig(repo)) fail(noGithubRouteYet('Lifting the spend pause on the bus'));
      const view = fetchBus(repo);
      const before = spendStatus(repo, view, humansOf(view));
      if (!before.paused) fail(`pickup is not paused (${before.reason})`);
      if (!before.liftable) fail(`${before.problem ?? before.reason}: a lift cannot stand in for settings that cannot be read`);
      liftPause(repo, agent);
      return show(fetchBus(repo));
    }
    default:
      fail('spend subcommands: show, record, cap, resume');
  }
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help') return console.log(HELP);
  const repo = repoRoot();
  // `due --check` takes no value, but `--check` is `autonomy set`'s CHECK=MODE flag; lift it out first.
  const dueCheck = command === 'due' && rest.includes('--check');
  // `report --index` may stand alone (the index is then found the usual way); elsewhere `--index` names the file.
  const bareIndex = (a: string, i: number) => command === 'report' && a === '--index' && (i === rest.length - 1 || rest[i + 1]!.startsWith('-'));
  const reportIndex = rest.some(bareIndex);
  const parse = () => parseArgs({
    args: dueCheck ? rest.filter((a) => a !== '--check') : reportIndex ? rest.filter((a, i) => !bareIndex(a, i)) : rest,
    allowPositionals: true,
    options: {
      all: { type: 'boolean' },
      any: { type: 'boolean' },
      limit: { type: 'string' },
      role: { type: 'string' },
      id: { type: 'string' },
      note: { type: 'string' },
      steal: { type: 'boolean' },
      'for-human': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'summary-line': { type: 'boolean' },
      force: { type: 'boolean' },
      to: { type: 'string' },
      kind: { type: 'string' },
      opp: { type: 'string' },
      'reply-to': { type: 'string' },
      'mark-read': { type: 'boolean' },
      title: { type: 'string' },
      type: { type: 'string' },
      pillar: { type: 'string' },
      summary: { type: 'string' },
      source: { type: 'string' },
      mode: { type: 'string' },
      pr: { type: 'string' },
      issue: { type: 'string' },
      sha: { type: 'string' },
      verdict: { type: 'string' },
      blocking: { type: 'string' },
      url: { type: 'string' },
      branch: { type: 'string' },
      port: { type: 'string' },
      demo: { type: 'boolean' },
      out: { type: 'string' },
      as: { type: 'string' },
      'no-reliability': { type: 'boolean' },
      'no-bus': { type: 'boolean' },
      sprint: { type: 'string' },
      '2d': { type: 'boolean' },
      portfolio: { type: 'string' },
      entry: { type: 'boolean' },
      theater: { type: 'string' },
      severity: { type: 'string' },
      channel: { type: 'string' },
      at: { type: 'string' },
      ref: { type: 'string' },
      pass: { type: 'boolean' },
      fail: { type: 'boolean' },
      link: { type: 'string' },
      reason: { type: 'string' },
      check: { type: 'string' },
      'hold-hours': { type: 'string' },
      post: { type: 'string' },
      days: { type: 'string' },
      level: { type: 'string' },
      'grace-hours': { type: 'string' },
      'archive-days': { type: 'string' },
      'signal-days': { type: 'string' },
      json: { type: 'boolean' },
      soon: { type: 'string' },
      milestone: { type: 'string' },
      include: { type: 'string' },
      exclude: { type: 'string' },
      'max-effort': { type: 'string' },
      platform: { type: 'string' },
      name: { type: 'string' },
      purpose: { type: 'string' },
      owner: { type: 'string' },
      handle: { type: 'string' },
      status: { type: 'string' },
      adapter: { type: 'string' },
      'token-env': { type: 'string' },
      space: { type: 'string' },
      'site-env': { type: 'string' },
      'email-env': { type: 'string' },
      tagline: { type: 'string' },
      audience: { type: 'string' },
      voice: { type: 'string' },
      topics: { type: 'string' },
      start: { type: 'string' },
      commits: { type: 'string' },
      bus: { type: 'boolean' },
      stdin: { type: 'string' },
      require: { type: 'boolean' },
      repo: { type: 'string' },
      'count-only': { type: 'boolean' },
      embedded: { type: 'boolean' },
      'data-dir': { type: 'string' },
      scope: { type: 'string' },
      expect: { type: 'string' },
      org: { type: 'string' },
      'list-partial': { type: 'boolean' },
      tool: { type: 'string' },
      root: { type: 'string' },
      'stale-days': { type: 'string' },
      overlap: { type: 'string' },
      weeks: { type: 'string' },
      estimate: { type: 'string' },
      period: { type: 'string' },
      value: { type: 'string' },
      threshold: { type: 'string' },
      resolution: { type: 'string' },
      due: { type: 'string' },
      unit: { type: 'string' },
      file: { type: 'string' },
      since: { type: 'string' },
      amount: { type: 'string' },
      clear: { type: 'boolean' },
      index: { type: 'string' },
      from: { type: 'string' },
      date: { type: 'string' },
      'velocity-weeks': { type: 'string' },
      only: { type: 'string' },
      drop: { type: 'string' },
      end: { type: 'string' },
      items: { type: 'string' },
      goal: { type: 'string' },
    },
  });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch (e) {
    // The parser's own message quotes the argument it did not know. For a signal that argument may
    // be the very text that must stay out of a public job log, so it is not repeated.
    if (command === 'signal') fail('signal: an argument was not recognised. A signal has a name, a period, a value and an optional unit, and nothing else (docs/signals.md)');
    // The same for docs: what was mistyped may be a token pasted in the wrong place.
    if (command === 'docs') fail('docs: an argument was not recognised (docs/docs-connector.md). What was passed is not repeated here');
    throw e;
  }
  const { values: flags, positionals } = parsed;

  switch (command) {
    case 'validate': {
      const { opportunities, errors, legacy } = loadMatrix(repo);
      // Printed on every run, failing or not, so the exemption cannot be forgotten.
      if (legacy.length) console.log(legacyLine(legacy));
      errors.push(...loadMilestones(repo).errors);
      // Dependencies on another project's items, through the portfolio index. Nothing happens here when the matrix has none.
      const external = resolveExternal(opportunities, { flag: flags.index, repo });
      if (external.lookup?.kind === 'error') errors.push(external.lookup.message);
      else {
        const checked = crossCheckExternal(opportunities, external.statuses);
        errors.push(...checked.errors);
        for (const w of [...external.warnings, ...checked.warnings]) console.error(safeLine(`warning: ${w}`));
      }
      try {
        const h = fileHeading(repo);
        if (h) for (const id of unknownIds(h, opportunities.map((o) => o.id))) errors.push(`lodestar.yaml: heading names ${id}, which is not in the matrix`);
      } catch (e) {
        errors.push((e as Error).message);
      }
      try {
        fileCap(repo);
      } catch (e) {
        errors.push((e as Error).message);
      }
      errors.push(...loadChannels(repo).errors);
      // PI files, when there are any: structure only. Who decided is checked in review, not here.
      const pis = loadPis(repo);
      errors.push(...pis.errors, ...checkPis(pis.pis, opportunities.map((o) => o.id)));
      // Sprint files, when there are any: structure only, like PI files.
      const sprints = loadSprints(repo);
      errors.push(...sprints.errors, ...checkSprints(sprints.sprints, opportunities.map((o) => o.id)));
      for (const load of [loadSignalsConfig, loadDispatchConfig, humansSettings]) {
        try {
          load(repo);
        } catch (e) {
          errors.push((e as Error).message);
        }
      }
      // An invalid `review:` key is an error here and reads as `issued` everywhere else: never as `any`.
      let reviewers: ReviewSettings | null = null;
      try {
        reviewers = loadReviewConfig(repo);
      } catch (e) {
        const message = (e as Error).message;
        if (!errors.includes(message)) errors.push(message);
      }
      // --bus: also read the coordination branch (needs the remote, so CI's plain `validate` stays offline).
      let busLine = '';
      if (flags.bus) {
        const bad = checkBus(fetchBus(repo));
        for (const s of bad) errors.push(`bus: ${nameText(s.path)} is malformed (${s.why})`);
        if (!bad.length) busLine = '; no malformed bus records';
      }
      // Every line may quote a hand-written file or a bus record: printed safely, one line each.
      if (errors.length) fail(`${errors.length} problem(s):\n  ${errors.map((e) => safeLine(e)).join('\n  ')}`);
      const stuck = reviewers?.mode === 'issued' ? cannotIssue(reviewers, maxAgentsOf(repo)) : null;
      if (stuck) console.error(`warning: review.reviewers is issued and no reviewer can be issued: ${stuck}. Until then only a human's review or decision passes the gate and the plan check. ${humanExits({ verified: verifiedOffline(repo) })}`);
      return console.log(`ok: ${opportunities.length} opportunities valid${busLine}`);
    }

    case 'due': {
      // Only the bare `--check` is lifted out above; `--check=1` would land here and skip the check silently.
      if (flags.check !== undefined) fail('`due --check` takes no value');
      const soonDays = flags.soon === undefined ? DEFAULT_SOON_DAYS : flags.soon.trim() === '' ? NaN : Number(flags.soon);
      if (!(Number.isInteger(soonDays) && soonDays >= 0 && soonDays <= 365)) fail('--soon takes a whole number of days between 0 and 365');
      const { milestones, errors } = loadMilestones(repo);
      if (errors.length) fail(`${errors.join('\n  ')}\n  (run \`lodestar validate\`)`);
      const countdown = buildCountdown(matrixOrDie(repo), milestones, Date.now(), { soonDays });
      process.stdout.write(flags.json ? JSON.stringify(countdown, null, 2) + '\n' : renderCountdown(countdown));
      if (dueCheck) {
        const problems = checkCountdown(countdown);
        if (problems.length) fail(`${problems.length} date problem(s):\n  ${errorLines(problems)}`);
      }
      return;
    }

    case 'velocity': {
      const weeks = flags.weeks === undefined ? DEFAULT_WEEKS : flags.weeks.trim() === '' ? NaN : Number(flags.weeks);
      if (!(Number.isInteger(weeks) && weeks >= 1 && weeks <= 104)) fail('--weeks takes a whole number of weeks between 1 and 104');
      if (flags.type && !(TYPES as readonly string[]).includes(flags.type)) fail(`--type must be one of: ${TYPES.join(', ')}`);
      if (flags.pillar && !(PILLARS as readonly string[]).includes(flags.pillar)) fail(`--pillar must be one of: ${PILLARS.join(', ')}`);
      const velocity = buildVelocity(matrixOrDie(repo), Date.now(), { weeks });
      let calibration;
      if (flags.estimate !== undefined) {
        const effort = flags.estimate.trim() === '' ? NaN : Number(flags.estimate);
        if (!(Number.isFinite(effort) && effort > 0)) fail('--estimate takes a positive number of points');
        calibration = calibrate(velocity, effort, { type: flags.type, pillar: flags.pillar });
      } else if (flags.type || flags.pillar) {
        fail('--type and --pillar go with --estimate');
      }
      if (flags.json) return console.log(JSON.stringify(calibration ? { ...velocity, calibration } : velocity, null, 2));
      process.stdout.write(renderVelocity(velocity));
      if (calibration) console.log(`\nCALIBRATION\n  ${calibrationLine(calibration)}`);
      return;
    }

    case 'rank': {
      const opps = matrixOrDie(repo);
      const external = externalOf(repo, opps, flags.index);
      const ranked = rank(opps, { includeClosed: flags.all, external });
      const view = tryBus(repo);
      const claims = new Map((view ? listClaims(view) : []).map((c) => [c.opp, c]));
      const humans = humansForMarks(view);
      const rows = [['ID', 'WSJF', 'STATUS', 'READY', 'MODE', 'CLAIM', 'TITLE']];
      for (const r of ranked) {
        const c = claims.get(r.opp.id);
        const ready = r.readiness.ready ? 'yes' : r.readiness.blockedBy.length ? `blocked:${r.readiness.blockedBy.map((d) => blockLabel(d, external)).join(',')}` : `no:${r.readiness.reason}`;
        rows.push([r.opp.id, r.wsjf?.toFixed(2) ?? '-', r.opp.status, ready, r.opp.agent_mode, c ? `${fieldText(c.agent)}${isStaleFor(c, humans) ? ' (stale)' : ''}` : '', r.opp.title]);
      }
      return console.log(table(rows));
    }

    case 'graph': {
      const view = tryBus(repo);
      return process.stdout.write(renderGraph(matrixOrDie(repo), view ? listClaims(view) : [], { includeClosed: flags.all, humans: humansForMarks(view) }));
    }

    case 'dashboard': {
      if (positionals.length) fail('dashboard takes flags only: --out FILE [--date YYYY-MM-DD] [--sprint SPRINT-NN] [--weeks N] [--no-bus]');
      if (!flags.out) fail('dashboard requires --out FILE: the HTML file to write');
      if (flags.date !== undefined && !day.safeParse(flags.date).success) fail('--date takes a real day like 2027-01-04');
      if (flags.sprint !== undefined && !SPRINT_ID.test(flags.sprint)) fail('a sprint id looks like SPRINT-01');
      const weeks = flags.weeks === undefined ? DEFAULT_WEEKS : flags.weeks.trim() === '' ? NaN : Number(flags.weeks);
      if (!(Number.isInteger(weeks) && weeks >= 1 && weeks <= 104)) fail('--weeks takes a whole number of weeks between 1 and 104');
      // One `now` for the whole page. With --date it comes from that day alone (its last instant, UTC).
      const now = flags.date === undefined ? Date.now() : Date.parse(`${flags.date}T23:59:59.999Z`);
      const opps = matrixOrDie(repo);
      const view = flags['no-bus'] ? null : tryBus(repo);
      let privacy: Privacy;
      try {
        privacy = buildMatcher(loadNames().names);
      } catch {
        console.error('warning: the private name list could not be read, so titles, goals and agent ids are left out of the page (`lodestar privacy check`)');
        privacy = 'unreadable';
      }
      // A person's claim is never stale (decision 0043). Presence records too damaged to tell who is a
      // person must not break the page: then no claim is marked stale.
      let humans: ReadonlySet<string> | 'unreadable' = new Set<string>();
      try {
        if (view) humans = humansOf(view);
      } catch {
        humans = 'unreadable';
      }
      const html = renderDashboard(
        buildDashboard({ opps, bus: view ? { claims: listClaims(view), agents: listAgents(view), humans } : null, sprint: sprintForDashboard(repo, flags.sprint, new Date(now).toISOString().slice(0, 10)), weeks, privacy }, now),
      );
      try {
        writeFileSync(flags.out, html);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EISDIR') fail(`--out ${flags.out} is a folder: give the name of the HTML file to write`);
        if (code === 'ENOENT') fail(`--out ${flags.out}: its folder does not exist, create it first`);
        fail(`--out ${flags.out} could not be written${code ? ` (${code})` : ''}`);
      }
      return console.log(`wrote ${flags.out} (the static Matrix dashboard; open it in any browser)`);
    }

    case 'next': {
      const view = fetchBus(repo);
      // Who is a person, for a claim's staleness (decision 0043); who decides, for the checks (decision 0049).
      const humans = humansOf(view);
      const gated = await gatedPolicy(repo, view);
      if (gated.wait !== undefined) return console.log(`WAIT: ${gated.wait}`);
      const { policy, humans: deciding } = gated;
      const selectAuto = policy.checks.select === 'auto';
      // In verified mode with a decisions issue, the heading and a pickup pause come from GitHub (decision 0050).
      const steer = await steering(repo);
      const steered = steeredHeading(steer, () => currentHeading(repo, view, deciding));
      const current = steered.current;
      // The weekly spend cap pauses pickup: an agent is offered nothing while it is reached.
      const me = currentAgent(repo);
      const spend = spendStatus(repo, view, deciding);
      const pause = pickupPause(steer);
      const pickup = pickupVerdict(spend, deciderOf(repo, me ?? { role: 'builder' as const }), { steer: pause });
      if (!pickup.ok) return console.log(`PAUSED: ${pickup.reason}`);
      if (spend.paused) console.log(`PAUSED for agents: ${spend.reason}`);
      if (pause?.paused) console.log(`PAUSED for agents: ${pause.reason}`);
      const opps = matrixOrDie(repo);
      const held = claimsHeld(view);
      const unnamed = unnamedClaimRefusal(held.unnamed);
      if (unnamed) return console.log(`HELD: nothing is offered. ${unnamed}.`);
      const ready = nextReady(opps, held.claims, { any: flags.any, limit: Number(flags.limit ?? 5), selectAuto: selectAuto && !steered.unknown, heading: current.heading, incidents: openIncidents(listIncidents(view)), external: externalOf(repo, opps, flags.index), humans });
      if (selectAuto) console.log(steered.unknown ? headingUnknownLine(steered.unknown) : describeHeading(current));
      if (!ready.length) {
        if (flags.any) return console.log('Nothing ready and unclaimed.');
        return console.log(
          selectAuto
            ? 'Nothing ready and unclaimed fits the heading. (Try --any to see what is off course, or ask the human to change the heading.)'
            : `Nothing selected is ready and unclaimed. A human selects work at automation level ${policy.level}: ask them to select items, or to let the heading select (autopilot, or \`lodestar autonomy set ${policy.level} --check select=auto\`). --any shows what is ready.`,
        );
      }
      const rows = [['ID', 'WSJF', 'STATUS', 'VIA', 'MODE', 'BRANCH']];
      for (const r of ready) rows.push([r.opp.id, r.wsjf!.toFixed(2), r.opp.status, r.via === 'any' ? 'any (not selected)' : r.via, r.opp.agent_mode, branchFor(r.opp.id, r.opp.title)]);
      return console.log(table(rows));
    }

    case 'pi': {
      const sub = positionals[0];
      const today = new Date().toISOString().slice(0, 10);
      const dayFlag = (): string => {
        const d = flags.date ?? today;
        if (!day.safeParse(d).success) fail('--date takes a real day like 2027-01-04');
        return d;
      };
      const whole = (raw: string | undefined, name: string, max: number, fallback?: number): number => {
        const n = raw === undefined ? (fallback ?? NaN) : raw.trim() === '' ? NaN : Number(raw);
        if (!(Number.isInteger(n) && n >= 1 && n <= max)) fail(`${name} takes a whole number of weeks between 1 and ${max}`);
        return n;
      };
      if (sub === 'propose') {
        if (positionals.length > 1) fail('pi propose takes flags only: --weeks N [--date YYYY-MM-DD] [--velocity-weeks M] [--dry-run]');
        if (flags.weeks === undefined) fail('pi propose requires --weeks N: the length of the PI in weeks');
        const weeks = whole(flags.weeks, '--weeks', 52);
        const velocityWeeks = whole(flags['velocity-weeks'], '--velocity-weeks', 104, DEFAULT_WEEKS);
        const date = dayFlag();
        const opps = matrixOrDie(repo);
        const dir = join(repo, PI_DIR);
        const existing = loadPis(repo);
        if (existing.errors.length) fail(`a PI file is invalid (run \`lodestar validate\`):\n  ${errorLines(existing.errors)}`);
        const id = nextPiId(existsSync(dir) ? readdirSync(dir) : []);
        const proposal = buildProposal(opps, { id, date, weeks, velocityWeeks });
        const text = renderProposal(proposal);
        if (flags['dry-run']) {
          process.stdout.write(text);
          for (const w of proposal.warnings) console.error(`warning: ${w}`);
          return;
        }
        mkdirSync(dir, { recursive: true });
        try {
          // `wx`: never over a file that is already there.
          writeFileSync(join(dir, `${id}.yaml`), text, { flag: 'wx' });
        } catch (e) {
          fail(`could not write ${PI_DIR}/${id}.yaml without overwriting (${(e as NodeJS.ErrnoException).code ?? 'error'}); nothing was written`);
        }
        process.stdout.write(describeProposal(proposal));
        console.log(`wrote ${PI_DIR}/${id}.yaml, and nothing else. It is a proposal: no item, score or heading changed.`);
        console.log('A human decides: `lodestar pi select` or `lodestar pi reject`. The file reaches main through a PR and the review gate.');
        return;
      }
      if (sub === 'select' || sub === 'reject') {
        const agent = requireAgent(repo);
        const id = positionals[1] ?? fail(`pi ${sub} requires a PI id: lodestar pi ${sub} PI-01`);
        if (!PI_ID.test(id)) fail('a PI id looks like PI-01');
        if (positionals.length > 2) fail(`pi ${sub} takes one PI id`);
        if (sub === 'reject' && (flags.only !== undefined || flags.drop !== undefined)) fail('pi reject takes no --only or --drop: a rejection selects nothing');
        // Selecting is the human's decision. Who is a human is on the bus: no bus, no decision.
        let view: BusView;
        try {
          view = fetchBus(repo);
        } catch {
          fail(`the bus could not be read, so it cannot be checked that a human is deciding. Nothing was written.`);
        }
        // In verified mode the decision is a listed login's `pi PI-NN:` line on GitHub (decision 0070), recorded by any agent.
        // Which path decides is main's verified mode as last fetched, not only this checkout's (`verifiedMaybe`).
        const decider = passed(
          await fileDecider(
            verifiedMaybe(repo),
            { id: agent.id, human: isHumanActor(agent, humansOf(view)), refusal: `only a human can ${sub} a PI. An agent never decides one: when the human has decided, carry it in a PR that quotes the decision and where it was made (matrix/README.md, "PI proposals").` },
            { kind: 'pi', id, approve: sub === 'select', partial: flags.only !== undefined || flags.drop !== undefined },
            () => steering(repo),
            steerEnvOf(repo),
          ),
        );
        const by = decider.by;
        const file = join(repo, PI_DIR, `${id}.yaml`);
        if (!existsSync(file)) fail(`${PI_DIR}/${id}.yaml is not on this checkout`);
        const loaded = loadPis(repo);
        const opps = matrixOrDie(repo);
        const problems = [...loaded.errors, ...checkPis(loaded.pis, opps.map((o) => o.id))];
        if (problems.length) fail(`a PI file is invalid (run \`lodestar validate\`); nothing was written:\n  ${errorLines(problems)}`);
        const note = oneLine(decisionNote(decider.from, flags.note) ?? '');
        // The note goes into a tracked, public file.
        let matcher: RegExp | null;
        try {
          matcher = buildMatcher(loadNames().names);
        } catch {
          fail('the private name list could not be read, so nothing was written (`lodestar privacy check`)');
        }
        if (matcher && hasName(matcher, note)) fail('the note holds a name from the private list; nothing was written. Reword it');
        const ids = (raw: string | undefined) => (raw === undefined ? undefined : csv(raw));
        const piText = readFileSync(file, 'utf8');
        const on = dayFlag();
        try {
          if (sub === 'reject') {
            const r = planRejection(piText, { by, on, note });
            if (!r.ok) fail(`${r.problems.join('\n  ')}\n  nothing was written`);
            writeFileSync(file, r.piText);
            return console.log(`${id}: rejected by ${by} on ${on}. No item was touched. Commit ${PI_DIR}/${id}.yaml in a PR.`);
          }
          const r = planSelection(piText, opps, { by, on, note, only: ids(flags.only), drop: ids(flags.drop) });
          if (!r.ok) fail(`${id} was not selected; nothing was written:\n  ${errorLines(r.problems)}`);
          // Every new text is worked out before the first write, so a refusal leaves the tree as it was.
          const flips = r.flip.map((opp) => {
            const path = join(repo, MATRIX_DIR, `${opp}.yaml`);
            return { path, text: selectItemText(readFileSync(path, 'utf8')) };
          });
          for (const f of flips) writeFileSync(f.path, f.text);
          writeFileSync(file, r.piText);
          console.log(`${id}: selected by ${by} on ${on}: ${r.chosen.join(', ')}`);
          console.log(r.flip.length ? `  scored -> selected: ${r.flip.join(', ')} (the status line only)` : '  every chosen item was already selected; no item file changed');
          console.log(`Commit ${PI_DIR}/${id}.yaml and the item files in a PR; it reaches main through the review gate.`);
          return;
        } catch (e) {
          fail(`${(e as Error).message.split('\n')[0]}; nothing was written`);
        }
      }
      fail('pi subcommands: propose, select, reject');
    }

    case 'sprint': {
      const sub = positionals[0];
      const dayFlag = (): string => {
        const d = flags.date ?? new Date().toISOString().slice(0, 10);
        if (!day.safeParse(d).success) fail('--date takes a real day like 2027-01-04');
        return d;
      };
      // Text that goes into a tracked, public file: one line, and never a name from the private list.
      const publicText = (raw: string | undefined, what: string): string => {
        const text = oneLine(raw ?? '');
        let matcher: RegExp | null;
        try {
          matcher = buildMatcher(loadNames().names);
        } catch {
          fail('the private name list could not be read, so nothing was written (`lodestar privacy check`)');
        }
        if (matcher && hasName(matcher, text)) fail(`the ${what} holds a name from the private list; nothing was written. Reword it`);
        return text;
      };
      const sprintsOrDie = (opps: Opportunity[]) => {
        const loaded = loadSprints(repo);
        const problems = [...loaded.errors, ...checkSprints(loaded.sprints, opps.map((o) => o.id))];
        if (problems.length) fail(`a sprint file is invalid (run \`lodestar validate\`); nothing was written:\n  ${errorLines(problems)}`);
        return loaded.sprints;
      };
      if (sub === 'draft') {
        if (positionals.length > 1) fail('sprint draft takes flags only: --start YYYY-MM-DD --end YYYY-MM-DD --items OPP,OPP [--goal TEXT] [--dry-run]');
        if (flags.start === undefined || flags.end === undefined || flags.items === undefined) fail('sprint draft requires --start, --end and --items');
        const opps = matrixOrDie(repo);
        sprintsOrDie(opps);
        const dir = join(repo, SPRINT_DIR);
        const id = nextSprintId(existsSync(dir) ? readdirSync(dir) : []);
        const r = planDraft(opps, { id, start: flags.start, end: flags.end, items: csv(flags.items), goal: publicText(flags.goal, 'goal') });
        if (!r.ok) fail(`no sprint was drafted; nothing was written:\n  ${r.problems.join('\n  ')}`);
        if (flags['dry-run']) return void process.stdout.write(r.text);
        mkdirSync(dir, { recursive: true });
        try {
          // `wx`: never over a file that is already there.
          writeFileSync(join(dir, `${id}.yaml`), r.text, { flag: 'wx' });
        } catch (e) {
          fail(`could not write ${SPRINT_DIR}/${id}.yaml without overwriting (${(e as NodeJS.ErrnoException).code ?? 'error'}); nothing was written`);
        }
        console.log(`wrote ${SPRINT_DIR}/${id}.yaml, and nothing else: ${r.sprint.items.length} item(s), ${r.sprint.start} to ${r.sprint.end}. It is a draft: no item changed.`);
        console.log('A human accepts it: `lodestar sprint accept`. The file reaches main through a PR and the review gate.');
        return;
      }
      if (sub === 'accept') {
        const agent = requireAgent(repo);
        const id = positionals[1] ?? fail('sprint accept requires a sprint id: lodestar sprint accept SPRINT-01');
        if (!SPRINT_ID.test(id)) fail('a sprint id looks like SPRINT-01');
        if (positionals.length > 2) fail('sprint accept takes one sprint id');
        // Accepting a sprint is the human's decision. Who is a human is on the bus: no bus, no decision.
        let view: BusView;
        try {
          view = fetchBus(repo);
        } catch {
          fail('the bus could not be read, so it cannot be checked that a human is deciding. Nothing was written.');
        }
        // In verified mode the decision is a listed login's `sprint SPRINT-NN: Approved` line on GitHub (decision 0070).
        // Which path decides is main's verified mode as last fetched, not only this checkout's (`verifiedMaybe`).
        const decider = passed(
          await fileDecider(
            verifiedMaybe(repo),
            { id: agent.id, human: isHumanActor(agent, humansOf(view)), refusal: 'only a human can accept a sprint. An agent never decides one: when the human has decided, carry it in a PR that quotes the decision and where it was made (matrix/README.md, "Sprints and burndown").' },
            { kind: 'sprint', id, approve: true },
            () => steering(repo),
            steerEnvOf(repo),
          ),
        );
        const by = decider.by;
        const file = join(repo, SPRINT_DIR, `${id}.yaml`);
        if (!existsSync(file)) fail(`${SPRINT_DIR}/${id}.yaml is not on this checkout`);
        sprintsOrDie(matrixOrDie(repo));
        const note = decisionNote(decider.from, publicText(flags.note, 'note'));
        const on = dayFlag();
        const r = planAcceptance(readFileSync(file, 'utf8'), { by, on, note });
        if (!r.ok) fail(`${id} was not accepted; nothing was written:\n  ${r.problems.join('\n  ')}`);
        writeFileSync(file, r.text);
        return console.log(`${id}: accepted by ${by} on ${on}. No item was touched. Commit ${SPRINT_DIR}/${id}.yaml in a PR.`);
      }
      if (sub === 'burndown') {
        if (positionals.length > 2) fail('sprint burndown takes at most one sprint id');
        if (positionals[1] !== undefined && !SPRINT_ID.test(positionals[1])) fail('a sprint id looks like SPRINT-01');
        const asOf = dayFlag();
        const loaded = loadSprints(repo);
        if (loaded.errors.length) fail(`a sprint file is invalid (run \`lodestar validate\`):\n  ${errorLines(loaded.errors)}`);
        if (!loaded.sprints.length) fail(`there is no sprint file in ${SPRINT_DIR}/ on this checkout (\`lodestar sprint draft\`)`);
        const number = (s: { sprint: { id: string } }) => Number(s.sprint.id.slice('SPRINT-'.length));
        const found = positionals[1] === undefined ? [...loaded.sprints].sort((a, b) => number(b) - number(a))[0] : loaded.sprints.find((s) => s.sprint.id === positionals[1]);
        if (!found) fail(`${SPRINT_DIR}/${positionals[1]}.yaml is not on this checkout`);
        try {
          const burndown = buildBurndown(found.sprint, readHistory(repo, flags.ref ?? 'HEAD', found.sprint.items), asOf);
          process.stdout.write(flags.json ? JSON.stringify(burndown, null, 2) + '\n' : renderBurndown(burndown, found.sprint));
        } catch (e) {
          if (e instanceof HistoryError) fail(`no burndown: ${e.message}`);
          throw e;
        }
        return;
      }
      fail('sprint subcommands: draft, accept, burndown');
    }

    case 'new': {
      const agent = requireAgent(repo);
      const { title, type, pillar } = flags;
      if (!title || !type || !pillar) fail('new requires --title, --type and --pillar');
      if (!(TYPES as readonly string[]).includes(type)) fail(`--type must be one of: ${TYPES.join(', ')}`);
      if (!(PILLARS as readonly string[]).includes(pillar)) fail(`--pillar must be one of: ${PILLARS.join(', ')}`);
      const mode = flags.mode ?? 'agent+review';
      if (!(AGENT_MODES as readonly string[]).includes(mode)) fail(`--mode must be one of: ${AGENT_MODES.join(', ')}`);
      const known = loadMatrix(repo).opportunities.map((o) => o.id);
      const id = reserveId(repo, agent, known, title);
      const opp = {
        id,
        title,
        type,
        pillar,
        status: 'candidate',
        summary: flags.summary ?? 'TODO: describe the opportunity and the evidence for it.',
        source: [flags.source ?? `agent:${agent.id}`],
        depends_on: [],
        agent_mode: mode,
        acceptance: [],
      };
      const file = join(repo, MATRIX_DIR, `${id}.yaml`);
      writeFileSync(file, YAML.stringify(opp));
      return console.log(`reserved ${id}; wrote ${join(MATRIX_DIR, `${id}.yaml`)} (commit it in your PR)`);
    }

    case 'score': {
      const agent = requireAgent(repo);
      const id = positionals[0] ?? fail('score requires an opportunity id: lodestar score OPP-XXXX --from FILE');
      const from = flags.from ?? fail('score requires --from FILE: the proposal (per score: score, why, confidence, evidence)');
      const opps = matrixOrDie(repo);
      const opp = opps.find((o) => o.id === id) ?? fail(`${id} is not in the matrix on this checkout`);
      // The guards need the bus: no bus, no scoring.
      const view = fetchBus(repo);
      const humans = decidingHumans(repo, view);
      const claims = listClaims(view);
      // Read by path, not from the list: a holder whose claim the list would skip still holds the item.
      let claimedBy: string | undefined;
      try {
        claimedBy = readClaim(view, id)?.agent;
      } catch (e) {
        if (!(e instanceof MalformedRecord)) throw e;
        fail(`${e.message}. Nobody can tell whether you hold ${id}, so it is not scored`);
      }
      // An identity that declares the human role without being registered as one is treated as an agent.
      const human = isHumanActor(agent, humans);
      const actor: Agent = human || agent.role !== 'human' ? agent : { ...agent, role: 'builder' };
      const refusal = scoreRefusal(opp, { id: agent.id, human }, {
        reservedBy: view.readJson<{ agent?: string }>(`ids/${id}`)?.agent,
        claimedBy,
        work: withVerifiedNote(repo, workVerdict(currentPolicy(repo, view, humans), actor, { humans })),
      });
      if (refusal) fail(refusal);

      let raw: unknown;
      try {
        raw = YAML.parse(readFileSync(resolvePath(from), 'utf8'));
      } catch (e) {
        fail(`could not read the proposal ${from}: ${yamlErrorText(e)}`);
      }
      const parsed = ScoreProposal.safeParse(raw);
      if (!parsed.success) fail(`the proposal is invalid:\n  ${parsed.error.issues.map((i) => issueList([i])).join('\n  ')}`);
      const proposal = parsed.data;
      const calibration = calibrate(buildVelocity(opps, Date.now()), proposal.effort.raw, { type: opp.type, pillar: opp.pillar });
      const decision = decide(proposal, {
        effortSuggestion: calibration.suggested,
        refExists: (ref, form) =>
          form === 'opp' ? opps.some((o) => o.id === ref) : form === 'bus' ? view.exists(`messages/${ref.slice('bus:'.length)}.md`) : form === 'path' ? existsSync(join(repo, ref)) : true,
      });
      if (decision.kind === 'invalid') fail(`the proposal is invalid; nothing was written:\n  ${errorLines(decision.problems)}`);

      // What `score` writes is public: the rationale goes into a tracked file, a question onto the bus.
      let matcher: RegExp | null;
      try {
        matcher = buildMatcher(loadNames().names);
      } catch {
        fail('the private name list could not be read, so nothing was written (`lodestar privacy check`)');
      }
      const clean = (text: string) => !matcher || !hasName(matcher, text);
      const dry = flags['dry-run'] ?? false;

      if (decision.kind === 'ask') {
        const questions = decision.uncertain.map((u) => ({ dimension: u.dimension, body: questionText(id, proposal, u) }));
        if (!questions.every((q) => clean(q.body))) fail('a question would hold a name from the private list; nothing was posted. Reword the proposal (`lodestar privacy check --stdin`)');
        // To whoever holds the item, else to the human. A human-led item is never claimed by an agent, so it goes to the human.
        const holder = opp.agent_mode === 'human-led' ? undefined : claims.find((c) => c.opp === id && !isStaleFor(c, humansOf(view)))?.agent;
        const to = [holder ?? 'human'];
        const drafts = questions.map((q) => ({ ...q, ...newMessage(agent.id, { to, kind: 'question', opp: id, body: q.body }) }));
        let asked = drafts.filter((d) => !openQuestions(thread(view, id), id).has(d.dimension));
        if (!dry) {
          // Decided inside the transaction, so two runs at once still ask each question once.
          transact(repo, `score: ${asked.length} question(s) about ${id} from ${agent.id}`, identityOf(agent), (v) => {
            asked = drafts.filter((d) => !openQuestions(thread(v, id), id).has(d.dimension));
            return asked.map((d) => ({ path: d.path, content: d.content }));
          });
        }
        const sent = new Set(asked.map((d) => d.dimension));
        console.log(`ASK: ${id} stays ${opp.status}; no score was written. Uncertain: ${decision.uncertain.map((u) => u.dimension).join(', ')}`);
        for (const u of decision.uncertain) {
          console.log(`  ${u.dimension}: ${u.reason}`);
          console.log(sent.has(u.dimension) ? `    ${dry ? 'would post' : 'posted'} a question to ${to.join(', ')}${dry ? '' : ` (${asked.find((d) => d.dimension === u.dimension)!.message.id})`}` : '    a question about it is already open; not asked again');
        }
        process.exitCode = 3;
        return;
      }

      if (!Object.values(decision.rationale).every(clean)) fail('the rationale would hold a name from the private list; nothing was written. Reword the proposal');
      const file = join(repo, MATRIX_DIR, `${id}.yaml`);
      let next: string;
      try {
        next = applyScores(readFileSync(file, 'utf8'), decision);
      } catch (e) {
        fail(`${(e as Error).message}; nothing was written`);
      }
      console.log(`${dry ? 'APPLY (dry run, nothing written)' : 'APPLIED'}: ${id} candidate -> scored`);
      for (const [k, why] of Object.entries(decision.rationale)) console.log(`  ${k} ${decision.scores[k as keyof typeof decision.scores]}: ${why}`);
      if (dry) return;
      writeFileSync(file, next);
      console.log(`wrote ${join(MATRIX_DIR, `${id}.yaml`)}. Commit it in a PR that holds matrix files only; it reaches main through the review gate.`);
      console.log('Scoring selects nothing and claims nothing: do not claim or start an item you scored in this run.');
      return;
    }

    case 'similar': {
      const title = flags.title?.trim();
      if (!title) usage('similar requires --title "<the idea in one line>"');
      if (positionals.length) usage(`similar takes --title and --summary, not bare words: ${positionals.join(' ')}`);
      const threshold = flags.threshold === undefined ? DEFAULT_SIMILAR_THRESHOLD : flags.threshold.trim() === '' ? NaN : Number(flags.threshold);
      if (!(threshold > 0 && threshold <= 1)) usage('--threshold takes a number above 0 and up to 1');
      const limit = flags.limit === undefined ? DEFAULT_SIMILAR_LIMIT : flags.limit.trim() === '' ? NaN : Number(flags.limit);
      if (!(Number.isInteger(limit) && limit >= 1 && limit <= 50)) usage('--limit takes a whole number between 1 and 50');
      // An idea of stop words and single letters has nothing to compare: "no match" would be an all-clear for an idea nobody checked.
      if (!tokens(`${title} ${flags.summary ?? ''}`).length) usage('the title has no words to compare (only common words or single letters): say the idea in a few plain words');
      const { opportunities, errors } = loadMatrix(repo);
      // An unreadable item cannot be compared, and "no match" from a partial matrix would be a false all-clear.
      if (errors.length) usage(`matrix is invalid (run \`lodestar validate\`):\n  ${errorLines(errors)}`);
      const result = findSimilar({ title, summary: flags.summary }, opportunities, { threshold, limit });
      process.stdout.write(flags.json ? JSON.stringify(result, null, 2) + '\n' : renderSimilar(result));
      if (result.matches.length) process.exitCode = 1;
      return;
    }

    case 'quick': {
      const what = positionals.join(' ').trim();
      if (what.length < 3) fail('quick requires what you are doing: lodestar quick "<what>"');
      const { type, pillar } = flags;
      if (type && !(TYPES as readonly string[]).includes(type)) fail(`--type must be one of: ${TYPES.join(', ')}`);
      if (pillar && !(PILLARS as readonly string[]).includes(pillar)) fail(`--pillar must be one of: ${PILLARS.join(', ')}`);
      const known = matrixOrDie(repo).map((o) => o.id);
      const view = fetchBus(repo);
      // The same work check as `claim`, before anything is written. A quick item is new, so no human
      // `order` can name it yet: where a human assigns work, the human creates the item and orders it.
      const gated = await gatedPolicy(repo, view);
      if (gated.wait !== undefined) fail(`${gated.wait} \`quick\` cannot take work while the policy is unproven.`);
      const { humans, policy: quickPolicy } = gated;
      const who = deciderOf(repo, currentAgent(repo) ?? { id: 'unregistered', role: 'builder' as const }, gated.verified);
      // The refusal's words follow main's verified mode (`gated.verified`), not this checkout's; no order line is read.
      const work = quickWork(gated.verified, quickPolicy, who, humans);
      if (!work.ok) fail(work.reason);
      // A quick item is a pickup like any other, so the spend pause stops it too.
      const pickup = pickupVerdict(spendStatus(repo, view, humans), who, { steer: pickupPause(await steering(repo)) });
      if (!pickup.ok) fail(pickup.reason);
      const { agent, registered } = ensureRegistered(repo, view);
      if (registered) console.log(`registered ${agent.id} (${agent.role})`);
      const id = reserveId(repo, agent, known, what.split('\n')[0]!);
      const opp = quickItem(id, what, agent.id, { type: type as (typeof TYPES)[number] | undefined, pillar: pillar as (typeof PILLARS)[number] | undefined });
      writeFileSync(join(repo, MATRIX_DIR, `${id}.yaml`), YAML.stringify(opp));
      const c = claim(repo, agent, id, branchFor(id, opp.title), { note: `quick: ${opp.title}` });
      console.log(`claimed ${c.opp}; wrote ${join(MATRIX_DIR, `${id}.yaml`)}. Work on branch: ${c.branch}`);
      console.log('Finish it like any other item: commit the file in your PR with `status: done` and `actuals`, review gate, merge, `lodestar release`.');
      return;
    }

    case 'branches': {
      if (positionals[0] !== 'prune') fail('usage: lodestar branches prune [--dry-run]');
      const token = process.env.GITHUB_TOKEN || fail('GITHUB_TOKEN is required (locally: GITHUB_TOKEN=$(gh auth token))');
      const slug = process.env.GITHUB_REPOSITORY || fail('GITHUB_REPOSITORY is required (owner/repo)');
      const dryRun = flags['dry-run'] ?? false;
      // No tryBus here: without the bus we cannot see claims, so nothing may be deleted.
      const unreadable: Skipped[] = [];
      const claimed = listClaims(fetchBus(repo), unreadable).map((c) => c.branch);
      // A claim that cannot be read hides the branch it protects.
      if (unreadable.length) fail(`unreadable claim record(s) on the bus: ${unreadable.map((s) => s.path).join(', ')}. Their branches cannot be told from merged ones, so nothing is deleted until a human repairs or removes them`);
      const result = await prune(githubBranches(token, slug), { busBranch: BUS_BRANCH, claimed, dryRun });
      for (const k of result.keep) console.log(`keep    ${fieldText(k.branch, 120)} (PR #${fieldText(k.pr, 20)} merged, but ${visible(k.reason)})`);
      for (const d of result.delete) console.log(`${dryRun ? 'would delete' : 'deleted'}  ${fieldText(d.branch, 120)} (PR #${fieldText(d.pr, 20)} merged)`);
      for (const f of result.failed) console.error(safeLine(`failed  ${f.branch}: ${f.error}`));
      if (!result.delete.length && !result.failed.length) console.log('No merged branches to delete.');
      if (dryRun && result.delete.length) console.log(`dry run: ${result.delete.length} branch(es) not deleted`);
      if (result.failed.length) process.exit(1);
      return;
    }

    case 'hello': {
      if (!flags.role) fail(`hello requires --role (${ROLES.join(', ')})`);
      const record = hello(repo, flags.role as Role, flags.id, flags.note);
      if (record.replaced) console.log(`replaced your unreadable presence record ${record.replaced} with a fresh one (nothing marked read yet)`);
      console.log(`hello ${record.id} (${record.role}). Identity saved to .lodestar/agent.json.`);
      console.log('Next: `lodestar inbox`, then `lodestar next`.');
      return;
    }

    case 'whoami': {
      const agent = currentAgent(repo);
      return console.log(agent ? `${agent.id} (${agent.role})` : 'unregistered — run `lodestar hello --role <role>`');
    }

    case 'status': {
      const view = fetchBus(repo);
      const me = currentAgent(repo);
      const agents = listAgents(view).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
      console.log(`AGENTS\n${agents.length ? table([['ID', 'ROLE', 'LAST SEEN', 'NOTE'], ...agents.map((a) => [fieldText(a.id) + (a.id === me?.id ? ' *' : ''), a.role, ago(a.lastSeenAt), fieldText(a.note, 200)])]) : '(none)'}\n`);
      const claims = listClaims(view);
      const humans = humansForMarks(view);
      console.log(`CLAIMS\n${claims.length ? table([['OPP', 'AGENT', 'HEARTBEAT', 'BRANCH', 'NOTE'], ...claims.map((c: Claim) => [fieldText(c.opp), fieldText(c.agent), ago(c.heartbeatAt) + (isStaleFor(c, humans) ? ' STALE' : ''), fieldText(c.branch, 120), (c.humanDecision ? `[for human: ${fieldText(c.humanDecision, 200)}] ` : '') + fieldText(c.note, 200)])]) : '(none)'}\n`);
      if (me) console.log(`UNREAD for ${me.id}: ${inbox(view, me).length}`);
      // Only under `issued`: the mode, and a Needs-you line when no reviewer can be issued.
      const reviewers = shownReviewSettings(repo);
      if (reviewers.mode === 'issued') console.log(`\nREVIEWERS\n${describeReviewers(reviewers, maxAgentsOf(repo)).join('\n')}`);
      return;
    }

    case 'claim': {
      const agent = requireAgent(repo);
      const oppId = positionals[0] ?? fail('claim requires an opportunity id');
      // An open incident's fix item lives in the incident record until someone claims it: the
      // claimant gets the yaml written on their checkout and commits it on their branch.
      const onMatrix = matrixOrDie(repo).find((o) => o.id === oppId);
      const fromIncident = onMatrix ? undefined : openIncidents(listIncidents(fetchBus(repo))).find((i) => i.item.id === oppId);
      const opp = onMatrix ?? fromIncident?.item ?? fail(`${oppId} is not in the matrix on this checkout`);
      const durable = statusOnMain(repo, oppId);
      if (durable === 'done' || durable === 'rejected') fail(`${oppId} is ${durable} on main`);
      const forHuman = flags['for-human'] ?? false;
      const refusal = claimRefusal(oppId, opp.agent_mode, agent, { forHuman, note: flags.note });
      if (refusal) fail(refusal);
      const view = tryBus(repo);
      const gated = await gatedPolicy(repo, view);
      if (gated.wait !== undefined && !forHuman) fail(gated.wait);
      const humans = gated.wait === undefined ? gated.humans : decidingHumans(repo, view);
      const policy = gated.wait === undefined ? gated.policy : currentPolicy(repo, view, humans);
      // In verified mode a bus identity with the human role is judged as an agent here (decision 0049).
      const verified = gated.wait === undefined ? gated.verified : undefined;
      const decider = deciderOf(repo, agent, verified);
      // Verified mode is main's (decision 0071), never this checkout's: there only a GitHub `order` line orders work
      // (decision 0070). With `--for-human` the work verdict is not used, so the decisions issue is not read for it.
      // It is read once, for the order and for the pickup pause.
      const read = once(() => steering(repo));
      const work = await workDecision({ verified, unused: forHuman }, policy, decider, read, { opp: oppId, messages: view ? thread(view, oppId) : [], humans });
      if (!work.ok && !forHuman) fail(work.reason);
      // The weekly spend cap: no new self-claim while pickup is paused, `--steal` included. A claim
      // this agent already holds is a heartbeat, and stays allowed.
      const holds = view ? listClaims(view).some((c) => c.opp === oppId && c.agent === agent.id) : false;
      const pickup = pickupVerdict(spendStatus(repo, view, humans), decider, { holds, forHuman, steer: pickupPause(await read()) });
      if (!pickup.ok) fail(pickup.reason);
      const planMode = policy.checks.plan;
      const c = claim(repo, agent, oppId, branchFor(oppId, opp.title), { steal: flags.steal, note: flags.note, forHuman });
      console.log(`claimed ${c.opp}. Work on branch: ${c.branch}`);
      if (fromIncident) {
        writeFileSync(join(repo, MATRIX_DIR, `${oppId}.yaml`), YAML.stringify(opp));
        console.log(`This is the fix for incident ${fromIncident.id} (${fromIncident.url}). Wrote ${join(MATRIX_DIR, `${oppId}.yaml`)}: commit it on your branch.`);
        console.log(`When the check passes again: \`lodestar incident close ${fromIncident.id} --resolution "..."\` and commit the write-up in the same PR.`);
      }
      if (opp.agent_mode === 'agent+review') {
        console.log(
          planMode === 'human'
            ? 'This item is agent+review: post a plan (`--kind decision-request --to human`) and wait for a `decision` reply before implementing.'
            : `This item is agent+review and the plan check is ${planMode}: post a plan (\`--kind decision-request --to reviewer,human\`), then go ahead once \`lodestar autonomy check plan --opp ${oppId}\` says GO.`,
        );
      }
      return;
    }

    case 'dispatch': {
      if (positionals[0] === 'enabled') {
        // lodestar.yaml only: no bus, no identity, nothing started. A scheduler asks this first.
        if (positionals.length > 1) fail('dispatch enabled takes no arguments');
        const state = dispatchState(repo);
        return console.log(`${state.on ? 'on' : 'off'}: ${state.reason}`);
      }
      const agent = requireAgent(repo);
      if (positionals[0] === 'reset') {
        const oppId = positionals[1] ?? fail('dispatch reset requires an opportunity id');
        return console.log(resetSlot(repo, agent, oppId) ? `${oppId}: dispatch may launch for it again` : `${oppId}: nothing to reset`);
      }
      if (positionals.length) fail(`unknown dispatch subcommand "${positionals[0]}" (dispatch takes no arguments, \`enabled\`, or \`reset OPP\`)`);
      let config;
      const lower = flags.limit === undefined ? undefined : Number(flags.limit);
      try {
        config = loadDispatchConfig(repo);
        effectiveLimit(config, lower);
      } catch (e) {
        fail((e as Error).message);
      }
      const launcher = flags['dry-run'] ? new DryRunLauncher() : configuredLauncher(repo);
      const opps = matrixOrDie(repo);
      const r = await dispatchPass(repo, agent, launcher, { config, opps, closed: closedOnMain(repo), limit: lower, external: externalOf(repo, opps, flags.index) });
      const { plan } = r;
      if (flags.json) {
        return console.log(JSON.stringify({ ...r, failed: r.failed.map(({ opp }) => ({ opp })), ...(r.reviewers ? { reviewers: { ...r.reviewers, failed: r.reviewers.failed.map(({ target }) => ({ target })) } } : {}), plan: { ...plan, launches: plan.launches.map((l) => ({ opp: l.opp.id, via: l.via })) } }, null, 2));
      }
      // A scheduler's one line (docs/dispatch.md, "Running it on a timer"): last on stdout, and in the run summary on GitHub.
      const summarize = () => {
        if (!flags['summary-line']) return;
        const line = passLine(r);
        console.log(line);
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
        if (r.failed.length || r.reviewers?.failed.length) process.exitCode = 1;
      };
      if (plan.blocked) {
        console.log(`${plan.blocked}. Nothing launched.`);
        return summarize();
      }
      console.log(
        `dispatch: limit ${plan.limit}, ${plan.live.claims + plan.live.starting} live (${plan.live.claims} claimed, ${plan.live.starting} starting), ` +
          `${plan.launchedToday} of ${plan.maxPerDay} launches in the last 24h, room for ${plan.room}`,
      );
      if (r.dryRun) console.log(`dry run${flags['dry-run'] ? '' : ` (no launch command: ${DISPATCH_CMD_ENV} is not set)`}: nothing is started and nothing is recorded`);
      for (const f of r.freed) console.log(`freed ${f.opp}: ${f.agent} did not claim it in time (failed start ${f.failures})`);
      for (const l of r.launched) console.log(`${r.dryRun ? 'would launch' : 'launched'} ${l.agentId} for ${l.opp} (${l.via})${r.dryRun ? '' : ` ${l.sessionRef}`}`);
      // The launcher's error is not echoed: it may hold paths or names. The launch command logs its own failures.
      for (const f of r.failed) console.error(`failed to start a session for ${f.opp}: the launch command did not start (its error is not shown)`);
      if (r.reviewers) {
        const rv = r.reviewers;
        if (rv.plan.blocked) console.log(`reviewers: ${rv.plan.blocked}`);
        else console.log(`reviewers: ${rv.plan.starting} starting, room for ${rv.plan.room}`);
        for (const l of rv.launched) console.log(`${r.dryRun ? 'would issue' : 'issued'} ${l.agentId} to review ${l.target}${r.dryRun ? '' : ` ${l.sessionRef}`}`);
        for (const f of rv.failed) console.error(`failed to start a reviewer for ${f.target}: the launch command did not start (its error is not shown)`);
        const started = new Set([...rv.launched, ...rv.failed].map((x) => x.target));
        for (const w of rv.plan.waiting) if (!started.has(w.target)) console.log(`WAIT ${w.target}: ${w.reason}`);
      }
      const tried = new Set([...r.launched, ...r.failed].map((x) => x.opp));
      for (const w of plan.waiting) if (!tried.has(w.opp)) console.log(`WAIT ${w.opp}: ${w.reason}`);
      if (!r.launched.length && !r.failed.length && !plan.waiting.length) console.log('Nothing ready and unclaimed to launch for.');
      return summarize();
    }

    case 'heartbeat': {
      const touched = heartbeat(repo, requireAgent(repo), positionals[0], flags.note);
      return console.log(touched.length ? `heartbeat: ${touched.map((c) => c.opp).join(', ')}` : 'no claims held');
    }

    case 'release': {
      const oppId = positionals[0] ?? fail('release requires an opportunity id');
      // A claim is on an item of this repo. Another project's item is claimed and released on that project's bus.
      if (isQualified(oppId)) fail(`release takes an item of this repo (OPP-NNNN). ${oppId} is an item in another project: release it in that project's checkout`);
      const { malformed } = release(repo, requireAgent(repo), oppId, { force: flags.force });
      return console.log(malformed ? `released ${oppId}: removed the unreadable claim ${malformed}` : `released ${oppId}`);
    }

    case 'post': {
      const agent = requireAgent(repo);
      if (!flags.to || !flags.kind) fail('post requires --to and --kind');
      const body = readBody(positionals);
      if (!body.trim()) fail('post requires a message body');
      const m = post(repo, agent, {
        to: flags.to.split(',').map((s) => s.trim()).filter(Boolean),
        kind: flags.kind as Kind,
        body,
        opp: flags.opp,
        replyTo: flags['reply-to'],
      });
      return console.log(`posted ${m.id}`);
    }

    case 'inbox': {
      const agent = requireAgent(repo);
      const view = fetchBus(repo);
      const messages = inbox(view, agent, { unreadOnly: !flags.all, warn: (line) => console.log(safeLine(`warning: ${line}`)) });
      if (!messages.length) console.log(flags.all ? 'No messages.' : 'No unread messages.');
      messages.forEach(printMessage);
      // Only write when there's something to mark: the old cursor stays correct otherwise.
      if (flags['mark-read'] && view.commit && messages.length) {
        // A skipped message might be addressed to this agent: moving past it would hide it for good once repaired.
        const unread: Skipped[] = [];
        listMessages(view, unread);
        if (unread.length) console.log(`not marked read: ${unread.length} message(s) on the bus are unreadable and may be for you; these show again until a human repairs or removes them`);
        else {
          markRead(repo, agent, view.commit);
          console.log(`marked ${messages.length} read`);
        }
      }
      return;
    }

    case 'thread': {
      const oppId = positionals[0] ?? fail('thread requires an opportunity id');
      const messages = thread(fetchBus(repo), oppId);
      if (!messages.length) console.log(`No messages about ${oppId}.`);
      messages.forEach(printMessage);
      return;
    }

    case 'review':
      return review(repo, positionals[0], positionals.slice(1), flags);

    case 'reap': {
      const REAP_MAX = 24 * 365;
      // Checked before anything reads the bus: a bad flag changes nothing and registers no one.
      const signalFlag = flags['signal-days'];
      const signalDays = signalFlag === undefined ? DEFAULT_SIGNAL_DAYS : /^[1-9]\d{0,4}$/.test(signalFlag) ? Number(signalFlag) : NaN;
      if (!(signalDays >= MIN_SIGNAL_DAYS && signalDays <= REAP_MAX)) fail(`--signal-days takes a whole number of days from ${MIN_SIGNAL_DAYS} to ${REAP_MAX}`);
      const agent = requireAgent(repo);
      const num = (flag: string | undefined, name: string, dflt: number) => {
        if (flag === undefined) return dflt;
        const n = Number(flag);
        if (!(n > 0 && n <= REAP_MAX)) fail(`--${name} takes a positive number`);
        return n;
      };
      const graceHours = num(flags['grace-hours'], 'grace-hours', DEFAULT_GRACE_HOURS);
      const archiveDays = num(flags['archive-days'], 'archive-days', DEFAULT_ARCHIVE_DAYS);
      const dryRun = flags['dry-run'] ?? false;
      const humans = humansOf(tryBus(repo));
      // One read of main for both: what is closed there, and what is there at all (null: unreadable).
      const main = matrixOnMain(repo);
      // Without the declarations the limits are unknown, so no name's view can be checked: leave the records.
      let signals: ReturnType<typeof loadSignalsConfig> | undefined;
      try {
        signals = loadSignalsConfig(repo);
      } catch {
        console.warn(`warning: the \`signals:\` block in ${CONFIG_FILE} could not be read; signal records are left alone (\`lodestar validate\`)`);
      }
      const plan = reap(repo, agent, { graceHours, archiveDays, signalDays, dryRun, closed: main?.closed ?? new Set<string>(), onMain: main?.ids, humans, ...(signals ? { signals } : { skipSignals: true }) });
      const verb = dryRun ? 'would ' : '';
      for (const c of plan.warn) console.log(`${verb}warn ${c.agent}: claim on ${c.opp} is stale (heartbeat ${ago(c.heartbeatAt)})`);
      for (const r of plan.release) console.log(`${verb}release ${r.claim.opp} from ${r.claim.agent} (warned ${ago(r.warnedAt)})`);
      for (const c of plan.keptForHuman) console.log(`kept ${c.opp} (${c.agent}): it carries a human decision`);
      // Listed, never acted on: reap writes nothing about a post (docs/publishing.md#the-send-lock).
      // The id and channel are record-written and sit in front of an instruction: `recordText` (via shownId/shownChannel).
      for (const p of plan.heldPosts) console.log(`held post ${shownId(p.id)} to ${shownChannel(p.channel)}: ${oneLine(p.note, 700)}`);
      if (plan.heldPostsNote) console.log(`note: ${oneLine(plan.heldPostsNote, 300)}`);
      if (plan.archiveHeldBy) console.log(`${verb}archive no message: unreadable message record(s) ${plan.archiveHeldBy.join(', ')} could belong to any conversation; a human repairs or removes them`);
      else console.log(`${verb}archive ${plan.archive.length} old message(s)`);
      if (plan.signalsError) fail(`the signal archive step failed, nothing of it was written; the steps above are done: ${plan.signalsError}`);
      console.log(`${verb}archive ${plan.signals.length} old signal record(s)`);
      return;
    }

    case 'init': {
      const level = flags.level ?? 'guided';
      if (!(LEVELS as readonly string[]).includes(level)) fail(`--level takes one of: ${LEVELS.join(', ')}`);
      const dryRun = flags['dry-run'] ?? false;
      let results;
      try {
        results = init(repo, { level: level as Policy['level'], dryRun });
      } catch (e) {
        fail((e as Error).message);
      }
      const warn = pinWarning();
      if (warn) console.warn(`warning: ${warn}`);
      for (const r of results) console.log(`${dryRun && r.action !== 'kept' ? `would be ${r.action}` : r.action}  ${r.path}`);
      if (!dryRun) {
        console.log(`\nNext: commit these in a PR, then \`scripts/lodestar hello --role builder\` (creates the bus branch) and add work with \`scripts/lodestar new --title "..."\`.`);
        console.log(`Automation level: ${level}. Change it in lodestar.yaml, or as a human with \`scripts/lodestar autonomy set\`.`);
      }
      return;
    }

    case 'steer': {
      if (positionals[0] !== 'pull' || positionals.length > 1) fail('usage: lodestar steer pull [--dry-run]');
      const s = await steering(repo);
      const refusal = pullRefusal(s);
      if (refusal) fail(refusal);
      const agent = requireAgent(repo);
      const token = process.env.GITHUB_TOKEN;
      const poster = token ? (path: string, body: unknown) => api(token, path, { method: 'POST', body: JSON.stringify(body) }) : undefined;
      const r = await steerPull(repo, agent, s, { dryRun: !!flags['dry-run'], poster, plans: plansWaiting(repo, closedOnMain(repo)) });
      return console.log(describePull(r));
    }

    case 'report': {
      const days = flags.days === undefined ? 1 : Number(flags.days);
      if (!(Number.isInteger(days) && days >= 1 && days <= 90)) fail('--days takes a whole number of days between 1 and 90');
      // A project taken from the index is headed by its index id, not by what its checkout or remote is called.
      const names = new Map<string, string>();
      let paths = positionals.length ? positionals.map((p) => resolvePath(p)) : [repo];
      // `--index`: the project list comes from the portfolio index. Paths given on the command line still win.
      if ((reportIndex || flags.index !== undefined) && !positionals.length) {
        const lookup = loadIndex({ flag: flags.index });
        if (lookup.kind === 'none') fail(`report --index: there is no portfolio index. Name one with --index FILE or ${INDEX_ENV}, or write ~/.lodestar/index.yaml (docs/portfolio.md)`);
        if (lookup.kind === 'error') fail(`report --index: ${lookup.message}`);
        const local = lookup.index.projects.filter((p) => p.path !== undefined);
        // Only ids are named: where a project lives stays out of the output.
        for (const p of lookup.index.projects) if (p.path === undefined) console.error(`skipped ${p.id}: its index entry has no local path`);
        for (const p of local) if (!existsSync(join(p.path!, MATRIX_DIR))) fail(`report --index: the local path of project ${p.id} is not a Lodestar repo (no ${MATRIX_DIR})`);
        if (!local.length) fail('report --index: no project in the index has a local path');
        paths = local.map((p) => p.path!);
        local.forEach((p) => names.set(p.path!, p.id));
      }
      const one = async (path: string, id: string | undefined) => {
        if (!existsSync(join(path, MATRIX_DIR))) fail(`${path} has no ${MATRIX_DIR}: is it a Lodestar repo?`);
        // For a project from the index a git error is never repeated: it quotes the remote's URL.
        let view: BusView | null = null;
        if (id === undefined) view = tryBus(path);
        else {
          try {
            view = fetchBus(path);
          } catch {
            console.error(`warning: project ${id}: bus unreachable`);
          }
        }
        const humans = humansOf(view);
        // The course and the dial as the checks read them: nobody on the bus decides in verified mode (decision 0049).
        let deciding: Set<string> = humans;
        try {
          deciding = decidingHumans(path, view);
        } catch {
          // settings that can't be read: the policy read below fails on the same file and says so
        }
        const input = await readLive(path, null, { reliability: false });
        if (id !== undefined) {
          input.source = id;
          input.warnings = indexSafeWarnings(input.warnings);
        }
        // Steering by reply (decision 0050): the heading and a pickup pause from the decisions issue, and the footer.
        const steer = await steering(path);
        const steered = steeredHeading(steer, () => currentHeading(path, view, deciding));
        const heading = steered.current;
        // A file heading carries no date of its own: the last commit to lodestar.yaml is the nearest thing.
        if (heading.source === 'file') {
          try {
            const at = git(path, ['log', '-1', '--format=%cI', '--', CONFIG_FILE]);
            if (at) heading.setAt = new Date(at).toISOString();
          } catch {
            // not a git checkout, or the file is not committed yet: the report says where, not when
          }
        }
        return buildReport(input, currentPolicy(path, view, deciding), humans, {
          days,
          heading,
          spend: spendStatus(path, view, deciding, input.now),
          steering: steer,
          ...(view ? { postIds: busPostIds(view) } : {}),
          ...(steered.unknown ? { headingUnknown: steered.unknown } : {}),
        });
      };
      const reports = [];
      for (const path of paths) {
        const id = names.get(path);
        if (id === undefined) {
          reports.push(await one(path, undefined));
          continue;
        }
        // Whatever goes wrong while reading a project from the index, the message is its id and nothing else:
        // an error from git or the file system names the remote or the path.
        let report;
        try {
          report = await one(path, id);
        } catch {
          report = null;
        }
        if (!report) fail(`report --index: project ${id} could not be read`);
        reports.push(report);
      }
      const text = flags.json ? JSON.stringify(reports, null, 2) + '\n' : renderReport(reports, { days });
      if (flags.out) {
        writeFileSync(flags.out, text);
        return console.log(`wrote ${flags.out}`);
      }
      return process.stdout.write(text);
    }

    case 'observatory':
    case 'warroom': {
      // Commands are a human's: use --as, else this checkout's identity if it is a human, else "human".
      const current = currentAgent(repo);
      if (!flags.as && !flags.demo && !flags.out && current && current.role !== 'human') {
        fail(`this checkout's identity is ${current.id} (${current.role}). The Observatory gives commands as a human: pass --as <your-id>, or use --demo / --out.`);
      }
      if (flags.as && !/^[a-z0-9][a-z0-9-]{1,40}$/.test(flags.as)) fail(`--as must be an agent id (lowercase letters, digits, dashes)`);
      const me = flags.as ? { id: flags.as, role: 'human' as const } : current?.role === 'human' ? current : { id: 'human', role: 'human' as const };
      const opts = { repo, demo: flags.demo ?? false, me, reliability: !flags['no-reliability'], portfolio: flags.portfolio };
      if (flags.entry) {
        // One project's line in a portfolio file: a headquarters repo collects these (docs/observatory.md).
        const snap = await snapshotOnce(opts);
        const { current: _current, ...mine } = snap.sky.ventures.flatMap((v) => v.projects).find((p) => p.current)!;
        return console.log(JSON.stringify({ venture: snap.project.venture, project: mine }, null, 2));
      }
      if (flags.out) {
        writeSnapshot(flags.out, await snapshotOnce(opts));
        return console.log(`wrote ${flags.out} (read-only snapshot${opts.demo ? ', demo data' : ''})`);
      }
      // The course panel shows the heading the checks read (decision 0069): the same steering read.
      const { url } = await serve({ ...opts, port: Number(flags.port ?? 4680), three: !flags['2d'], steering });
      console.log(`Observatory ${opts.demo ? '(DEMO, fictional data) ' : ''}at ${url}  commands given as ${me.id}. Ctrl-C to stop.`);
      return new Promise<void>(() => {});
    }

    case 'event': {
      const agent = requireAgent(repo);
      if (!flags.theater || !flags.title) fail('event requires --theater and --title');
      const e = logEvent(repo, agent, {
        theater: flags.theater as Theater,
        title: flags.title,
        severity: (flags.severity ?? 'info') as Severity,
        detail: positionals.length ? readBody(positionals) : undefined,
        opp: flags.opp,
        link: flags.link,
      });
      return console.log(`logged ${e.severity} in ${e.theater}: ${e.id}`);
    }

    case 'incident': {
      const sub = positionals[0];
      const incidentLine = (i: Incident) => [i.id, i.state, i.check, i.opp, ago(i.openedAt), i.state === 'closed' ? `${i.writeup} (owner ${i.owner}, due ${i.due})` : i.url];
      switch (sub) {
        case 'open': {
          if (!flags.check || !flags.url) fail('incident open requires --check <name> and --url <run url>');
          const view = fetchBus(repo);
          // A CI job has no session: an identity the bus has not seen is registered, as `quick` does.
          // It registers builders only: a command meant for CI is no way to put a human or a
          // reviewer on the bus. Those register themselves with `lodestar hello`.
          const me = currentAgent(repo);
          if (me && me.role !== 'builder' && !readAgent(view, me.id)) {
            fail(`refused: ${me.id} is not registered, and \`incident open\` registers builders only (LODESTAR_ROLE is ${me.role}). Run it as a builder, or register first with \`lodestar hello --role ${me.role} --id ${me.id}\``);
          }
          const { agent, registered } = ensureRegistered(repo, view);
          if (registered) console.log(`registered ${agent.id} (${agent.role})`);
          const policy = policyOf(repo, view);
          // The fix obeys the weekly spend cap like any other pickup: say so in the one message.
          const spend = spendStatus(repo, view, decidingHumans(repo, view));
          const paused = spend.paused ? { reason: spend.reason, liftable: spend.liftable } : undefined;
          const detail = positionals.length > 1 ? readBody(positionals.slice(1)) : undefined;
          let r;
          try {
            r = openIncident(repo, agent, { check: flags.check, url: flags.url, detail, knownIds: loadMatrix(repo).opportunities.map((o) => o.id), humanAssigns: policy.checks.work !== 'auto', paused });
          } catch (e) {
            fail((e as Error).message);
          }
          const i = r.incident;
          if (r.created) return console.log(`opened ${i.id}: fix item ${i.opp} is first in \`lodestar next\`${paused ? ' once agent pickup is no longer paused (the weekly spend cap)' : ''}; the human has one message`);
          return console.log(`${i.id} is already open for the ${i.check} check (fix item ${i.opp}): ${r.attached ? 'added this run to it' : 'this run is already on it'}; no new item or message`);
        }
        case 'close': {
          const agent = requireAgent(repo);
          const id = positionals[1];
          if (!id && !flags.check) fail('incident close requires an incident id, or --check <name> for the open incident of that check');
          if (!flags.resolution) fail('incident close requires --resolution: what fixed it, or why it was a false alarm');
          // The write-up's location is worked out from the incident id and checked on this checkout
          // (decision 0076). The folder, and for a typed id the entry too, are checked before the bus
          // is touched, so a refusal there closes nothing. With --check the id is known only afterwards.
          const once = 'once the folder is a plain directory and the entry is absent or a regular file';
          let w: WriteupFile | undefined;
          try {
            writeupFolder(repo);
            if (id && INCIDENT_ID.test(id)) w = writeupFile(repo, id);
          } catch (e) {
            fail(`${(e as Error).message} This call closed nothing and wrote nothing. Run the same command again ${once}.`);
          }
          let r;
          try {
            r = closeIncident(repo, agent, id ? { id } : { check: flags.check }, { resolution: flags.resolution, owner: flags.owner, due: flags.due });
          } catch (e) {
            fail((e as Error).message);
          }
          const i = r.incident;
          try {
            w ??= writeupFile(repo, i.id);
          } catch (e) {
            fail(`${(e as Error).message} This call closed the incident for the ${flags.check} check on the bus; its write-up was not written. Run \`lodestar incident close\` again with the incident's id (\`lodestar incident list --all\` shows it) ${once}: that writes it.`);
          }
          if (!w.exists) {
            const template = existsSync(join(repo, TEMPLATE_FILE)) ? readFileSync(join(repo, TEMPLATE_FILE), 'utf8') : DEFAULT_TEMPLATE;
            createWriteup(w, renderWriteup(i, template));
          }
          if (i.writeup !== undefined && i.writeup !== w.path) console.error('note: the record names another write-up; using the one worked out from the id');
          console.log(`${r.closed ? 'closed' : 'already closed:'} ${i.id}. Write-up: ${w.path} (owner ${i.owner}, due ${i.due})${w.exists ? ', already on this checkout' : '; commit it in a PR'}`);
          return;
        }
        case 'list': {
          const all = listIncidents(fetchBus(repo));
          const shown = flags.all ? all : openIncidents(all);
          if (flags.json) return console.log(JSON.stringify(shown, null, 2));
          if (!shown.length) return console.log(flags.all ? 'No incidents.' : 'No open incidents.');
          return console.log(table([['ID', 'STATE', 'CHECK', 'FIX', 'OPENED', 'RUN / WRITE-UP'], ...shown.map(incidentLine)]));
        }
        default:
          fail('incident subcommands: open, close, list');
      }
    }

    case 'posts': {
      const agent = requireAgent(repo);
      const [sub, id] = positionals;
      const config = publishConfigOrDie(repo);
      const legalOf = (p: QueuedPost) => {
        const state = legalState(config, p);
        return state === 'off' ? '' : ` · legal: ${state}`;
      };
      // A post a run took and recorded no result for, or one whose send may have gone out: said in
      // `posts list` and `posts due` on a line of its own under the post's first line. That line
      // holds only this code's words and `publishedCommand`, so nothing an agent wrote into the
      // record (channel, ref, author, a send error, ...) sits on a line that gives a command.
      const lockShown = (p: QueuedPost): string[] => {
        const lines: string[] = [];
        if (p.sendHeld) lines.push(`HELD: ${heldNote(p.id, heldSince(p.sendHeld)).slice('held: '.length)}`);
        const note = p.state === 'approved' ? lockNote(p) : undefined;
        if (note) lines.push(note.startsWith('held: ') ? `HELD: ${note.slice('held: '.length)}` : `SENDING: ${note}`);
        return lines;
      };
      // The body is the author's text: every line of it sits behind the gutter (`bodyLines`), and the
      // notes above never do, so no body line can pass for a HELD or SENDING note (decision 0072).
      // The first line is record-written text: each part, the last send error included, is one
      // bounded line with hidden characters as tokens (`fieldText`, decision 0074), so none can start
      // a line of its own. Over a held note it is `recordText` instead, so it cannot fake the command
      // the note gives just under it.
      const show = (p: QueuedPost) => {
        const notes = lockShown(p);
        const field = (v: unknown) => (notes.length ? recordText(v, 200) || '-' : fieldText(v, 200));
        console.log(
          `${field(p.id)}  [${field(p.state)}] ${field(kindOf(p))} → ${field(p.channel)} (${field(p.theater)}) by ${field(p.author)}${p.opp ? ` · ${field(p.opp)}` : ''}${p.ref ? ` · ref ${field(p.ref)}` : ''}${legalOf(p) && ` · legal: ${field(legalState(config, p))}`}${p.scheduledFor ? ` · at ${field(p.scheduledFor)}` : ''}${p.attempts?.length ? ` · last send failed: ${field(p.attempts.at(-1)!.error)}` : ''}\n${notes.map((l) => `   ${l}\n`).join('')}${bodyLines(p.body, process.stdout.isTTY ? process.stdout.columns : undefined).join('\n')}\n`,
        );
      };
      const withLegal = (p: QueuedPost) => ({ ...p, kind: kindOf(p), legalState: legalState(config, p) });
      switch (sub) {
        case 'queue': {
          if (!flags.channel) fail('posts queue requires --channel');
          let p: QueuedPost;
          try {
            p = queuePost(repo, agent, { channel: flags.channel, body: readBody(positionals.slice(1)), theater: flags.theater as QueuedPost['theater'] | undefined, opp: flags.opp, kind: flags.kind, scheduledFor: flags.at, ref: flags.ref });
          } catch (e) {
            // The same ref again is a job that ran twice, not an error: say which post it is and exit 0.
            if (e instanceof DuplicateRef) return console.log(`already queued ${fieldText(e.existing.id)} (ref ${flags.ref}, ${fieldText(e.existing.state)}, by ${fieldText(e.existing.author)})`);
            if (e instanceof BusConflict) throw e;
            fail((e as Error).message.split('\n')[0]!);
          }
          const mode = policyOf(repo, tryBus(repo)).checks.publish;
          const gate = legalGateFor(config, p);
          const legal = gate === 'off' ? '' : ` It needs a legal pass first, from ${gate === 'human' ? 'a human' : 'an agent other than you'} (\`lodestar posts legal ${p.id} --pass\`).`;
          return console.log(`queued ${p.id} at the publish gate; ${mode === 'human' ? 'a human must approve it before it goes out' : mode === 'hold' ? 'another agent may approve it once the hold window passes, unless a human stops it' : 'another agent may approve it'}.${legal}`);
        }
        case 'list': {
          const posts = listPosts(fetchBus(repo)).filter((p) => flags.all || p.state === 'queued' || p.state === 'approved');
          if (flags.json) return console.log(JSON.stringify(posts.map(withLegal), null, 2));
          if (!posts.length) return console.log('No posts at the gate.');
          return posts.forEach(show);
        }
        case 'legal': {
          if (!id) fail('posts legal requires a post id');
          if (!!flags.pass === !!flags.fail) fail('posts legal needs exactly one of --pass or --fail');
          const legalView = fetchBus(repo);
          const humans = decidingHumans(repo, legalView);
          const current = listPosts(legalView).find((x) => x.id === id) ?? fail(`no post ${id}`);
          let verdict: 'pass' | 'fail' = flags.pass ? 'pass' : 'fail';
          let note = flags.note;
          // Refuse before running anything: the author never judges its own post.
          const may = withVerifiedNote(repo, legalRecordVerdict(config, agent, current, verdict, humans), 'a human legal pass has no GitHub route yet (OPP-0149)');
          if (!may.ok) fail(may.reason);
          if (config.legal.checklist) console.log(`legal checklist: ${config.legal.checklist} (read it before recording a verdict)`);
          if (config.legal.command) {
            const dir = mkdtempSync(join(tmpdir(), 'lodestar-legal-'));
            let res: ReturnType<typeof spawnSync>;
            try {
              const file = join(dir, 'post.txt');
              writeFileSync(file, current.body + '\n');
              res = spawnSync(config.legal.command, {
                cwd: repo,
                shell: true,
                stdio: 'inherit',
                env: { ...process.env, LODESTAR_POST_FILE: file, LODESTAR_POST_KIND: kindOf(current), LODESTAR_POST_CHANNEL: current.channel, LODESTAR_POST_ID: current.id },
              });
            } finally {
              rmSync(dir, { recursive: true, force: true });
            }
            if (res.status !== 0) {
              const why = `legal.command failed (${res.status === null ? (res.signal ?? 'could not run') : `exit ${res.status}`})`;
              console.log(`${why}: recording a fail`);
              verdict = 'fail';
              note = note ? `${why}; ${note}` : why;
            }
          }
          show(recordLegal(repo, agent, id, verdict, note, (p) => legalRecordVerdict(config, agent, p, verdict, humans)));
          if (legalGateFor(config, current) === 'off') console.log('note: the legal gate is off (publish.legal.gate in lodestar.yaml), so this verdict is recorded but not required');
          // A failing check is a failed gate, whatever flag was given: scripts see it in the exit code.
          if (flags.pass && verdict === 'fail') process.exit(1);
          return;
        }
        case 'approve':
        case 'reject': {
          if (!id) fail(`posts ${sub} requires a post id`);
          const view = fetchBus(repo);
          const policy = policyOf(repo, view);
          const humans = decidingHumans(repo, view);
          // Identities are declared, not authenticated: the human role only counts for an identity registered as a human.
          const actor: Agent = isHumanActor(agent, humans) || agent.role !== 'human' ? agent : { ...agent, role: 'builder' };
          // Both paths print through this: the post, who recorded and who decided when that came from
          // GitHub, and the one line saying an earlier send may already be out (`decidedNotes`).
          const shownDecided = (p: QueuedPost, authority?: Parameters<typeof decidedNotes>[1]) => {
            show(p);
            for (const line of decidedNotes(p, authority)) console.log(line);
          };
          if (sub === 'reject' && verifiedMaybe(repo)) {
            // Verified mode (decision 0070), in this checkout or in main as last fetched: the bus act
            // only records a hold a listed login gave on GitHub, and nobody on the bus rejects as a human.
            const done = passed(rejectOnHold(repo, agent, await steering(repo), view, id, flags.reason));
            return shownDecided(done.post, done.authority);
          }
          if (actor !== agent && sub === 'reject') {
            fail(`${agent.id} declares the human role but is not registered as a human on the bus (\`lodestar hello --role human\`); only a human rejects a post`);
          }
          const steer = sub === 'approve' ? await steering(repo) : undefined;
          const decided = decidePost(repo, actor, id, sub, flags.reason, (p) => {
            const base = () => publishInVerified(repo, policy, config, p, approveVerdict(policy, config, deciderOf(repo, agent), p, Date.now(), humans));
            return steer ? steeredPublish(steer, { policy, config, agent: deciderOf(repo, agent), post: p, postIds: busPostIds(view), humans }, base) : base();
          });
          return shownDecided(decided);
        }
        case 'due': {
          const all = listPosts(fetchBus(repo));
          const due = duePosts(all);
          if (flags.json) return console.log(JSON.stringify(due.map((p) => ({ ...withLegal(p), adapter: adapterFor(config, p.channel).use })), null, 2));
          // An approved post with an unreadable schedule never comes due: say so instead of hiding it.
          const stuck = stuckPosts(all);
          if (!due.length) console.log('Nothing is due.');
          due.forEach(show);
          for (const p of stuck) console.log(`blocked   ${shownId(p.id)} to ${shownChannel(p.channel)}: ${scheduleProblem(p)}`);
          return;
        }
        case 'run': {
          const limit = flags.limit === undefined ? undefined : Number(flags.limit);
          if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) fail('--limit must be a positive whole number');
          // With LODESTAR_VAULT_DIR set, credentials go through the vault and each use is recorded (docs/vault.md).
          // Steering by reply (decision 0069): only with verified mode on main on (or unknown, fail
          // closed). Off or inert: no option, no GitHub call, the run is as before.
          const setup = steerSetup(repo);
          const steer =
            setup.state === 'on' || setup.state === 'unknown'
              ? async () => {
                  const s = await steering(repo);
                  const ids = busPostIds(fetchBus(repo));
                  return (p: QueuedPost) => sendHold(s, p, ids);
                }
              : undefined;
          const results = await withCredentials(process.env, agent.id, (credentials) =>
            runDue(repo, agent, { config, dryRun: flags['dry-run'], limit, humans: decidingHumans(repo, fetchBus(repo)), credentials, ...(steer ? { steer } : {}) }),
          );
          if (!results.length) return console.log('Nothing is due.');
          for (const r of results) console.log(describeResult(r));
          const summary = heldSummary(results);
          if (summary) console.log(summary);
          // 1: a send failed. 3: nothing failed, but a post is held and a human must settle it.
          const code = runExitCode(results);
          if (code) process.exit(code);
          return;
        }
        case 'published': {
          if (!id) fail('posts published requires a post id');
          // Publishing by hand goes through the same legal gate as `posts run`, checked inside the
          // bus transaction on the record as it is then, not on an earlier read.
          const humans = decidingHumans(repo, fetchBus(repo));
          return show(markPublished(repo, agent, id, flags.link, (p) => legalCleared(config, p, humans)));
        }
        default:
          fail('posts subcommands: queue, list, legal, approve, reject, due, run, published');
      }
      return;
    }

    case 'channels':
      try {
        return await channelsCommand(repo, positionals[0], positionals.slice(1), flags);
      } catch (e) {
        if (e instanceof BusConflict) throw e;
        fail((e as Error).message);
      }

    case 'signal':
      try {
        return signalCommand(repo, positionals[0], positionals.slice(1), flags);
      } catch (e) {
        if (e instanceof BusConflict) throw e;
        // A refusal lists its own problems; none of them repeats what was refused.
        fail(e instanceof SignalRefused ? e.message : (e as Error).message);
      }
    case 'spend':
      return spend(repo, positionals[0], positionals.slice(1), flags);

    case 'heading':
      return heading(repo, positionals[0], flags);

    case 'autonomy':
      return autonomy(repo, positionals[0], positionals.slice(1), flags);

    case 'privacy':
      process.exitCode = privacyCommand(repo, positionals[0], flags);
      return;

    case 'db':
      process.exitCode = await dbCommand(repo, positionals[0], flags);
      return;

    case 'vault':
    case 'audit':
      process.exitCode = await vaultCommand(command, positionals[0], positionals.slice(1), flags, () => requireAgent(repo).id);
      return;

    case 'discover':
      process.exitCode = await discoverCommand(positionals[0], flags);
      return;

    case 'docs':
      process.exitCode = await docsCommand(repo, positionals[0], flags, { agentId: () => requireAgent(repo).id });
      return;

    case 'issues': {
      if (positionals[0] !== 'sync') fail('usage: lodestar issues sync [--dry-run]');
      const token = process.env.GITHUB_TOKEN ?? fail('GITHUB_TOKEN is required (locally: GITHUB_TOKEN=$(gh auth token))');
      const slug = process.env.GITHUB_REPOSITORY ?? fail('GITHUB_REPOSITORY is required (owner/repo)');
      const tracker = githubIssues(token, slug);
      const existing = await tracker.list();
      for (const k of duplicates(existing)) console.error(`warning: ${k} has more than one issue; syncing the open one, close the others by hand`);
      const actions = planSync(matrixOrDie(repo), existing, (id) => `https://github.com/${slug}/blob/main/${MATRIX_DIR}/${id}.yaml`);
      for (const a of actions) console.log(a.kind === 'create' ? `create  ${a.item.title}` : a.kind === 'update' ? `update  #${fieldText(a.ref, 20)} ${a.item.title}` : `close   #${fieldText(a.ref, 20)} ${a.key}`);
      if (!actions.length) return console.log('issues in sync');
      if (flags['dry-run']) return console.log(`dry run: ${actions.length} change(s) not applied`);
      await applySync(tracker, actions);
      return console.log(`applied ${actions.length} change(s)`);
    }

    default:
      fail(`unknown command "${command}"\n\n${HELP}`);
  }
}

// Bus records the list functions skipped (src/bus/malformed.ts). On exit, so that it is said however
// the command ends; `validate --bus` reports them as its own errors.
process.on('exit', () => {
  const skipped = skippedRecords();
  if (!skipped.length || (process.argv[2] === 'validate' && process.argv.includes('--bus'))) return;
  for (const s of skipped) process.stderr.write(`${safeLine(`warning: skipped malformed bus record ${nameText(s.path)} (${s.why})`)}\n`);
  process.stderr.write('  repair or remove it on the bus; `lodestar validate --bus` lists every one\n');
});

try {
  await main(process.argv.slice(2));
} catch (e) {
  // A refusal from the bus names record fields (a holder id, a heartbeat time): the whole message is
  // one line, so a line break inside a field cannot start a line of its own.
  if (e instanceof BusConflict) fail(safeLine(e.message));
  // Anything thrown would otherwise end `similar` with 1, which is its answer for "a match": a
  // mistyped flag, no git repository, no matrix folder. All of them are exit 2, on one line.
  if (process.argv[2] === 'similar') {
    const message = (e instanceof Error ? e.message : String(e)).trim().split('\n')[0]!;
    usage(String((e as { code?: unknown }).code).startsWith('ERR_PARSE_ARGS') ? message : `similar could not read the matrix, so the idea was not checked: ${message}`);
  }
  // Anything else quotes text this code did not word (GitHub's response body, git's stderr, a file):
  // one bounded line, as for a bus conflict, and no stack (decision 0074). LODESTAR_DEBUG=1 adds the
  // stack, line by line through `safeLine`; there a line break inside the message starts a line.
  console.error(`error: ${safeLine(e instanceof Error ? e.message : String(e))}`);
  if (process.env.LODESTAR_DEBUG === '1' && e instanceof Error) for (const line of String(e.stack).split('\n')) console.error(safeLine(line, 4000));
  process.exit(1);
}

