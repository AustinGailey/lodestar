/**
 * A source check that keeps every read of a role set going through `RoleSet`'s own methods
 * (decision 0048). `RoleSet` refuses (`RoleUnknown`) while a presence record is unreadable, but some
 * reads skip its overrides: `Set.prototype.has.call(set, id)`, the `Set.prototype` size getter via
 * `Object.getOwnPropertyDescriptor`, `structuredClone(set)`, and the plain-object reads
 * (`Object.keys`, `Object.assign`, `{ ...set }`), which quietly give "no one". This test scans every
 * `src/**\/*.ts` file, with comments and string contents blanked first, and fails naming file:line on:
 *
 * - outside src/bus/agents.ts: any `Set.prototype` use, and any use of `structuredClone`;
 * - anywhere: `Object.keys|values|entries|assign|getOwnPropertyNames|getOwnPropertyDescriptor(s)|
 *   getOwnPropertySymbols(...)` or object spread `{ ...x }` where x is a call to a function declared
 *   to return `RoleSet` (`humansOf`, `reviewersOf`, `RoleSet.of`, `new RoleSet`, and any import alias
 *   of them) or a name assigned from one in the same file.
 *
 * The limit, plainly: this can only approximate "on role sets". A role set passed to a function
 * under a parameter name, stored in an object field, or returned through a function not declared
 * `): RoleSet` is not tracked, and a read of it the plain-object way would pass. Review still has to
 * catch those. A true exception is written on its line as
 * `// roleset-guard: allowed: <reason>` with a non-empty reason, so it is visible in review; a bare
 * marker does not skip.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** The one file that may touch `Set.prototype`: RoleSet itself. */
const HOME = 'src/bus/agents.ts';

export interface Finding {
  file: string;
  line: number;
  rule: string;
}

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** The source with every comment and every string, template and regex body blanked to spaces (newlines kept, so offsets and lines still match). */
export function strip(src: string): string {
  const out = src.split('');
  const n = src.length;
  const blank = (i: number) => {
    if (out[i] !== '\n') out[i] = ' ';
  };
  /** Brace depth at which each open template `${` started. */
  const templates: number[] = [];
  let depth = 0;
  const regexAllowed = (at: number): boolean => {
    let j = at - 1;
    while (j >= 0 && /\s/.test(out[j]!)) j--;
    if (j < 0) return true;
    const ch = out[j]!;
    if (/[\w$]/.test(ch)) {
      let k = j;
      while (k >= 0 && /[\w$]/.test(out[k]!)) k--;
      return REGEX_AFTER_WORD.has(out.slice(k + 1, j + 1).join(''));
    }
    return !(ch === ')' || ch === ']' || ch === '"' || ch === "'" || ch === '`');
  };
  /** Scan template text from i (just after "`" or "}"); returns the index after the closing "`" or after "${". */
  const template = (i: number): number => {
    while (i < n) {
      if (src[i] === '\\') {
        blank(i++);
        blank(i++);
      } else if (src[i] === '`') return i + 1;
      else if (src[i] === '$' && src[i + 1] === '{') {
        templates.push(depth);
        depth++;
        return i + 2;
      } else blank(i++);
    }
    return i;
  };
  let i = 0;
  while (i < n) {
    const c = src[i]!;
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') blank(i++);
    } else if (c === '/' && d === '*') {
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) blank(i++);
      if (i < n) {
        blank(i++);
        blank(i++);
      }
    } else if (c === '"' || c === "'") {
      i++;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') blank(i++);
        blank(i++);
      }
      i++;
    } else if (c === '`') {
      i = template(i + 1);
    } else if (c === '/' && regexAllowed(i)) {
      i++;
      let cls = false;
      while (i < n && src[i] !== '\n' && (cls || src[i] !== '/')) {
        if (src[i] === '\\') blank(i++);
        else if (src[i] === '[') cls = true;
        else if (src[i] === ']') cls = false;
        blank(i++);
      }
      i++;
    } else if (c === '{') {
      depth++;
      i++;
    } else if (c === '}') {
      depth--;
      i++;
      if (templates.length && templates[templates.length - 1] === depth) {
        templates.pop();
        i = template(i);
      }
    } else i++;
  }
  return out.join('');
}

