/**
 * The countdown `lodestar due` prints: dated milestones, open items by due day, and selected
 * human-led items nobody has dated. Pure: built from the matrix and the milestones map, so the
 * CLI only loads files and prints.
 */
import { DEFAULT_SOON_DAYS, describeDays, dueItems, milestoneCountdowns, undatedHumanLed, type DueItem, type MilestoneCountdown } from './due.ts';
import type { Opportunity } from './schema.ts';

export interface Countdown {
  /** The UTC day the countdown was taken on. */
  today: string;
  soonDays: number;
  milestones: MilestoneCountdown[];
  /** Open items with a due date, soonest first. */
  items: DueItem[];
  /** Selected human-led items with no due date. */
  undated: { id: string; title: string; owner: string | null }[];
}

export function buildCountdown(opps: Opportunity[], milestones: Record<string, string>, now: number, { soonDays = DEFAULT_SOON_DAYS } = {}): Countdown {
  return {
    today: new Date(now).toISOString().slice(0, 10),
    soonDays,
    milestones: milestoneCountdowns(opps, milestones, now, { soonDays }),
    items: dueItems(opps, now, { soonDays }),
    undated: undatedHumanLed(opps).map((o) => ({ id: o.id, title: o.title, owner: o.owner ?? null })),
  };
}

/**
 * Why `lodestar due --check` should fail: an open item is past its day, one is due after its own
 * milestone, or a milestone's day has passed while it still has open items with no due date.
 * Empty means the plan still fits. An undated item fails nothing until its milestone has passed:
 * whether to date it is a human's call, but a missed milestone is a slip whatever the dates say.
 * (A dated open item in a passed milestone is already overdue or due after it.)
 */
export function checkCountdown(c: Countdown): string[] {
  return [
    ...c.items.filter((i) => i.state === 'overdue').map((i) => `${i.id} is ${describeDays(i.daysLeft)} (due ${i.due}${i.owner ? `, owner ${i.owner}` : ''})`),
    ...c.milestones.flatMap((m) => m.late.map((id) => `${id} is due ${m.items.find((i) => i.id === id)!.due}, after ${m.name} (${m.date})`)),
    ...c.milestones
      .filter((m) => m.daysLeft < 0 && m.undated.length)
      .map((m) => `${m.name} (${m.date}) is ${describeDays(m.daysLeft)} with ${m.undated.join(', ')} still open and undated`),
  ];
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

/** "launch: 2027-01-04, in 21 days; 3 open, 1 done; OPP-0003 due after the milestone; OPP-0004 has no date" */
export function milestoneLine(m: MilestoneCountdown): string {
  const some = (ids: string[], one: string, many = one) => (ids.length ? [`${ids.join(', ')} ${ids.length === 1 ? one : many}`] : []);
  return [
    `${m.name}: ${m.date}, ${describeDays(m.daysLeft)}`,
    `${m.open} open, ${m.done} done`,
    ...some(m.late, 'due after the milestone'),
    ...some(m.undated, 'has no date', 'have no date'),
  ].join('; ');
}

/** Plain text for the terminal. Sections with nothing in them are left out. */
export function renderCountdown(c: Countdown): string {
  const out: string[] = [];
  if (c.milestones.length) out.push(['MILESTONES', ...c.milestones.map((m) => `  ${milestoneLine(m)}`)].join('\n'));
  out.push(
    c.items.length
      ? `DUE (today is ${c.today}; due soon = within ${c.soonDays} day${c.soonDays === 1 ? '' : 's'})\n` +
          table([['ID', 'DUE', 'LEFT', 'STATE', 'OWNER', 'TITLE'], ...c.items.map((i) => [i.id, i.due, describeDays(i.daysLeft), i.state, i.owner ?? '-', i.title + (i.humanLed ? ' [human-led]' : '')])])
      : 'No open item has a due date.',
  );
  if (c.undated.length) out.push(['No date yet (human-led, selected)', ...c.undated.map((u) => `  ${u.id}  ${u.title}${u.owner ? ` (owner ${u.owner})` : ''}`)].join('\n'));
  return out.join('\n\n') + '\n';
}

