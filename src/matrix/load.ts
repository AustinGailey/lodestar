import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { Opportunity } from './schema.ts';
import { checkRationale, loadLegacy } from './rationale.ts';

export const MATRIX_DIR = join('matrix', 'opportunities');

export interface LoadResult {
  opportunities: Opportunity[];
  errors: string[];
  /** Ids exempt from the rationale rule (`matrix/rationale-legacy.yaml`); `validate` prints them. */
  legacy: string[];
}

export function loadMatrix(repo: string): LoadResult {
  const dir = join(repo, MATRIX_DIR);
  const errors: string[] = [];
  const opportunities: Opportunity[] = [];

  for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort()) {
    let raw: unknown;
    try {
      raw = YAML.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (e) {
      errors.push(`${file}: invalid YAML: ${(e as Error).message}`);
      continue;
    }
    const parsed = Opportunity.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) errors.push(`${file}: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
      continue;
    }
    if (file !== `${parsed.data.id}.yaml`) errors.push(`${file}: filename must be ${parsed.data.id}.yaml`);
    opportunities.push(parsed.data);
  }

  errors.push(...crossCheck(opportunities));
  const legacy = loadLegacy(repo);
  errors.push(...legacy.errors, ...checkRationale(opportunities, legacy.ids));
  return { opportunities, errors, legacy: legacy.ids };
}

/** Checks that span files: duplicate ids, unknown or unfinished dependencies, cycles. */
export function crossCheck(opps: Opportunity[]): string[] {
  const errors: string[] = [];
  const byId = new Map<string, Opportunity>();
  for (const o of opps) {
    if (byId.has(o.id)) errors.push(`${o.id}: duplicate id`);
    byId.set(o.id, o);
  }
  for (const o of opps) {
    for (const dep of o.depends_on) {
      const target = byId.get(dep);
      if (!target) errors.push(`${o.id}: depends_on unknown ${dep}`);
      else if (o.status === 'done' && target.status !== 'done') errors.push(`${o.id}: done but dependency ${dep} is not`);
    }
  }
  // Cycle detection (DFS with colors).
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') {
      errors.push(`dependency cycle: ${[...path.slice(path.indexOf(id)), id].join(' -> ')}`);
      return;
    }
    state.set(id, 'visiting');
    for (const dep of byId.get(id)?.depends_on ?? []) if (byId.has(dep)) visit(dep, [...path, id]);
    state.set(id, 'done');
  };
  for (const id of byId.keys()) visit(id, []);
  return errors;
}
