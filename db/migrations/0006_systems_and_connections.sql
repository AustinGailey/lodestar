-- 0006: the first real shape for systems and connections (decision 0017), written by the Discovery
-- version-control feed. Both tables were stubs from 0002 (id, name, attrs, timestamps).
--
-- A system is something the company runs or relies on: an organisation on a version control tool, a
-- repository, a CI service, a way of deploying. A connection is a directed link that starts at one
-- system: the read-only feed Discovery holds on it (no target), or its relation to another system
-- (a repository is hosted on a version control organisation, built by a CI service, deployed with a
-- deploy tool). What differs per tool stays in attrs.
--
-- The kind lists are written by hand here and checked against SYSTEM_KINDS and CONNECTION_KINDS in
-- src/discovery/vcs.ts by a test. A new kind is a new migration that replaces the constraint.

ALTER TABLE systems
  ADD COLUMN kind         text NOT NULL DEFAULT 'other'
    CONSTRAINT systems_kind_check CHECK (kind IN ('version-control', 'repository', 'ci', 'deploy', 'other')),
  -- Which feed reported it (the tool's id, such as 'github'). NULL when it was written by hand.
  ADD COLUMN source       text,
  -- What the source calls it: the organisation's name, 'organisation/repository', a CI service's id.
  ADD COLUMN external_id  text,
  ADD COLUMN url          text,
  -- When a feed last saw it. A system that is gone from its source keeps its row and an old date.
  ADD COLUMN last_seen_at timestamptz;

CREATE INDEX systems_kind ON systems (kind);
CREATE INDEX systems_source ON systems (source, external_id);

ALTER TABLE connections
  ADD COLUMN kind             text NOT NULL DEFAULT 'other'
    CONSTRAINT connections_kind_check CHECK (kind IN ('data-feed', 'hosted-on', 'built-by', 'deployed-with', 'other')),
  -- The system at the other end. NULL for a data feed, which is Discovery's own link to system_id.
  ADD COLUMN target_system_id bigint REFERENCES systems (id),
  ADD COLUMN source           text,
  ADD COLUMN last_seen_at     timestamptz,
  ADD CONSTRAINT connections_not_to_itself CHECK (target_system_id IS NULL OR target_system_id <> system_id);

CREATE INDEX connections_kind ON connections (kind);
CREATE INDEX connections_target ON connections (target_system_id);
