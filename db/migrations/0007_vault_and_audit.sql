-- 0007: the credential vault, its grants, and the append-only audit log (docs/vault.md, decision 0066).
--
-- 0003 and 0006 are unused on main (0006 was taken by an open pull request when this was written);
-- migrations apply in name order, so a gap is harmless.

-- One row per secret. The value is only ever here as AES-256-GCM ciphertext; the key is never in the
-- database. `nonce`, `ciphertext` and `tag` are standard base64. The cipher's associated data binds
-- format, connector, name, scope and key_id, so editing any of those columns makes the row unreadable.
CREATE TABLE vault_secrets (
  connector  text NOT NULL CHECK (connector ~ '^[a-z][a-z0-9_-]{0,47}$'),
  name       text NOT NULL CHECK (name ~ '^[A-Za-z_][A-Za-z0-9_]{0,99}$'),
  scope      text NOT NULL CHECK (scope ~ '^[a-z][a-z0-9_-]{0,47}$'),
  format     integer NOT NULL CHECK (format = 1),
  key_id     text NOT NULL CHECK (key_id ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  nonce      text NOT NULL CHECK (length(nonce) = 16),
  ciphertext text NOT NULL CHECK (length(ciphertext) > 0),
  tag        text NOT NULL CHECK (length(tag) = 24),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connector, name, scope)
);

-- Least privilege: an agent may use a connector's scope only when a row here says so. No row, no access.
CREATE TABLE vault_grants (
  agent_id   text NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 100),
  connector  text NOT NULL CHECK (connector ~ '^[a-z][a-z0-9_-]{0,47}$'),
  scope      text NOT NULL CHECK (scope ~ '^[a-z][a-z0-9_-]{0,47}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, connector, scope)
);

-- The audit log. One row per attempt, who and what and how it ended, never the input, the result, an
-- error text, a denial reason, a URL or a secret. `hash` is SHA-256 over a JSON array of the row's
-- own fields (seq included) and `prev_hash`; the first row's `prev_hash` is 64 zeros.
--
-- The chain is not keyed. It shows an edit that was not carried through; it cannot show a rewrite by
-- someone who recomputes every later hash, a cut tail or a replaced log. Those are caught only by
-- comparing against a head (`seq:hash`) that was written down elsewhere (`lodestar audit verify`).
CREATE TABLE audit_log (
  seq       bigint PRIMARY KEY CHECK (seq >= 1),
  at        text NOT NULL,
  agent_id  text NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 100),
  connector text CHECK (connector ~ '^[a-z][a-z0-9_-]{0,47}$'),
  scope     text CHECK (scope ~ '^[a-z][a-z0-9_-]{0,47}$'),
  tool      text NOT NULL CHECK (length(tool) BETWEEN 1 AND 100),
  status    text NOT NULL CHECK (status IN ('ok', 'denied', 'error')),
  prev_hash text NOT NULL UNIQUE CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash      text NOT NULL UNIQUE CHECK (hash ~ '^[0-9a-f]{64}$'),
  CHECK ((connector IS NULL) = (scope IS NULL))
);

CREATE FUNCTION audit_log_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP;
END;
$$;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only();
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();
