/**
 * Due dates: which open items have a day they must be finished by, how far away it is, and which
 * have slipped. Pure functions over the matrix; `lodestar due`, the report and the Observatory all
 * read from here so they agree on what "overdue" means.
 *
 * Days are whole UTC calendar days. An item due today has 0 days left and is not overdue until
 * the day ends.
 */
import type { Opportunity } from './schema.ts';

export const DAY_MS = 24 * 3600_000;
/** Open items due within this many days are `due-soon`. */
export const DEFAULT_SOON_DAYS = 3;

export type DueState = 'overdue' | 'due-soon' | 'on-track';

export interface DueItem {
  id: string;
  title: string;
  owner: string | null;
  due: string;
  /** Whole days until the due day; 0 = due today, negative = days overdue. */
  daysLeft: number;
  state: DueState;
  humanLed: boolean;
  milestone: string | null;
}

export interface MilestoneCountdown {
  name: string;
  date: string;
  daysLeft: number;
  /** Open items in this milestone that have a due date, soonest first. */
  items: DueItem[];
  /** Of those, the ones due after the milestone's own date: the plan no longer fits. */
  late: string[];
  /** Open items in this milestone with no due date. */
  undated: string[];
  done: number;
  open: number;
}

const isOpen = (o: Opportunity) => o.status !== 'done' && o.status !== 'rejected';

/** Whole UTC days from `now` to `day` (`YYYY-MM-DD`). 0 on the day itself, negative once it has passed. */
export function daysUntil(day: string, now: number): number {
  const today = Math.floor(now / DAY_MS);
  return Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY_MS) - today;
}

export function dueState(daysLeft: number, soonDays = DEFAULT_SOON_DAYS): DueState {
  return daysLeft < 0 ? 'overdue' : daysLeft <= soonDays ? 'due-soon' : 'on-track';
}

/** Open items that have a due date, soonest first (ties by id). Done and rejected items never slip. */
export function dueItems(opps: Opportunity[], now: number, { soonDays = DEFAULT_SOON_DAYS } = {}): DueItem[] {
  return opps
    .filter((o) => isOpen(o) && o.due)
    .map((o) => {
      const daysLeft = daysUntil(o.due!, now);
      return {
        id: o.id,
        title: o.title,
        owner: o.owner ?? null,
        due: o.due!,
        daysLeft,
        state: dueState(daysLeft, soonDays),
        humanLed: o.agent_mode === 'human-led',
        milestone: o.milestone ?? null,
      };
    })
    .sort((a, b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id));
}

/**
 * Selected `human-led` items with no due date. Agents can't pick these up, so without a date
 * nothing ever says they are late.
 */
export function undatedHumanLed(opps: Opportunity[]): Opportunity[] {
  return opps.filter((o) => o.status === 'selected' && o.agent_mode === 'human-led' && !o.due);
}

/**
 * One countdown per dated milestone (`milestones:` in lodestar.yaml, name -> day), soonest first.
 * Items belong to a milestone through their `milestone` field.
 */
export function milestoneCountdowns(opps: Opportunity[], milestones: Record<string, string>, now: number, opts: { soonDays?: number } = {}): MilestoneCountdown[] {
  return Object.entries(milestones)
    .map(([name, date]) => {
      const mine = opps.filter((o) => o.milestone === name && o.status !== 'rejected');
      const open = mine.filter(isOpen);
      const items = dueItems(open, now, opts);
      return {
        name,
        date,
        daysLeft: daysUntil(date, now),
        items,
        late: items.filter((i) => i.due > date).map((i) => i.id),
        undated: open.filter((o) => !o.due).map((o) => o.id),
        done: mine.length - open.length,
        open: open.length,
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

/** "in 5 days", "today", "3 days overdue". */
export function describeDays(daysLeft: number): string {
  if (daysLeft === 0) return 'today';
  const n = Math.abs(daysLeft);
  const unit = n === 1 ? 'day' : 'days';
  return daysLeft > 0 ? `in ${n} ${unit}` : `${n} ${unit} overdue`;
}
