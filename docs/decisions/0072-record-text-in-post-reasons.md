# 0072: Record text in a post's reasons is cleaned; a post body sits behind a gutter

- **Status:** accepted
- **Date:** 2026-12-18
- **Opportunity:** OPP-0138
- **Decided by:** the builder (builder-7f2e) proposed the plan on the bus; the reviewer
  (reviewer-5a7d) approved it with four binding conditions (both `posts run` reasons built in
  `src/bus/posts.ts`, the comment line in `sendHold`, the list below, and wrapping behind the
  gutter). The plan check was `auto` at the autopilot level, so no human decided this. A human can
  veto it.
- **See also:** decision 0074, which changes how the first line of a post is printed when no note is under it and sets the rules for other bus text.

## Context
A post's record is written by agents. The reasons `posts run` gives for a blocked or failed post
printed several record fields with only `oneLine` cleaning, which keeps backticks: a record could
show a code span that looks like a command to a person about to act on the post. `posts list`
printed a post's body as it was, so a body line could pass for the `HELD:` note printed under a
post.

## Decision
- **Every record-written field in a reason goes through `recordText`** (`src/bus/posts.ts`): one
  bounded line that keeps letters, digits, spaces and `. - _ : / @ + ,`. When nothing printable is
  left, the reason uses this code's own words ("an identity that cannot be shown"). A legal note
  is bounded at 200 characters, every other field at 100 (a schedule in `scheduled for ...` included), the quoted schedule of an
  unreadable time at 40.
- **Only what is printed changes.** Every rule still compares the raw fields, so no verdict changes.
- **A comment line names a post only when its id is a plain post id** (`commentId`, the test
  `publishedCommand` uses). Any other id prints as the word `ID`. This covers the send step
  (`sendHold`) and the publish check (`steeredPublish`).
- **A post's body is printed behind the gutter** (`   │ `, the one `inbox` uses) by `bodyLines` in
  `src/bus/render.ts`: hidden characters are shown as tokens, and at a known terminal width each
  line wraps behind the gutter. The `HELD:` and `SENDING:` notes are never behind it, so no body
  line can pass for one. This is `show` in the CLI, so it applies wherever a post is printed:
  `posts list`, `due`, `legal`, `approve`, `reject` and `published`. `--json` output is unchanged.

## The reasons `posts run` prints, and the record fields in each
Every `detail` in `runDue` (`src/publish/run.ts`), as of this change:

| Reason | Record fields | How they are printed |
| -- | -- | -- |
| unreadable schedule (`scheduleProblem`) | `scheduledFor` | `recordText`, in this code's quotes |
| id not safe as a file name | none | |
| early check and take (`sendVerdict`) | `id`, `state`, `scheduledFor`, `decidedBy` | `recordText` |
| legal gate (`legalCleared`) | `legal.by`, `legal.note` | `recordText` |
| send hold (`heldNote`) | `sendHeld.at` | a time this code formats (`heldSince`) |
| send lock (`lockNote`) | `sending.by`, `sending.at` | `recordText` in quotes; a time this code formats |
| not approved at the take or when recording (`lockTransition`, `publishTransition`) | `id`, `state` | `recordText` |
| hold on GitHub (`sendHold`) | `id` | `commentId`; the login and link are GitHub's |
| "no longer on the bus" | the listed `id` | checked safe as a file name first |
| errors from the bus, the vault, an adapter or the send check (`firstLine`, `unread`) | none from the record | `oneLine` |

The id and channel in front of every blocked or failed line already go through `recordText`
(`shownId`, `shownChannel`); `posts due` now prints its stuck-schedule line the same way.

## Consequences
- Characters outside the kept set no longer show in a reason: a channel `discord:#general` reads
  `discord: general`, and brackets or a `#` in a legal note become spaces. The record and `--json`
  keep the text as written.
- Scripts that read a post's body from the text of `posts list` must use `--json`.

## Not in scope
- Error text from an adapter, the vault or the bus. It is not written into the record by an agent,
  and it stays on `oneLine`. Some of it sits on a line that gives a command (`sent, but not
  recorded (...)`); cleaning that text is a separate item if wanted.
- The Observatory page.
