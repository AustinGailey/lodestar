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
 * `data:`, a relative path, anything odd) keeps only its text. Page text is escaped (`escapeText`,
 * `escapeLineStart`) everywhere outside code (and code too inside a table cell or link text, or whenever
 * it holds `|`, `<`, `>` or `&`: see `inlineCode`), so text that reads as markup after entity decoding
 * (`&lt;script&gt;`, `[x](javascript:...)`, `<javascript:...>`, `[x][1]`, `~~~`, `# x`, a bare URL)
 * stays literal text: the only links, fences and HTML-looking markup in the output are the ones this
 * converter writes itself.
 *
 * Structure: every two blocks are a blank line apart in every container, and nothing empty is
 * written (an empty list item or task is dropped; see `list`). The finished markdown is then checked
 * against an output invariant (`fenceProblem`: every converter fence really opens and closes in its
 * container), and a page that fails it is unreadable rather than stored (fail closed).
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

/**
 * Every line break as `\n`. CommonMark ends a line at CR, LF or CRLF, but this converter splits and
 * prefixes lines (lists, quotes, panels, one-line headings and cells) on `\n` only, so a CR left in
 * text, code above all, would end a container early and let the rest render as HTML. U+2028 and
 * U+2029 are line terminators to JavaScript's regular expressions, which some renderers use, so
 * they become `\n` too. Applied to every piece of text after its entities are decoded (`&#13;` is a CR).
 */
const NEWLINES = /\r\n?|[\u2028\u2029]/g;
/** C0 control characters other than tab and LF (CR is already LF here). They carry no text, and NUL above all should not reach a stored body. */
const CONTROLS = /[\u0000-\u0008\u000b-\u001f]/g;
/** Every line break as `\n` (see NEWLINES) and no C0 control character but tab and LF. */
const normalizeNewlines = (text: string) => text.replace(NEWLINES, '\n').replace(CONTROLS, '');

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
  return normalizeNewlines(out);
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
      top().children.push(normalizeNewlines(xml.slice(i + 9, end)));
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

/**
 * True when markdown ends with a table row. Only the converter's tables start a line with `|`, once
 * indentation and quote markers are set aside (`escapeLineStart` writes a page's leading `|` as a reference).
 */
const endsWithTableRow = (md: string) => /^[ >]*\|/.test(md.slice(md.lastIndexOf('\n') + 1));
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

/** How `escapeText` writes each character that could become markup: as an entity, never a backslash escape. */
const TEXT_ENTITIES: Readonly<Record<string, string>> = {
  '\\': '&#92;', '<': '&lt;', '>': '&gt;', '[': '&#91;', ']': '&#93;', '`': '&#96;', '~': '&#126;', '@': '&#64;',
  '!': '&#33;',
};

/**
 * Page text made literal for markdown. Writes the characters that could start a link, an image, an
 * autolink, raw HTML, an entity, a code span, a strikethrough or a code fence (`\\`, `<`, `>`, `[`,
 * `]`, a backtick, `~`, `!`, and `&` before a letter or `#` or at the end of the text) as character
 * references. `!` because, right before a link this converter writes, it would make that link an
 * image (a live `<img>`); `&` at the end because the next piece of text could complete a reference. CommonMark never
 * reads a character reference as structure, and, unlike a backslash escape, a reference cannot be
 * undone by a renderer that pulls the backslash into a bare-URL autolink (marked does). So no text
 * from a page can become markup. Ordinary prose keeps its look: `*`, `_`, `(`, `)` and a lone `&` are
 * left alone, since none of them can make a link or HTML once brackets and angle brackets are
 * written as references. A bare URL is not left to become a link either: the `:` of `://` and the
 * `.` of `www.` are references, and so is every `@` (an email address), so a renderer's GFM
 * autolinking (marked's default) never starts.
 * That matters beyond links: such an autolink runs to the next space or `<`, so it would swallow the
 * opening backtick of a code span this converter writes and leave that span's text as markup.
 * What a character means at the start of a line (a heading, a list, a quote) is `escapeLineStart`'s job.
 */
