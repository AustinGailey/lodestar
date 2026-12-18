# 0076: A file location is never taken from a bus record

- **Status:** accepted
- **Date:** 2026-12-18
- **Opportunity:** OPP-0162
- **Extends:** [0074](0074-bus-text-on-a-terminal.md), from what is printed to what is opened
- **Decided by:** the builder (builder-0162) proposed the plan on the bus; the plan reviewer approved
  it with three rulings and eight binding conditions, which this record includes. The plan check
  was `auto` at the autopilot level, so no human decided this. A human can veto it.

## Context
The bus readers check a record's shape, not its ids (0074, Context). `incident close` named the
write-up in two ways: from the id for an incident it closed, from the record's `writeup` field for
one already closed.

## Decision
1. **An id read from a bus record is checked before any location is built from it**, on the bus or
   on the checkout. For incidents the check is `INCIDENT_ID` (`src/bus/incidents.ts`): the form
   `incident open` writes, `INC-<8 digits>-<slug>`, the slug being lower-case letters, digits and
   single hyphens, at most 64 characters in all.
2. **A location is worked out by this code from the checked id.** `writeupPath(id)` is the one
   function that names a write-up, and it throws for any other id. A location stored in a record
   (`writeup`) is for display only: `incident list` and the report show it, nothing opens it.
3. **The location is checked on the checkout before anything is created** (`writeupFile`): each
   part of `docs/incidents` that exists is that very directory inside the checkout, with links
   followed, and the write-up's entry is absent or a regular file, judged without following a
   link. The file is created with the exclusive flag, so the write only ever makes a new file.

## Where it applies
- `incident close`: the record's id is checked in `closeIncident` once the record is found, for an
  open incident and for a closed one; a record that fails is refused and nothing is written. The
  write-up is always the one worked out from the id; when a closed record stores another, one note
  line says so and the record is left as it is. The folder, and for a typed id the entry, are
  checked before the bus is touched; with `--check` the id is known only after the bus call, so a
  refusal there says the incident was closed on the bus and the write-up was not written.
- `incident open`: a run attaches only to an open record with a plain incident id, because the
  record is written back under that id. Otherwise the failed check opens a new incident; it is
  never refused.
- `incident list` and the report are unchanged: the reader still accepts a record of another
  shape, so it stays visible (0074).
- Any later command that opens a file or writes a bus path named from a record follows the same
  three steps.

## Consequences
- An open incident whose record does not hold a plain incident id cannot be closed with the CLI
  until a human repairs the record. It stays in `incident list` and the report, and the heading's
  `exclude` keeps its fix item from jumping the queue meanwhile.
- `test/incident-writeup.test.ts` holds one test per rule above.
