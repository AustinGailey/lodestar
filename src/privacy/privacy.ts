/**
 * The privacy guard: a public repo must not name its owner's private projects, clients, partners
 * or private repositories (docs/privacy.md). The list of names lives outside the repo (an
 * environment variable or a file in the home directory), and nothing here prints a name or the
 * text around it, so neither the repo nor a public CI log gives the list away.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { git } from '../git.ts';

export const NAMES_ENV = 'LODESTAR_PRIVATE_NAMES';
export const NAMES_FILE_ENV = 'LODESTAR_PRIVATE_NAMES_FILE';
export const DEFAULT_NAMES_FILE = join('.lodestar', 'private-names');

/** Files larger than this are skipped (and reported as skipped), like binary files. */
const MAX_BYTES = 2 * 1024 * 1024;

export interface NameList {
  names: string[];
  /** Where the names came from, for the summary line. Never the names themselves. */
  sources: string[];
}

/** One entry per line or comma; blank entries and `#` comment lines are dropped. */
export function parseNames(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const whole = line.trim();
    if (whole.startsWith('#')) continue;
    // An entry written /like this/ takes the whole line, so it may hold commas.
    const parts = /^\/.+\/$/.test(whole) ? [whole] : line.split(',');
    for (const part of parts) {
      const name = part.trim();
      if (name) out.push(name);
    }
  }
  return [...new Set(out)];
}

