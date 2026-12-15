# 0025: A send lock on the post record; it never expires and a human settles it

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0059
- **Decided by:** the builder's plan, cleared at the plan check by an independent reviewer agent
  with 13 binding conditions (the item is `agent+review`). A human can still veto it.

## Context
`posts run` had no lock ([decision 0011](0011-publishing-pipeline.md), Limits): two runners
started at the same moment could both read a due post as unsent and both hand it to its adapter.
A double post is public and cannot be taken back. The guide's answer was "run it from one place".

The bus already gives compare-and-set writes: a transaction pushes without force and, when its
push is refused, runs its rule again on a fresh copy. Claims use this. The hard part is not the
take but the lock a runner leaves behind when it stops between sending and recording.

## Decision
- **The lock is a field of the post's own record**: `sending: { run, by, at }` in
  `posts/<id>.json`. Not a second file: the take, the gate check and the result then live in one
  record and one commit each, and nothing can drift from the post.
- **Ownership is `run`**, 8 random bytes made once per `posts run`. Two runners may share an agent
  id, so `by` is for people to read and is never compared.
- **The take is a compare-and-set, behind the whole gate.** `takeSendLock` refuses, inside one bus
  transaction and on the record as it is there, when the post is not approved, when the send
  gate says no (`sendVerdict`: approver, legal gate, schedule, with the registered human
  identities; the argument is required), when a send is held, or when any run already took it.
  It replaces the earlier "read again and check" step.
- **No take, no send.** The adapter is called only after a take that plainly succeeded. A
  conflict is `blocked`; any other error (the bus cannot be reached, a push that failed) is a
  failure that says nothing was sent by this run. The push may have landed all the same, so the
  message does not promise a retry.
- **Only a failed adapter call frees the lock for another try.** The lock is removed, in the
  commit that records the attempt and only when `run` matches, when `adapter.publish` itself
  threw an error that is not uncertain. An uncertain error swaps the lock for the existing hold
  (`sendHeld`) under the same rule. Once `adapter.publish` has returned, the post is out: a
  failure after that (the local sent marker, an answer that cannot be read, the bus refusing the
  result) never frees the lock and never leads to a second send. A failure recorded by a run that
  does not hold the lock leaves it alone.
- **The result ends the lock.** Recording a post as published, by the run or by
  `posts published`, removes `sending` in the same commit.
- **The lock never expires.** A lock without a result means the post may or may not be out, which
  is the existing "held" case, and it is settled the same way: a human checks the channel, then
  the post is recorded with `posts published` (which sends nothing and can be run by any
  identity, as before), or a human rejects it and it is queued again. There is no command that
  clears a lock so that the same post is sent again, and none was added. No timer means no clock
  skew and no slow adapter can hand a post to a second runner.
- **Any `sending` value locks**, whatever its shape. Records are written by agents; a lock that
  cannot be read is still a lock, and listing posts neither drops nor repairs it.
- **Age changes words only.** Under ten minutes (`LOCK_FRESH_MS`) the line says another run is
  sending the post; older, unreadable or dated in the future, it says the post is held and what a
  human does. `posts run`, `posts due` and `posts list` say it in one line. Who and when come
  from the record, so each is cut to a bounded single line without control or direction-changing
  characters, and the time is printed only as formatted by this code.
- **A dry run takes no lock** and writes nothing to the bus; it reads the post again, applies the
  same gate and reports a taken post as `blocked`.
- **A human reject stays final.** A rejected post is never due, with or without a lock;
  `posts reject` adds one line saying a run had taken it and it may be out.
- **Not done here:** no expiry, no heartbeat for locks, no change to `reap`, to the Observatory,
  to any adapter, or to the approval and legal rules.

## Alternatives considered
- **A lock file of its own, as claims have.** Two files to keep in step with each other for one
  fact; rejected.
- **A lock that expires.** It turns "we do not know whether it went out" into "send it again"
  after a wait, which is the double post this item exists to stop. Rejected.
- **A lock for the whole run.** One slow post would block every other; rejected.
- **A human-only unlock command.** Not needed: reject and queue again works (queueing the same
  `--ref` after a reject makes a new post). It would be an item of its own, with its own plan.

## Consequences and what is left open
- From runners that know the lock, a post is sent at most once unless a human rejects it and it
  is queued again. Adapters should still be safe to repeat.
- **A runner on an older version ignores the lock** and can still double send. Every place that
  runs `posts run` has to be updated first (docs/publishing.md, Limits).
- A human reject that lands after the take and before the adapter returns does not stop that
  send. The same window existed before; it now starts at the take.
- A definite failure whose record could not be written, or a take whose answer was lost, can
  leave a post blocked until a human settles it. That is the safe side.
- A lock nobody finished is reported as `blocked`, which does not change the exit code, so a
  scheduler will not flag it. Humans see it in `posts due` and `posts list`. A warning from
  `reap` is a candidate item.
- Bus identities are declared, not authenticated ([decision 0002](0002-review-gate.md)): the lock
  stops two honest runners, not an agent that writes records around the API.
