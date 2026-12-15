/**
 * The version control tools Discovery can read. Adding one is a new file that implements
 * `VersionControl` (`vcs.ts`) and a line here. Nothing else in Discovery changes.
 */
import { githubVcs } from './github.ts';
import type { VcsFactory } from './vcs.ts';

export interface VcsTool {
  make: VcsFactory;
  /** The environment variable the token is read from when `--token-env` names none. */
  tokenEnv: string;
}

export const VCS_TOOLS: Readonly<Record<string, VcsTool>> = {
  github: { make: githubVcs, tokenEnv: 'GITHUB_TOKEN' },
};
