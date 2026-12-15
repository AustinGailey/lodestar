-- 0001: opportunities, the first slice of the Source of Truth data model (decision 0014).
--
-- The YAML files under matrix/opportunities on `main` stay the source of truth. These tables are a
-- derived copy that `lodestar db import` rebuilds. Never edit a row by hand: change the file.
--
-- The CHECK lists below are written by hand from the const arrays in src/matrix/schema.ts.
-- test/db.test.ts reads them back from the catalog and compares them with those arrays, so a
-- changed array fails the test until a NEW migration changes the constraint. Never edit this file
-- once it has merged: the runner refuses an applied migration whose content changed.

CREATE TABLE opportunities (
  id          text PRIMARY KEY CONSTRAINT opportunities_id_check CHECK (id ~ '^OPP-[0-9]{4}$'),
  file_name   text NOT NULL UNIQUE,
  title       text NOT NULL,
  type        text NOT NULL CONSTRAINT opportunities_type_check
              CHECK (type IN ('build', 'automation', 'skill', 'data-feed', 'access-request')),
  pillar      text NOT NULL CONSTRAINT opportunities_pillar_check
              CHECK (pillar IN ('existing-systems', 'agility-accessibility', 'risks-opportunities', 'golden-path', 'security-stability', 'governance')),
  milestone   text,
  theater     text CONSTRAINT opportunities_theater_check
              CHECK (theater IN ('business', 'platform', 'communities', 'social')),
  category    text,
  status      text NOT NULL CONSTRAINT opportunities_status_check
              CHECK (status IN ('candidate', 'scored', 'selected', 'done', 'rejected')),
  summary     text NOT NULL,
  agent_mode  text NOT NULL CONSTRAINT opportunities_agent_mode_check
              CHECK (agent_mode IN ('autonomous', 'agent+review', 'human-led')),
  due         date,
  owner       text,
  source      text[] NOT NULL,
  acceptance  text[] NOT NULL DEFAULT '{}',
  -- scores, rationale and actuals as the schema parses them (defaults applied).
  scores      jsonb CONSTRAINT opportunities_effort_check
              CHECK (scores IS NULL OR (scores ->> 'effort')::integer IN (1, 2, 3, 5, 8, 13, 20)),
  rationale   jsonb,
  actuals     jsonb,
  -- The parsed file exactly as written, before the schema applies its defaults.
  doc         jsonb NOT NULL,
  -- The file's bytes. bytea, not text, so that a byte order mark, CRLF line ends, a missing final
  -- newline and any byte sequence at all come back unchanged.
  raw         bytea NOT NULL,
  raw_sha256  text NOT NULL CONSTRAINT opportunities_raw_sha256_check CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX opportunities_status_idx ON opportunities (status);

-- depends_on as rows, so the graph can be queried. `position` keeps the order written in the file.
CREATE TABLE opportunity_deps (
  opp_id     text NOT NULL REFERENCES opportunities (id) ON DELETE CASCADE,
  depends_on text NOT NULL REFERENCES opportunities (id),
  position   integer NOT NULL,
  PRIMARY KEY (opp_id, position),
  CONSTRAINT opportunity_deps_no_self CHECK (opp_id <> depends_on)
);

CREATE INDEX opportunity_deps_depends_on_idx ON opportunity_deps (depends_on);
