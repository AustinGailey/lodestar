# The docs connector: a company's documents, read-only, into the local database

A company's working knowledge sits in its documentation tool: procedures, checklists, guides. The
docs connector reads those documents into the Source of Truth table (`sot_docs`,
[docs/database.md](database.md)), records where each one came from, and points a human at the ones
that look out of date or that seem to disagree with each other. Why it is built this way:
[decision 0019](decisions/0019-docs-connector.md).

```bash
export NOTION_TOKEN=...   # set by the workspace owner, in the shell only
npx lodestar docs import --embedded --data-dir .lodestar/docs-db                     # every page shared with the integration
npx lodestar docs import --embedded --data-dir .lodestar/docs-db --root <page id>    # one page and what sits under it
npx lodestar docs flags  --embedded --data-dir .lodestar/docs-db                     # candidates for a human to look at
npx lodestar docs flags  --embedded --data-dir .lodestar/docs-db --stale-days 90 --overlap 0.7 --json
```

Notion is the first source. [Confluence](#confluence) is the second (OPP-0076,
[decision 0030](decisions/0030-confluence-docs-source.md)).

## It only reads

The Notion source can send exactly three requests, all to `https://api.notion.com`:

| Request | What for |
|---|---|
| `POST /v1/search` | List the pages the integration can see. A POST because that is how the API takes a query; it changes nothing |
| `GET /v1/pages/{id}` | One page's id, link, last-edited time and title |
| `GET /v1/pages/{id}/markdown` | The page's text as markdown |

Any other method, path or origin throws before a request is sent, and a query string is never
allowed. A redirect is refused and not followed, so the token is never sent anywhere else. There
is no code that creates, edits, comments on or deletes anything. Tests check each of these.

## The token

The workspace owner creates a read-only integration, shares the pages (or a parent page) with it,
and sets its token in an environment variable where the import runs: `NOTION_TOKEN`, or the name
given with `--token-env`. The token is read from the environment each time a request is sent. It
is never written to a config file, the database, the bus or any output. An agent does not create
the account, the integration or the token.

The read goes through the credential helper (`docs/vault.md`). With `LODESTAR_VAULT_DIR` set, the
agent running the import needs the grant `notion:read`, the token may be kept in the vault
(connector `notion`, scope `read`, named like the variable), and each request is a row in the audit
log; a vault that cannot be opened stops the import instead of falling back to the environment.
Without `LODESTAR_VAULT_DIR` the environment is read and nothing is recorded. The vault key's own
variable is refused as a token name.

`--token-env` takes the **name** of the variable: upper-case letters, digits and underscores.
Anything else is refused before a request is sent, with a fixed line. No error or output repeats
what was passed to `--token-env`, or to any other option: a token pasted where the name belongs
must not end up in a terminal or a job log, so every message is fixed text. A mistyped option to
`lodestar docs` is refused the same way, without quoting it.

## What stays where

Documents may hold private names and private text. So:

- **Imported content stays in the local database folder** you name with `--data-dir`. The command
  refuses a folder inside the repo that git would track; `.lodestar/` is ignored.
- **Output is counts and local row ids only**: no titles, no text, no links, no source ids. The
  same holds for errors. `--json` carries the same and nothing more.
- Nothing imported goes to the repo, the bus, a pull request or a log. To read a flagged document,
  query the local database by its row id.

## Provenance

Migration `0005_sot_docs_provenance.sql` adds to `sot_docs`:

| Column | What it holds |
|---|---|
| `source`, `source_id` | The tool (`notion`) and the tool's own id for the document. Unique together |
| `source_url` | The link back to the original |
| `source_version` | The tool's version marker (for Notion, the last-edited time as given) |
| `source_edited_at` | When it was last edited |
| `fetched_at` | When the stored text was read from the tool |
| `content_sha256` | SHA-256 of the stored text |
| `truncated` | True when the tool returned only part of the text |

`path` is `<source>/<source_id>`, never the title. Rows that were in `sot_docs` before the
migration are kept as they are, with these columns empty.

Importing again updates the same rows. A document that did not change is not touched; one that
did is updated in place and loses its embedding, which described the old text. Reading happens
before writing, and writing is one transaction. A page in the trash is skipped. A page that was
imported and later trashed or unshared stays in the database until the row is removed by hand:
the import never deletes and never blanks a row.

## Unknown is not empty

A read that is missing, failed, malformed or partial says nothing about the document. The import
treats it as unknown, never as an empty document:

