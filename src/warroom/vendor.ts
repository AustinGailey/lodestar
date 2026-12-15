/**
 * The three.js files the Observatory's 3D chart loads, served from the installed `three` package.
 *
 * The allowlist is built once, at startup: start from a few root modules and follow their relative
 * imports, so every file a root needs is in the list and nothing else is. Request paths are only ever
 * looked up in that map, never joined onto a directory, so `..`, encoded slashes and the like can't
 * reach another file. If `three` isn't installed, the map is empty and the page stays in 2D.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative, sep } from 'node:path';

/** URL prefix the page's import map points at. */
export const VENDOR_PREFIX = '/vendor/three/';

/** Modules the page imports. Their relative imports are added automatically. */
export const VENDOR_ROOTS = [
  'build/three.module.js',
  'examples/jsm/controls/OrbitControls.js',
  'examples/jsm/renderers/CSS2DRenderer.js',
  'examples/jsm/postprocessing/EffectComposer.js',
  'examples/jsm/postprocessing/RenderPass.js',
  'examples/jsm/postprocessing/UnrealBloomPass.js',
  'examples/jsm/postprocessing/OutputPass.js',
] as const;

/** Relative specifiers in static `import`/`export … from` statements (bare ones, like 'three', go through the import map). */
export function relativeImports(source: string): string[] {
  const out = new Set<string>();
  for (const m of source.matchAll(/(?:^|[\s;}])(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]/g)) out.add(m[1]!);
  for (const m of source.matchAll(/(?:^|[\s;])import\s*['"](\.{1,2}\/[^'"]+)['"]/g)) out.add(m[1]!);
  return [...out];
}

export interface Vendor {
  /** URL path (under VENDOR_PREFIX) -> absolute file path. */
  files: Map<string, string>;
  /** three's version, for the page and the logs. */
  version: string | null;
}

/** Locate the installed `three` package. Null when it isn't installed. */
export function threeDir(from = import.meta.url): string | null {
  try {
    const entry = createRequire(from).resolve('three'); // …/three/build/three.cjs
    const dir = dirname(dirname(entry));
    return existsSync(join(dir, 'package.json')) ? dir : null;
  } catch {
    return null;
  }
}

export function loadVendor(dir: string | null = threeDir()): Vendor {
  const files = new Map<string, string>();
  if (!dir) return { files, version: null };
  const queue: string[] = [...VENDOR_ROOTS];
  while (queue.length) {
    const rel = queue.shift()!;
    if (files.has(rel)) continue;
    const abs = join(dir, ...rel.split('/'));
    if (!existsSync(abs)) return { files: new Map(), version: null }; // incomplete install: stay 2D
    const back = relative(dir, abs).split(sep).join('/');
    if (back !== rel || back.startsWith('..')) continue; // never leave the package
    files.set(rel, abs);
    for (const spec of relativeImports(readFileSync(abs, 'utf8'))) {
      const next = posix.normalize(posix.join(posix.dirname(rel), spec));
      if (!next.startsWith('..') && next.endsWith('.js')) queue.push(next);
    }
  }
  let version: string | null = null;
  try {
    version = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string }).version ?? null;
  } catch {
    /* version is cosmetic */
  }
  return { files, version };
}

/** The file for a request path, or null. Exact lookups only. */
export function vendorFile(vendor: Vendor, pathname: string): string | null {
  if (!pathname.startsWith(VENDOR_PREFIX)) return null;
  return vendor.files.get(pathname.slice(VENDOR_PREFIX.length)) ?? null;
}

/** The import map the page uses: bare `three` and `three/addons/` resolve to the vendor route. */
export function importMap(): string {
  return JSON.stringify({ imports: { three: `${VENDOR_PREFIX}build/three.module.js`, 'three/addons/': `${VENDOR_PREFIX}examples/jsm/` } });
}