export function escapeText(text: string): string {
  let out = '';
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    const ref = Object.hasOwn(TEXT_ENTITIES, ch) ? TEXT_ENTITIES[ch] : undefined;
    if (ref !== undefined) out += ref;
    else if (ch === ':' && text[k + 1] === '/') out += '&#58;';
    else if (ch === '.' && k >= 3 && text.slice(k - 3, k).toLowerCase() === 'www') out += '&#46;';
    else if (ch === '&' && (k + 1 === text.length || text[k + 1] === '#' || isNameStart(text.charCodeAt(k + 1)))) out += '&amp;';
    else out += ch;
  }
  return out;
}

/**
 * One line of markdown, made literal at its start: a line of page text must not become a heading,
 * a setext underline, a list item, a thematic break, a table row or a fence. Escapes the first
 * character when it is `#`, `=`, `+`, `-`, `|`, `:` or `>` (a quote flattened into inline text); a `*` or `_` that would start a list item or
 * a thematic break; the `.` or `)` after up to nine digits that would start an ordered list; and a
 * leading run of three tildes or backticks. Lines are trimmed before this, so no indent makes code.
 * A line that starts with a mark this converter writes (`**`, `_x`, `~~`) keeps its look.
 */
export function escapeLineStart(line: string): string {
  const c = line[0];
  if (c === undefined) return line;
  if (c === '#' || c === '=' || c === '+' || c === '-' || c === ':' || c === '>') return `\\${line}`;
  // A reference, not `\|`: a table cell escapes every `|` again, and `\\|` would end the cell.
  if (c === '|') return `&#124;${line.slice(1)}`;
  // Page text writes every tilde as a reference, so a run of three can only come from marks; escape it anyway.
  // A leading run of backticks is a code span this converter wrote (page backticks are references): its
  // closing run follows on the same line, so it cannot open a fence, and escaping it would break it.
  if (c === '~' && line[1] === '~' && line[2] === '~') return `\\${line}`;
  if (c === '*' || c === '_') {
    const next = line[1];
    let onlyMarks = true;
    for (const ch of line) if (ch !== c && ch !== ' ' && ch !== '\t') onlyMarks = false;
    if ((c === '*' && (next === undefined || next === ' ' || next === '\t')) || onlyMarks) return `\\${line}`;
    return line;
  }
  let k = 0;
  while (k < line.length && k < 10 && line.charCodeAt(k) >= 48 && line.charCodeAt(k) <= 57) k++;
  if (k > 0 && k <= 9 && (line[k] === '.' || line[k] === ')')) {
    const after = line[k + 1];
    if (after === undefined || after === ' ' || after === '\t') return `${line.slice(0, k)}\\${line.slice(k)}`;
  }
  return line;
}

/**
 * The output so far, made safe to have a link written right after it: a `!` just before `[` would
 * make the link an image, and a `\\` would escape its bracket. Either is written as a reference.
 * Page text never ends in either (`escapeText`), so this guards the converter's own pieces too, and
 * keeps the guarantee from resting on `escapeText` alone.
 */
export function beforeLink(text: string): string {
  const c = text[text.length - 1];
  if (c === '!') return `${text.slice(0, -1)}&#33;`;
  if (c === '\\') return `${text.slice(0, -1)}&#92;`;
  return text;
}

/** Throws when one piece of output is already over the output bound, so intermediate strings stay bounded too. */
const bounded = (text: string): string => {
  if (text.length > MAX_MARKDOWN_CHARS) malformed();
  return text;
};

/**
 * Code text inside a table cell, written as literal plain text: `escapeText`, plus `*` and `_` as
 * references so the code keeps its look. No code span or fence goes in a cell, so nothing in a cell
 * is kept raw, and the cell's `|` escape (a reference too) never meets a backslash from page text.
 */
const cellCode = (text: string) => escapeText(text).replaceAll('*', '&#42;').replaceAll('_', '&#95;');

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
    .replaceAll('\\', '%5C')
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('<', '%3C')
    .replaceAll('>', '%3E')
    .replaceAll('"', '%22')
    .replaceAll("'", '%27')
    .replaceAll('`', '%60');
}

/** A container open at some line of the converter's output: a quote, or a list item with its content indent. */
type Container = { quote: true } | { quote: false; width: number; ordered: boolean };

