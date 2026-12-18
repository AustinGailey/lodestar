/**
 * The heading: the direction a human sets for a project, so agents never wait for a selection
 * step (docs/autonomy.md, decision 0009). Where the `select` check is auto, a scored item that
 * fits the heading is pickable as if a human had selected it. No heading fits everything.
 *
 * Like the automation level, the repo's default lives in `lodestar.yaml` (`heading:`), and a human
 * can change course at any time with `lodestar heading set`, which records it on the bus. The
 * newest record from a human identity wins; `lodestar heading clear` goes back to the file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import YAML from 'yaml';
import { z } from 'zod';
import { BusConflict, transact, type BusView } from '../bus/bus.ts';
import { identityOf, requireHuman, RoleUnknown, type Agent } from '../bus/agents.ts';
import { stampOf } from '../bus/events.ts';
import { issueList, yamlErrorText } from '../untrusted.ts';
import { EFFORT_POINTS, OPP_ID, PILLARS, THEATERS, TYPES, theaterOf, type Opportunity } from './schema.ts';

const ids = z.array(z.string().regex(OPP_ID));

export const Heading = z.strictObject({
  /** The direction in the human's words, shown by `next` and in the reports. */
  note: z.string().min(1).optional(),
  pillars: z.array(z.enum(PILLARS)).min(1).optional(),
  theaters: z.array(z.enum(THEATERS)).min(1).optional(),
  types: z.array(z.enum(TYPES)).min(1).optional(),
  milestones: z.array(z.string().min(1)).min(1).optional(),
  /** Pinned items: picked first, in this order, whether or not they match the filters. */
  include: ids.optional(),
  /** Items the heading never picks. A human can still select one outright. */
  exclude: ids.optional(),
  /** Largest job the heading picks, in effort points. */
  max_effort: z.number().positive().max(EFFORT_POINTS.at(-1)!).optional(),
});
export type Heading = z.infer<typeof Heading>;

export interface CurrentHeading {
  heading: Heading;
  /** Where it came from: nothing set (open water), lodestar.yaml, a human's record on the bus, or a listed login's `heading:` line on GitHub (decision 0050). */
  source: 'none' | 'file' | 'bus' | 'github';
  setBy?: string;
  /** When a human set it on the bus. For a file heading, when lodestar.yaml last changed, if known. */
  setAt?: string;
}

/** Does the heading's course cover this item? Every filter that is given must match; pins are separate. */
export function fits(h: Heading, o: Opportunity): boolean {
  if (h.exclude?.includes(o.id)) return false;
  if (h.pillars && !h.pillars.includes(o.pillar)) return false;
  if (h.theaters && !h.theaters.includes(theaterOf(o))) return false;
  if (h.types && !h.types.includes(o.type)) return false;
  if (h.milestones && !(o.milestone && h.milestones.includes(o.milestone))) return false;
  if (h.max_effort !== undefined && (o.scores?.effort ?? Infinity) > h.max_effort) return false;
  return true;
}

export const pinned = (h: Heading, id: string) => !h.exclude?.includes(id) && (h.include?.includes(id) ?? false);

/** No filter and no pin: every ready item fits. */
export const isOpen = (h: Heading) => !h.pillars && !h.theaters && !h.types && !h.milestones && !h.include?.length && !h.exclude?.length && h.max_effort === undefined;

export const CONFIG_FILE = 'lodestar.yaml';

/** The repo's heading from lodestar.yaml (`heading:` key), or null if there isn't one. Throws when invalid. */
export function fileHeading(repo: string): Heading | null {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return null;
  let doc: { heading?: unknown } | null;
  try {
    doc = YAML.parse(readFileSync(file, 'utf8')) as { heading?: unknown } | null;
  } catch (e) {
    // The parser's own message runs over several lines and quotes the file.
    throw new Error(`${CONFIG_FILE}: invalid YAML: ${yamlErrorText(e)}`);
  }
  if (doc?.heading === undefined || doc.heading === null) return null;
  const parsed = Heading.safeParse(doc.heading);
  if (!parsed.success) throw new Error(`${CONFIG_FILE}: heading is invalid: ${issueList(parsed.error.issues)}`);
  return parsed.data;
}

