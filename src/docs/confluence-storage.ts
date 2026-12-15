/**
 * Confluence "storage format" to markdown, for the `confluence` docs source (src/docs/confluence.ts,
 * decision 0030). Storage format is XHTML with Confluence's own `ac:` and `ri:` elements. This is a
 * small converter written here, with no dependency, for a FIXED list of elements. It is a pure
 * function: no I/O, nothing printed.
 *
 * Whole or marked partial. Anything outside the list keeps its plain text and marks the result
 * `partial`, so the importer never passes off a page it did not fully understand as whole (decision
 * 0019, "unknown is not empty"). Four generated macros that hold no text of their own (`toc`,
 * `anchor`, `children`, `pagetree`: the pages they list are imported on their own) are dropped
 * without marking partial. That list is closed and tested.
 *
 * Malformed or oversized input is not "empty": it throws a `doc`-scope `DocsSourceError`, so that
 * one page counts as unreadable and its stored row, if any, is left alone. The converter is bounded:
 * the input size, the nesting depth and the output size each have a maximum, the tokenizer is a
 * single forward scan (no regular expression that can backtrack), and rendering is linear in the
 * tree it is given.
 *
 * Links are kept only for `http`, `https` and `mailto` hrefs; any other href (`javascript:`,
 * `data:`, a relative path, anything odd) keeps only its text. Page text is escaped (`escapeText`)
 * everywhere outside code, so text that reads as markup after entity decoding (`&lt;script&gt;`,
 * `[x](javascript:...)`, `<javascript:...>`, `[x][1]`) stays literal text: the only links and the
 * only HTML-looking markup in the output are the ones this converter writes itself.
 */
import { DocsSourceError } from './types.ts';

/** The most characters of storage format converted for one page. More: that page is unreadable. */
export const MAX_STORAGE_CHARS = 1_000_000;
/** The deepest element nesting converted. Deeper: that page is unreadable. */
export const MAX_STORAGE_DEPTH = 40;
/** The most characters of markdown one page may become. More: that page is unreadable. */
export const MAX_MARKDOWN_CHARS = 4_000_000;

/** Macros that only generate navigation from other pages. Dropped without marking the page partial. */
export const DROPPED_MACROS: readonly string[] = ['toc', 'anchor', 'children', 'pagetree'];
/** Macros whose rich body is kept as a labelled quote. */
export const PANEL_MACROS: readonly string[] = ['info', 'note', 'warning', 'tip', 'panel', 'expand'];
/** Macros whose plain body is kept as a fenced code block. */
export const CODE_MACROS: readonly string[] = ['code', 'noformat'];
/** The href schemes a link is kept for. Any other href keeps only its text. */
export const LINK_SCHEMES: readonly string[] = ['http', 'https', 'mailto'];

export interface StorageMarkdown {
  markdown: string;
  /** True when something in the page was outside the converter's list: its text is kept, but the page is not whole. */
  partial: boolean;
}

const malformed = (): never => {
  throw new DocsSourceError('Confluence read failed: a page body could not be converted (malformed, too large or too deeply nested)', 'doc');
};

interface El {
  tag: string;
  attrs: Map<string, string>;
  children: Node[];
}
type Node = El | string;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', times: '×',
  copy: '©', reg: '®', trade: '™', euro: '€', deg: '°', rarr: '→', larr: '←',
};

const isNameStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isNameChar = (c: number) => isNameStart(c) || (c >= 48 && c <= 57) || c === 45 || c === 46 || c === 58;
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

