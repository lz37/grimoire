export const SCHEMA_VERSION = 1
export const EVENTS_PER_CHUNK = 128

export const CREATE_SCHEMA = `
  CREATE SCHEMA dsh_scribe;
  CREATE TABLE dsh_scribe.schema_version (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version integer NOT NULL,
    store_id uuid NOT NULL DEFAULT gen_random_uuid()
  );
  CREATE TABLE dsh_scribe.deployments (
    deployment text PRIMARY KEY,
    lock_id integer GENERATED ALWAYS AS IDENTITY UNIQUE NOT NULL
  );
  CREATE TABLE dsh_scribe.kv_units (
    deployment text NOT NULL REFERENCES dsh_scribe.deployments ON DELETE CASCADE,
    domain text NOT NULL,
    version bigint NOT NULL CHECK (version >= 0),
    global_value json,
    PRIMARY KEY (deployment, domain)
  );
  -- A record key is JSON-encoded text. Unlike a btree key, a hash index
  -- accepts long keys and still uses exact equality to resolve collisions.
  CREATE TABLE dsh_scribe.kv_records (
    deployment text NOT NULL,
    domain text NOT NULL,
    table_name text NOT NULL,
    record_key text NOT NULL,
    value json NOT NULL,
    FOREIGN KEY (deployment, domain) REFERENCES dsh_scribe.kv_units ON DELETE CASCADE
  );
  CREATE INDEX kv_records_unit ON dsh_scribe.kv_records (deployment, domain);
  CREATE INDEX kv_records_key ON dsh_scribe.kv_records USING hash (record_key);
  CREATE TABLE dsh_scribe.sessions (
    deployment text NOT NULL REFERENCES dsh_scribe.deployments ON DELETE CASCADE,
    session_id text NOT NULL,
    generation uuid NOT NULL,
    revision uuid NOT NULL,
    header json NOT NULL,
    inherited_count bigint NOT NULL CHECK (inherited_count >= 0),
    event_count bigint NOT NULL CHECK (event_count >= inherited_count),
    PRIMARY KEY (deployment, session_id)
  );
  CREATE TABLE dsh_scribe.session_chunks (
    deployment text NOT NULL,
    session_id text NOT NULL,
    first_seq bigint NOT NULL CHECK (first_seq >= 0),
    event_count integer NOT NULL CHECK (event_count BETWEEN 1 AND ${EVENTS_PER_CHUNK}),
    digest text NOT NULL,
    events json NOT NULL,
    PRIMARY KEY (deployment, session_id, first_seq),
    FOREIGN KEY (deployment, session_id) REFERENCES dsh_scribe.sessions ON DELETE CASCADE
  );
  INSERT INTO dsh_scribe.schema_version (version) VALUES (${SCHEMA_VERSION});
`
