/**
 * `lodestar init`: put a repo on Lodestar. Writes only what is missing, so it is safe to rerun,
 * and keeps its CLAUDE.md section between markers so a rerun refreshes that block in place.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { LEVELS, type Level } from '../autonomy/policy.ts';

export const LODESTAR_URL = 'https://github.com/AustinGailey/lodestar';
export const BLOCK_START = '<!-- lodestar:start -->';
export const BLOCK_END = '<!-- lodestar:end -->';

/** This Lodestar checkout: where the templates (the review skill) come from. */
export const lodestarRoot = () => join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The commit this Lodestar is at, so the wrapper runs the same version; null outside git. */
export function currentRef(root = lodestarRoot()): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

export function wrapperScript(ref: string | null): string {
  return `#!/usr/bin/env bash
# Run the Lodestar CLI (${LODESTAR_URL}) against this repo. Lodestar is cloned next to this repo on
# first use (../lodestar), or wherever LODESTAR_HOME points. LODESTAR_REF pins the version; to
# upgrade, change it (or export a different one) and delete the clone.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
home="\${LODESTAR_HOME:-$here/../lodestar}"
ref="\${LODESTAR_REF:-${ref ?? 'main'}}"
if [ ! -f "$home/bin/lodestar.mjs" ]; then
  git init --quiet "$home" >&2
  git -C "$home" fetch --quiet --depth 1 ${LODESTAR_URL} "$ref" >&2 || {
    echo "scripts/lodestar: could not fetch Lodestar $ref; set LODESTAR_REF to a pushed commit or branch, then delete $home" >&2
    exit 1
  }
  git -C "$home" checkout --quiet FETCH_HEAD >&2
fi
if [ ! -d "$home/node_modules" ]; then
  (cd "$home" && npm ci --silent >&2)
fi
cd "$here"
exec node "$home/bin/lodestar.mjs" "$@"
`;
}

export function configFile(level: Level): string {
  return `# Lodestar automation level (${LODESTAR_URL}/blob/main/docs/autonomy.md): who passes each check.
# Levels: ${LEVELS.join(', ')}. A human can override it any time with \`scripts/lodestar autonomy set\`.
autonomy:
  level: ${level}
# The heading: the direction a human sets. At autopilot and full (or with \`checks: { select: auto }\`)
# agents pick scored items that fit it without waiting for a selection; with no heading every ready
# item fits. A human can change it any time with \`scripts/lodestar heading set\`. Example:
# heading:
#   note: "Get the first customer live"
#   pillars: [golden-path]      # also: theaters, types, milestones, max_effort
#   include: [OPP-0003]         # picked first, in this order
#   exclude: [OPP-0007]         # never picked by the heading

# Optional: how this project appears on the Observatory (${LODESTAR_URL}/blob/main/docs/observatory.md).
# Each category is a planet; an item picks one with \`category: <id>\` in its YAML.
# project:
#   name: My Project
#   venture: My Company
#   categories:
#     - { id: product, name: Product }
#     - { id: growth, name: Growth }
`;
}

export const MATRIX_README = `# Backlog

One YAML file per opportunity in \`opportunities/\`, in Lodestar's format
([schema](${LODESTAR_URL}/blob/main/matrix/README.md)). Add one with \`scripts/lodestar new --title "..."\`,
see the ranking with \`scripts/lodestar rank\`, and check the files with \`scripts/lodestar validate\`.
Agents pick the best ready item with \`scripts/lodestar next\`: items a human marked \`selected\`, and at
autopilot or full the scored items that fit the heading in \`lodestar.yaml\`. \`human-led\` items are for people.
`;

export const CLAUDE_BLOCK = `${BLOCK_START}
## Lodestar (agent coordination)

This repo is run with [Lodestar](${LODESTAR_URL}): a ranked backlog in \`matrix/opportunities/\`, a
coordination bus on the \`lodestar-bus\` branch, and an independent review gate. Its automation level is
in \`lodestar.yaml\` (\`scripts/lodestar autonomy\` shows who passes each check). Use \`scripts/lodestar\`
wherever Lodestar's docs say \`npx lodestar\`.

1. \`scripts/lodestar hello --role builder\`, then \`scripts/lodestar autonomy\`, \`scripts/lodestar reap\` and \`scripts/lodestar inbox --mark-read\`.
2. \`scripts/lodestar next\` (a human's selected items first; at autopilot and full, scored items that fit the heading too),
   then \`scripts/lodestar claim OPP-XXXX\`. One claim at a time; never work on an item you have not claimed.
3. \`agent+review\` items: post your plan (\`scripts/lodestar post --to reviewer,human --kind decision-request --opp OPP-XXXX -\`)
   and start when \`scripts/lodestar autonomy check plan --opp OPP-XXXX\` says GO.
4. Build on a branch from the latest default branch. In the same PR, set the item's \`status: done\` and \`actuals\`.
   Run this repo's checks, push, open the PR, then \`scripts/lodestar review request --pr N --opp OPP-XXXX --branch <branch>\`.
5. Review comes from a different agent using the \`lodestar-review\` skill. \`scripts/lodestar autonomy\` prints
   which agents count. \`reviewers: any\`: if no reviewer agent is around, launch a reviewer subagent with
   \`LODESTAR_AGENT=reviewer-<hex> LODESTAR_ROLE=reviewer\`, which must not run \`hello\`. \`reviewers: issued\`: do
   not launch your own reviewer, its approval does not count; request review and wait for the reviewer the
   dispatcher issues. If \`scripts/lodestar autonomy\` says no reviewer can be issued, or none arrives, ask the
   human (\`scripts/lodestar post --to human --kind blocker --opp OPP-XXXX -\`). The same holds for the reviewer
   of a plan where the plan check is \`auto\`. Never approve your own work.
6. Merge (squash, pinned to the head SHA) only when \`scripts/lodestar review status --pr N\` says SUCCESS,
   \`scripts/lodestar autonomy check merge --pr N\` says GO, CI is green on that head, and no human has requested
   changes. Then \`scripts/lodestar release OPP-XXXX\`.
7. Anything public (posts, announcements, client messages) goes through \`scripts/lodestar posts queue\` and waits
   for the publish check. Never bypass it.
${BLOCK_END}
`;

