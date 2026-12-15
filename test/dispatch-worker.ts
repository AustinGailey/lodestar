/**
 * One dispatcher process for the race test in dispatch.test.ts: runs a single pass with an
 * in-process stub launcher (it starts nothing) and prints what it reserved.
 * Usage: dispatch-worker.ts REPO AGENT_ID MAX_AGENTS
 */
import { dispatchPass } from '../src/dispatch/dispatch.ts';
import { DEFAULT_DISPATCH } from '../src/dispatch/config.ts';
import type { Launcher } from '../src/dispatch/launcher.ts';

const [repo, id, max] = process.argv.slice(2);
const stub: Launcher = { dryRun: false, launch: async () => ({ sessionRef: 'stub' }) };
const r = await dispatchPass(repo!, { id: id!, role: 'builder' }, stub, { config: { ...DEFAULT_DISPATCH, maxAgents: Number(max) } });
console.log(JSON.stringify(r.launched.map((l) => l.opp)));