| What happened | What the import does |
|---|---|
| A complete read (the page object has every field, and the text answer says `truncated: false` with no unknown blocks) | The only thing that may replace a stored row |
| A partial read of a document that has a row | The row is kept exactly as stored: text, hash, embedding, link, version, times. Listed as "kept as stored, the new read was partial" |
| A partial read of a document with no row yet | The part is stored and the row is marked `truncated`; it is never passed off as complete. A later partial read does not replace it; a complete one does |
| One document cannot be read (HTTP 404, an answer that is not the expected shape, a missing title, link or edit time, text the database cannot keep) | Its row, if any, is untouched and no row is created. Counted as "could not be read". The other documents are imported |
| The failure is not about one document (the token, the network, a rate limit, a server error, a listing that is malformed or does not say whether it ended) | The run ends and writes nothing |
| A document is no longer listed, or is in the trash | Its row is kept |

Exit codes of `lodestar docs import`:

| Code | Meaning |
|---|---|
| 0 | Every document in scope was read whole |
| 1 | The run failed, or an argument was refused. Nothing was written |
| 3 | A partial run: what was read whole was written, and one or more documents could not be read whole. Their stored content is as it was. The output gives the counts |

A script that needs the whole space treats 3 as "not done": run the import again later.

`connection_id` is left empty. Tying documents to Systems and Connections records belongs with the
work that creates those records.

## Flags

`lodestar docs flags` recomputes the flags over every imported document and replaces the contents
of `doc_flags`. **A flag is a candidate for a human to look at, not a finding.** The rules are
simple and deterministic: the same documents, thresholds and date always give the same flags, in
the same order (by kind, then local id). They do not understand what a document means.

| Kind | Rule | Printed as |
|---|---|---|
| `stale` | Last edited more than `--stale-days` ago (default 180) | possibly stale |
| `possible-conflict` | Two documents state the same `Key: value` line key with different values. Counted when the two share a title (`same-title-different-value`), or when at most 5 documents state that key (`same-key-different-value`) | possible conflict |
| `possible-duplicate` | The two texts are not identical, and their three-word sequences overlap by `--overlap` or more (Jaccard, default 0.8) | possible duplicate |

A pair is printed as `3~7`, two local row ids. `(partial)` after a flag means a document involved
was imported only in part, so the flag was computed on incomplete text. `doc_flags.detail` records
why (the keys, the overlap score, the age); it may quote the documents, so it stays in the local
database and is never printed.

Keys and values are compared in lower case with spacing, markdown emphasis and trailing
punctuation removed. Lines inside code blocks are ignored. Pairs are compared among the first 500
documents by local id; the output says how many pairs were not compared.

## What the rules miss

- A conflict stated in sentences. Only `Key: value` lines are read: "we release on Tuesdays" and
  "releases happen on Thursday" are not seen as disagreeing.
- The same fact under two different keys (`Release day` and `Deploy day`), or the same value
  written two ways (`9 to 5` and `09:00-17:00`), which is flagged although it agrees.
- A key that more than 5 documents state is treated as a per-document field (an owner, a status)
  and is compared only between documents with the same title.
- A stale document that someone touched without updating: any edit resets the last-edited time. A
  document with no last-edited time is never stale.
- Two exact copies. Identical text is not a possible duplicate under this rule; only near copies
  are. Translations and reworded copies are missed too.
- Text the tool did not return: truncated pages, attachments, comments, and databases shown as
  tables.

## API assumptions

Source for every line: the official SDK package `@notionhq/client` 5.35.2 on registry.npmjs.org,
read on 2026-12-15. **SDK package only, not verified live.** No workspace was contacted while this
was built and Notion's documentation site was not reachable. The tests run on invented responses
shaped as the SDK's types describe. OPP-0075 is the item that checks these against a real
workspace with a token its owner supplies. The same list is at the top of `src/docs/notion.ts`.

| # | Topic | Assumed |
|---|---|---|
| 1 | Endpoints | Base `https://api.notion.com/v1/`; `POST search`, `GET pages/{page_id}`, `GET pages/{page_id}/markdown` |
| 2 | Version header | `Notion-Version: 2025-09-03`, the SDK's default |
| 3 | Authentication | `Authorization: Bearer <integration token>` |
| 4 | Search body | `filter` on object `page`, `sort` by `last_edited_time`, `page_size` up to 100, `start_cursor` |
| 5 | Paging | `{ results, has_more, next_cursor }`; each visible page is returned once |
| 6 | Page object | `id`, `url`, `last_edited_time`, `in_trash`, `parent.page_id` for a page under a page, a `title` property made of `plain_text` pieces |
| 7 | Markdown response shape | `{ markdown, truncated, unknown_block_ids }`; `truncated`, any unknown block, or either field absent means the text is incomplete |
| 8 | Root-page narrowing | Search has no "under this page" filter, so the importer follows `parent.page_id` among the listed pages. A page under a database, a block or an unshared page counts as outside the root |
| 9 | Rate limits | Unknown. Requests go one at a time and are never retried; HTTP 429 ends the import with nothing written |
| 10 | Error codes | 401 refused token, 403 missing capability, 404 page not shared, 429 rate limit |
| 11 | Scopes | An internal integration with the "read content" capability, and each page or a parent shared with it |

