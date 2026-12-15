import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BUS_BRANCH, fetchBus } from '../bus/bus.ts';
import { GitError, git, repoRoot } from '../git.ts';
import { BadEntry, NAMES_ENV, NAMES_FILE_ENV, DEFAULT_NAMES_FILE, buildMatcher, loadNames, merge, renderFindings, scanCommits, scanRef, scanText, scanTree, type ScanResult } from './privacy.ts';

export const PRIVACY_HELP = `Privacy guard (docs/privacy.md): keep private project, client and partner names out of a public repo
  privacy check [--commits RANGE] [--bus] [--stdin LABEL] [--require] [--repo DIR] [--count-only]
                                   Exits 1 when a name from your private list is in a tracked file or path, a commit
                                   message in RANGE, the bus branch (--bus) or text piped in (--stdin). The list is
                                   never in the repo: ${NAMES_ENV} or ~/${DEFAULT_NAMES_FILE}. Prints where, never the name.
                                   No list: exits 0 with a note, or 2 with --require. --repo: check another checkout
                                   without running from inside it. --count-only: print how many places, not where`;

export interface PrivacyFlags {
  commits?: string;
  bus?: boolean;
  stdin?: string;
  require?: boolean;
  repo?: string;
  'count-only'?: boolean;
}

/** Returns the exit code. */
export function privacyCommand(cwdRepo: string, sub: string | undefined, flags: PrivacyFlags): number {
  if (sub !== 'check') {
    console.error('usage: lodestar privacy check [--commits RANGE] [--bus] [--stdin LABEL] [--require] [--repo DIR] [--count-only]');
    return 1;
  }
  let repo = cwdRepo;
  if (flags.repo) {
    try {
      repo = repoRoot(resolve(flags.repo));
    } catch {
      console.error('error: --repo takes the path of a git checkout');
      return 2;
    }
  }
  let matcher: RegExp | null;
  let sources: string[];
  try {
    const list = loadNames();
    sources = list.sources;
    matcher = buildMatcher(list.names);
  } catch (e) {
    // Only messages written here are printed: an engine's own message can quote the entry, which is a private name.
    const known = e instanceof BadEntry || /does not exist$/.test((e as Error).message);
    console.error(`error: ${known ? (e as Error).message : 'the private name list could not be read'}`);
    return 2;
  }
  if (!matcher) {
    const how = `set ${NAMES_ENV} (names separated by commas or new lines) or write them to ~/${DEFAULT_NAMES_FILE} (or the file ${NAMES_FILE_ENV} points to)`;
    if (flags.require) {
      console.error(`error: no private name list is configured, so nothing was checked: ${how}`);
      return 2;
    }
    console.log(`privacy: no private name list is configured, so nothing was checked. To turn the check on, ${how}.`);
    return 0;
  }

  const results: ScanResult[] = [scanTree(repo, matcher)];
  const scopes = ['tracked files'];
  if (flags.commits) {
    try {
      results.push(scanCommits(repo, matcher, flags.commits));
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      console.error('error: --commits takes a commit range that git can read in this checkout, such as origin/main..HEAD');
      return 2;
    }
    scopes.push('commit messages in the range');
  }
  if (flags.bus) {
    try {
      fetchBus(repo);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      console.error('error: --bus could not fetch the bus branch from the remote');
      return 2;
    }
    const ref = `refs/lodestar/${BUS_BRANCH}`;
    let exists = true;
    try {
      git(repo, ['rev-parse', '--verify', '--quiet', ref]);
    } catch {
      exists = false;
    }
    if (exists) {
      results.push(scanRef(repo, matcher, ref, 'bus:'));
      scopes.push('the bus branch');
    } else {
      console.log('privacy: there is no bus branch yet, so --bus had nothing to read');
    }
  }
  if (flags.stdin) {
    const text = readFileSync(0, 'utf8');
    results.push({ findings: scanText(matcher, flags.stdin, text), scanned: 1, skipped: [] });
    scopes.push(flags.stdin);
  }
  const found = matcher;

  const all = merge(...results);
  const from = `list from ${sources.join(' and ')}`;
  if (all.skipped.length) console.log(`privacy: ${all.skipped.length} binary or large file(s) were checked by path only`);
  if (!all.findings.length) {
    console.log(`privacy: clean. ${all.scanned} text(s) checked (${scopes.join(', ')}; ${from}).`);
    return 0;
  }
  if (flags['count-only']) {
    console.error(`privacy: a private name appears in ${all.findings.length} place(s) (${from}). Places are not listed here; run the check where the list is available to see them.`);
    return 1;
  }
  console.error(`privacy: a private name appears in ${all.findings.length} place(s) (${from}). The name is not printed here; open each place and replace it with generic wording:`);
  for (const line of renderFindings(found, all.findings)) console.error(`  ${line}`);
  return 1;
}