/** The names from the environment variable and the names file, together. */
export function loadNames(env: NodeJS.ProcessEnv = process.env, home = homedir()): NameList {
  const names: string[] = [];
  const sources: string[] = [];
  const fromEnv = parseNames(env[NAMES_ENV] ?? '');
  if (fromEnv.length) {
    names.push(...fromEnv);
    sources.push(`$${NAMES_ENV}`);
  }
  const explicit = env[NAMES_FILE_ENV];
  const file = explicit || join(home, DEFAULT_NAMES_FILE);
  if (existsSync(file)) {
    const fromFile = parseNames(readFileSync(file, 'utf8'));
    if (fromFile.length) {
      names.push(...fromFile);
      sources.push(explicit ? `$${NAMES_FILE_ENV}` : `~/${DEFAULT_NAMES_FILE}`);
    }
  } else if (explicit) {
    throw new Error(`$${NAMES_FILE_ENV} points to a file that does not exist`);
  }
  return { names: [...new Set(names)], sources };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Thrown for a list entry that cannot be used. The message never quotes the entry. */
export class BadEntry extends Error {}

/**
 * One case-insensitive pattern for the whole list. A name matches however its words are joined
 * ("Acme Rocket", "acme-rocket", "acme_rocket", "AcmeRocket" all match the entry `AcmeRocket`,
 * also across a line break), and only as a whole word: the entry `ork` does not match "fork".
 * Letters and digits of any script count. An entry written `/like this/` is used as a regular
 * expression as it stands. An entry that gives no pattern is an error, never silently dropped.
 */
export function buildMatcher(names: string[]): RegExp | null {
  const parts: string[] = [];
  names.forEach((raw, i) => {
    const name = raw.normalize('NFC');
    const re = /^\/(.+)\/$/.exec(name);
    if (re) {
      try {
        new RegExp(re[1]!, 'giu');
      } catch {
        throw new BadEntry(`entry ${i + 1} of the private name list, written /like this/, is not a valid regular expression`);
      }
      parts.push(`(?:${re[1]})`);
      return;
    }
    const words = name
      .replace(/([\p{Ll}\p{N}]\p{M}*)(\p{Lu})/gu, '$1 $2')
      .split(/[^\p{L}\p{N}\p{M}]+/u)
      .filter(Boolean);
    if (!words.length) throw new BadEntry(`entry ${i + 1} of the private name list has no letters or digits`);
    parts.push(`(?<![\\p{L}\\p{N}\\p{M}])${words.map(escape).join('[\\s._/-]*')}(?![\\p{L}\\p{N}\\p{M}])`);
  });
  // Longest first, so of two entries that start alike the longer one wins.
  parts.sort((a, b) => b.length - a.length);
  return parts.length ? new RegExp(parts.join('|'), 'giu') : null;
}

/** True when `text` holds a private name. (The matcher is global, so reset it first.) */
export function hasName(matcher: RegExp, text: string): boolean {
  matcher.lastIndex = 0;
  const hit = matcher.test(text.normalize('NFC'));
  matcher.lastIndex = 0;
  return hit;
}

/**
 * A path or label with every part that holds a private name replaced by `***`. The whole part
 * between separators goes (`docs/acme-rocket-plan.md` prints as `docs/***`), so what is left
 * of a part never hints at the name or at a longer entry that starts the same way.
 */
export function mask(matcher: RegExp, text: string): string {
  const s = text.normalize('NFC');
  const isSep = (c: string | undefined) => c === undefined || c === '/' || c === ':';
  const spans: Array<[number, number]> = [];
  matcher.lastIndex = 0;
  for (const m of s.matchAll(matcher)) {
    let from = m.index;
    let to = m.index + m[0].length;
    while (!isSep(s[from - 1])) from--;
    while (!isSep(s[to])) to++;
    const prev = spans.at(-1);
    if (prev && from <= prev[1]) prev[1] = Math.max(prev[1], to);
    else spans.push([from, to]);
  }
  let out = '';
  let at = 0;
  for (const [from, to] of spans) {
    out += s.slice(at, from) + '***';
    at = to;
  }
  return out + s.slice(at);
}

export interface Finding {
  /** What was scanned: a file path, `commit <sha>`, `bus:<path>` or the label given for stdin. */
  where: string;
  /** 1-based line, or 0 when the name is in the path itself. */
  line: number;
}

/**
 * Lines of `text` where a private name starts. The whole text is searched at once, so a name
 * wrapped over two lines is found.
 */
export function scanText(matcher: RegExp, where: string, raw: string): Finding[] {
  const text = raw.normalize('NFC'); // never adds or removes a line break
  const found: Finding[] = [];
  let line = 1;
  let pos = 0;
  matcher.lastIndex = 0; // matchAll starts from it
  for (const m of text.matchAll(matcher)) {
    for (let i = text.indexOf('\n', pos); i !== -1 && i < m.index; i = text.indexOf('\n', i + 1)) line++;
    pos = m.index;
    if (found.at(-1)?.line !== line) found.push({ where, line });
  }
  return found;
}

const isBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

export interface ScanResult {
  findings: Finding[];
  /** How many files, commit messages and other texts were read. */
  scanned: number;
  /** Paths not read because they are binary or too large. */
  skipped: string[];
}

const empty = (): ScanResult => ({ findings: [], scanned: 0, skipped: [] });

function scanBlob(matcher: RegExp, label: string, path: string, read: () => Buffer, into: ScanResult): void {
  if (hasName(matcher, path)) into.findings.push({ where: label, line: 0 });
  let buf: Buffer;
  try {
    buf = read();
  } catch {
    return; // deleted in the working tree, a submodule or a broken link: nothing to read
  }
  if (buf.length > MAX_BYTES || isBinary(buf)) {
    into.skipped.push(label);
    return;
  }
  into.scanned++;
  into.findings.push(...scanText(matcher, label, buf.toString('utf8')));
}

/** Every tracked file as it is in the working tree (so uncommitted edits count), and its path. */
export function scanTree(repo: string, matcher: RegExp): ScanResult {
  const result = empty();
  const paths = git(repo, ['ls-files', '-z']).split('\0').filter(Boolean);
  // A symbolic link is read as git stores it (the text of its target), never followed.
  const read = (path: string) => {
    const full = join(repo, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) return Buffer.from(readlinkSync(full));
    // Too large to scan: hand back a stand-in of the same verdict without reading the file.
    return stat.size > MAX_BYTES ? Buffer.alloc(MAX_BYTES + 1) : readFileSync(full);
  };
  for (const path of paths) scanBlob(matcher, path, path, () => read(path), result);
  return result;
}

/** Every file at a ref (used for the bus branch, which is never checked out). */
export function scanRef(repo: string, matcher: RegExp, ref: string, prefix: string): ScanResult {
  const result = empty();
  // -l adds each blob's size, so large files are skipped without being read.
  const rows = git(repo, ['ls-tree', '-r', '-z', '-l', ref]).split('\0').filter(Boolean);
  for (const row of rows) {
    const tab = row.indexOf('\t');
    const [, type, sha, size] = row.slice(0, tab).split(/\s+/);
    const path = row.slice(tab + 1);
    if (type !== 'blob') continue;
    const label = `${prefix}${path}`;
    if (Number(size) > MAX_BYTES) {
      if (hasName(matcher, path)) result.findings.push({ where: label, line: 0 });
      result.skipped.push(label);
      continue;
    }
    scanBlob(matcher, label, path, () => Buffer.from(git(repo, ['cat-file', 'blob', sha!], { raw: true }), 'utf8'), result);
  }
  return result;
}

/** The message (subject and body) of each commit in a range such as `origin/main..HEAD`. */
export function scanCommits(repo: string, matcher: RegExp, range: string): ScanResult {
  const result = empty();
  // -z ends each record with a NUL, which a commit message cannot hold.
  const out = git(repo, ['log', '-z', '--format=%H%n%B', '--end-of-options', range], { raw: true });
  for (const entry of out.split('\0')) {
    const nl = entry.indexOf('\n');
    if (nl === -1) continue;
    result.scanned++;
    result.findings.push(...scanText(matcher, `commit ${entry.slice(0, 7)}`, entry.slice(nl + 1)));
  }
  return result;
}

export function merge(...results: ScanResult[]): ScanResult {
  const all = empty();
  for (const r of results) {
    all.findings.push(...r.findings);
    all.scanned += r.scanned;
    all.skipped.push(...r.skipped);
  }
  return all;
}

/**
 * `path:line` for each finding. The name and the line's text are left out on purpose, and a
 * path that itself holds a name is printed with the name masked.
 */
export function renderFindings(matcher: RegExp, findings: Finding[]): string[] {
  return findings.map((f) => {
    const where = mask(matcher, f.where);
    return f.line ? `${where}:${f.line}` : `${where} (in the path)`;
  });
}