## Confluence

The `confluence` source reads the current pages of **one space** on a **Confluence Cloud** site
(`<name>.atlassian.net`). Data Center and Server are not supported.

```bash
export CONFLUENCE_SITE=<name>.atlassian.net      # the host only: no https://, no path
export CONFLUENCE_EMAIL=...                       # the account the token belongs to
export CONFLUENCE_API_TOKEN=...                   # set by the site owner, in the shell only
npx lodestar docs import --embedded --data-dir .lodestar/docs-db --source confluence --space KEY
npx lodestar docs import --embedded --data-dir .lodestar/docs-db --source confluence --space KEY --root <page id>
```

### It only reads

The Confluence source can send exactly three requests, all GET, all to the one site, each with an
exact set of query parameters:

| Request | Allowed query | What for |
|---|---|---|
| `GET /wiki/api/v2/spaces` | exactly `keys=<KEY>` and `limit=1` | Find the space's id from its key |
| `GET /wiki/api/v2/spaces/{id}/pages` | `limit=250`, `status=current`, and an optional `cursor` | List the space's current pages, one result page at a time |
| `GET /wiki/api/v2/pages/{id}` | exactly `body-format=storage` | One page: title, link, version, edit time and its body |

Any other method, path, parameter, value, host, port, userinfo or fragment throws before a request
is sent, and so does a URL that only normalises to an allowed one. A redirect is refused and not
followed. The listing's `_links.next` is never followed as a URL: its path must be the same listing,
only its `cursor` is taken (checked for charset and length) and the next request is built here; a
cursor that comes back unchanged ends the run. Tests check each of these.

### The site, email and token

The site owner creates an API token for an account that can view the space (a read-only account
is best) and sets three environment variables where the import runs: `CONFLUENCE_SITE`,
`CONFLUENCE_EMAIL` and `CONFLUENCE_API_TOKEN`, or the names given with `--site-env`, `--email-env`
and `--token-env`. They are read each time a request is sent and sent as HTTP Basic
authentication. None of them is written to a config file, the database, the bus or any output, and
there is no `lodestar.yaml` key for them: a site host can name a company, and this repo is public.
An agent does not create the account or the token.

The three are read through the credential helper (`docs/vault.md`), as the Notion token is. With
`LODESTAR_VAULT_DIR` set, the agent running the import needs the grant `confluence:read`, each of
the three may be kept in the vault (connector `confluence`, scope `read`, named like the variable),
and each read is a row in the audit log; a vault that cannot be opened stops the import instead of
falling back to the environment. Without `LODESTAR_VAULT_DIR` the environment is read and nothing
is recorded. The vault key's own variable is refused as any of the three names.

The `--*-env` options take only **names** (upper-case letters, digits and underscores). `--space`
takes a space key (letters, digits and `_ ~ : -`, at most 128); it is URL-encoded by the code.
`--root` takes a page id (digits). No error or output repeats the site, the email, the token, the
space key, the root id or a variable name.

### Storage format to markdown

A page's body comes in Confluence's storage format (XHTML with `ac:` and `ri:` elements) and is
converted by `src/docs/confluence-storage.ts`, written here with no dependency:

