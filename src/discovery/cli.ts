import { openEmbedded } from '../db/engine.ts';
import { migrate } from '../db/migrate.ts';
import { inventoryOrg } from './inventory.ts';
import { recordInventory } from './record.ts';
import { VCS_TOOLS, type VcsTool } from './tools.ts';
import { FACETS, VcsError } from './vcs.ts';
import { refuseVaultKeyName } from '../vault/credential.ts';

/** Exit codes: 0 everything was read and written; 1 nothing was written; 2 written, but some parts were not read. */
export const EXIT_PARTIAL = 2;

export const DISCOVER_HELP = `Discovery (docs/discovery.md): read-only feeds that write Systems and Connections to the local database
  discover vcs --org NAME --embedded --data-dir DIR [--tool github] [--token-env NAME] [--list-partial]
                                   Inventory an organisation's repositories (languages, CI, code owners, deploy configs).
                                   Only reads. The token is taken from the environment (GITHUB_TOKEN, or the variable
                                   --token-env names) and is never stored or printed. Results go to the embedded
                                   database in DIR and nowhere else; the command prints counts only.
                                   Exit 0: all read and written. Exit 1: failed, nothing written. Exit 2: written, but
                                   some reads failed or were cut short; for those parts the rows stored before are
                                   kept untouched, nothing is deleted. --list-partial names those repositories`;

export interface DiscoverFlags {
  org?: string;
  tool?: string;
  embedded?: boolean;
  'data-dir'?: string;
  'token-env'?: string;
  /** Name the repositories that were read only in part. Off by default: the output then holds counts only. */
  'list-partial'?: boolean;
}

export interface DiscoverDeps {
  env?: NodeJS.ProcessEnv;
  /** The transport handed to the tool. Tests inject one; a live run leaves it out. */
  fetch?: typeof fetch;
  tools?: Readonly<Record<string, VcsTool>>;
  now?: Date;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Returns the exit code (0, 1 or `EXIT_PARTIAL`). Prints counts, never the names of what it found, unless `--list-partial` asks. */
export async function discoverCommand(sub: string | undefined, flags: DiscoverFlags, deps: DiscoverDeps = {}): Promise<number> {
  const fail = (message: string): number => {
    console.error(`error: ${message}`);
    return 1;
  };
  if (sub !== 'vcs') {
    console.error('usage: lodestar discover vcs --org NAME --embedded --data-dir DIR [--tool github] [--token-env NAME] [--list-partial]');
    return 1;
  }
  const tools = deps.tools ?? VCS_TOOLS;
  const toolId = flags.tool ?? 'github';
  const tool = Object.hasOwn(tools, toolId) ? tools[toolId] : undefined;
  if (!tool) return fail(`unknown version control tool. Known: ${Object.keys(tools).join(', ')}`);
  if (!flags.org) return fail('discover vcs needs --org NAME');
  if (!flags.embedded) return fail('pass --embedded. Discovery writes only to the embedded Postgres inside this process; there is no way to point it at a server.');
  if (!flags['data-dir']) return fail('discover vcs needs --data-dir DIR: the local folder that keeps the database (for example .lodestar/db, which git ignores)');

  const envName = flags['token-env'] ?? tool.tokenEnv;
  if (!ENV_NAME.test(envName)) return fail('--token-env takes the name of an environment variable, not a value');
  // The shared guard (docs/vault.md): the vault key is never sent anywhere as a token. This read is
  // not yet through the audited helper (OPP-0085), so the guard is called here directly.
  try {
    refuseVaultKeyName(envName);
  } catch (e) {
    return fail((e as Error).message);
  }
  const env = deps.env ?? process.env;
  const token = ((Object.hasOwn(env, envName) ? env[envName] : undefined) ?? '').trim();
  if (!token) return fail(`environment variable ${envName} is not set. A human sets it to a read-only token where this command runs; it is not stored`);

  let inventory;
  try {
    inventory = await inventoryOrg(tool.make({ token, fetch: deps.fetch }), flags.org, { now: deps.now });
  } catch (e) {
    // A VcsError's message is written here and carries no credential and no response body. Anything else is not repeated.
    return fail(e instanceof VcsError ? e.message : 'the inventory failed');
  }

  // A database error can repeat a row's values (inventory data), so its own text is never printed.
  let db;
  try {
    db = await openEmbedded(flags['data-dir']);
  } catch {
    return fail('the local database could not be opened: check that --data-dir is a folder this command may write to');
  }
  try {
    await migrate(db);
    const s = await recordInventory(db, inventory);
    console.log(`inventoried ${s.repos} repositories read-only: ${s.systems} systems and ${s.connections} connections written, ${s.removed} stale connections removed`);
    if (!s.partial.length) return 0;
    const label = { details: 'repository details', languages: 'languages', files: 'files (CI and deploy configs)', codeowners: 'code owners' } as const;
    const counts = FACETS.map((f) => [f, s.partial.filter((p) => p.unknown.includes(f)).length] as const).filter(([, n]) => n > 0);
    console.error(`partial: ${s.partial.length} of ${s.repos} repositories were not read whole (${counts.map(([f, n]) => `${label[f]}: ${n}`).join(', ')})`);
    console.error("for those parts nothing was deleted or overwritten: what was stored before is kept. See attrs->'unknown' and attrs->'notes' on their rows in systems");
    if (flags['list-partial']) for (const p of s.partial) console.error(`  ${p.repo}: ${p.unknown.map((f) => label[f]).join(', ')} unknown`);
    else console.error('run again with --list-partial to name them');
    console.error(`exit ${EXIT_PARTIAL}: run again to complete the inventory`);
    return EXIT_PARTIAL;
  } catch {
    return fail('writing to the local database failed: nothing was written (one transaction)');
  } finally {
    await db.close();
  }
}
