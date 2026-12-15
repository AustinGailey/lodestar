/**
 * The seam between deciding to start an agent session and starting one. `lodestar dispatch`
 * decides (plan.ts, dispatch.ts); a `Launcher` starts. Two ship here:
 *  - `DryRunLauncher` starts nothing and records what it was asked for. The default.
 *  - `CommandLauncher` runs a command the operator configured (`LODESTAR_DISPATCH_CMD`), detached,
 *    with every value in its environment and never through a shell.
 * A session runtime (OPP-0017) plugs in as another `Launcher`.
 */
import { spawn } from 'node:child_process';
import type { Role } from '../bus/agents.ts';

export const DISPATCH_CMD_ENV = 'LODESTAR_DISPATCH_CMD';

export interface LaunchRequest {
  opp: string;
  /** The identity the session works under: a new agent id, or the target of a human's order. */
  agentId: string;
  role: Role;
  /** What the session is told first. Opportunity ids and public repo text only (docs/privacy.md). */
  prompt: string;
  /** Added to the launch command's environment. */
  env: Record<string, string>;
}

export interface LaunchResult {
  /** Whatever identifies the started session to the launcher: a process id, a session id. */
  sessionRef: string;
}

export interface Launcher {
  /** True when `launch` starts nothing: dispatch then writes nothing to the bus either. */
  readonly dryRun: boolean;
  launch(req: LaunchRequest): Promise<LaunchResult>;
}

export class DryRunLauncher implements Launcher {
  readonly dryRun = true;
  readonly requests: LaunchRequest[] = [];

  async launch(req: LaunchRequest): Promise<LaunchResult> {
    this.requests.push(req);
    return { sessionRef: 'dry-run' };
  }
}

export class CommandLauncher implements Launcher {
  readonly dryRun = false;

  constructor(
    readonly command: string,
    readonly cwd: string,
  ) {}

  /** Resolves once the command has started; rejects when it could not be started at all. */
  launch(req: LaunchRequest): Promise<LaunchResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.command, [], { cwd: this.cwd, env: { ...process.env, ...req.env }, detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve({ sessionRef: `pid:${child.pid}` });
      });
    });
  }
}

/**
 * The launcher this machine is set up for: the configured command, or a dry run without one.
 * The command is read from the environment of whoever runs dispatch, not from the repo, so a
 * pull request cannot change what gets executed.
 */
export function configuredLauncher(cwd: string, env: NodeJS.ProcessEnv = process.env): Launcher {
  const command = env[DISPATCH_CMD_ENV]?.trim();
  return command ? new CommandLauncher(command, cwd) : new DryRunLauncher();
}
