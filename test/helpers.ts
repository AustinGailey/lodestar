import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import { transact } from '../src/bus/bus.ts';
import { identityOf } from '../src/bus/agents.ts';

const ident = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

export const OPP_YAML = `id: OPP-0001
title: Example opportunity
type: build
pillar: risks-opportunities
status: selected
summary: An example.
source: [test]
scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 }
rationale: { value: a reason, time_criticality: a reason, risk_reduction: a reason, feasibility: a reason, effort: a reason }
agent_mode: autonomous
acceptance: [it works]
`;

// Temporary folders: make them with mkdtempSync(join(tmpdir(), 'lodestar-...')), never a fixed path.
// `npm test` (scripts/test.mjs) points tmpdir() at one run folder and removes it when the run ends, and
// fails under CI if a run leaves a lodestar-* entry anywhere else in the system temp folder.

/** The roots makeRemote made in this process; removed on exit, for runs that bypass `npm test`. */
const remoteRoots: string[] = [];
process.on('exit', () => {
  for (const root of remoteRoots) rmSync(root, { recursive: true, force: true });
});

/** A bare "origin" with one commit on main, plus `n` independent clones of it. */
export function makeRemote(n: number): { origin: string; clones: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-test-'));
  remoteRoots.push(root);
  const origin = join(root, 'origin.git');
  git(root, ['init', '--quiet', '--bare', '-b', 'main', origin]);
  const seed = join(root, 'seed');
  git(root, ['clone', '--quiet', origin, seed]);
  mkdirSync(join(seed, 'matrix', 'opportunities'), { recursive: true });
  writeFileSync(join(seed, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML);
  git(seed, ['add', '.']);
  git(seed, ['commit', '--quiet', '-m', 'seed'], { env: ident });
  git(seed, ['push', '--quiet', 'origin', 'HEAD:main']);
  const clones = Array.from({ length: n }, (_, i) => {
    const dir = join(root, `agent-${i}`);
    git(root, ['clone', '--quiet', origin, dir]);
    return dir;
  });
  return { origin, clones };
}

/**
 * Register `id` as a human on the bus, as `lodestar hello --role human --id <id>` would, without
 * touching the clone's local identity. The bare id "human" is not a human until this (decision 0061).
 */
export function registerHuman(repo: string, id = 'human'): void {
  const now = new Date().toISOString();
  const record = { id, role: 'human', startedAt: now, lastSeenAt: now, readCursor: null };
  transact(repo, `hello: ${id} (human)`, identityOf({ id, role: 'human' }), () => [{ path: `agents/${id}.json`, content: JSON.stringify(record, null, 2) + '\n' }]);
}