/** Index of the bracket matching the opener at `open`, or -1. */
function closing(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i]!;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The innermost unclosed bracket before `at`, or ''. */
function enclosing(code: string, at: number): string {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = code[i]!;
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth === 0) return c;
      depth--;
    }
  }
  return '';
}

/** Split the text between brackets at top-level commas. */
function args(inner: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      out.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  out.push(inner.slice(start));
  return out.map((a) => a.trim());
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Names of functions declared to return `RoleSet`, over all files: bare calls, and `RoleSet.<name>` for static methods. */
function roleSetFunctions(codes: string[]): { bare: Set<string>; statics: Set<string> } {
  const bare = new Set<string>();
  const statics = new Set<string>();
  for (const code of codes) {
    const decl = /(\bstatic\s+)?\b(?:function\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>()]*>)?\s*(?:=\s*(?:async\s*)?)?\(/g;
    for (let m = decl.exec(code); m; m = decl.exec(code)) {
      const open = m.index + m[0].length - 1;
      const close = closing(code, open);
      if (close < 0) continue;
      if (!/^\s*:\s*RoleSet\b(?!\s*[[.<])/.test(code.slice(close + 1))) continue;
      (m[1] ? statics : bare).add(m[2]!);
    }
  }
  // An import or export alias of one counts as the same function.
  for (const code of codes) {
    for (const name of [...bare]) {
      const alias = new RegExp(`\\b${esc(name)}\\s+as\\s+([A-Za-z_$][\\w$]*)`, 'g');
      for (let m = alias.exec(code); m; m = alias.exec(code)) bare.add(m[1]!);
    }
  }
  return { bare, statics };
}

/**
 * Scan source files (path relative to the repo root → contents) and return every finding. A
 * finding on a line that ends `// roleset-guard: allowed: <reason>` (reason non-empty) is dropped.
 */
export function scan(files: Record<string, string>): Finding[] {
  const stripped = Object.fromEntries(Object.entries(files).map(([f, s]) => [f, strip(s)]));
  const { bare, statics } = roleSetFunctions(Object.values(stripped));
  const callers = [
    ...[...bare].map((f) => `(?<![\\w$.])${esc(f)}\\s*\\(`),
    ...[...statics].map((f) => `\\bRoleSet\\s*\\.\\s*${esc(f)}\\s*\\(`),
    `\\bnew\\s+RoleSet\\b`,
  ];
  const call = callers.join('|');
  const findings: Finding[] = [];
  for (const [file, code] of Object.entries(stripped)) {
    const lines = files[file]!.split('\n');
    const lineOf = (at: number) => code.slice(0, at).split('\n').length;
    const add = (at: number, rule: string) => {
      const line = lineOf(at);
      if (/\/\/\s*roleset-guard:\s*allowed:\s*\S.*$/.test(lines[line - 1] ?? '')) return;
      findings.push({ file, line, rule });
    };
    if (file !== HOME) {
      for (const m of code.matchAll(/(?<![\w$])Set\s*\.\s*prototype\b/g)) add(m.index, 'Set.prototype skips RoleSet');
      for (const m of code.matchAll(/(?<![\w$])structuredClone\b/g)) add(m.index, 'structuredClone skips RoleSet');
    }
    // Names in this file assigned from a RoleSet-valued call.
    const locals = new Set<string>();
    const assign = new RegExp(`(?<![\\w$])([A-Za-z_$][\\w$]*)\\s*(?::[^=;(){}]*)?=(?![=>])\\s*(?:await\\s+)?(?:${call})`, 'g');
    for (const m of code.matchAll(assign)) locals.add(m[1]!);
    const roleSet = new RegExp(
      `^\\(*\\s*(?:await\\s+)?(?:${[call, ...[...locals].map((l) => `(?:this\\s*\\.\\s*)?${esc(l)}(?![\\w$])(?!\\s*[.(\\[])`)].join('|')})`,
    );
    for (const m of code.matchAll(/\bObject\s*\.\s*(keys|values|entries|assign|getOwnPropertyNames|getOwnPropertyDescriptors?|getOwnPropertySymbols)\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const close = closing(code, open);
      if (close < 0) continue;
      if (args(code.slice(open + 1, close)).some((a) => roleSet.test(a))) add(m.index, `Object.${m[1]} reads a RoleSet as a plain object`);
    }
    for (const m of code.matchAll(/\.\.\./g)) {
      const rest = code.slice(m.index + 3).trimStart();
      if (!roleSet.test(rest)) continue;
      if (enclosing(code, m.index) === '{') add(m.index, 'object spread reads a RoleSet as a plain object');
    }
  }
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

const show = (fs: Finding[]) => fs.map((f) => `${f.file}:${f.line}: ${f.rule}`).join('\n');

test('src reads role sets only through RoleSet', () => {
  const files: Record<string, string> = {};
  for (const name of readdirSync(join(ROOT, 'src'), { recursive: true }) as string[]) {
    if (!name.endsWith('.ts')) continue;
    const path = join(ROOT, 'src', name);
    files[relative(ROOT, path).split('\\').join('/')] = readFileSync(path, 'utf8');
  }
  assert.ok(files[HOME], 'the scan sees src/bus/agents.ts');
  // Not vacuous: the scan finds the functions that return role sets.
  const { bare, statics } = roleSetFunctions(Object.values(files).map(strip));
  for (const f of ['humansOf', 'reviewersOf']) assert.ok(bare.has(f), `finds ${f}`);
  assert.ok(statics.has('of'), 'finds RoleSet.of');
  const findings = scan(files);
  assert.deepEqual(findings, [], `role sets must be read through RoleSet (decision 0048):\n${show(findings)}`);
  assert.ok(!Object.values(files).some((s) => /roleset-guard:\s*allowed:/.test(s)), 'src needs no allow comment today');
});

/** What a RoleSet-returning function looks like to the scanner, as in src/bus/agents.ts. */
const DECL = `
export class RoleSet extends Set<string> {
  static of(members: Iterable<string>, unknown: Map<string, string[]>): RoleSet { return new RoleSet(members); }
}
export function humansOf(view: BusView | null): RoleSet { return RoleSet.of([], new Map()); }
export function reviewersOf(
  view: BusView | null,
): RoleSet { return RoleSet.of([], new Map()); }
`;
const one = (snippet: string, file = 'src/x.ts') => scan({ [HOME]: DECL, 'src/warroom/settings.ts': 'export { humansOf };\n', [file]: snippet });

test('the guard catches every banned pattern, naming file and line', () => {
  const caught: Record<string, string> = {
    'Set.prototype.has.call': `const ok = Set.prototype.has.call(humans, id);`,
    'Set.prototype.has.apply': `Set.prototype.has.apply(humans, [id]);`,
    'Reflect.apply on Set.prototype': `Reflect.apply(Set.prototype.has, humans, [id]);`,
    'size getter descriptor': `Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!.call(humans);`,
    'Set.prototype spaced out': `const p = Set
      . prototype;`,
    'structuredClone call': `const copy = structuredClone(humansOf(view));`,
    'structuredClone passed along': `const copies = sets.map(structuredClone);`,
    'globalThis.structuredClone': `globalThis.structuredClone(x);`,
    'Object.keys on a call': `Object.keys(humansOf(view)).length;`,
    'Object.values on a call': `Object.values(reviewersOf(view));`,
    'Object.entries on a local': `const humans = humansOf(view);\nObject.entries(humans);`,
    'Object.assign from a local': `const reviewers = reviewersOf(view);\nObject.assign({}, reviewers);`,
    'Object.getOwnPropertyNames': `let h: RoleSet;\nh = humansOf(view);\nObject.getOwnPropertyNames(h);`,
    'Object.getOwnPropertyDescriptors': `const h = await humansOf(view);\nObject.getOwnPropertyDescriptors(h);`,
    'object spread of a call': `const o = { ...humansOf(view) };`,
    'object spread of a local': `const humans = humansOf(view);\nsend({ who: 1, ...humans });`,
    'object spread of this.field': `this.humans = humansOf(view);\nconst o = { ...this.humans };`,
    'RoleSet.of call': `Object.keys(RoleSet.of(['a'], new Map()));`,
    'new RoleSet': `const s = new RoleSet(['a']);\nObject.keys(s);`,
    'an import alias': `import { humansOf as people } from '../bus/agents.ts';\nObject.keys(people(view));`,
    'a re-export through another module': `import { humansOf } from '../warroom/settings.ts';\nconst o = { ...humansOf(view) };`,
    'a typed local': `const humans: ReadonlySet<string> = humansOf(view);\nObject.keys(humans);`,
  };
  for (const [what, snippet] of Object.entries(caught)) {
    const found = one(snippet);
    assert.ok(found.length >= 1, `${what}: not caught`);
    const last = snippet.split('\n').length;
    assert.ok(found.every((f) => f.file === 'src/x.ts' && f.line >= 1 && f.line <= last), `${what}: ${show(found)}`);
  }
  // The line is the one the read is on.
  assert.deepEqual(one(`const a = 1;\n\nconst h = humansOf(v);\nfoo();\nObject.keys(h);\n`), [{ file: 'src/x.ts', line: 5, rule: 'Object.keys reads a RoleSet as a plain object' }]);
  assert.deepEqual(one(`// header\nconst x = Set.prototype.has;`), [{ file: 'src/x.ts', line: 2, rule: 'Set.prototype skips RoleSet' }]);
});

test('ordinary code passes the guard', () => {
  const ok: Record<string, string> = {
    'Object.keys on a config': `Object.keys(config).forEach((k) => use(k));`,
    'new Set': `const ids = new Set(['a', 'b']);\nids.has('a');`,
    'has on a role set': `const humans = humansOf(view);\nif (humans.has(id)) go();`,
    'array spread (RoleSet refuses it itself)': `const humans = humansOf(view);\nconst list = [...humans];\nfn(...humansOf(view));`,
    'Object.keys on a field of a local': `const humans = humansOf(view);\nObject.keys(humans.unknown);\nObject.keys(other.humans);`,
    'Object.entries on another call': `Object.entries(rolesOf(view));\nObject.assign({}, settings(view));`,
    'object spread of something else': `const humans = humansOf(view);\nconst o = { ...base, ...humansList, ...opts.humans };`,
    'a different name ending in Set': `RoleSet.prototype.toJSON;\nWeakSet.prototype.has;\nMySet.prototype.x;`,
    'banned words in comments': `// Set.prototype.has.call(humans, id) and structuredClone(x)\n/* Object.keys(humansOf(v)) */`,
    'banned words in strings': `log('Set.prototype.has'); log("structuredClone(x)"); log(\`{ ...\${name} } Object.keys(humansOf(v))\`);`,
    'banned words in a regex': `const re = /Set.prototype|structuredClone\\(/;`,
    'a block holding a call spread': `const humans = humansOf(view);\nif (x) { fn(...humans); }`,
    'a comparison is not an assignment': `if (humans == humansOf(view)) Object.keys(humans);`,
    'an arrow returning a call': `const f = () => humansOf(view);\nObject.keys(f);`,
  };
  for (const [what, snippet] of Object.entries(ok)) assert.deepEqual(one(snippet), [], `${what}:\n${show(one(snippet))}`);
  // RoleSet's own file may use Set.prototype.
  assert.deepEqual(one(`const original = (Set.prototype as any).union;`, HOME), []);
});

test('an allow comment with a reason skips its line; a bare marker does not', () => {
  const line = `const ok = Set.prototype.has.call(humans, id);`;
  assert.deepEqual(one(`${line} // roleset-guard: allowed: test of the refusal itself`), []);
  for (const bare of [`${line} // roleset-guard: allowed:`, `${line} // roleset-guard: allowed:   `, `${line} // roleset-guard`]) {
    assert.equal(one(bare).length, 1, bare);
  }
  // Only its own line: the next one is still caught.
  assert.equal(one(`foo(); // roleset-guard: allowed: unrelated\n${line}`).length, 1);
});

test('strip blanks comments and string bodies but keeps code, offsets and lines', () => {
  const src = "a('x/*y*/'); // c\nb(`t ${ c({ d: '}' }) } u`); /* e\n f */ g(/re[/]x/g, 1 / 2);";
  const out = strip(src);
  assert.equal(out.length, src.length);
  assert.equal(out.split('\n').length, src.split('\n').length);
  assert.ok(out.includes("a('      ');"), out);
  assert.ok(out.includes('c({ d:'), out);
  assert.ok(!/[xyetu]/.test(out.replace(/\b[abcdg]\b/g, '')), out);
  assert.ok(out.includes('1 / 2'), out);
});
