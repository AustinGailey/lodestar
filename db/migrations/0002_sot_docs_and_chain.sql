-- 0002: Source of Truth documents with a pgvector embedding, and stubs for the rest of the chain:
-- systems -> connections -> sot_docs -> skills -> opportunities -> automations -> runs.
--
-- Only sot_docs has real columns. The stubs (id, name, attrs, timestamps and the foreign keys along
-- the chain) exist so that later items add columns by migration instead of inventing the shape.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE systems (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL UNIQUE,
  attrs      jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE connections (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  system_id  bigint NOT NULL REFERENCES systems (id),
  name       text NOT NULL,
  attrs      jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (system_id, name)
);

-- The embedding has 1536 dimensions (decision 0015): a placeholder until an embedding model is
-- chosen, under the 2000 that an HNSW index on `vector` can hold. It is nullable, nothing in this
-- migration computes one, and a different size is a new migration that rebuilds column and index.
CREATE TABLE sot_docs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  connection_id bigint REFERENCES connections (id),
  path          text NOT NULL UNIQUE,
  title         text NOT NULL,
  body          text NOT NULL,
  embedding     vector(1536),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sot_docs_embedding_hnsw ON sot_docs USING hnsw (embedding vector_cosine_ops);

CREATE TABLE skills (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_doc_id bigint REFERENCES sot_docs (id),
  name          text NOT NULL UNIQUE,
  attrs         jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE automations (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  opportunity_id text REFERENCES opportunities (id),
  skill_id       bigint REFERENCES skills (id),
  name           text NOT NULL UNIQUE,
  attrs          jsonb NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE runs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  automation_id bigint NOT NULL REFERENCES automations (id),
  name          text NOT NULL,
  attrs         jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