/** A course change on the bus. `heading: null` clears earlier ones, back to lodestar.yaml. */
export interface HeadingRecord {
  heading: Heading | null;
  by: string;
  at: string;
}

const recordDir = 'heading';

/** Heading records written by a human identity, oldest first. Anything else is ignored. */
export function listHeadings(view: BusView, humans: Set<string>): HeadingRecord[] {
  const out: HeadingRecord[] = [];
  for (const path of view.list(recordDir)) {
    try {
      const raw = view.readJson<HeadingRecord>(path);
      if (!raw || typeof raw.by !== 'string' || typeof raw.at !== 'string' || !humans.has(raw.by)) continue;
      if (raw.heading === null) out.push({ heading: null, by: raw.by, at: raw.at });
      else {
        const h = Heading.safeParse(raw.heading);
        if (h.success) out.push({ heading: h.data, by: raw.by, at: raw.at });
      }
    } catch (e) {
      // An author whose role cannot be read may be a human: the heading is not answered (decision 0048).
      if (e instanceof RoleUnknown) throw e;
      // a malformed record never changes the heading
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** Effective heading: the newest human record on the bus, else lodestar.yaml, else open water. */
export function currentHeading(repo: string, view: BusView | null, humans: Set<string>): CurrentHeading {
  const latest = view ? listHeadings(view, humans).at(-1) : undefined;
  if (latest?.heading) return { heading: latest.heading, source: 'bus', setBy: latest.by, setAt: latest.at };
  const file = fileHeading(repo);
  return file ? { heading: file, source: 'file' } : { heading: {}, source: 'none' };
}

/** Record a new heading on the bus (`null` clears it). Only a human identity sets the course. */
export function setHeading(repo: string, agent: Agent, heading: Heading | null): HeadingRecord {
  if (agent.role !== 'human') throw new BusConflict('only a human can set the heading');
  const at = new Date().toISOString();
  const record: HeadingRecord = { heading: heading === null ? null : Heading.parse(heading), by: agent.id, at };
  const path = `${recordDir}/${stampOf(at)}-${agent.id}-${randomBytes(2).toString('hex')}.json`;
  transact(repo, `heading: ${heading === null ? 'cleared' : 'set'} by ${agent.id}`, identityOf(agent), (view) => {
    requireHuman(view, agent, 'set the heading');
    return [{ path, content: JSON.stringify(record, null, 2) + '\n' }];
  });
  return record;
}

/** Include and exclude ids that are not in the matrix (what `validate` reports). */
export function unknownIds(h: Heading, known: Iterable<string>): string[] {
  const have = new Set(known);
  return [...new Set([...(h.include ?? []), ...(h.exclude ?? [])])].filter((id) => !have.has(id));
}

/** One line: the course, and who set it. */
export function describeHeading(c: CurrentHeading): string {
  const h = c.heading;
  const parts = [
    h.pillars && `pillars ${h.pillars.join(', ')}`,
    h.theaters && `theaters ${h.theaters.join(', ')}`,
    h.types && `types ${h.types.join(', ')}`,
    h.milestones && `milestones ${h.milestones.join(', ')}`,
    h.max_effort !== undefined && `effort up to ${h.max_effort}`,
    h.include?.length && `first ${h.include.join(', ')}`,
    h.exclude?.length && `never ${h.exclude.join(', ')}`,
  ].filter(Boolean);
  const course = parts.length ? parts.join('; ') : 'open water: every ready item fits';
  const origin = c.source === 'bus' ? `set by ${c.setBy} at ${c.setAt}` : c.source === 'github' ? `set on GitHub by ${c.setBy} at ${c.setAt}` : c.source === 'file' ? `from ${CONFIG_FILE}${c.setAt ? `, last changed ${c.setAt}` : ''}` : 'none set';
  return `heading: ${h.note ? `"${h.note}" · ` : ''}${course} (${origin})`;
}