/** The review skill, rewritten to call this repo's wrapper instead of `npx lodestar`. */
export function reviewSkill(root = lodestarRoot()): string {
  return readFileSync(join(root, '.claude', 'skills', 'lodestar-review', 'SKILL.md'), 'utf8').replaceAll('npx lodestar', 'scripts/lodestar');
}

/** Why the pinned ref may not be fetchable by others: unpushed or uncommitted work. Null if fine. */
export function pinWarning(root = lodestarRoot()): string | null {
  const run = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    if (run(['status', '--porcelain', '--untracked-files=no'])) return 'this Lodestar checkout has uncommitted changes; the wrapper pins its last commit, without them';
    if (!run(['branch', '-r', '--contains', 'HEAD'])) return 'this Lodestar commit is not on any remote branch yet; others cannot fetch it until it is pushed (or set LODESTAR_REF)';
    return null;
  } catch {
    return null;
  }
}

export interface InitResult {
  path: string;
  action: 'created' | 'updated' | 'kept';
}

/** Put `repo` on Lodestar. With `dryRun`, report what would change and write nothing. */
export function init(repo: string, { level = 'guided' as Level, dryRun = false, ref = currentRef() } = {}): InitResult[] {
  const out: InitResult[] = [];
  const write = (rel: string, content: string, { mode }: { mode?: number } = {}) => {
    const file = join(repo, rel);
    if (existsSync(file)) return out.push({ path: rel, action: 'kept' });
    if (!dryRun) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      if (mode) chmodSync(file, mode);
    }
    out.push({ path: rel, action: 'created' });
  };

  write('matrix/README.md', MATRIX_README);
  write('matrix/opportunities/.gitkeep', '');
  write('lodestar.yaml', configFile(level));
  write('scripts/lodestar', wrapperScript(ref), { mode: 0o755 });
  // The copied skill must run this repo's wrapper: `npx lodestar` would fetch an unrelated npm package.
  write('.claude/skills/lodestar-review/SKILL.md', reviewSkill());

  // CLAUDE.md: add the block, or refresh it between its markers. Everything else is the repo's.
  const claude = join(repo, 'CLAUDE.md');
  const before = existsSync(claude) ? readFileSync(claude, 'utf8') : null;
  let after: string;
  if (before === null) after = `# Notes for agents\n\n${CLAUDE_BLOCK}`;
  else {
    const starts = before.split(BLOCK_START).length - 1;
    const ends = before.split(BLOCK_END).length - 1;
    const start = before.indexOf(BLOCK_START);
    const end = before.indexOf(BLOCK_END, start + BLOCK_START.length);
    if (starts === 0 && ends === 0) after = `${before.replace(/\n*$/, '\n\n')}${CLAUDE_BLOCK}`;
    else if (starts === 1 && ends === 1 && start !== -1 && end > start) after = before.slice(0, start) + CLAUDE_BLOCK.trimEnd() + before.slice(end + BLOCK_END.length);
    else throw new Error(`CLAUDE.md has ${starts} "${BLOCK_START}" and ${ends} "${BLOCK_END}" marker(s), not one pair in order. Fix the markers by hand, then rerun init.`);
  }
  if (after !== before && !dryRun) writeFileSync(claude, after);
  out.push({ path: 'CLAUDE.md', action: before === null ? 'created' : after === before ? 'kept' : 'updated' });

  // .gitignore: the local agent identity never gets committed.
  const ignore = join(repo, '.gitignore');
  const lines = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
  if (lines.split('\n').some((l) => l.trim() === '.lodestar/' || l.trim() === '.lodestar')) out.push({ path: '.gitignore', action: 'kept' });
  else {
    const eol = lines.includes('\r\n') ? '\r\n' : '\n';
    if (!dryRun) writeFileSync(ignore, `${lines}${lines && !lines.endsWith('\n') ? eol : ''}.lodestar/${eol}`);
    out.push({ path: '.gitignore', action: lines ? 'updated' : 'created' });
  }
  return out;
}
