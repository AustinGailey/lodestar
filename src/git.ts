import { execFileSync } from 'node:child_process';

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export interface GitOptions {
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** `env` is the child's whole environment: nothing is inherited from this process. */
  exactEnv?: boolean;
  /** Keep trailing whitespace (needed when reading file contents). */
  raw?: boolean;
  /** Give up after this many milliseconds (the process is killed). No limit when absent. */
  timeout?: number;
}

export function git(cwd: string, args: string[], opts: GitOptions = {}): string {
  try {
    const out = execFileSync('git', args, {
      cwd,
      input: opts.input,
      env: opts.exactEnv ? { ...opts.env } : { ...process.env, ...opts.env },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      ...(opts.timeout ? { timeout: opts.timeout, killSignal: 'SIGKILL' as const } : {}),
    });
    return opts.raw ? out : out.trimEnd();
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? '');
    throw new GitError(`git ${args.join(' ')} failed: ${stderr.trim()}`, stderr);
  }
}

export function repoRoot(cwd = process.cwd()): string {
  return git(cwd, ['rev-parse', '--show-toplevel']);
}