/** Decodes entities in one run of text. Bad entity syntax is malformed; a well-formed but unknown name is kept as written and marks the page partial. */
function decode(raw: string, state: { partial: boolean }): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf('&', i);
    if (amp < 0) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi < 0 || semi - amp > 33) malformed();
    const body = raw.slice(amp + 1, semi);
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const digits = body.slice(hex ? 2 : 1);
      if (!digits.length || digits.length > 7) malformed();
      for (const ch of digits) if (!(hex ? '0123456789abcdefABCDEF' : '0123456789').includes(ch)) malformed();
      const code = Number.parseInt(digits, hex ? 16 : 10);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) malformed();
      out += String.fromCodePoint(code);
    } else {
      if (!body.length || !isNameStart(body.charCodeAt(0))) malformed();
      for (let k = 1; k < body.length; k++) {
        const c = body.charCodeAt(k);
        if (!(isNameStart(c) || (c >= 48 && c <= 57))) malformed();
      }
      const known = Object.hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : undefined;
      if (known === undefined) {
        state.partial = true;
        out += `&${body};`;
      } else out += known;
    }
    i = semi + 1;
  }
  return out;
}

/** One forward scan into a tree. Anything that is not well-formed XML of the expected kind throws. */
function parse(xml: string, state: { partial: boolean }): El {
  const root: El = { tag: '#root', attrs: new Map(), children: [] };
  const stack: El[] = [root];
  const top = () => stack[stack.length - 1]!;
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0 || lt > i) {
      const end = lt < 0 ? n : lt;
      top().children.push(decode(xml.slice(i, end), state));
      i = end;
      continue;
    }
    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4);
      if (end < 0) malformed();
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', i)) {
      const end = xml.indexOf(']]>', i + 9);
      if (end < 0) malformed();
      top().children.push(xml.slice(i + 9, end));
      i = end + 3;
      continue;
    }
    if (xml.startsWith('</', i)) {
      let j = i + 2;
      while (j < n && isNameChar(xml.charCodeAt(j))) j++;
      const name = xml.slice(i + 2, j).toLowerCase();
      while (j < n && isSpace(xml.charCodeAt(j))) j++;
      if (xml[j] !== '>' || stack.length < 2 || top().tag !== name) malformed();
      stack.pop();
      i = j + 1;
      continue;
    }
    // An opening or empty element.
    let j = i + 1;
    if (j >= n || !isNameStart(xml.charCodeAt(j))) malformed();
    while (j < n && isNameChar(xml.charCodeAt(j))) j++;
    const el: El = { tag: xml.slice(i + 1, j).toLowerCase(), attrs: new Map(), children: [] };
    for (;;) {
      const before = j;
      while (j < n && isSpace(xml.charCodeAt(j))) j++;
      if (j >= n) malformed();
      if (xml[j] === '>' || (xml[j] === '/' && xml[j + 1] === '>')) break;
      if (j === before || !isNameStart(xml.charCodeAt(j))) malformed();
      const nameStart = j;
      while (j < n && isNameChar(xml.charCodeAt(j))) j++;
      const name = xml.slice(nameStart, j).toLowerCase();
      while (j < n && isSpace(xml.charCodeAt(j))) j++;
      if (xml[j] !== '=') malformed();
      j++;
      while (j < n && isSpace(xml.charCodeAt(j))) j++;
      const quote = xml[j];
      if (quote !== '"' && quote !== "'") malformed();
      const close = xml.indexOf(quote!, j + 1);
      if (close < 0) malformed();
      const value = xml.slice(j + 1, close);
      if (value.includes('<') || el.attrs.has(name)) malformed();
      el.attrs.set(name, decode(value, state));
      j = close + 1;
    }
    top().children.push(el);
    if (xml[j] === '/') {
      i = j + 2;
    } else {
      if (stack.length > MAX_STORAGE_DEPTH) malformed();
      stack.push(el);
      i = j + 1;
    }
  }
  if (stack.length !== 1) malformed();
  return root;
}

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'pre', 'blockquote', 'table', 'hr', 'div', 'ac:structured-macro', 'ac:task-list']);
/** Inline elements whose text is kept with a markdown mark around it. */
const MARKS: Readonly<Record<string, string>> = { strong: '**', b: '**', em: '_', i: '_', s: '~~', del: '~~' };
/** Inline elements whose text is kept as it is. */
const PLAIN_INLINE = new Set(['u', 'span']);

