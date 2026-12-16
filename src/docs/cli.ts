import { spawnSync } from 'node:child_process';
import { relative, resolve } from 'node:path';
import { openEmbedded } from '../db/engine.ts';
import { migrate } from '../db/migrate.ts';
import { DEFAULT_OVERLAP, DEFAULT_STALE_DAYS, FLAG_KINDS, FLAG_WORDING, refreshFlags, type Flag } from './flags.ts';
import { EXIT_PARTIAL, importDocs, isPartial } from './import.ts';
import { CONFLUENCE_EMAIL_ENV, CONFLUENCE_SITE_ENV, CONFLUENCE_TOKEN_ENV, ENV_NAME_REFUSED, confluencePageId, confluenceSource, isSpaceKey } from './confluence.ts';
import { NOTION_TOKEN_ENV, TOKEN_ENV_REFUSED, isEnvName, notionPageId, notionSource } from './notion.ts';
import { VAULT_DIR_ENV, withCredentials } from '../vault/cli.ts';
import { VAULT_KEY_REFUSAL, isVaultKeyName, type CredentialSource } from '../vault/credential.ts';
import { DocsSourceError, type DocsSource } from './types.ts';

export const DOCS_HELP = `Docs connector (docs/docs-connector.md): a company's documents, read-only, into the local database
  docs import --embedded --data-dir DIR [--source notion] [--token-env NAME] [--root PAGE_ID]
                                   Read the pages shared with the owner's integration (optionally only those under one
                                   page) into sot_docs, each with where it came from. The token is read from the
                                   environment variable NAME (default ${NOTION_TOKEN_ENV}); it is never stored or printed.
                                   With ${VAULT_DIR_ENV} set it goes through the vault: the agent needs the grant
                                   notion:read and each use is recorded (docs/vault.md)
  docs import --embedded --data-dir DIR --source confluence --space KEY [--root PAGE_ID]
              [--site-env NAME] [--email-env NAME] [--token-env NAME]
                                   Read the current pages of one Confluence Cloud space. The site (<name>.atlassian.net),
                                   account email and API token are read from environment variables (default
                                   ${CONFLUENCE_SITE_ENV}, ${CONFLUENCE_EMAIL_ENV}, ${CONFLUENCE_TOKEN_ENV}); none is stored or printed.
                                   With ${VAULT_DIR_ENV} set they go through the vault: the agent needs the grant
                                   confluence:read and each use is recorded (docs/vault.md)
                                   Exit ${EXIT_PARTIAL}: a partial run. Some documents could not be read whole; what was
                                   stored for them is kept as it was, and the counts say how many
  docs flags  --embedded --data-dir DIR [--stale-days N] [--overlap N] [--json]
                                   Candidates for a human to look at: possibly stale, possible conflict, possible duplicate
                                   Both print counts and local row ids only: no titles, text, links or source ids.
                                   What was imported stays in DIR, which must be outside git or ignored by it`;

export interface DocsFlags {
  embedded?: boolean;
  'data-dir'?: string;
  source?: string;
  'token-env'?: string;
  space?: string;
  'site-env'?: string;
  'email-env'?: string;
  root?: string;
  'stale-days'?: string;
  overlap?: string;
  json?: boolean;
}

