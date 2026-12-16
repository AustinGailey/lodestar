import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { isQualified, type ExternalDeps } from './ids.ts';
import { Opportunity } from './schema.ts';
import { checkRationale, loadLegacy } from './rationale.ts';
import { issueLine, nameText } from '../untrusted.ts';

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
      errors.push(`${nameText(file)}: invalid YAML: ${(e as Error).message.split('\n')[0]}`);
      continue;
    }
    const parsed = Opportunity.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) errors.push(issueLine(nameText(file), issue));
      continue;
    }
    if (file !== `${parsed.data.id}.yaml`) errors.push(`${nameText(file)}: filename must be ${parsed.data.id}.yaml`);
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
      // An item in another project: `crossCheckExternal` checks it, through the portfolio index.
      if (isQualified(dep)) continue;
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

/**
 * The same checks for dependencies in another project, from what each resolved to. An unknown
 * project or item is an error, and so is a finished item whose dependency is still open. What could
 * not be checked (no index, a repo that cannot be read, a file that is not a valid item) is a
 * warning: it keeps the item blocked, and it does not fail the check.
 */
export function crossCheckExternal(opps: Opportunity[], external: ExternalDeps): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const o of opps) {
    for (const dep of o.depends_on) {
      if (!isQualified(dep)) continue;
      const status = external.get(dep) ?? 'no-index';
      if (status === 'unknown-project') errors.push(`${o.id}: depends_on ${dep}, a project the index does not list`);
      else if (status === 'unknown-item') errors.push(`${o.id}: depends_on unknown ${dep}`);
      else if (status === 'open') {
        if (o.status === 'done') errors.push(`${o.id}: done but dependency ${dep} is not`);
      } else if (status === 'no-index') warnings.push(`${o.id}: depends_on ${dep} cannot be checked without a portfolio index (docs/portfolio.md)`);
      else if (status === 'bad-index') warnings.push(`${o.id}: depends_on ${dep} cannot be checked: the portfolio index could not be used`);
      else if (status === 'unreachable') warnings.push(`${o.id}: depends_on ${dep} cannot be checked: that project could not be read (unreachable)`);
      else if (status === 'invalid') warnings.push(`${o.id}: depends_on ${dep} cannot be checked: its file in that project is not a valid item`);
    }
  }
  return { errors, warnings };
}
