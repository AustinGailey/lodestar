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
  /** Keep trailing whitespace (needed when reading file contents). */
  raw?: boolean;
}

export function git(cwd: string, args: string[], opts: GitOptions = {}): string {
  try {
    const out = execFileSync('git', args, {
      cwd,
      input: opts.input,
      env: { ...process.env, ...opts.env },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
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
