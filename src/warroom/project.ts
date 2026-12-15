/**
 * How this project appears in the Observatory's sky: its name, the business it belongs to, and the
 * categories its work falls into. All of it is optional and lives under `project:` in lodestar.yaml:
 *
 *   project:
 *     name: Harbor Bikes
 *     venture: Tidewater Studio
 *     categories:
 *       - { id: product, name: Product, color: '#338ced' }
 *       - { id: growth, name: Growth }
 *
 * Each category is a planet around the project's star; an item picks one with `category: growth`.
 * A project that names none gets the four defaults below, filled from each item's `theater`.
 *
 * The sky can also show sibling projects from a portfolio file (`--portfolio FILE`), which is how a
 * private headquarters repo lists every venture without any of those names living in this one.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { THEATERS, theaterOf, type Theater } from '../matrix/schema.ts';

export const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const name = z.string().trim().min(1).max(60);

export const CategoryConfig = z.strictObject({
  id: z.string().regex(SLUG),
  name: name.optional(),
  color: z.string().regex(COLOR).optional(),
  /** Items without a `category` land here when their theater matches. */
  theater: z.enum(THEATERS).optional(),
});
export const ProjectConfig = z.strictObject({
  name: name.optional(),
  venture: name.optional(),
  categories: z.array(CategoryConfig).min(1).max(12).optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export interface Category {
  id: string;
  name: string;
  color: string;
  theater: Theater | null;
}

export const DEFAULT_CATEGORIES: Category[] = [
  { id: 'product', name: 'Product', color: '#338ced', theater: 'platform' },
  { id: 'business', name: 'Business', color: '#e76624', theater: 'business' },
  { id: 'community', name: 'Community', color: '#00a888', theater: 'communities' },
  { id: 'social', name: 'Social', color: '#e24d8b', theater: 'social' },
];
/** Colours for categories that don't choose one. */
const PALETTE = ['#338ced', '#e76624', '#00a888', '#e24d8b', '#9887ef', '#d9b45a', '#4fc3d9', '#c46bd6', '#8fbf4d', '#e0875f', '#6f8fe8', '#d96b8f'];

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'project';
const titleCase = (id: string) => id.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** Read `project:` from lodestar.yaml. A bad block is reported and ignored, never fatal. */
export function loadProjectConfig(repo: string, warnings: string[] = []): ProjectConfig {
  const file = join(repo, 'lodestar.yaml');
  if (!existsSync(file)) return {};
  try {
    const doc = YAML.parse(readFileSync(file, 'utf8')) as { project?: unknown } | null;
    if (doc?.project == null) return {};
    const parsed = ProjectConfig.safeParse(doc.project);
    if (parsed.success) return parsed.data;
    warnings.push(`lodestar.yaml: project is invalid (${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}); using defaults`);
  } catch (e) {
    warnings.push(`lodestar.yaml could not be read: ${(e as Error).message.split('\n')[0]}`);
  }
  return {};
}

/**
 * The planets of a project and which one each item belongs to. Items that name a category the
 * project hasn't declared still get a planet (named after the id), so nothing drops off the chart.
 */
export function categorize<T extends { id: string; category?: string; theater?: Theater }>(config: ProjectConfig, items: T[]): { categories: Category[]; of: Map<string, string> } {
  const categories: Category[] = config.categories
    ? config.categories.filter((c, k, all) => all.findIndex((x) => x.id === c.id) === k).map((c, k) => ({ id: c.id, name: c.name ?? titleCase(c.id), color: c.color ?? PALETTE[k % PALETTE.length]!, theater: c.theater ?? null }))
    : DEFAULT_CATEGORIES.map((c) => ({ ...c }));
  const byId = new Map(categories.map((c) => [c.id, c]));
  const add = (id: string): Category => {
    let c = byId.get(id);
    if (!c) {
      c = { id, name: titleCase(id), color: PALETTE[categories.length % PALETTE.length]!, theater: null };
      categories.push(c);
      byId.set(id, c);
    }
    return c;
  };
  const of = new Map<string, string>();
  for (const it of items) {
    const named = it.category && SLUG.test(it.category) ? it.category : null;
    const byTheater = categories.find((c) => c.theater === theaterOf(it));
    of.set(it.id, named ? add(named).id : byTheater ? byTheater.id : config.categories ? add('other').id : categories[0]!.id);
  }
  return { categories, of };
}

export const projectName = (config: ProjectConfig, repo: string) => config.name ?? basename(repo);

// ── portfolio: sibling projects, from a file kept outside this repo ───────────────────────────
export const STAR_STATES = ['steady', 'busy', 'strained', 'dormant'] as const;
export type StarState = (typeof STAR_STATES)[number];
const count = z.number().int().min(0).max(100_000);

export const SkyProject = z.object({
  id: z.string().regex(SLUG),
  name,
  state: z.enum(STAR_STATES),
  score: z.number().min(0).max(100),
  open: count,
  done: count,
  needsYou: count,
  agents: count,
  note: z.string().max(200).optional(),
  url: z.string().url().max(300).regex(/^https?:\/\//i, 'must be http(s)').optional(),
  at: z.string().max(40).optional(),
  categories: z.array(z.object({ id: z.string().regex(SLUG), name, color: z.string().regex(COLOR), open: count, done: count })).max(12).default([]),
});
export type SkyProject = z.infer<typeof SkyProject>;
export const Portfolio = z.object({
  ventures: z.array(z.object({ id: z.string().regex(SLUG), name, projects: z.array(SkyProject).max(40) })).max(24),
});
export type Portfolio = z.infer<typeof Portfolio>;

/** Read a portfolio file. Problems come back as a warning and an empty sky, never a crash. */
export function loadPortfolio(file: string | undefined, warnings: string[] = []): Portfolio | null {
  if (!file) return null;
  try {
    const parsed = Portfolio.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    if (parsed.success) return parsed.data;
    warnings.push(`portfolio file is invalid (${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}); showing this project only`);
  } catch (e) {
    warnings.push(`portfolio file could not be read: ${(e as Error).message.split('\n')[0]}`);
  }
  return null;
}
