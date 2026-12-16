# 0067: Short post handles for steering by reply: 6 hex of sha256(id), matched against every post record

- **Status:** accepted
- **Date:** 2026-12-16
- **Opportunity:** OPP-0133
- **Amends:** [0050](0050-reply-to-steer.md) (the `post` line's grammar)
- **Decided by:** the builder (builder-e133) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with four binding conditions (malformed records count for
  ambiguity, ambiguity never releases a hold, approval by handle keeps every rule, records are
  never deleted). The plan check was `auto` at the autopilot level, so no human decided this. A
  human can veto it.

## Context
Decision 0050 lets a listed login hold or approve a queued post with `post <ID>: hold` on the
decisions issue. A post id is `<stamp>-<agent id>-<4 hex>`: the log prints it, but nobody types it
on a phone. A short handle adds ambiguity risk: two posts can share one, and a handle that named a
post yesterday could name a different post today.

## Decision
- **The handle is derived, never stored:** the first 6 hex characters of sha256(post id). Every
  agent computes the same one and the bus schema does not change. Its shape (exactly 6 hex
  characters) can never match `POST_ID`, so a `post` line names either a full id or a handle. A
  handle is read case-insensitively (phones capitalize); the full id stays case-sensitive and its
  grammar is unchanged. The line is bounded and stripped as before.
- **A handle is matched against every post id on the bus** (`postIdsOf`, `busPostIds` in
  `src/autonomy/steer.ts`): the name of every file under `posts/` shaped like a post id, readable
  or not, plus every readable record's id, in any state. Not only queued posts: a handle that named
  a post that has since been published or rejected stays ambiguous, so it can never move to a newer
  post. Not only readable records: a malformed record with the same handle makes it ambiguous rather
  than letting it resolve to the other post. The same set decides the footer's and the "needs you"
  line's uniqueness and `steer pull`'s answers.
- **No match, or one match that is not queued (or not readable): refused, nothing changes.** One
  queued match: the line counts exactly as the full id would. Every 0050 rule applies after
  resolution: a listed login, the edit rule (an approval only from an unedited comment while
  evidence is `ok`), still queued, written after `queuedAt`, newest line wins across both spellings,
  and `approveVerdict` (author and legal rules).
- **Ambiguity never releases a hold.** A hold line whose handle matches more than one record holds
  every queued match (each still subject to the `queuedAt` anchor); an ambiguous `Approved` approves
  nothing and does not override an earlier hold. 24 bits are cheap to grind (about 16M sha256
  calls), so anyone who can write a post record could add a collision after a human wrote
  `post <handle>: hold`; if ambiguity changed nothing, the held post would go out. This is how we
  read acceptance 2 ("refused and changes nothing"): a hold is narrowing, like the edit rule, so
  holding more never changes anything wrongly. `steer pull` refuses such a line with fixed words
  saying every waiting match is held and the full id is needed; an ambiguous approval is refused
  with "nothing is approved".
- **Fail closed without a list.** A caller that has no post id list never counts a handle line; a
  full id still counts.

## Assumption
Post records are never deleted from `posts/` (true today: `reap` only lists posts, and nothing else
removes one). If an archive is ever added, it must keep archived ids in the set a handle is matched
against, or a handle could resolve to a newer post. The resolver (`resolvePostRef`) says the same.

## Consequences
- The morning log prints `post <handle>: hold` for each queued post whose handle is unique on the
  bus, and the full id otherwise; the "needs you" line shows the handle beside the id when steering
  is on.
- `steeredPublish` takes the bus's post id list (`postIds`); `autonomy check publish` and
  `posts approve` pass it. `steer pull` and `report` read it the same way.
- Out of scope: handles for plans, storing handles, changing the full-id grammar.
