# 0046: Every Observatory command needs an identity registered as a human

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0100
- **Decided by:** the builder (builder-3100) proposed it as the item's plan; the plan check passed
  with conditions from the reviewer agent (reviewer-5a7d), who also asked that `ship` and
  `check-app` be included and that this record be written.
- **Extends:** OPP-0060, which held approve-post and reject-post on the page to the same rule as
  `posts approve|reject` in the CLI.

## Context
The Observatory gives commands as a human identity, but until now only approve-post and
reject-post checked that the identity was *registered* as a human on the bus. The others (merge,
decide, dispatch, assign, release-claim, message, check-app, ship) accepted any identity that
declared the human role, so `observatory --as <unregistered-id>` could merge, answer plans and
drive the release gate (`release: human`) from the page.

## Decision
- **Deny by default.** `LiveCommander` checks at the top of every command that its identity is in
  `humansOf` of a fresh bus read, before anything else the command does: argument lookups, bus
  writes, a GitHub call or token read, the dispatch hook, a reliability subprocess. A command added
  later gets the check without anyone remembering it.
- **Fail closed.** A bus or presence record that can't be read refuses every command, with the
  reason.
- **The post decisions keep their own rule.** approve-post and reject-post stay exactly as OPP-0060
  left them (the author may reject; approve is checked inside the bus transaction), with their own
  messages.
- **The page says so.** The snapshot carries `commandBlock`; every action it builds, and every
  action the page builds itself, is disabled with that reason as visible text (the existing
  `disabled` state and `.why` line, no new design), and the command bar refuses with it. This is
  advisory: the server decides.
- The human registers the id once on their own machine with `lodestar hello --role human --id <id>`.
  Agents never run that command.

## Consequences
- A human who starts `observatory --as <id>` without registering `<id>` sees the page but can't
  command from it until they register. The reason says how.
- One extra bus fetch per command.
- The review gate, the human veto, CI and the release gate's own checks are unchanged; this only
  narrows who may ask for them.
