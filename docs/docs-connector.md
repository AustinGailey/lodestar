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

Notion is the first source. Confluence is OPP-0076.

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

## Adding another tool

A source implements `DocsSource` in `src/docs/types.ts`: `listDocs(cursor)` and `getDoc(id)`,
returning tool-neutral documents. The importer and the flag rules do not change. A source never
fills a field it could not read with an empty value: it throws a `DocsSourceError` with scope
`doc` for one unreadable document, or scope `run` when nothing more can be read, and its messages
are fixed text.
