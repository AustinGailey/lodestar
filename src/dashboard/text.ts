/**
 * The one path every matrix, sprint or bus string takes into the Matrix dashboard page:
 * `clean()` then `esc()`, applied by the `html` template tag to every value it is given. The page
 * and its SVG are built only with that tag, so a string cannot reach the output any other way.
 */

/** Longest run of text the page shows for one value. */
export const TEXT_MAX = 300;

/**
 * Text fit to show: zero-width characters and direction overrides removed, control characters
 * turned into spaces, whitespace collapsed to single spaces, trimmed, and cut at `max` characters.
 */
export function clean(text: string, max = TEXT_MAX): string {
  const s = text
    .normalize('NFC')
    // Invisible format characters (zero-width, direction marks and overrides, soft hyphen) go without a trace;
    // control characters and line separators become a space.
    .replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]+/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '\u2026' : s;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Safe as HTML text, as a quoted attribute value, and as SVG text. */
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);
}

/** An id reduced to what an `id=` or `#anchor` may hold. */
export function anchorId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '');
}

/** Markup that is already safe: made by the `html` tag, or the page's own constant stylesheet. */
export class Safe {
  constructor(readonly markup: string) {}
}

export type Value = Safe | string | number | null | undefined | false | Value[];

function put(v: Value): string {
  if (v instanceof Safe) return v.markup;
  if (Array.isArray(v)) return v.map(put).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(clean(String(v)));
}

/**
 * Template tag: the literal parts are markup, every `${value}` is data and is cleaned and escaped,
 * unless it is itself the result of this tag (or a list of them).
 */
export function html(parts: TemplateStringsArray, ...values: Value[]): Safe {
  let out = parts[0]!;
  values.forEach((v, i) => {
    out += put(v) + parts[i + 1]!;
  });
  return new Safe(out);
}

/**
 * Path data made by the page's own layout code (numbers and path commands only). It is not text, so
 * it must not be cut to `TEXT_MAX`: a cut path draws a broken arrow. Anything else is refused.
 */
export function pathData(d: string): Safe {
  if (!/^[MLHVCQSTAZmlhvcqstaz0-9 .,\-]*$/.test(d)) throw new Error('dashboard: path data may hold only path commands and numbers');
  return new Safe(d);
}
