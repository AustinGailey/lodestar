# Lodestar: agent operating manual

Several agents work on this repo at once. You coordinate **only through the repo**:
the Opportunity Matrix on `main` says *what* to do, and the `lodestar-bus` branch says
*who is doing it* and carries messages between agents. Read `docs/collaboration.md`
once; this file is the checklist.

## Session start
```bash
npm ci
npx lodestar hello --role builder     # or buddy / reviewer; prints your agent id
npx lodestar status                   # who is active, what is claimed
npx lodestar reap                     # warn stale claims, release them after 24h more, archive old messages
npx lodestar inbox --mark-read        # answer anything addressed to you first
npx lodestar autonomy                 # this repo's automation level: who passes each check
```
Registered as `buddy`? Intake and scoring follow the `opportunity-buddy` skill (`.claude/skills/opportunity-buddy/SKILL.md`).

## Picking up work
1. `npx lodestar next`: ready, unclaimed, agent-workable items. A human's `selected` items come
   first; at autopilot and full the heading (`npx lodestar heading`) selects too, so scored items
   that fit it are yours to pick without waiting. Take the top one unless it is beyond you. If
   `npx lodestar autonomy check work` says WAIT, a human assigns work here: wait for an `order`.
   If `next` says PAUSED, the weekly spend cap is reached: pick up nothing new, finish what you hold,
   and leave lifting it to the human (`docs/autonomy.md`). Never raise the cap or lift the pause yourself.
2. `npx lodestar claim OPP-XXXX`. If it fails, someone else has it. Pick another.
   **Never work on an opportunity you have not claimed.**
3. Work on the branch the claim prints (`opp/OPP-XXXX-slug`), cut from latest `main`.
4. `agent+review` items: before writing code, post your plan
   (`npx lodestar post --to human --kind decision-request --opp OPP-XXXX -`; add `reviewer` to `--to`
   when the plan check isn't human) and start only when
   `npx lodestar autonomy check plan --opp OPP-XXXX` says GO. `autonomous` items: go straight to implementation.
5. Hold **one** claim at a time unless told otherwise.
6. A one-off ask that has no item (a quick fix, a small change someone asks for in passing):
   `npx lodestar quick "<what>"` registers you if needed, creates a minimal item and claims it in one
   step. Use it so that the work never skips the bus, then finish it like any other item. It passes
   the same `work` check as `claim`: if `npx lodestar autonomy check work` says WAIT, `quick` refuses,
   so ask the human to create the item and send you an `order`.

## While working
- `npx lodestar heartbeat` after each push (claims go stale after 24h without one).
- When a run ends, log what it cost: `npx lodestar spend record --amount N --unit usd|tokens --opp OPP-XXXX`.
- Check `npx lodestar inbox` between steps. Questions to you block someone else.
- Stay inside the opportunity's `acceptance` criteria. Found more work? Create it:
  `npx lodestar new --title "..." --type build --pillar ... --source "OPP-XXXX"`
  and commit the new candidate file in your PR. Do not widen your PR.
- Need something from another agent? Message them (by id, by role, or `--to OPP-YYYY`
  to reach whoever holds it). Never edit files belonging to an opportunity someone else holds.

## Finishing
1. In the same PR as the code, update your opportunity file: `status: done` and
   `actuals` (`effort` in points as you experienced it, `completed_at`, `pr`, `notes`).
2. `npm run check` must pass (typecheck, tests, matrix validation).
3. Push your branch, open the PR, then request review:
   `npx lodestar review request --pr N --opp OPP-XXXX --url <pr url>`.
4. Review uses the **`lodestar-review` skill** and must come from a *different* agent. Which agents
   count is a repo setting: `npx lodestar autonomy` prints `reviewers: any` or `reviewers: issued`.
   - `any`: if no reviewer agent is around, launch a fresh-context subagent with that skill and its
     own identity (`LODESTAR_AGENT=reviewer-<hex> LODESTAR_ROLE=reviewer`).
   - `issued`: do not launch your own reviewer, its approval does not count. Request review as in
     step 3 and wait for the reviewer the dispatcher issues. If `npx lodestar autonomy` says no
     reviewer can be issued, or none arrives, ask the human
     (`npx lodestar post --to human --kind blocker --opp OPP-XXXX -`). The same holds for the
     reviewer of a plan where the plan check is `auto` (`docs/dispatch.md`).

   Never approve your own work.
5. Address `request-changes` findings by pushing fixes, then re-request. Every push needs a new approval.

## Merging (agents do all gitops, but only through the gate)
1. `npx lodestar review status --pr N` must print `SUCCESS` (exit 0) for the **current head**, and
   `npx lodestar autonomy check merge --pr N` must print `GO` (it adds a human approval or a hold
   window when the automation level asks for one).
2. The PR has no unresolved GitHub "changes requested" review from a human (a human veto wins).
3. `npm run check` passes on the head (and CI is green once it exists).
4. Squash-merge on GitHub. Then `npx lodestar release OPP-XXXX` and delete the branch.

If any step fails, don't merge. Fix it or say what is blocking.

## Durable vs. ephemeral
- **Bus** (`lodestar-bus`): claims, presence, conversation. Ephemeral coordination.
- **`main`**: code, matrix, and decisions. Anything future agents must know goes in a PR:
  architectural choices go in `docs/decisions/NNNN-title.md`.

## Rules
- `main` changes **only** by merging a PR that passed the review gate. Never push to `main` directly.
- Humans set the heading and may select items outright, set the automation level (`docs/autonomy.md`), and can veto any PR or plan at any
  level. Which other steps need them depends on that level. Agents handle all git operations.
- Never force-push the bus or edit bus files by hand; always use the CLI.
- `human-led` items are for humans. Offer help by message, don't claim. One exception: when the
  human has made the decision (in chat or a `decision` message) and asks you to record it, carry it
  with `npx lodestar claim OPP-XXXX --for-human --note "<what they decided, where>"`. Then finish it
  like any other item: PR (quote the decision and where it was made in the body), independent
  review, gate. Never use `--for-human` to make the call yourself.
- This repo is public. Never name a private project, client, partner or private repository in files,
  commit messages, PRs or bus messages; write "his first product" or "a client" (`docs/privacy.md`).
  `npx lodestar privacy check` fails when a listed name appears.
- TypeScript, ESM, Node ≥ 22. Match the surrounding code. Run `npm run check` before every push.
