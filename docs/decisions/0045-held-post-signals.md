# 0045: A held post shows as exit 3 from `posts run` and a line from `reap`

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0091
- **Decided by:** the builder's plan, cleared at the plan check by an independent reviewer agent
  with conditions (the item is `agent+review`). A human can still veto it.

## Context
A send lock with no result never expires ([decision 0025](0025-publish-send-lock.md)). The post
is reported as `blocked`, and `blocked` did not change the exit code of `posts run`, so a
scheduler never flagged it: a human saw it only by opening `posts due` or `posts list`. A post
held by an uncertain send (`sendHeld`) was in the same position.

## Decision
- **`posts run` exits 3** when at least one post is held (a send lock older than the ten-minute
  fresh window, a lock whose time cannot be read or is in the future, or a send hold) and no send
  failed. A failure still exits 1, and wins. A fresh lock ("another run is sending it") and every
  other blocked post (not approved, legal, schedule) keep exit 0. It is unconditional, with no
  flag: a scheduler sees only exit codes, and a held post is exactly what a human must see. Exit 3
  is this command's own code; for `score` it means something else.
- A summary line, `N post(s) held: a human settles each (docs/publishing.md#the-send-lock)`, is
  printed under the results.
- **Held is a field, not words.** `RunResult.held` is set at the places in `runDue` that report a
  held post (an old lock from the take, the same in a dry run, a send hold or the local held
  marker), never on a fresh lock. The exit code reads that field, never the text of `detail`.
- **`reap` prints only.** It lists each held post as `held post <id> to <channel>: <note>`, with
  the same words `posts run` uses, in a dry run and a real run, read from the same view as the
  claims step. It writes no bus message, no post file and no commit for it. A posts folder that
  cannot be read gives an empty list and one note, and never fails a reap.
- Nothing else changes: no lock expires, no command clears or frees one, no post is sent or sent
  again, and who approves, the legal gate, `sendVerdict` and `takeSendLock` are as they were.

## Consequences
- A job that runs `posts run` on a schedule reports an error every run while a post is held,
  until a human records it with `posts published` or rejects it. That is the intent.
- No human inbox message is sent for a held post. If one is wanted, it is a separate item for a
  human to decide (it would make reap write to the bus about posts).
