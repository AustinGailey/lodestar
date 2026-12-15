/**
 * The `signals:` section of lodestar.yaml: the names a product may record, each with optional
 * thresholds (docs/signals.md). Only a declared name is accepted by `lodestar signal record`, so
 * every name passes a reviewed PR and the privacy check before it can reach the public bus.
 *
 *   signals:
 *     weekly-signups: { min: 20, drop_pct: 30 }
 *     checkout-wait: {}
 *     page-views: { max_value: 50000000 }   # raises the limit on the value itself
 *
 * With no section nothing is declared, and nothing can be recorded.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { CONFIG_FILE } from '../autonomy/policy.ts';
import { DECLARATION_KEYS, DEFAULT_MAX_VALUE, MAX_DECLARED, MAX_VALUE_CEILING, THRESHOLD_KEYS, nameProblem, type SignalThresholds, type SignalsConfig } from './signals.ts';

export const NO_SIGNALS: SignalsConfig = new Map();

/**
 * Validate a parsed `signals:` value. Throws with every problem named. A refused name is given by
 * its position, never repeated: `lodestar validate` runs in public CI.
 */
export function parseSignalsConfig(raw: unknown): SignalsConfig {
  const fail = (problems: string[]): never => {
    throw new Error(`${CONFIG_FILE}: signals is invalid: ${problems.join('; ')}`);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(['it must map each signal name to its thresholds (`name: {}` declares one with none)']);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_DECLARED) return fail([`more than ${MAX_DECLARED} names are declared; a signal is an aggregate, not one name per customer or record`]);
  const out: SignalsConfig = new Map();
  const problems: string[] = [];
  entries.forEach(([name, value], i) => {
    const bad = nameProblem(name);
    if (bad) return void problems.push(`entry ${i + 1}: ${bad}`);
    const t = value ?? {};
    if (typeof t !== 'object' || Array.isArray(t)) return void problems.push(`${name} must be a map of thresholds, or {}`);
    const given = t as Record<string, unknown>;
    if (Object.keys(given).some((k) => !(DECLARATION_KEYS as readonly string[]).includes(k))) problems.push(`${name} has a key that is not allowed (the only keys are ${DECLARATION_KEYS.join(', ')})`);
    const thresholds: SignalThresholds = {};
    const cap = given.max_value;
    if (cap !== undefined) {
      if (typeof cap === 'number' && Number.isInteger(cap) && cap >= 1 && cap <= MAX_VALUE_CEILING) thresholds.max_value = cap;
      else problems.push(`${name}.max_value must be a whole number from 1 to ${MAX_VALUE_CEILING}`);
    }
    const limit = thresholds.max_value ?? DEFAULT_MAX_VALUE;
    for (const key of THRESHOLD_KEYS) {
      const v = given[key];
      if (v === undefined) continue;
      const pct = key === 'drop_pct' || key === 'rise_pct';
      const ok = typeof v === 'number' && Number.isFinite(v) && (pct ? v > 0 : v >= 0) && v <= (key === 'drop_pct' ? 100 : pct ? MAX_VALUE_CEILING : limit);
      if (!ok) problems.push(`${name}.${key} must be a number ${key === 'drop_pct' ? 'above 0 and at most 100' : pct ? 'above 0' : `from 0 to the signal's limit of ${limit}`}`);
      else thresholds[key] = v;
    }
    if (thresholds.min !== undefined && thresholds.max !== undefined && thresholds.min > thresholds.max) problems.push(`${name}.min is above its max`);
    out.set(name, thresholds);
  });
  if (problems.length) return fail(problems);
  return out;
}

/** The declared signals from lodestar.yaml, or none when there is no `signals:` key. */
export function loadSignalsConfig(repo: string): SignalsConfig {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return NO_SIGNALS;
  const doc = YAML.parse(readFileSync(file, 'utf8')) as { signals?: unknown } | null;
  if (doc?.signals === undefined || doc.signals === null) return NO_SIGNALS;
  return parseSignalsConfig(doc.signals);
}