const isEl = (node: Node): node is El => typeof node !== 'string';
const childEls = (el: El, tag: string) => el.children.filter((c): c is El => isEl(c) && c.tag === tag);
const firstEl = (el: El, tag: string) => el.children.find((c): c is El => isEl(c) && c.tag === tag);
/** Every piece of text under a node, as written (used for code, where nothing is collapsed). */
const rawText = (node: Node): string => (isEl(node) ? node.children.map(rawText).join('') : node);
const collapse = (text: string) => text.replace(/[ \t\r\n]+/g, ' ');
const oneLine = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
/** Every line as a markdown quote, blank lines included, so the quote is one block. */
const quote = (text: string) => text.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
const indent = (text: string, first: string, rest: string) => text.split('\n').map((l, k) => (k === 0 ? first : l ? rest : '') + l).join('\n');
/** A fence longer than any run of backticks in the text, so the text cannot close it. */
function fence(text: string): string {
  let longest = 0;
  let run = 0;
  for (const ch of text) {
    run = ch === '`' ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return '`'.repeat(Math.max(3, longest + 1));
}
const codeBlock = (text: string, language = '') => {
  const f = fence(text);
  return `${f}${language}\n${text.replace(/^\n/, '').replace(/\n$/, '')}\n${f}`;
};

/**
 * Page text made literal for markdown. Backslash-escapes the characters that could start a link,
 * an image, an autolink, raw HTML, an entity or a code span (`\`, `<`, `>`, `[`, `]`, a backtick,
 * and `&` before a letter or `#`), so no text from a page can become markup. Ordinary prose keeps
 * its look: `*`, `_`, `(`, `)` and a lone `&` are left alone, since none of them can make a link or HTML
 * once brackets and angle brackets are escaped.
 */
export function escapeText(text: string): string {
  let out = '';
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (ch === '\\' || ch === '<' || ch === '>' || ch === '[' || ch === ']' || ch === '`') out += `\\${ch}`;
    else if (ch === '&' && k + 1 < text.length && (text[k + 1] === '#' || isNameStart(text.charCodeAt(k + 1)))) out += '\\&';
    else out += ch;
  }
  return out;
}

/** Throws when one piece of output is already over the output bound, so intermediate strings stay bounded too. */
const bounded = (text: string): string => {
  if (text.length > MAX_MARKDOWN_CHARS) malformed();
  return text;
};