/**
 * The output invariant, checked on every page's finished markdown (`storageToMarkdown`): every
 * converter fence really opens and really closes. Returns a short reason when it does not, or
 * undefined. It reads the markdown the way a CommonMark parser tracks containers, but only for the
 * shapes this converter writes (`> ` quotes, `- ` and `N. ` list items, fences of three or more
 * backticks), and it is strict: anything outside those shapes is a failure, never a guess.
 *
 * - A line that opens a fence (after its container prefix is set aside) is the first content of a
 *   container opened on that line, or follows a blank line in the same container. So no paragraph
 *   can take the fence in as text.
 * - Every line up to the closer carries the fence's full container prefix (a quote's `>`, an item's
 *   indent, or a blank line inside an item), and the closer (a backtick run at least as long, on its
 *   own) exists at that prefix before the end. So the code can never spill out of its container.
 * - A list that is not a sibling item of the list just above it starts after a blank line or as the
 *   first content of a container opened on the same line, and no item is empty. So a list cannot be
 *   left as paragraph text (CommonMark: an ordered list may interrupt a paragraph only when it starts
 *   at 1 with a non-empty item), which is how a fence below it would stop being a fence.
 * - No line is a lazy continuation (a non-blank line that leaves a container without a blank line
 *   or a new container), and no content line starts with a space or tab once its prefix is set aside.
 */
