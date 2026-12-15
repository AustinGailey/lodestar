import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './engine.ts';

/** The migrations that ship with Lodestar: `db/migrations/NNNN_name.sql`, applied in name order. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../db/migrations', import.meta.url));
const FILE = /^\d{4}_[a-z0-9_]+\.sql$/;

export interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const names = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const seen = new Set<string>();
  return names.map((name) => {
    if (!FILE.test(name)) throw new Error(`migration ${name}: the name must look like 0003_what_it_does.sql`);
    const number = name.slice(0, 4);
    if (seen.has(number)) throw new Error(`migration ${name}: number ${number} is used twice`);
    seen.add(number);
    const bytes = readFileSync(join(dir, name));
    return { name, sql: bytes.toString('utf8'), checksum: createHash('sha256').update(bytes).digest('hex') };
  });
}

/**
 * Applies the migrations that the database has not seen, in order, each in its own transaction
 * together with its row in `schema_migrations`: a migration that fails leaves nothing behind.
 * Forward only. Refuses to go on when an applied migration's file was edited or removed, or when a
 * new file sorts before one that is already applied. Returns the names it applied.
 */
export async function migrate(db: Db, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const files = readMigrations(dir);
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const { rows } = await db.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations ORDER BY name');
  rows.forEach((row, i) => {
    const file = files[i];
    if (!file || file.name !== row.name) {
      const known = files.some((f) => f.name === row.name);
      throw new Error(
        known
          ? `migration ${file!.name} sorts before ${row.name}, which is already applied: give a new migration the next number`
          : `migration ${row.name} is applied in this database but its file is gone`,
      );
    }
    if (file.checksum !== row.checksum) {
      throw new Error(`migration ${row.name} was edited after it was applied: restore it and put the change in a new migration`);
    }
  });
  const applied: string[] = [];
  for (const m of files.slice(rows.length)) {
    try {
      await db.transaction(async (tx) => {
        await tx.exec(m.sql);
        await tx.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [m.name, m.checksum]);
      });
    } catch (e) {
      throw new Error(`migration ${m.name} failed and was rolled back: ${(e as Error).message}`, { cause: e });
    }
    applied.push(m.name);
  }
  return applied;
}