export interface DocsDeps {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  /** The bus identity of whoever runs the command. Asked for only when `LODESTAR_VAULT_DIR` is set: the audit row names the agent. */
  agentId?: () => string;
  now?: () => Date;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

/** True when `dir` is inside the repo's work tree and git would track files put there. */
function trackedByGit(repo: string, dir: string): boolean {
  const rel = relative(resolve(repo), dir);
  if (rel.startsWith('..') || resolve(repo, rel) !== dir) return false;
  if (rel === '') return true;
  // Exit 0: ignored. Exit 1: not ignored. Anything else (not a git repo): nothing to leak into.
  return spawnSync('git', ['-C', repo, 'check-ignore', '-q', '--', rel], { stdio: 'ignore' }).status === 1;
}

const ids = (list: number[]): string => (list.length ? `: ${list.join(', ')}` : '');
const flagRef = (f: Flag): string => `${f.otherDocId === undefined ? f.docId : `${f.docId}~${f.otherDocId}`}${f.partial ? ' (partial)' : ''}`;

/**
 * Returns the exit code: 0 done, 1 failed with nothing written, `EXIT_PARTIAL` (3) for an import
 * that wrote what it could read whole and kept the rest as stored. Everything it prints is counts,
 * local row ids and fixed text: nothing the caller passed is repeated, since a pasted value may be
 * a secret.
 */
export async function docsCommand(repo: string, sub: string | undefined, flags: DocsFlags, deps: DocsDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  const now = deps.now ?? (() => new Date());
  if (sub !== 'import' && sub !== 'flags') {
    err('usage: lodestar docs import|flags --embedded --data-dir DIR (docs/docs-connector.md)');
    return 1;
  }
  if (!flags.embedded || !flags['data-dir']) {
    err('error: pass --embedded --data-dir DIR. Imported documents are kept only in that local database folder.');
    return 1;
  }
  if (trackedByGit(repo, resolve(flags['data-dir']))) {
    err('error: --data-dir is inside this repo and not ignored by git. Imported documents may hold private text: use a folder outside the repo or an ignored one such as .lodestar/docs-db.');
    return 1;
  }

  const env = deps.env ?? process.env;
  const vaultDir = Object.hasOwn(env, VAULT_DIR_ENV) && env[VAULT_DIR_ENV] ? env[VAULT_DIR_ENV] : undefined;
  let source: ((credentials?: CredentialSource) => DocsSource) | undefined;
  let root: string | undefined;
  let staleDays = DEFAULT_STALE_DAYS;
  let overlap = DEFAULT_OVERLAP;
  if (sub === 'import') {
    const kind = flags.source ?? 'notion';
    if (kind !== 'notion' && kind !== 'confluence') {
      err('error: --source takes notion or confluence');
      return 1;
    }
    if (kind === 'confluence') {
      if (!isSpaceKey(flags.space)) {
        err('error: --source confluence needs --space KEY, a Confluence space key (letters, digits, _ ~ : -, at most 128)');
        return 1;
      }
      if (flags.root !== undefined) {
        root = confluencePageId(flags.root) ?? undefined;
        if (!root) {
          err('error: --root takes a Confluence page id (digits)');
          return 1;
        }
      }
      if ([flags['site-env'], flags['email-env'], flags['token-env']].some((n) => n !== undefined && !isEnvName(n))) {
        err(`error: ${ENV_NAME_REFUSED}`);
        return 1;
      }
      const space = flags.space;
      source = (credentials) => confluenceSource({ space, fetch: deps.fetch, env: deps.env, siteEnv: flags['site-env'], emailEnv: flags['email-env'], tokenEnv: flags['token-env'], credentials });
    } else {
      if (flags.space !== undefined || flags['site-env'] !== undefined || flags['email-env'] !== undefined) {
        err('error: --space, --site-env and --email-env are for --source confluence');
        return 1;
      }
      if (flags.root !== undefined) {
        root = notionPageId(flags.root) ?? undefined;
        if (!root) {
          err('error: --root takes a Notion page id');
          return 1;
        }
      }
      if (flags['token-env'] !== undefined && !isEnvName(flags['token-env'])) {
        err(`error: ${TOKEN_ENV_REFUSED}`);
        return 1;
      }
      source = (credentials) => notionSource({ fetch: deps.fetch, env: deps.env, tokenEnv: flags['token-env'], credentials });
    }
    if (isVaultKeyName(flags['token-env']) || isVaultKeyName(flags['site-env']) || isVaultKeyName(flags['email-env'])) {
      err(`error: ${VAULT_KEY_REFUSAL}`);
      return 1;
    }
    if (vaultDir && resolve(vaultDir) === resolve(flags['data-dir'])) {
      err(`error: --data-dir and ${VAULT_DIR_ENV} name the same folder. The vault is kept apart from imported documents: use two folders`);
      return 1;
    }
    if (vaultDir && !deps.agentId) {
      err(`error: ${VAULT_DIR_ENV} is set, so the import is recorded under an agent id, and none was given`);
      return 1;
    }
  } else {
    if (flags['stale-days'] !== undefined) {
      staleDays = Number(flags['stale-days']);
      if (!Number.isInteger(staleDays) || staleDays < 1 || staleDays > 36500) {
        err('error: --stale-days takes a whole number of days, 1 or more');
        return 1;
      }
    }
    if (flags.overlap !== undefined) {
      overlap = Number(flags.overlap);
      if (!(overlap > 0 && overlap <= 1)) {
        err('error: --overlap takes a number above 0 and at most 1');
        return 1;
      }
    }
  }

  let db;
  try {
    db = await openEmbedded(flags['data-dir']);
  } catch {
    // The engine's own message may quote the folder path, which the caller typed.
    err('error: the local database folder given with --data-dir could not be opened');
    return 1;
  }
  try {
    await migrate(db);
    if (source) {
      const make = source;
      let name = 'notion';
      const run = (credentials?: CredentialSource) => {
        const from = make(credentials);
        name = from.name;
        return importDocs(db, from, { now: now(), root });
      };
      let s: Awaited<ReturnType<typeof importDocs>>;
      if (vaultDir) {
        // With LODESTAR_VAULT_DIR set the token goes through the vault and each use is recorded (docs/vault.md).
        let opened = false;
        try {
          s = await withCredentials(env as NodeJS.ProcessEnv, deps.agentId!(), (credentials) => {
            opened = true;
            return run(credentials);
          });
        } catch (e) {
          if (opened) throw e;
          // The key's or the engine's own text is not passed on. No fallback to the environment.
          err(`error: the vault named by ${VAULT_DIR_ENV} could not be opened (its key, its folder, or the agent id). The import does not fall back to the environment; nothing was read`);
          return 1;
        }
      } else s = await run();
      out(`docs import (${name}): ${s.listed} listed, ${s.added.length} added, ${s.changed.length} changed, ${s.unchanged.length} unchanged, ${s.skippedTrashed} in trash skipped${root ? `, ${s.outsideRoot} outside the root` : ''}`);
      if (s.added.length) out(`  added (local ids)${ids(s.added)}`);
      if (s.changed.length) out(`  changed (local ids)${ids(s.changed)}`);
      if (!isPartial(s)) return 0;
      out(`  PARTIAL RUN (exit ${EXIT_PARTIAL}): ${s.unreadable + s.keptPartial.length + s.truncated.length} document(s) could not be read whole. Nothing stored before was changed or removed for them`);
      if (s.unreadable) out(`  could not be read, left as stored: ${s.unreadable} document(s)`);
      if (s.keptPartial.length) out(`  kept as stored, the new read was partial (local ids)${ids(s.keptPartial)}`);
      if (s.truncated.length) out(`  new, imported in part and marked truncated (local ids)${ids(s.truncated)}`);
      return EXIT_PARTIAL;
    }
    const r = await refreshFlags(db, { now: now(), staleDays, overlap });
    const of = (kind: (typeof FLAG_KINDS)[number]) => r.flags.filter((f) => f.kind === kind);
    if (flags.json) {
      out(JSON.stringify({ docs: r.docs, stale_days: staleDays, overlap, skipped_pairs: r.skippedPairs, flags: r.flags.map((f) => ({ kind: f.kind, doc: f.docId, ...(f.otherDocId === undefined ? {} : { other: f.otherDocId }), rule: f.rule, partial: f.partial })) }));
      return 0;
    }
    out(`docs flags: ${r.docs} imported document(s) checked. These are candidates for a human to look at, not findings.`);
    for (const kind of FLAG_KINDS) {
      const list = of(kind);
      const unit = kind === 'stale' ? `document(s), last edited more than ${staleDays} days ago` : 'pair(s)';
      out(`  ${FLAG_WORDING[kind]}: ${list.length} ${unit}${list.length ? `: ${list.map(flagRef).join(', ')}` : ''}`);
    }
    if (r.skippedPairs) out(`  ${r.skippedPairs} pair(s) were not compared: only the first documents by local id are paired`);
    return 0;
  } catch (e) {
    // A source error was worded by the source and holds nothing imported. Anything else (a database
    // error could quote a row) is reduced to a fixed line.
    err(`error: ${e instanceof DocsSourceError ? e.message : `docs ${sub} failed inside the local database; nothing imported is shown here`}`);
    return 1;
  } finally {
    await db.close();
  }
}
