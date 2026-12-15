import { z } from 'zod';
import { DEP_REF } from './ids.ts';

export const OPP_ID = /^OPP-\d{4}$/;

export const TYPES = ['build', 'automation', 'skill', 'data-feed', 'access-request'] as const;
export const PILLARS = [
  'existing-systems', // red:    Discovery Tool
  'agility-accessibility', // yellow: Skill Builder
  'risks-opportunities', // green:  Opportunity Matrix
  'golden-path', // blue:   Automation Builder
  'security-stability', // purple: Automation Platform
  'governance', // AI governance, cross-cutting
] as const;
/**
 * Where an item's work lands on the Observatory: the business, the Lodestar platform itself, the
 * communities, or social posting. Optional on each opportunity; absent means `platform`.
 */
export const THEATERS = ['business', 'platform', 'communities', 'social'] as const;
export type Theater = (typeof THEATERS)[number];
/** `in-progress` is never written here: it is derived from live claims on the bus. */
export const STATUSES = ['candidate', 'scored', 'selected', 'done', 'rejected'] as const;
export const AGENT_MODES = ['autonomous', 'agent+review', 'human-led'] as const;
export const EFFORT_POINTS = [1, 2, 3, 5, 8, 13, 20] as const;

/** A calendar day, `YYYY-MM-DD`. Due dates are whole days: an item is on time through the end of its day (UTC). */
export const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const day = z
  .string()
  .regex(DAY, 'must be a date like 2027-01-04')
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d, 'is not a real calendar date');

const rating = z.number().int().min(1).max(10);
const effort = z.union(EFFORT_POINTS.map((p) => z.literal(p)) as [z.ZodLiteral<1>, ...z.ZodLiteral<number>[]]);

export const Scores = z.strictObject({
  value: rating,
  time_criticality: rating,
  risk_reduction: rating,
  feasibility: rating,
  effort,
  toil_hours_per_week: z.number().min(0).default(0),
});

export const Opportunity = z
  .strictObject({
    id: z.string().regex(OPP_ID),
    title: z.string().min(3),
    type: z.enum(TYPES),
    pillar: z.enum(PILLARS),
    milestone: z.string().optional(),
    theater: z.enum(THEATERS).optional(),
    /** Which of the project's categories (its planets on the Observatory) this belongs to; see lodestar.yaml `project.categories`. */
    category: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
    status: z.enum(STATUSES),
    summary: z.string().min(1),
    source: z.array(z.string()).min(1),
    scores: Scores.optional(),
    /** Why each score is what it is, keyed by score name. */
    rationale: z.record(z.string(), z.string()).optional(),
    /**
     * Items that must be done first: `OPP-NNNN` in this repo, or `project/OPP-NNNN` in another
     * project of the portfolio index (docs/portfolio.md).
     */
    depends_on: z.array(z.string().regex(DEP_REF, 'must look like OPP-0001, or project/OPP-0001 for an item in another project')).default([]),
    agent_mode: z.enum(AGENT_MODES),
    acceptance: z.array(z.string()).default([]),
    /**
     * The day this must be finished by. Optional. Reports, the countdown (`lodestar due`) and the
     * Observatory flag an open item that is past it, and a `human-led` selected item without one.
     */
    due: day.optional(),
    /**
     * Who is answerable for it: a role or a label (`human`, `counsel`, `ops`), not an agent id (the
     * bus knows who holds a claim). In a public repo, use a role, never a person's or a company's name.
     */
    owner: z.string().min(1).max(60).optional(),
    actuals: z
      .strictObject({
        effort: z.number().positive(),
        completed_at: z.string(),
        pr: z.string().optional(),
        notes: z.string().optional(),
      })
      .optional(),
  })
  .superRefine((o, ctx) => {
    if (o.status !== 'candidate' && o.status !== 'rejected' && !o.scores) {
      ctx.addIssue({ code: 'custom', path: ['scores'], message: `status "${o.status}" requires scores` });
    }
    if (o.status === 'done' && !o.actuals) {
      ctx.addIssue({ code: 'custom', path: ['actuals'], message: 'status "done" requires actuals' });
    }
    if ((o.status === 'selected' || o.status === 'done') && o.acceptance.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['acceptance'], message: `status "${o.status}" requires acceptance criteria` });
    }
  });

export type Opportunity = z.infer<typeof Opportunity>;
export type Scores = z.infer<typeof Scores>;

export const theaterOf = (o: { theater?: Theater }): Theater => o.theater ?? 'platform';
