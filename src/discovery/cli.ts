import { openEmbedded } from '../db/engine.ts';
import { migrate } from '../db/migrate.ts';
import { inventoryOrg } from './inventory.ts';
import { recordInventory } from './record.ts';
import { VCS_TOOLS, type VcsTool } from './tools.ts';
import { VcsError } from './vcs.ts';

export const DISCOVER_HELP = `Discovery (docs/discovery.md): read-only feeds that write Systems and Connections to the local database
  discover vcs --org NAME --embedded --data-dir DIR [--tool github] [--token-env NAME]
                                   Inventory an organisation's repositories (languages, CI, code owners, deploy configs).
                                   Only reads. The token is taken from the environment (GITHUB_TOKEN, or the variable
                                   --token-env names) and is never stored or printed. Results go to the embedded
                                   database in DIR and nowhere else; the command prints counts only`;

export interface DiscoverFlags {
  org?: string;
  tool?: string;
  embedded?: boolean;
  'data-dir'?: string;
  'token-env'?: string;
}

export interface DiscoverDeps {
  env?: NodeJS.ProcessEnv;
  /** The transport handed to the tool. Tests inject one; a live run leaves it out. */
  fetch?: typeof fetch;
  tools?: Readonly<Record<string, VcsTool>>;
  now?: Date;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Returns the exit code. Prints counts, never the names of what it found. */
export async function discoverCommand(sub: string | undefined, flags: DiscoverFlags, deps: DiscoverDeps = {}): Promise<number> {
  const fail = (message: string): number => {
    console.error(`error: ${message}`);
    return 1;
  };
  if (sub !== 'vcs') {
    console.error('usage: lodestar discover vcs --org NAME --embedded --data-dir DIR [--tool github] [--token-env NAME]');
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

  let db;
  try {
    db = await openEmbedded(flags['data-dir']);
  } catch (e) {
    return fail((e as Error).message);
  }
  try {
    await migrate(db);
    const s = await recordInventory(db, inventory);
    const noted = inventory.repos.filter((r) => r.notes.length).length;
    console.log(`inventoried ${s.repos} repositories read-only: ${s.systems} systems and ${s.connections} connections written, ${s.removed} stale connections removed`);
    if (noted) console.log(`${noted} repositories were read only in part: see attrs->'notes' on their rows in systems`);
    return 0;
  } catch (e) {
    return fail((e as Error).message);
  } finally {
    await db.close();
  }
}
