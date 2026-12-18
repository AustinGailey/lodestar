/**
 * Text from a hand-written file (a YAML key, a value, a file name, a bus path) printed in an error
 * line. Such text may hold terminal escapes, line breaks, direction overrides or invisible
 * characters, or be long enough to bury the rest of the output. `validate` prints its errors to a
 * terminal and to CI logs, so every such piece is rendered here first: printable, one line,
 * bounded, with anything that is not shown as itself written as an escape.
 */
import type { core } from 'zod';

/**
 * Characters that are invisible or change how the text around them is shown, beyond the
 * hand-listed ranges below: every format character (`\p{Cf}`: bidi controls, zero-width
 * characters, tag characters, Arabic and Syriac marks, musical and shorthand format controls),
 * line and paragraph separators, variation selectors (FE00-FE0F, E0100-E01EF), Mongolian free
 * variation selectors, the combining grapheme joiner and the Hangul fillers. Variation selectors
 * also style emoji (U+2764 U+FE0F); showing them as escapes costs a little readability and closes
 * a way to hide data in text that looks plain.
 */
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;

/**
 * One code point that a terminal or a log would not show as itself: controls, bidi, invisibles,
 * lone surrogates. The one predicate for "hidden" text: `validate`'s error lines and the bus
 * message printer (`src/bus/render.ts`) both use it.
 */
export function hidden(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0xad ||
    cp === 0x061c ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    INVISIBLE.test(String.fromCodePoint(cp))
  );
}

const SHORT: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

function escapeChar(ch: string): string {
  const cp = ch.codePointAt(0)!;
  if (SHORT[ch]) return SHORT[ch];
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
}

/** `text` cut to `max` code points; `cut` says how long it was when it was cut. */
function bound(text: string, max: number): { chars: string[]; cut: number | null } {
  const chars = [...text];
  return chars.length > max ? { chars: chars.slice(0, max), cut: chars.length } : { chars, cut: null };
}

/**
 * A value as a JSON-style quoted string: `"titel"`. Quotes and backslashes are escaped, and so is
 * every hidden character, so the quoted text is unambiguous. Longer than `max`: cut, and said so.
 */
export function quoted(value: unknown, max = 60): string {
  const { chars, cut } = bound(String(value), max);
  const body = chars.map((ch) => (ch === '"' || ch === '\\' ? `\\${ch}` : hidden(ch.codePointAt(0)!) ? escapeChar(ch) : ch)).join('');
  return `"${body}"${cut === null ? '' : ` (cut, ${cut} characters)`}`;
}

/** Printable ASCII with no space, quote or backslash: shown as it is. Anything else is quoted. */
const PLAIN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

/** A name (a file, a bus path) as it is when it is plain, quoted otherwise. */
export function nameText(text: string, max = 120): string {
  return PLAIN.test(text) && text.length <= max ? text : quoted(text, max);
}

/** A schema issue's path, `scores.value`. A key that is not a plain word is quoted, so a key cannot pose as a path. */
export function pathText(path: readonly PropertyKey[]): string {
  if (!path.length) return '(root)';
  return path.map((p) => (typeof p === 'number' ? String(p) : typeof p === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(p) ? p : quoted(String(p), 40))).join('.');
}

const KEYS_SHOWN = 5;

/**
 * A schema issue's message. An unknown key is the file's own text, so it is quoted and bounded
 * (`unknown key "titel"`); any other message comes from the schema and is kept.
 */
export function issueText(issue: core.$ZodIssue): string {
  if (issue.code === 'unrecognized_keys') {
    const keys = issue.keys.slice(0, KEYS_SHOWN).map((k) => quoted(k, 40));
    const more = issue.keys.length - keys.length;
    return `unknown key${issue.keys.length > 1 ? 's' : ''} ${keys.join(', ')}${more ? ` and ${more} more` : ''}`;
  }
  return issue.message;
}

/** `where: path: message` for one schema issue. */
export const issueLine = (where: string, issue: core.$ZodIssue): string => `${where}: ${pathText(issue.path)}: ${issueText(issue)}`;

/**
 * Several schema issues on one line, `path: message; path: message`, for a message that puts them
 * after its own prefix (`the selected item would be invalid: ...`). Each path and message is
 * rendered as in `issueLine`, and the whole goes through `safeLine`, so it stays one bounded line.
 */
export const issueList = (issues: readonly core.$ZodIssue[]): string => safeLine(issues.map((i) => `${pathText(i.path)}: ${issueText(i)}`).join('; '));

/**
 * A whole error line, as the last guard before it is printed: hidden characters written as
 * escapes (a line break as `\n`, so one error stays one line) and the line cut at `max`. Plain
 * text, the usual case, passes unchanged.
 */
export function safeLine(line: string, max = 1000): string {
  const { chars, cut } = bound(line, max);
  const body = chars.map((ch) => (hidden(ch.codePointAt(0)!) ? escapeChar(ch) : ch)).join('');
  return cut === null ? body : `${body} ... (cut, ${cut} characters)`;
}

/**
 * A YAML parse error as error-line text: its first line only (the rest quotes the file), shown
 * through `safeLine` and bounded. The first line can still hold the file's own text, such as an
 * unresolved alias name.
 */
export const yamlErrorText = (e: unknown): string => safeLine(String(e instanceof Error ? e.message : e).split('\n')[0]!, 200);

/** Loader error lines, each through `safeLine`, for a message that lists them indented one per line. */
export const errorLines = (errors: readonly string[]): string => errors.map((e) => safeLine(e)).join('\n  ');