| Storage format | Markdown |
|---|---|
| `p`, `div`, `h1`-`h6`, `hr`, `blockquote`, `pre` | Paragraphs, `#` headings, `---`, `>` quotes, fenced blocks |
| `strong`/`b`, `em`/`i`, `s`/`del`, `code`; `u`, `span` (text kept) | `**`, `_`, `~~`, backticks |
| `a href` | A link only for `http`, `https` and `mailto`; any other href keeps only its text |
| `ul`, `ol`, `li` (nested) | `-` and `1.` lists |
| `table`, `tbody`/`thead`/`tfoot`, `tr`, `th`, `td` (`colgroup` dropped) | A GFM table, each cell on one line |
| Entities (the common named ones, numeric) and CDATA | Their characters |
| `code` and `noformat` macros | A fenced block, with the `language` parameter |
| `info`, `note`, `warning`, `tip`, `panel`, `expand` macros | A quote headed by the macro's label and `title` |
| `ac:task-list` | `- [x]` and `- [ ]` |
| `ac:link` to a page | Its link text, or the page's title |
| `ac:image` | `&#91;image&#93;`, which reads as [image] (attachments are not imported) |
| `toc`, `anchor`, `children`, `pagetree` macros | Dropped: they hold no text of their own. This list is closed. One that does hold text (a body other than its parameters) marks the page partial |
| Text outside code (from entities and CDATA too) | Literal. Characters that could start markup (`\`, `<`, `>`, `[`, `]`, backticks, `~`, `@`, `&` before a letter or `#`, the `:` of `://` and the `.` of `www.`) are written as character references, so page text never becomes a link, an autolink, a fence or HTML. At the start of a line, a heading, setext, list, quote or thematic-break marker is backslash-escaped, and a table pipe is written `&#124;`. Code is kept verbatim; code inside link text is kept as plain text |
| Line breaks in text and code (CR, CRLF, LF, U+2028, U+2029, raw or as `&#13;` and the like) | All become `\n` once entities are decoded, so code nested in a list, quote, panel, heading, cell or task keeps its prefix on every line |

The stored body is markdown and reads as plain text once rendered. Anything that reads the raw stored
text without rendering it (search, embeddings) sees the character references themselves, such as
`https&#58;//`, `www&#46;`, `&#64;`, `&#126;` and `&#91;`; decode them first.

**What the converter misses.** Every other element or macro (for example `jira`, `include`,
`excerpt-include`, page layouts, emoticons, user mentions, dates, `sup`/`sub`, an unknown entity
name) keeps its plain text and **marks the page partial**. Macro parameters are settings and are not
kept. A page that is partial is stored and marked `truncated` when it has no row yet, and is kept as
stored when it has one; the run exits 3 and the counts say how many. Expect many real pages to come
in partial. Text in images and attachments is not read.

A body that is malformed (an unclosed or mismatched tag, an unquoted attribute, a bad entity), over
1,000,000 characters, nested more than 40 deep, or that would become more than 4,000,000 characters
of markdown makes that page unreadable: its stored row, if any, is left alone.

### Confluence API assumptions

Source for every line: the typings and request code of the npm package `confluence.js` 3.3.1 on
registry.npmjs.org, read on 2026-12-15, a community client that Atlassian does not publish.
**Community package only, not verified live.** No site was contacted while this was built and
Atlassian's developer documentation was not reachable. The tests run on invented responses shaped
as that package's types describe. A candidate item checks these against a real site with a token
its owner supplies. The same list is at the top of `src/docs/confluence.ts`.

| # | Topic | Assumed |
|---|---|---|
| 1 | Endpoints | Cloud REST v2 under `https://<site>.atlassian.net/wiki/api/v2/`: `spaces`, `spaces/{id}/pages`, `pages/{id}` |
| 2 | Site | A host of the form `<name>.atlassian.net` |
| 3 | Authentication | HTTP Basic, `email:api_token` in UTF-8, base64 |
| 4 | Space lookup | `{ results: [{ id, key }] }`; the entry whose `key` matches; ids are strings of digits |
| 5 | Paging | `{ results, _links: { next } }`; `next` is a path back to the same listing with a `cursor`; none on the last page; `limit` up to 250 |
| 6 | Page object | `id`, `status`, `title`, `parentId` and `parentType`, `version.number` and `version.createdAt`, `body.storage.{representation, value}`, `_links.base` and `_links.webui` |
| 7 | Storage format | XHTML with `ac:` and `ri:` elements, as converted above |
| 8 | Root-page narrowing | The importer follows `parentId` among the listed pages, only when `parentType` is `page`. A page under a folder, a database or anything else counts as outside the root |
| 9 | Archived pages | Skipped like trashed and deleted ones; the listing asks for `status=current`, so this matters only for a page archived between the listing and the read |
| 10 | Rate limits | Unknown. Requests go one at a time and are never retried; HTTP 429 ends the import with nothing written |
| 11 | Error codes | 401 refused token, 403 no permission, 404 page or space gone or not visible, 429 rate limit |
| 12 | Scopes | The token acts as its account, which needs View on the space |

## Adding another tool

A source implements `DocsSource` in `src/docs/types.ts`: `listDocs(cursor)` and `getDoc(id)`,
returning tool-neutral documents. The importer and the flag rules do not change. A source never
fills a field it could not read with an empty value: it throws a `DocsSourceError` with scope
`doc` for one unreadable document, or scope `run` when nothing more can be read, and its messages
are fixed text.
