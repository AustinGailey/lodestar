/**
 * How `lodestar inbox` and `lodestar thread` put a message on a terminal.
 *
 * Any agent can write a message, so its body and its front matter are someone else's bytes.
 * A terminal acts on some of them: ESC starts a control sequence (move the cursor, erase a line,
 * an OSC 8 link, a window title), BEL rings, CR returns to the start of the line, C1 controls such
 * as U+0085 and U+009B act like ESC sequences on terminals that honour them, and bidi overrides
 * reorder what follows. Every such character is shown as a visible token instead of being sent.
 * Line feeds and tabs in a body are kept.
 *
 * The body is framed: a start line, every body line behind a `│` gutter, and an end line naming
 * the message. Tool lines start at column 0 (`── id`) or with `from`, so no body line can pass for
 * one. With a known terminal width, long body lines are wrapped here, gutter included, so that the
 * terminal's own wrapping cannot bring body text out to column 0 either.
 */

import type { Message } from './messages.ts';

/** The gutter in front of every body line. */
export const GUTTER = '   │ ';

/** C0 controls (other than the ones a caller keeps), DEL, C1 controls. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
/**
 * Invisible format characters that change how text around them is shown: bidi embeddings, overrides,
 * isolates and marks, zero-width characters, line and paragraph separators, the byte order mark,
 * interlinear annotation marks.
 */
const FORMAT = /[\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

const hex = (c: string) => c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');

/** One character as a token a reader can see: a control picture for C0 and DEL, `<U+XXXX>` for the rest. */
function token(c: string): string {
  const n = c.codePointAt(0)!;
  if (n < 0x20) return String.fromCodePoint(0x2400 + n); // ␀ … ␟ (ESC is ␛, BEL ␇, CR ␍)
  if (n === 0x7f) return '\u2421'; // ␡
  return `<U+${hex(c)}>`;
}

/**
 * Text with every control and invisible format character shown as a token. `keep` lists the
 * characters left as they are (a body keeps "\n" and "\t"; a header field keeps none).
 * CRLF line ends count as a line feed when "\n" is kept, so a file saved on Windows reads normally.
 */
export function visible(text: string, keep = ''): string {
  const s = keep.includes('\n') ? text.replace(/\r\n/g, '\n') : text;
  const swap = (c: string) => (keep.includes(c) ? c : token(c));
  return s.replace(CONTROL, swap).replace(FORMAT, swap);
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

/** Longest header field shown, so that a long one cannot wrap onto a line of its own. */
export const FIELD_MAX = 80;

const short = (s: string) => ([...s].length > FIELD_MAX ? [...s].slice(0, FIELD_MAX - 1).join('') + '\u2026' : s);

export interface RenderOptions {
  /** How long ago the message was sent, already worded ("5m ago"). */
  when?: string;
  /** The terminal's width in columns, when output goes to one; body lines are wrapped to fit. */
  columns?: number;
}

/** A message as the lines `inbox` and `thread` print, safe to write to a terminal. */
export function renderMessage(m: Message, o: RenderOptions = {}): string {
  const field = (v: unknown) => short(visible(String(v ?? '')));
  const to = Array.isArray(m.to) ? m.to.map(field).join(', ') : field(m.to);
  const meta = [m.kind, m.opp, m.replyTo ? `re ${m.replyTo}` : ''].filter(Boolean).map(field).join(' · ');
  const id = field(m.id);
  const lines = [`── ${id}`, `   from ${field(m.from)} → ${to}  [${meta}]${o.when ? `  ${visible(o.when)}` : ''}`, '   ┌ message body'];
  const room = o.columns ? Math.max(o.columns - GUTTER.length - 1, 20) : 0;
  const body = visible(String(m.body ?? ''), '\n\t');
  for (const line of body.split('\n')) {
    for (const piece of room ? wrap(line, room) : [line]) lines.push((GUTTER + piece).trimEnd());
  }
  lines.push(`   └ end of ${id}`, '');
  return lines.join('\n');
}
