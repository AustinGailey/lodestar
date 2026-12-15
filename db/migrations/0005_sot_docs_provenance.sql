-- 0005: where a Source of Truth document came from, and the flags raised on it (OPP-0021).
--
-- A docs connector (docs/docs-connector.md) reads documents from a company's documentation tool
-- and keeps them in sot_docs. Each imported row records its source, so a reader can go back to the
-- original, and a second import updates the same row instead of adding one.
--
-- Rows that exist already survive: every new column is nullable or has a default, and the unique
-- index treats rows without a source as distinct (NULLs never collide).
--
-- `sot_docs.path` stays NOT NULL UNIQUE. For an imported row the importer derives it from the
-- source and the source's own id, as `<source>/<source_id>` (for example `notion/<page id>`).
-- It is never derived from the title: titles change, repeat, and may hold private names.

ALTER TABLE sot_docs
  ADD COLUMN source           text,
  ADD COLUMN source_id        text,
  ADD COLUMN source_url       text,
  ADD COLUMN source_version   text,
  ADD COLUMN source_edited_at timestamptz,
  ADD COLUMN fetched_at       timestamptz,
  ADD COLUMN content_sha256   text,
  ADD COLUMN truncated        boolean NOT NULL DEFAULT false;

-- A row has both a source and a source id, or neither.
ALTER TABLE sot_docs ADD CONSTRAINT sot_docs_source_pair CHECK ((source IS NULL) = (source_id IS NULL));

CREATE UNIQUE INDEX sot_docs_source_key ON sot_docs (source, source_id);

-- Findings for a human to look at. A flag is a candidate, not a verdict: the rules are simple and
-- deterministic and do not understand what a document means. `detail` may quote the documents, so
-- it stays in this local database and is never printed by the CLI.
CREATE TABLE doc_flags (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  doc_id       bigint NOT NULL REFERENCES sot_docs (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('stale', 'possible-conflict', 'possible-duplicate')),
  other_doc_id bigint REFERENCES sot_docs (id) ON DELETE CASCADE,
  rule         text NOT NULL,
  partial      boolean NOT NULL DEFAULT false,
  detail       jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX doc_flags_doc ON doc_flags (doc_id);
