# 0068: In verified mode a veto survives a deleted comment or a dismissed review

- **Status:** accepted
- **Date:** 2026-12-16
- **Opportunity:** OPP-0132
- **Decided by:** the builder (builder-e132) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with binding conditions and answered both open questions (a failed
  plan read waits at every mode; GraphQL is acceptable through an injected client). The plan check
  was `auto` at the autopilot level, so no human decided this. A human can veto it.
- **Number:** 0067 was taken by other open work when this was written. Follow-ups: OPP-0143 (steering), OPP-0144 (edits), OPP-0145 (self-deletion).

## Context
In verified mode (decision 0049) a listed login's objection is a `merge` or `plan` comment line, or
a changes-requested review on the head. Anyone with write access, an agent account included, can
delete that comment or dismiss that review. The checks read only what is still there, so the veto
vanished without a trace.

What GitHub offers:
- A dismissed review stays in `GET /pulls/N/reviews` as `state: DISMISSED`, with its commit, author
  and submission time, but not what it was. The `review_dismissed` event in `GET /issues/N/events`
  gives its `review_id` and original `state`.
- REST records no comment deletion. GraphQL's `CommentDeletedEvent` gives when the comment was
  deleted, who deleted it and its author (`deletedCommentAuthor`), never its text or when it was
  posted.

## Decision
- **Dismissed reviews.** A `DISMISSED` review by a listed login on the head is a veto at its
  `submittedAt` (not the dismissal time) when its event says `changes_requested`, or when no event
  for it is found (fail closed). A dismissed approval or comment counts for nothing, as before.
- **Deleted comments.** A deleted comment on the PR's own timeline whose author is a listed login is
  a possible veto from that login at the deletion time. On the decisions issue (or `--issue N`) it
  becomes a synthetic "no" from `github:<login>` at the deletion time, so `planVerdict` settles it as
  any no: only plans posted before it are held, and the newest human decision wins. A deletion whose
  author GitHub doesn't name (null `deletedCommentAuthor`) is a possible veto under a key no listed
  login can match (`an unknown author`, `github:?` for plans); any listed login's approval after it
  clears it. Deletions by other logins are ignored.
- **It never blocks forever.** One fresh approval after the deletion or dismissal clears it: a
  review of the head or `merge #N <sha>: Approved` by that login (any listed login for an unknown
  author) for a merge, `plan OPP-XXXX: Approved` from a listed login for a plan. Reposting the plan
  also moves it past the deletion, as it already moves past a real no (0049, unchanged). Only
  deletions on that PR's or issue's own timeline count.
- **The refusal says what happened.** A merge refusal names the deleted comment or dismissed review,
  its time and who can lift it. A plan refusal says a comment by <login> (or by an unknown author)
  on #N was deleted at T and could have been a no, and that a listed login can answer with
  `plan OPP-XXXX: Approved`; it does not say "revise the plan", since nobody can read the no.
- **GraphQL, injected like the Fetcher.** `Graphql = (query, variables) => Promise<unknown>`,
  `EvidenceEnv.graphql` next to `fetcher`, `liveGraphql` a POST to `/graphql` through `api`. The
  query is one constant (`DELETED_COMMENTS_QUERY`, `issueOrPullRequest` so issues and PRs both
  work); owner, name, number and cursor are variables only. An `errors` array, a missing or null
  `data`, `repository` or `issueOrPullRequest`, a node in an unexpected shape or with an unreadable
  time, or more than `MAX_PAGES` (the same bound as REST lists) pages is a failed read, never "no
  deletions". The failure names GraphQL and the likely fix (the token needs read access to issues
  and pull requests), with any response text bounded by `oneLineText`.
- **A failed plan read waits at every mode.** This changes 0049 narrowly: when access is `ok`, a
  place to read exists (a decisions issue or `--issue N`) and reading the comments, or the
  deletions, fails, the plan check waits even under `plan: auto`, since the failure could hide a
  no. Missing token or repository, shared credentials, and no place to read keep 0049's behaviour:
  under `plan: auto` the reviewer agent's approval decides. The merge check already waited at every
  mode on a failed read; a failed events or GraphQL read now joins it.
- **Shared credentials.** An objection still stops, as before; a deleted or dismissed one included.

## Consequences
- One deleted listed-login comment on the decisions issue holds every plan pending at that moment
  until a listed login answers each one. The alternative is guessing at text nobody can see.
- Every merge check and every plan check with a place to read makes one more REST list call or one
  GraphQL call (more only with over 100 events per page).
- Not covered, filed as candidates: steering holds and pauses lost to a deleted comment (steer.ts);
  a "no" rewritten by an edit (REST has no edit history; GraphQL `userContentEdits` does); and
  whether GitHub records a deletion by the comment's own author at all, which can't be tested here.