/** A code span that its own text cannot close: the fence is longer than any run of backticks in it. */
function codeSpan(text: string): string {
  if (!text) return '';
  let longest = 0;
  let run = 0;
  for (const ch of text) {
    run = ch === '`' ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  const f = '`'.repeat(longest + 1);
  const pad = text.includes('`') ? ' ' : '';
  return `${f}${pad}${text}${pad}${f}`;
}

/** The href when it is kept as a link, or undefined. Only http, https and mailto, with no space or control character anywhere. */
export function safeHref(href: string | undefined): string | undefined {
  if (href === undefined) return undefined;
  for (let k = 0; k < href.length; k++) {
    const c = href.charCodeAt(k);
    if (c <= 32 || c === 127) return undefined;
  }
  const colon = href.indexOf(':');
  if (colon < 0 || !LINK_SCHEMES.includes(href.slice(0, colon).toLowerCase())) return undefined;
  return href
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('<', '%3C')
    .replaceAll('>', '%3E')
    .replaceAll('"', '%22')
    .replaceAll("'", '%27')
    .replaceAll('`', '%60');
}

class Renderer {
  partial = false;

  /** The parameter of a macro by name, as plain text. */
  param(macro: El, name: string): string | undefined {
    const p = childEls(macro, 'ac:parameter').find((c) => c.attrs.get('ac:name') === name);
    return p ? oneLine(collapse(rawText(p))) : undefined;
  }

  inline(nodes: Node[]): string {
    return bounded(nodes.map((node) => this.inlineNode(node)).join(''));
  }

  inlineNode(node: Node): string {
    if (!isEl(node)) return escapeText(collapse(node));
    const t = node.tag;
    // A block inside inline text (a list in a table cell, say) keeps its text on one line.
    if (BLOCK_TAGS.has(t) || /^h[1-6]$/.test(t)) return ` ${oneLine(this.block(node))} `;
    if (Object.hasOwn(MARKS, t)) {
      const inner = this.inline(node.children);
      const m = MARKS[t]!;
      return inner.trim() ? `${m}${inner.trim()}${m}` : inner;
    }
    if (PLAIN_INLINE.has(t)) return this.inline(node.children);
    if (t === 'code') {
      return codeSpan(oneLine(collapse(rawText(node))));
    }
    if (t === 'br') return '\n';
    if (t === 'a') {
      // The text is already escaped by inline(), so it cannot close the brackets.
      const text = oneLine(this.inline(node.children));
      const href = safeHref(node.attrs.get('href'));
      if (!href) return text;
      return `[${text || escapeText(href)}](${href})`;
    }
    if (t === 'ac:link') return this.acLink(node);
    if (t === 'ac:image') return '[image]';
    // Outside the list: keep the text, mark the page partial.
    this.partial = true;
    return this.inline(node.children.filter((c) => !(isEl(c) && c.tag === 'ac:parameter')));
  }

  acLink(node: El): string {
    const page = firstEl(node, 'ri:page');
    const others = node.children.filter((c) => isEl(c) && !['ri:page', 'ac:plain-text-link-body', 'ac:link-body'].includes(c.tag));
    if (!page || others.length) this.partial = true;
    const body = firstEl(node, 'ac:link-body');
    const plain = firstEl(node, 'ac:plain-text-link-body');
    if (body) return oneLine(this.inline(body.children));
    return escapeText(plain ? oneLine(collapse(rawText(plain))) : oneLine(collapse(page?.attrs.get('ri:content-title') ?? '')));
  }

  /** A run of nodes as markdown blocks: inline pieces between blocks become paragraphs. */
  blocks(nodes: Node[], sep = '\n\n'): string {
    const out: string[] = [];
    let run: Node[] = [];
    const flush = () => {
      const text = this.inline(run).split('\n').map((l) => l.trim()).join('\n').trim();
      if (text) out.push(text);
      run = [];
    };
    for (const node of nodes) {
      if (isEl(node) && (BLOCK_TAGS.has(node.tag) || /^h[1-6]$/.test(node.tag))) {
        flush();
        const b = this.block(node);
        if (b.trim()) out.push(b);
      } else run.push(node);
    }
    flush();
    return bounded(out.join(sep));
  }

  block(el: El): string {
    const t = el.tag;
    if (/^h[1-6]$/.test(t)) {
      const text = oneLine(this.inline(el.children));
      return text ? `${'#'.repeat(Number(t[1]))} ${text}` : '';
    }
    switch (t) {
      case 'p':
      case 'div':
        return this.blocks(el.children);
      case 'hr':
        return '---';
      case 'pre':
        return codeBlock(rawText(el));
      case 'blockquote': {
        const inner = this.blocks(el.children);
        return inner ? bounded(quote(inner)) : '';
      }
      case 'ul':
      case 'ol':
        return this.list(el, t === 'ol');
      case 'table':
        return this.table(el);
      case 'ac:task-list':
        return this.taskList(el);
      case 'ac:structured-macro':
        return this.macro(el);
      default:
        return this.blocks(el.children);
    }
  }

  list(el: El, ordered: boolean): string {
    const items: string[] = [];
    let k = 0;
    for (const child of el.children) {
      if (!isEl(child)) {
        if (child.trim()) {
          this.partial = true;
          items.push(`- ${escapeText(collapse(child).trim())}`);
        }
        continue;
      }
      if (child.tag !== 'li') this.partial = true;
      k++;
      const marker = ordered ? `${k}. ` : '- ';
      const body = this.blocks(child.children, '\n');
      items.push(indent(body || '', marker, ' '.repeat(marker.length)));
    }
    return bounded(items.join('\n'));
  }

  table(el: El): string {
    const rows: El[] = [];
    for (const child of el.children) {
      if (!isEl(child)) {
        if (child.trim()) this.partial = true;
        continue;
      }
      if (child.tag === 'tr') rows.push(child);
      else if (child.tag === 'tbody' || child.tag === 'thead' || child.tag === 'tfoot') {
        for (const r of child.children) {
          if (isEl(r) && r.tag === 'tr') rows.push(r);
          else if (isEl(r) || r.trim()) this.partial = true;
        }
      } else if (child.tag !== 'colgroup') this.partial = true;
    }
    const lines: string[] = [];
    for (const row of rows) {
      const cells: string[] = [];
      for (const cell of row.children) {
        if (!isEl(cell)) {
          if (cell.trim()) this.partial = true;
          continue;
        }
        if (cell.tag !== 'td' && cell.tag !== 'th') this.partial = true;
        cells.push(oneLine(this.blocks(cell.children, '\n')).replaceAll('|', '\\|'));
      }
      if (!cells.length) continue;
      lines.push(`| ${cells.join(' | ')} |`);
      if (lines.length === 1) lines.push(`|${cells.map(() => ' --- |').join('')}`);
    }
    return bounded(lines.join('\n'));
  }

  taskList(el: El): string {
    const items: string[] = [];
    for (const child of el.children) {
      if (!isEl(child)) {
        if (child.trim()) this.partial = true;
        continue;
      }
      if (child.tag !== 'ac:task') {
        this.partial = true;
        continue;
      }
      const status = firstEl(child, 'ac:task-status');
      const done = status ? rawText(status).trim() : '';
      if (done !== 'complete' && done !== 'incomplete') this.partial = true;
      const body = firstEl(child, 'ac:task-body');
      const text = body ? oneLine(this.blocks(body.children, '\n')) : '';
      items.push(`- [${done === 'complete' ? 'x' : ' '}] ${text}`.trimEnd());
    }
    return bounded(items.join('\n'));
  }

  macro(el: El): string {
    const name = el.attrs.get('ac:name') ?? '';
    if (DROPPED_MACROS.includes(name)) {
      // These macros hold no text of their own. One that does carries text this converter drops: not whole.
      if (el.children.some((c) => (isEl(c) ? c.tag !== 'ac:parameter' : c.trim() !== ''))) this.partial = true;
      return '';
    }
    if (CODE_MACROS.includes(name)) {
      const body = firstEl(el, 'ac:plain-text-body');
      const language = this.param(el, 'language') ?? '';
      return codeBlock(body ? rawText(body) : '', /^[A-Za-z0-9_+#.-]{1,32}$/.test(language) ? language : '');
    }
    if (PANEL_MACROS.includes(name)) {
      const body = firstEl(el, 'ac:rich-text-body');
      const rawTitle = this.param(el, 'title');
      const title = rawTitle ? escapeText(rawTitle) : rawTitle;
      const label = `**${name[0]!.toUpperCase()}${name.slice(1)}${title ? `: ${title}` : ''}**`;
      const inner = body ? this.blocks(body.children) : '';
      return bounded(quote(inner ? `${label}\n\n${inner}` : label));
    }
    // Any other macro: its text is kept, the page is partial.
    this.partial = true;
    return this.blocks(el.children.filter((c) => !(isEl(c) && c.tag === 'ac:parameter')));
  }
}

/** Converts one page's storage format to markdown. Throws a `doc`-scope `DocsSourceError` when it is malformed or over a bound. */
export function storageToMarkdown(xhtml: string): StorageMarkdown {
  if (typeof xhtml !== 'string' || xhtml.length > MAX_STORAGE_CHARS) malformed();
  const state = { partial: false };
  const tree = parse(xhtml, state);
  const r = new Renderer();
  const markdown = r.blocks(tree.children).trim();
  if (markdown.length > MAX_MARKDOWN_CHARS) malformed();
  return { markdown, partial: state.partial || r.partial };
}
