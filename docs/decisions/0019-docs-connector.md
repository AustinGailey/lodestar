# 0019: Docs connector: Notion first, read-only by an exact allowlist, content stays local

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0021
- **Decided by:** the builder's plan, approved with conditions by an independent reviewer on the
  bus (plan check `auto` at automation level autopilot). The conditions are part of this record.

## Context
OPP-0021 asks for a connector that pulls a company's existing documents into the Source of Truth
for grounding and gap analysis, and that flags stale or contradictory ones. The item names two
tools. Decision 0004 asks that a connector sit behind an interface any tool can implement. This
repo is public, and a company's documents hold private names.

## Decision
- **One interface, Notion first.** `DocsSource` (`listDocs`, `getDoc`) returns tool-neutral
  documents. Notion is the first source: one token type and one base URL, and the API returns a
  page as markdown, so no format converter is needed. Confluence is a second implementation
  (OPP-0076, [decision 0030](0030-confluence-docs-source.md)).
- **Read-only is enforced, not promised.** The Notion source can send three requests (method,
  fixed origin, path pattern; POST only for search). Anything else throws before a request is
  sent. Redirects are refused, so the token never leaves the origin. No SDK dependency: plain
  `fetch`, injected in tests.
- **The token comes from an environment variable at call time** and is never stored or printed.
- **Imported content stays in the local database.** Output, errors, the bus and pull requests
  carry counts and local row ids only: no titles, text, links or source ids. There is no flag to
  show titles. `doc_flags.detail` is local and never printed. The data folder must be outside git
  or ignored by it.
- **Provenance by migration.** `sot_docs` gains source, source id, link, version, edit time, fetch
  time, content hash and a truncated mark; `(source, source_id)` is unique, so import is
  idempotent. `path` is derived from source and source id, never the title. Existing rows survive.
- **Flags are candidates for a human.** Three deterministic rules (age, a declared `Key: value`
  that differs, heavy word overlap), worded "possibly stale", "possible conflict", "possible
  duplicate". No claim of semantic understanding; the guide lists what the rules miss.
- **Built without a live read.** The API facts come from the official SDK package only. Every
  assumption is listed in `src/docs/notion.ts` and the guide. Tests use invented fixtures: no
  network, no account, no token. Verifying against a real workspace is OPP-0075 and needs a token
  the owner creates.

## One narrowing made while building
The plan's conflict rule compared any two documents that state the same key. On a real workspace
a key such as an owner or a status appears in most documents with different values, and every
pair would be flagged. So a key stated by more than 5 documents is compared only between
documents with the same title. This flags less than the plan described, never more.

## Added after the code review
- **Nothing the caller passed is printed.** `--token-env` accepts only a name (upper-case letters,
  digits, underscores). Because a pasted token can still have that shape, no message repeats the
  name either: every error in this feature is fixed text.
- **Unknown is not empty.** A stored document is replaced only by a complete, successful read. A
  partial, failed or malformed read leaves the row as stored; nothing is deleted or blanked. A run
  that could not read every document whole exits 3 and prints the counts. A failure that is not
  about one document ends the run with nothing written (exit 1). The table is in the guide.

## Consequences
- Until OPP-0075 runs, the Notion source may fail on its first real read; it fails closed, with
  nothing written.
- Search and embeddings are not part of this: `embedding` stays empty, and is cleared when a
  document's text changes.
- The import never deletes. A page trashed or unshared after import stays until removed by hand.

## Not done here
Confluence, embeddings and search, write-back, attachments and comments, databases as tables,
scheduling, a hosted database, Systems and Connections records for the source.
