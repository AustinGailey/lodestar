/**
 * Dated milestones: the optional `milestones:` map in lodestar.yaml, name -> day.
 *
 *   milestones:
 *     launch: '2027-01-04'
 *
 * An item belongs to a milestone through its `milestone` field. Only names listed here get a
 * countdown (`lodestar due`); a milestone with no date is just a label, as before.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { CONFIG_FILE } from '../autonomy/policy.ts';
import { day } from './schema.ts';
import { pathText, quoted } from '../untrusted.ts';

export interface MilestonesResult {
  /** The well-formed entries. Bad ones are left out and reported in `errors`. */
  milestones: Record<string, string>;
  errors: string[];
}

/** Checks a parsed `milestones` value. Absent is fine; anything but a map of name -> real day is an error. */
export function parseMilestones(raw: unknown): MilestonesResult {
  const milestones: Record<string, string> = {};
  const errors: string[] = [];
  if (raw === undefined || raw === null) return { milestones, errors };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { milestones, errors: [`${CONFIG_FILE}: milestones must be a map of name to date, like \`launch: '2027-01-04'\``] };
  }
  for (const [name, value] of Object.entries(raw)) {
    // An unquoted YAML date may arrive as a Date; quoted or not, it must be a real calendar day.
    const text = value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, 10) : value;
    const parsed = day.safeParse(text);
    if (parsed.success) milestones[name] = parsed.data;
    else errors.push(`${CONFIG_FILE}: ${pathText(['milestones', name])}: ${typeof text === 'string' ? `${quoted(text)} ${parsed.error.issues[0]!.message}` : 'must be a date like 2027-01-04'}`);
  }
  return { milestones, errors };
}

/** The repo's dated milestones from lodestar.yaml. No file or no `milestones` key: none, no errors. */
export function loadMilestones(repo: string): MilestonesResult {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return { milestones: {}, errors: [] };
  let doc: { milestones?: unknown } | null;
  try {
    doc = YAML.parse(readFileSync(file, 'utf8')) as { milestones?: unknown } | null;
  } catch (e) {
    return { milestones: {}, errors: [`${CONFIG_FILE}: invalid YAML: ${(e as Error).message.split('\n')[0]}`] };
  }
  return parseMilestones(doc?.milestones);
}
