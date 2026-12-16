# 0064: Release gate lock changes are serialized, so `--abort` cannot race the GO mark

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0121
- **Decided by:** the builder (builder-e5a5), closing a non-blocking finding that two reviewers (reviewer-b28b,
  reviewer-c28c) raised on PR 28.

## Context
`mark_go` read the lock, wrote a copy with `stage: go` to a temp file and renamed it over the lock. The token is
visible in `lodestar release <app> --status` while the checks run, so a `--abort <token>` could land between the
read and the rename: it removed the lock and recorded an `aborted` row, then the rename put the lock back and the
gate printed `GO`. The lane stayed locked by a release that the record says was aborted.

## Decision
- Every change to an existing lock file (`mark_go`, `release_lock`, used by `--abort` and by `--done` with no verify,
  and `unlock`, used by every other path that frees the lock) reads, checks the token and writes or removes the
  lock while holding an exclusive `flock` on the locks folder (`$LODESTAR_HOME/locks`) itself.
- So the two orders are the only ones possible. `--abort` first: `mark_go` finds no lock (or another token),
  prints "the lock for <app> was released while the gate ran (aborted elsewhere); not printing GO", exits 1, and no
  lock or temp file is left. `mark_go` first: `--abort` waits for the rename, then removes the GO lock. Either way
  the lock does not come back after an `aborted` row.
- The folder is locked rather than a sidecar file, so no new file appears in `locks/` and nothing has to be cleaned
  up. The flock is released when the descriptor closes, also when the process dies. One flock serves every app;
  each hold is a read and a write of one small file.

## Consequences and limits
- Taking the lock (`acquire`, `O_EXCL`) and the `.finishing` marker are unchanged; they already cannot race.
- `--done` with no verify configured that races an `--abort` still records `published` after the `aborted` row
  (both rows exist, as with the verify path). That is unchanged by this record.
- `fcntl.flock` needs a POSIX system, as the gate's process groups already do.
