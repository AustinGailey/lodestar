/**
 * Manifests for the agent runtime (docs/runtime.md, decision 0016).
 *
 * A Buddy is a manifest (name, system prompt, the skills it may call) plus those skills. A skill is
 * one MCP tool plus a manifest entry. The manifests are data, so a catalog of skills can be listed,
 * reviewed and moved between projects without reading handler code.
 */
import YAML from 'yaml';
import { z } from 'zod';

/** Lowercase snake_case: valid as an MCP tool name everywhere and never rewritten by a host. */
const Name = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/, 'use lowercase letters, digits and _ (start with a letter, 48 at most)');

const ConnectorName = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/, 'use lowercase letters, digits, _ and - (start with a letter, 48 at most)');

export const SkillManifestSchema = z
  .object({
    name: Name,
    description: z.string().min(1),
    /**
     * For a skill that reaches outside: the connector it uses and the scope it needs there
     * (docs/vault.md). Both or neither. The audit log records them, and the Buddy needs a grant
     * for `connector:scope` before the skill runs.
     */
    connector: ConnectorName.optional(),
    scope: ConnectorName.optional(),
  })
  .strict()
  .refine((s) => (s.connector === undefined) === (s.scope === undefined), { message: 'a skill names a connector and a scope, or neither', path: ['scope'] });
export type SkillManifest = z.infer<typeof SkillManifestSchema>;

export const DEFAULT_MAX_TURNS = 8;

export const BuddyManifestSchema = z
  .object({
    name: Name,
    description: z.string().min(1).optional(),
    system_prompt: z.string().min(1),
    /** The allow-list: the only tools this Buddy can call. Empty means it can call none. */
    skills: z.array(Name).default([]),
    /** Model turns before a run is stopped with an error. */
    max_turns: z.number().int().min(1).max(50).default(DEFAULT_MAX_TURNS),
  })
  .strict()
  .refine((b) => new Set(b.skills).size === b.skills.length, { message: 'a skill is listed twice', path: ['skills'] });
export type BuddyManifest = z.infer<typeof BuddyManifestSchema>;

const explain = (what: string, err: z.ZodError) =>
  new Error(`${what} is not valid: ${err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);

export function parseBuddyManifest(yamlText: string, what = 'Buddy manifest'): BuddyManifest {
  const parsed = BuddyManifestSchema.safeParse(YAML.parse(yamlText));
  if (!parsed.success) throw explain(what, parsed.error);
  return parsed.data;
}

export function parseSkillManifest(yamlText: string, what = 'skill manifest'): SkillManifest {
  const parsed = SkillManifestSchema.safeParse(YAML.parse(yamlText));
  if (!parsed.success) throw explain(what, parsed.error);
  return parsed.data;
}
