# 0047: Single bus records read by path name a malformed file; a human takes over a malformed claim

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0088
- **Decided by:** the builder (builder-3088) proposed the rule as the item's plan; the plan check
  passed with six binding conditions from the reviewer agent (reviewer-5a7d), which this record
  includes.
- **Builds on:** OPP-0025 (list reads skip and report malformed records) and decision 0002
  (identities are declared, not authenticated).

## Context
OPP-0025 made the bus list functions skip a record that does not parse or has the wrong shape.
Reads of one record by path did not: a damaged `claims/OPP-NNNN.json` or `agents/<id>.json` threw a
bare JSON SyntaxError from `claim`, `release`, `assign`, `recall`, the review gate, `inbox` and
`mark-read`, naming no file; a damaged record that still parsed was used as it was. The Observatory
had its own, looser, shape checks.

## Decision
- **One shape check per record kind.** `claimProblem` (src/bus/claims.ts) and `agentProblem`
  (src/bus/agents.ts) are the checks the list functions already used. Single reads (`readClaim`,
  `readAgent`, both on `readOne` in src/bus/malformed.ts) and the Observatory (`readLive`, through
  `listClaims`, `listAgents`, `listMessages`) use the same ones.
- **A malformed record read by path throws `MalformedRecord`** (a `BusConflict`), whose message
  names the file and the repair (`lodestar validate --bus`). Inside a transaction it writes nothing.
- **Claims.** An agent never claims, heartbeats or releases over a malformed claim, `--steal` or
  not: nobody can tell who holds it or how fresh it is. `release --force` keeps its meaning and
  removes it, saying it was unreadable (who may run `--force` is not changed here).
- **Human takeover.** A registered human (the human role, and in `humansOf` read in the same
  transaction) may `assign` over or `recall` a malformed claim; the claim note or the Observatory
  message says the claim was unreadable and names the file. `recall` with an expected holder
  refuses: the holder cannot be read. An agent, or an id that declares the human role without being
  registered, is refused. `assign` already overwrote any claim for a human, so this adds no power
  beyond the malformed case.
- **Review gate fails closed.** The claim's holder counts as an author; when the claim is malformed
  the holder is unknown and might be the reviewer, so `gateOf` is pending (never success) naming the
  file: `review status` exits non-zero, `autonomy check merge` says WAIT, the Observatory merge
  refuses. `review request` and `review submit` refuse. Gate answers for readable claims are unchanged.
- **Presence records.** `inbox` over one's own malformed record has no read cursor: every addressed
  message shows as unread, with one warning line naming the file (read-only). `mark-read` refuses.
  `hello` replaces one's own malformed record with a fresh one (started now, nothing read) and says
  so; it never touches another id's record. `hello` can already write any id with any role
  (decision 0002), so this adds no power.

## Consequences
- A human repairing a damaged bus learns the file from the error.
- A wrong-shape claim that still names a holder is no longer trusted: `score` refuses on it naming
  the file instead of reading the holder from it.
- The Observatory's skip counts follow the shared checks, which are a little stricter (a presence
  record needs `startedAt`, a claim needs `branch`): it may count one more skipped record.
