# 0030: Confluence as a second docs source: Cloud, REST v2, storage format converted here

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0076
- **Decided by:** the builder (builder-d076) proposed the design as the item's plan; the plan check
  (`auto` at automation level autopilot) passed with seven conditions from the reviewer agent
  (reviewer-5a7d), which also answered the plan's five open questions. Both are part of this record.
- **Extends:** decision 0019 (docs connector). Nothing in 0019 is changed.

## Context
Decision 0019 built the docs connector behind `DocsSource`, with Notion first and Confluence named
as the second implementation. Three choices were open: Cloud or Data Center first, which API
generation, and how Confluence's storage format becomes markdown. Atlassian's developer
documentation was not reachable from the session that built this.

## Decision
- **Confluence Cloud first.** One host shape (`<name>.atlassian.net`) that can be matched exactly,
  one auth scheme (HTTP Basic with an account email and API token). Data Center/Server, with an
  arbitrary host, personal access tokens and only the v1 API, is a separate candidate item.
- **REST v2 only.** Three GET requests: find the space by key, list its current pages with cursor
  paging, read one page with its body in storage format. v1 is not used.
- **Read-only by an exact allowlist, as for Notion, and stricter.** Method, origin, path pattern and
  an exact set of query parameter names and values are checked before any request leaves; a URL
  that only normalises to an allowed one is refused. Redirects are refused. `_links.next` is never
  followed as a URL: its path must be the same listing, only its cursor is taken (charset and
  length checked) and the next request is built here. A cursor that comes back unchanged ends the
  run.
- **Site and credentials from three environment variables** (`CONFLUENCE_SITE`,
  `CONFLUENCE_EMAIL`, `CONFLUENCE_API_TOKEN`), renamable with `--site-env`, `--email-env` and
  `--token-env`, read at each request and never stored or printed. There is no `lodestar.yaml` key:
  this repo is public, and a site host can name a company.
- **Nothing the caller passed is printed**: not the site, email, token, space key, root page id or
  a variable's name. `--space` is checked against a fixed charset and length before any request
  and URL-encoded by the code.
- **Storage format to markdown by a converter written here, with no dependency**
  (`src/docs/confluence-storage.ts`). It handles a fixed list of elements and macros. Anything
  outside the list keeps its plain text and marks the page partial, so the importer never passes it
  off as whole (0019, "unknown is not empty"). The four generated macros `toc`, `anchor`, `children`
  and `pagetree` hold no text of their own and are dropped without marking partial; that list is
  closed and tested; one of them that carries text of its own marks the page partial. The converter
  is bounded: an input size, a nesting depth and an output size limit, the output limit checked as
  each block is built (over any: that page is unreadable, scope `doc`), a single forward scan with no
  backtracking regular expression, and links kept only for `http`, `https` and `mailto` hrefs.
  Page text outside code is literal: characters that could start markup (`\`, `<`, `>`, `[`, `]`,
  backticks, `~`, `@`, `&` before a letter or `#`, the `:` of `://`, the `.` of `www.`) are written
  as character references, which no CommonMark renderer reads as structure and which, unlike a
  backslash escape, a GFM bare-URL autolink cannot swallow; line-start markers (heading, setext,
  list, quote, table, thematic break) are backslash-escaped. So text that decodes to `<script>`,
  `~~~` or `[x](javascript:...)` stays text: the only links, fences and tags in the output are the
  converter's own.
  Inside a table cell (and inside link text) code is written the same way, as escaped plain text,
  never as a code span or fence, and the cell writes `|` as `&#124;`: nothing raw reaches a cell, so
  no backslash from a page can pair with a cell's pipe escape. Raw code text appears only inside a
  fenced code block on its own lines; inline code (a `code` element, or a `pre` or code macro
  flattened onto one line) is a code span only when it holds none of `|`, `<`, `>`, `&` or a line
  break, and is escaped plain text otherwise. Blocks are separated by a blank line in every
  container with no exception (a list item's text and the list nested under it too, so such a list
  is loose), so a table or paragraph (which runs on until a blank line) never takes in the next
  block. Nothing empty is written: a list item or task with no text (empty, whitespace, `<br/>`, only
  a dropped macro) is dropped rather than written as a bare marker, which would change how the lines
  after it parse; an empty quote is dropped, and a panel always has its label. The page stays whole,
  since no text was lost. Last, an output invariant is checked on every page's markdown
  (`fenceProblem`): every fence the converter wrote opens after a blank line or as the first content
  of its container, keeps its container prefix on every line, and closes; no list that is not a
  sibling item follows text without a blank line, no item is empty, and no line is a lazy
  continuation. A page that fails it is unreadable (scope `doc`, fail closed), never stored. NUL and other C0 control characters
  (all but tab and line feed) are dropped from decoded text and CDATA.
  Storage format is used rather than `view` (which expands includes from other spaces) or the
  Atlassian document format (which would need a second converter of the same size), and because it
  names macros, so what was not understood can be detected.
- **Mapping.** A page's `parentId` is passed on only when `parentType` is `page`; a page under a
  folder or a database counts as outside `--root`, as with Notion. `archived` pages are skipped
  like trashed ones: never imported, and a stored row is never deleted or blanked.
- **No change to the importer, the flag rules, the shared types or the schema.** `sot_docs.source`
  is free text, so no migration.
- **Built without a live read. Community package only, not verified live.** The API facts come
  from the typings and request code of the npm package `confluence.js` 3.3.1, a community client not
  published by Atlassian. Every assumption is listed in `src/docs/confluence.ts` and the guide, and
  each fails closed: a wrong shape ends the run or makes one page unreadable, with nothing written
  for it. Tests use invented fixtures only: no network, no account, no token, no real site.

## Consequences
- Until the verification candidate runs, the source may fail on its first real read; it fails
  closed.
- Real pages that use macros or elements outside the list (layouts, emoticons, mentions, Jira
  macros and others) come in partial. A new page is stored and marked `truncated`; a later partial
  read keeps what is stored. Safe, but noisy; the guide says how to read the counts.
- Not wired to the credential vault (OPP-0016, PR 12, held for the owner): a candidate item covers it.

## Follow-up candidates filed with this change
- Verify the Confluence source against a real Cloud site.
- A Confluence Data Center/Server source.
- Confluence credentials through the credential vault.