export function fenceProblem(markdown: string): string | undefined {
  const lines = markdown.split('\n');
  let stack: Container[] = [];
  let prevBlank = true;
  let open: { depth: number; run: number } | undefined;
  for (let n = 0; n < lines.length; n++) {
    const at = `line ${n + 1}`;
    let rest = lines[n]!;
    const limit = open ? open.depth : stack.length;
    let matched = 0;
    for (; matched < limit; matched++) {
      const box = stack[matched]!;
      if (box.quote) {
        if (rest[0] !== '>') break;
        rest = rest.slice(rest[1] === ' ' ? 2 : 1);
      } else if (!rest.trim()) rest = '';
      else if (rest.startsWith(' '.repeat(box.width))) rest = rest.slice(box.width);
      else break;
    }
    if (open) {
      if (matched < open.depth) return `${at}: code leaves its container before the fence closes`;
      const run = /^(`+)[ \t]*$/.exec(rest)?.[1];
      if (run && run.length >= open.run) {
        open = undefined;
        prevBlank = false;
      }
      continue;
    }
    if (!rest.trim()) {
      stack = stack.slice(0, matched);
      prevBlank = true;
      continue;
    }
    const closed = stack.slice(matched);
    stack = stack.slice(0, matched);
    let opened = 0;
    for (;;) {
      if (rest[0] === '>') {
        stack.push({ quote: true });
        rest = rest.slice(rest[1] === ' ' ? 2 : 1);
        opened++;
        continue;
      }
      const m = /^(-|[0-9]{1,9}\.)(?: |$)/.exec(rest);
      if (!m) break;
      if (!rest.slice(m[0].length).trim()) return `${at}: an empty list item`;
      const ordered = m[1] !== '-';
      const first = closed[0];
      const sibling = opened === 0 && first !== undefined && !first.quote && first.ordered === ordered;
      if (!(opened > 0 || prevBlank || sibling)) return `${at}: a list that does not follow a blank line`;
      stack.push({ quote: false, width: m[0].length, ordered });
      rest = rest.slice(m[0].length);
      opened++;
    }
    if (opened === 0 && closed.length && !prevBlank) return `${at}: a lazy continuation line`;
    if (rest[0] === ' ' || rest[0] === '\t') return `${at}: content indented past its container`;
    const fenceRun = /^(`{3,})[^`]*$/.exec(rest)?.[1];
    if (fenceRun) {
      if (!(opened > 0 || prevBlank)) return `${at}: a fence that does not follow a blank line`;
      open = { depth: stack.length, run: fenceRun.length };
    }
    prevBlank = false;
  }
  return open ? 'a fence that never closes' : undefined;
}

class Renderer {
  partial = false;
  /** More than zero while rendering a link's text: no code span and no link goes inside a link. */
  inLink = 0;
  /**
   * More than zero while rendering a table cell: code (inline, `pre`, code macros) is written as
   * escaped plain text (`cellCode`), never as a code span or fence, so every character in a cell has
   * passed through `escapeText` and the cell can escape `|` as `&#124;` with no backslash interplay.
   */
  inCell = 0;

  /**
   * More than zero while a block is flattened onto one line (a block inside inline text, a task
   * body): a `pre` or code macro there is written as inline code (`inlineCode`), never as a fence
   * that `oneLine` would turn into a code span holding raw text.
   */
  inFlat = 0;

  /**
   * Code written inline. A code span keeps its text raw, so it is used only for text with none of
   * `|`, `<`, `>`, `&` or a line break: a span can then never carry a character that a table's cell
   * split or an HTML parser could act on, whatever line it lands on. Anything else (and all code in a
   * table cell or link text) is escaped plain text. Raw code text otherwise appears only inside a
   * fenced code block on its own lines (`codeBlock`).
   */
  inlineCode(text: string): string {
    if (this.inCell || /[|<>&\n]/.test(text)) return cellCode(text);
    if (this.inLink) return escapeText(text);
    return codeSpan(text);
  }

  /** The parameter of a macro by name, as plain text. */
  param(macro: El, name: string): string | undefined {
    const p = childEls(macro, 'ac:parameter').find((c) => c.attrs.get('ac:name') === name);
    return p ? oneLine(collapse(rawText(p))) : undefined;
  }

  inline(nodes: Node[]): string {
    // Pieces in an array, looked at only at their ends, so joining stays linear in the output.
    const pieces: string[] = [];
    let size = 0;
    /** The last `n` characters written so far (n is at most 3; every kept piece holds at least one). */
    const tail = (n: number) => {
      let t = '';
      for (let k = pieces.length - 1; k >= 0 && t.length < n; k--) t = pieces[k]! + t;
      return t.slice(-n);
    };
    for (const node of nodes) {
      let piece = this.inlineNode(node);
      if (!piece) continue;
      const last = pieces.length ? pieces[pieces.length - 1]! : '';
      // Two code spans side by side would merge their backtick runs, so the first never closes and
      // the second's text is read as markup: keep a space between pieces that meet on backticks.
      if (last.endsWith('`') && piece.startsWith('`')) piece = ` ${piece}`;
      // A link (the only piece that starts with `[`: page brackets are references) must not follow `!` or `\\`.
      if (last && piece.startsWith('[')) {
        const safe = beforeLink(last);
        size += safe.length - last.length;
        pieces[pieces.length - 1] = safe;
      }
      // A bare URL split across two text pieces (`https:` then `//x`, `ww` then `w.x`) is broken the
      // way escapeText breaks one inside a single piece. Only page text starts with `/` or `w`/`.`.
      if (last.endsWith(':') && piece.startsWith('/')) pieces[pieces.length - 1] = `${last.slice(0, -1)}&#58;`;
      for (let p = 0; p < 3 && p < piece.length; p++) {
        if (piece[p] !== '.') continue;
        if ((tail(3 - p) + piece.slice(0, p)).toLowerCase() === 'www') piece = `${piece.slice(0, p)}&#46;${piece.slice(p + 1)}`;
        break;
      }
      size += piece.length;
      if (size > MAX_MARKDOWN_CHARS) malformed();
      pieces.push(piece);
    }
    return bounded(pieces.join(''));
  }

  inlineNode(node: Node): string {
    if (!isEl(node)) return escapeText(collapse(node));
    const t = node.tag;
    // A block inside inline text (a list in a table cell, say) keeps its text on one line.
    if (BLOCK_TAGS.has(t) || /^h[1-6]$/.test(t)) {
      this.inFlat++;
      const text = oneLine(this.block(node));
      this.inFlat--;
      return ` ${text} `;
    }
    if (Object.hasOwn(MARKS, t)) {
      const inner = this.inline(node.children);
      const m = MARKS[t]!;
      const text = inner.trim();
      if (!text) return inner;
      // Page text writes `~` as a reference, so a tilde here is a strike mark already (a nested strike).
      // Another mark around it would build a run of three or more, which can open a fence: keep the text without it.
      if (m === '~~' && (text.startsWith('~') || text.endsWith('~'))) return text;
      return `${m}${text}${m}`;
    }
    if (PLAIN_INLINE.has(t)) return this.inline(node.children);
    if (t === 'code') {
      const code = oneLine(collapse(rawText(node)));
      // Inside link text, code is kept as plain text: a code span there can stop a renderer from
      // reading the link at all (marked, with a multi-backtick span after other text), and the
      // destination left behind as a bare URL would run on into whatever follows it.
      // In a table cell, too: see `inCell`. Elsewhere, see `inlineCode`.
      return this.inlineCode(code);
    }
    if (t === 'br') return '\n';
    if (t === 'a') {
      // The text is already escaped by inline(), so it cannot close the brackets.
      this.inLink++;
      const text = oneLine(this.inline(node.children));
      this.inLink--;
      const href = safeHref(node.attrs.get('href'));
      // A link inside a link keeps only its text: markdown has no nested links, and the outer one would break.
      if (!href || this.inLink) return text;
      return `[${text || escapeText(href)}](${href})`;
    }
    if (t === 'ac:link') return this.acLink(node);
    if (t === 'ac:image') return escapeText('[image]');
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

  /**
   * A run of nodes as markdown blocks: inline pieces between blocks become paragraphs. Every two
   * blocks are separated by a blank line, in every container, with no exception: a list item's text
   * and the list nested under it too (that list is then loose, which only changes spacing). A block
   * whose extent is "until a blank line" (a paragraph, a table) therefore never reaches into the
   * block after it, and a nested list never depends on CommonMark's rules for when a list may
   * interrupt a paragraph (an ordered list may not unless it starts at 1 with a non-empty item).
   */
  blocks(nodes: Node[]): string {
    let joined = '';
    let count = 0;
    let run: Node[] = [];
    const push = (text: string) => {
      joined += count === 0 ? text : `\n\n${text}`;
      bounded(joined);
      count++;
    };
    const flush = () => {
      const text = this.inline(run).split('\n').map((l) => escapeLineStart(l.trim())).join('\n').trim();
      if (text) push(text);
      run = [];
    };
    for (const node of nodes) {
      if (isEl(node) && (BLOCK_TAGS.has(node.tag) || /^h[1-6]$/.test(node.tag))) {
        flush();
        const b = this.block(node);
        if (b.trim()) push(b);
      } else run.push(node);
    }
    flush();
    return bounded(joined);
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
        return this.inCell || this.inFlat ? this.inlineCode(oneLine(rawText(el))) : codeBlock(rawText(el));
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
          items.push(`- ${escapeLineStart(escapeText(collapse(child).trim()))}`);
        }
        continue;
      }
      if (child.tag !== 'li') this.partial = true;
      const body = this.blocks(child.children);
      // An item with nothing to show (empty, only whitespace or `<br/>`, only a dropped macro) is
      // dropped, never written as a bare marker: an empty item changes how the lines after it parse.
      // It held no text, so the page is still whole. Numbering counts the items that are written.
      if (!body.trim()) continue;
      k++;
      const marker = ordered ? `${k}. ` : '- ';
      items.push(indent(body, marker, ' '.repeat(marker.length)));
    }
    // An item that ends with a table is followed by a blank line, like a table anywhere else.
    let out = '';
    for (let n = 0; n < items.length; n++) out += n === 0 ? items[n] : `${endsWithTableRow(items[n - 1]!) ? '\n\n' : '\n'}${items[n]}`;
    return bounded(out);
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
        // Every `|` as a reference, not `\|`: with no code kept raw in a cell (`inCell`), no page
        // backslash can sit before it, and a reference has no backslash for a renderer to pair up.
        this.inCell++;
        const text = oneLine(this.blocks(cell.children));
        this.inCell--;
        cells.push(text.replaceAll('|', '&#124;'));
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
      // A task is one line: its body is flattened, so its code is inline code, never a fence.
      this.inFlat++;
      const text = body ? oneLine(this.blocks(body.children)) : '';
      this.inFlat--;
      // A task with no text is dropped, like an empty list item: no bare `- [ ]` line is written.
      if (!text) continue;
      items.push(`- [${done === 'complete' ? 'x' : ' '}] ${text}`);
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
      if (this.inCell || this.inFlat) return this.inlineCode(oneLine(body ? rawText(body) : ''));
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
  // Fail closed: a page whose output breaks the fence invariant is unreadable, never stored.
  if (fenceProblem(markdown) !== undefined) {
    throw new DocsSourceError('Confluence read failed: a page body could not be converted safely', 'doc');
  }
  return { markdown, partial: state.partial || r.partial };
}
