-- Dedicated memory-lab database only. Run after the pinned Hindsight migrations,
-- in the same transaction as scope-guard-corpus.sql and before the API starts.
DO $$
BEGIN
    IF current_database() <> 'memory_lab' THEN
        RAISE EXCEPTION 'scope guard requires the dedicated memory_lab database';
    END IF;
END;
$$;

LOCK TABLE public.memory_units IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.documents, public.chunks, public.banks IN SHARE ROW EXCLUSIVE MODE;
CREATE SCHEMA IF NOT EXISTS grimoire_lab_guard;

-- Rawless storage is a database invariant, not a request or bank-config setting.
-- Hindsight reserves a pending document with empty text before setting it to
-- NULL. Neither state carries source text; even a transient nonempty value does.
ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS grimoire_lab_rawless_document,
    ADD CONSTRAINT grimoire_lab_rawless_document CHECK (original_text IS NULL OR original_text = '');
ALTER TABLE public.chunks
    DROP CONSTRAINT IF EXISTS grimoire_lab_rawless_chunk,
    ADD CONSTRAINT grimoire_lab_rawless_chunk CHECK (chunk_text = '');

CREATE OR REPLACE FUNCTION grimoire_lab_guard.assert_rawless_config(cfg jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    entry record;
    normalized text;
BEGIN
    IF cfg IS NULL OR jsonb_typeof(cfg) <> 'object' THEN
        RAISE EXCEPTION 'rawless lab bank config must be a JSON object'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'grimoire_lab_rawless_config';
    END IF;
    FOR entry IN SELECT key, value FROM jsonb_each(cfg) LOOP
        normalized := lower(regexp_replace(entry.key, '^HINDSIGHT_API_', '', 'i'));
        IF normalized IN ('store_document_text', 'recall_include_chunks')
           AND entry.value NOT IN ('false'::jsonb, 'null'::jsonb) THEN
            RAISE EXCEPTION 'rawless lab banks cannot enable raw document or chunk storage'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'grimoire_lab_rawless_config';
        END IF;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION grimoire_lab_guard.check_bank_config() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    PERFORM grimoire_lab_guard.assert_rawless_config(NEW.config);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS grimoire_lab_rawless_bank_config ON public.banks;
CREATE TRIGGER grimoire_lab_rawless_bank_config
    BEFORE INSERT OR UPDATE ON public.banks
    FOR EACH ROW EXECUTE FUNCTION grimoire_lab_guard.check_bank_config();

SELECT grimoire_lab_guard.assert_rawless_config(config) FROM public.banks;

CREATE OR REPLACE FUNCTION grimoire_lab_guard.semantic_tag(tag varchar) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
    SELECT tag = 'global' OR tag ~ '^(node|project):[[:space:]]*[^[:space:]]';
$$;

CREATE OR REPLACE FUNCTION grimoire_lab_guard.valid_tags(tags varchar[], observation boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
    SELECT coalesce(array_ndims(tags) = 1, false)
        AND EXISTS (SELECT FROM unnest(tags) AS member(tag) WHERE grimoire_lab_guard.semantic_tag(tag))
        AND NOT EXISTS (
            SELECT FROM unnest(tags) AS member(tag)
            WHERE tag IS NULL OR tag !~ '[^[:space:]]'
               OR (observation AND NOT grimoire_lab_guard.semantic_tag(tag))
        );
$$;

CREATE OR REPLACE FUNCTION grimoire_lab_guard.valid_observation_scopes(tags varchar[], scopes jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
    SELECT CASE
        WHEN scopes IS NULL OR scopes IN ('null'::jsonb, '[]'::jsonb) THEN true
        WHEN jsonb_typeof(scopes) <> 'array' THEN false
        ELSE ARRAY(SELECT DISTINCT scope FROM jsonb_array_elements(scopes) AS item(scope) ORDER BY scope)
            = ARRAY(
                SELECT DISTINCT jsonb_build_array(tag) AS scope
                FROM unnest(tags) AS member(tag)
                WHERE grimoire_lab_guard.semantic_tag(tag)
                ORDER BY scope
            )
    END;
$$;

-- Validate preexisting rows on every startup, not merely on first install.
ALTER TABLE public.memory_units
    DROP CONSTRAINT IF EXISTS grimoire_lab_single_tag,
    DROP CONSTRAINT IF EXISTS grimoire_lab_tags,
    ADD CONSTRAINT grimoire_lab_tags CHECK (grimoire_lab_guard.valid_tags(tags, fact_type = 'observation')),
    DROP CONSTRAINT IF EXISTS grimoire_lab_observation_scope,
    ADD CONSTRAINT grimoire_lab_observation_scope CHECK (
        grimoire_lab_guard.valid_observation_scopes(tags, observation_scopes)
    ),
    DROP CONSTRAINT IF EXISTS grimoire_lab_observation_evidence,
    ADD CONSTRAINT grimoire_lab_observation_evidence CHECK (
        fact_type <> 'observation'
        OR coalesce(array_ndims(source_memory_ids) = 1 AND cardinality(source_memory_ids) > 0, false)
    );

CREATE OR REPLACE FUNCTION grimoire_lab_guard.keep_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF (OLD.id, OLD.bank_id, OLD.fact_type = 'observation') IS DISTINCT FROM
       (NEW.id, NEW.bank_id, NEW.fact_type = 'observation') OR
       NOT coalesce(OLD.tags @> NEW.tags AND NEW.tags @> OLD.tags, false) THEN
        RAISE EXCEPTION 'memory identity and scope are immutable in the lab'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'grimoire_lab_scope_immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER grimoire_lab_keep_identity
    BEFORE UPDATE OF id, bank_id, tags, fact_type ON public.memory_units
    FOR EACH ROW EXECUTE FUNCTION grimoire_lab_guard.keep_identity();

-- Mirror only provenance keys. A deferred source FK prevents deleting/replacing a
-- fact out from under a concurrent observation, but allows Hindsight to remove the
-- observation and its sources in either order within a curation/cleanup transaction.
CREATE UNIQUE INDEX IF NOT EXISTS grimoire_lab_source_key
    ON public.memory_units (id, bank_id, tags, fact_type);

DROP TABLE IF EXISTS grimoire_lab_guard.sources;
CREATE TABLE grimoire_lab_guard.sources (
    observation_id uuid NOT NULL REFERENCES public.memory_units (id) ON DELETE CASCADE,
    source_id uuid NOT NULL,
    bank_id text NOT NULL,
    tags varchar[] NOT NULL,
    source_type text NOT NULL CHECK (source_type IN ('world', 'experience')),
    PRIMARY KEY (observation_id, source_id),
    CONSTRAINT grimoire_lab_source_proof FOREIGN KEY (source_id, bank_id, tags, source_type)
        REFERENCES public.memory_units (id, bank_id, tags, fact_type)
        ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX grimoire_lab_source_references ON grimoire_lab_guard.sources (source_id);

CREATE OR REPLACE FUNCTION grimoire_lab_guard.check_sources(
    observation_id uuid, bank text, scope varchar[], ids uuid[]
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    linked bigint;
BEGIN
    INSERT INTO grimoire_lab_guard.sources (observation_id, source_id, bank_id, tags, source_type)
    SELECT observation_id, fact.id, bank, fact.tags, fact.fact_type
    FROM public.memory_units AS fact
    WHERE fact.id = ANY(ids) AND fact.bank_id = bank AND fact.tags @> scope
      AND fact.fact_type IN ('world', 'experience')
    ORDER BY fact.id
    FOR KEY SHARE OF fact;
    GET DIAGNOSTICS linked = ROW_COUNT;

    -- DISTINCT includes a NULL member as a missing source, unlike COUNT(DISTINCT id).
    IF linked <> (SELECT count(*) FROM (SELECT DISTINCT id FROM unnest(ids) AS wanted(id)) AS requested) THEN
        RAISE EXCEPTION 'observation requires live facts in its bank that cover all its tags'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'grimoire_lab_source_scope';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION grimoire_lab_guard.record_sources() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.fact_type <> 'observation' THEN
        RETURN NULL;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF OLD.source_memory_ids IS NOT DISTINCT FROM NEW.source_memory_ids THEN
            RETURN NULL;
        END IF;
        DELETE FROM grimoire_lab_guard.sources WHERE observation_id = NEW.id;
    END IF;
    PERFORM grimoire_lab_guard.check_sources(NEW.id, NEW.bank_id, NEW.tags, NEW.source_memory_ids);
    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER grimoire_lab_record_sources
    AFTER INSERT OR UPDATE OF source_memory_ids ON public.memory_units
    FOR EACH ROW EXECUTE FUNCTION grimoire_lab_guard.record_sources();

SELECT grimoire_lab_guard.check_sources(id, bank_id, tags, source_memory_ids)
FROM public.memory_units
WHERE fact_type = 'observation';

-- Resolve all recreated references now. The corpus temporarily defers this same
-- FK where it exercises Hindsight's delete-and-clean-up sequence.
SET CONSTRAINTS grimoire_lab_guard.grimoire_lab_source_proof IMMEDIATE;
SET CONSTRAINTS grimoire_lab_guard.grimoire_lab_source_proof DEFERRED;
