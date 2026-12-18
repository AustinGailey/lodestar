/**
 * How `lodestar inbox` and `lodestar thread` put a message on a terminal.
 *
 * Any agent can write a message, so its body and its front matter are someone else's bytes.
 * A terminal acts on some of them: ESC starts a control sequence (move the cursor, erase a line,
 * an OSC 8 link, a window title), BEL rings, CR returns to the start of the line, C1 controls such
 * as U+0085 and U+009B act like ESC sequences on terminals that honour them, and bidi overrides
 * reorder what follows, and invisible characters (tag characters, variation selectors, fillers)
 * hide text from a human that a model reading the same output still receives. Every such character is shown as a visible token instead of being sent.
 * Line feeds and tabs in a body are kept.
 *
 * The body is framed: a start line, every body line behind a `│` gutter, and an end line naming
 * the message. Tool lines start at column 0 (`── id`) or with `from`, so no body line can pass for
 * one. With a known terminal width, every line is made to fit (tool lines cut, body lines wrapped
 * behind the gutter), so that the terminal's own wrapping cannot bring sender text out to column 0.
 */

import type { Message } from './messages.ts';
import { hidden } from '../untrusted.ts';

/** The gutter in front of every body line. */
export const GUTTER = '   │ ';

const hex = (c: string) => c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');

/** One character as a token a reader can see: a control picture for C0 and DEL, `<U+XXXX>` for the rest. */
function token(c: string): string {
  const n = c.codePointAt(0)!;
  if (n < 0x20) return String.fromCodePoint(0x2400 + n); // ␀ … ␟ (ESC is ␛, BEL ␇, CR ␍)
  if (n === 0x7f) return '\u2421'; // ␡
  return `<U+${hex(c)}>`;
}

/**
 * Text with every control and hidden character (as `src/untrusted.ts` defines it: controls, bidi,
 * format and tag characters, variation selectors, invisible fillers, lone surrogates) shown as a
 * token. `keep` lists the characters left as they are (a body keeps "\n" and "\t"; a header field
 * keeps none). CRLF line ends count as a line feed when "\n" is kept, so a file saved on Windows
 * reads normally.
 */
export function visible(text: string, keep = ''): string {
  const s = keep.includes('\n') ? text.replace(/\r\n/g, '\n') : text;
  let out = '';
  for (const c of s) out += keep.includes(c) || !hidden(c.codePointAt(0)!) ? c : token(c);
  return out;
}

/** Columns a character takes, rounded up: anything from U+1100 on counts as two, so wrapping never comes out short. */
const cols = (c: string) => (c === '\t' ? 8 : c.codePointAt(0)! >= 0x1100 ? 2 : 1);

/** A line cut into pieces of at most `width` columns (by the conservative count above). */
function wrap(line: string, width: number): string[] {
  if (width < 1) return [line];
  const out: string[] = [];
  let cur = '';
  let used = 0;
  for (const c of line) {
    const w = cols(c);
    if (used + w > width && cur) {
      out.push(cur);
      cur = '';
      used = 0;
    }
    cur += c;
    used += w;
  }
  out.push(cur);
  return out;
}

/** Longest header field shown, so that one field cannot bury the rest of its line. */
export const FIELD_MAX = 80;

/** Recipients named on the `from` line; the rest are counted ("and 4 more"). */
export const TO_SHOWN = 3;

/** Longest tool line (`── id`, `from`, `end of`) when no terminal width is known. */
export const LINE_MAX = 160;

/**
 * One value from a record (an id, a note, a branch name), for a line this code words: one line,
 * every hidden character as a token (a line feed as `␊`), and at most `max` characters, ending in
 * `…` when cut. The rule for a field in decision 0074; `inbox`, `status`, `rank`, `review status`
 * and a post's first line all show record fields this way.
 */
export function fieldText(value: unknown, max = FIELD_MAX): string {
  const shown = [...visible(String(value ?? ''))];
  return shown.length > max ? shown.slice(0, max - 1).join('') + '\u2026' : shown.join('');
}

/** Columns a string takes, by the same conservative count. */
const width = (s: string) => [...s].reduce((n, c) => n + cols(c), 0);

/** A line cut to at most `max` columns (conservative count), ending in `…` when cut. */
function cut(line: string, max: number): string {
  if (width(line) <= max) return line;
  let out = '';
  let used = 0;
  for (const c of line) {
    if (used + cols(c) > max - 2) break; // the … counts as two
    out += c;
    used += cols(c);
  }
  return out + '\u2026';
}

export interface RenderOptions {
  /** How long ago the message was sent, already worded ("5m ago"). */
  when?: string;
  /** The terminal's width in columns, when output goes to one; every printed line is made to fit. */
  columns?: number;
}

/**
 * Text someone else wrote (a message body, a post body) as printed lines, every one behind the
 * gutter: hidden characters shown as tokens, and with a known terminal width each line wrapped
 * behind the gutter, so the text never reaches column 0 and no line of it can pass for a line the
 * tool prints itself.
 */
export function bodyLines(text: unknown, columns?: number): string[] {
  const room = columns ? Math.max(columns - width(GUTTER) - 1, 1) : 0;
  const out: string[] = [];
  for (const line of visible(String(text ?? ''), '\n\t').split('\n')) {
    for (const piece of room ? wrap(line, room) : [line]) out.push((GUTTER + piece).trimEnd());
  }
  return out;
}

/**
 * A message as the lines `inbox` and `thread` print, safe to write to a terminal. No printed line
 * is wider than the terminal (one column spare), so the terminal never wraps one and sender text
 * never reaches column 0: tool lines are cut, body lines wrap behind the gutter. Without a known
 * width, tool lines are cut at `LINE_MAX` and body lines are left whole, one printed line each.
 */
export function renderMessage(m: Message, o: RenderOptions = {}): string {
  const field = (v: unknown) => fieldText(v);
  const names = Array.isArray(m.to) ? m.to : [m.to];
  const more = names.length - TO_SHOWN;
  const to = names.slice(0, TO_SHOWN).map(field).join(', ') + (more > 0 ? ` and ${more} more` : '');
  const meta = [m.kind, m.opp, m.replyTo ? `re ${m.replyTo}` : ''].filter(Boolean).map(field).join(' · ');
  const id = field(m.id);
  const max = o.columns ? Math.max(o.columns - 1, 1) : LINE_MAX;
  const tool = (line: string) => cut(line, max);
  const lines = [tool(`── ${id}`), tool(`   from ${field(m.from)} → ${to}  [${meta}]${o.when ? `  ${visible(o.when)}` : ''}`), tool('   ┌ message body')];
  lines.push(...bodyLines(m.body, o.columns));
  lines.push(tool(`   └ end of ${id}`), '');
  return lines.join('\n');
}
