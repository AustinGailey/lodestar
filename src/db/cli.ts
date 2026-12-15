import { join, resolve } from 'node:path';
import { MATRIX_DIR } from '../matrix/load.ts';
import { openEmbedded } from './engine.ts';
import { migrate } from './migrate.ts';
import { ImportRejected, checkMatrix, exportMatrix, importMatrix } from './opportunities.ts';

export const DB_HELP = `Database (docs/database.md): a Postgres copy of the matrix, derived from the files and rebuildable
  db migrate --embedded [--data-dir DIR]   Apply the migrations in db/migrations that the database has not seen
  db import  --embedded [--data-dir DIR]   Make the database mirror matrix/opportunities (validated first, one transaction)
  db export  --embedded [--data-dir DIR] --out DIR
                                   Write every stored opportunity file into DIR, byte for byte, under its own name
  db check   --embedded [--data-dir DIR]   Exit 1 unless the database holds exactly the files in matrix/opportunities
                                   --embedded is required: Postgres runs inside this process, with no server and no
                                   network. Without --data-dir it is in memory, built from the files and gone at exit;
                                   with it, the database is kept in that local folder. YAML on main stays the source of truth`;

export interface DbFlags {
  embedded?: boolean;
  'data-dir'?: string;
  out?: string;
}

/** Returns the exit code. */
export async function dbCommand(repo: string, sub: string | undefined, flags: DbFlags): Promise<number> {
  const usage = 'usage: lodestar db migrate|import|export|check --embedded [--data-dir DIR] [--out DIR]';
  if (!sub || !['migrate', 'import', 'export', 'check'].includes(sub)) {
    console.error(usage);
    return 1;
  }
  if (!flags.embedded) {
    console.error('error: pass --embedded. The db commands only run on the embedded Postgres inside this process; there is no way to point them at a server.');
    return 1;
  }
  if (sub === 'export' && !flags.out) {
    console.error('error: db export needs --out DIR');
    return 1;
  }
  const matrix = join(repo, MATRIX_DIR);
  const inMemory = flags['data-dir'] === undefined;
  let db;
  try {
    db = await openEmbedded(flags['data-dir']);
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 1;
  }
  try {
    const applied = await migrate(db);
    console.log(applied.length ? `applied ${applied.length} migration(s): ${applied.join(', ')}` : 'migrations: up to date');
    if (sub === 'migrate') return 0;

    // An in-memory database starts empty, so it is built from the files before anything reads it.
    if (sub === 'import' || inMemory) {
      const s = await importMatrix(db, matrix);
      console.log(`imported ${s.files} file(s): ${s.added.length} added, ${s.changed.length} changed, ${s.removed.length} removed`);
      if (inMemory && sub === 'import') console.log('note: without --data-dir the database is in memory and is gone now');
    }
    if (sub === 'export') {
      const out = resolve(flags.out!);
      const names = await exportMatrix(db, out);
      console.log(`exported ${names.length} file(s) to ${out}`);
    }
    if (sub === 'check') {
      const problems = await checkMatrix(db, matrix);
      for (const p of problems) console.error(p);
      if (problems.length) {
        console.error(`db check: ${problems.length} difference(s). The files are the source of truth: run \`lodestar db import\`.`);
        return 1;
      }
      console.log('db check: the database holds exactly the files in matrix/opportunities');
    }
    return 0;
  } catch (e) {
    console.error(`error: ${e instanceof ImportRejected ? e.message : (e as Error).message}`);
    return 1;
  } finally {
    await db.close();
  }
}
