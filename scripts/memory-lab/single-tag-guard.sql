-- Dedicated memory-lab database only. Run after the pinned Hindsight migrations,
-- in the same transaction as single-tag-guard-corpus.sql and before the API starts.
DO $$
BEGIN
    IF current_database() <> 'memory_lab' THEN
        RAISE EXCEPTION 'single-tag guard requires the dedicated memory_lab database';
    END IF;
END;
$$;

LOCK TABLE public.memory_units IN SHARE ROW EXCLUSIVE MODE;
CREATE SCHEMA IF NOT EXISTS grimoire_lab_guard;

-- Validate preexisting rows on every startup, not merely on first install.
ALTER TABLE public.memory_units
    DROP CONSTRAINT IF EXISTS grimoire_lab_single_tag,
    ADD CONSTRAINT grimoire_lab_single_tag CHECK (
        coalesce(array_ndims(tags) = 1 AND cardinality(tags) = 1
                 AND tags[1] ~ '[^[:space:]]', false)
    ),
    DROP CONSTRAINT IF EXISTS grimoire_lab_observation_scope,
    ADD CONSTRAINT grimoire_lab_observation_scope CHECK (
        observation_scopes IS NULL
        OR observation_scopes IN (
            'null'::jsonb, '"combined"'::jsonb, '"per_tag"'::jsonb, '"all_combinations"'::jsonb, '[]'::jsonb
        )
        OR observation_scopes = jsonb_build_array(to_jsonb(tags))
    ),
    DROP CONSTRAINT IF EXISTS grimoire_lab_observation_evidence,
    ADD CONSTRAINT grimoire_lab_observation_evidence CHECK (
        fact_type <> 'observation'
        OR coalesce(array_ndims(source_memory_ids) = 1 AND cardinality(source_memory_ids) > 0, false)
    );

CREATE OR REPLACE FUNCTION grimoire_lab_guard.keep_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF (OLD.id, OLD.bank_id, OLD.tags, OLD.fact_type = 'observation') IS DISTINCT FROM
       (NEW.id, NEW.bank_id, NEW.tags, NEW.fact_type = 'observation') THEN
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
    SELECT observation_id, fact.id, bank, scope, fact.fact_type
    FROM public.memory_units AS fact
    WHERE fact.id = ANY(ids) AND fact.bank_id = bank AND fact.tags = scope
      AND fact.fact_type IN ('world', 'experience')
    ORDER BY fact.id
    FOR KEY SHARE OF fact;
    GET DIAGNOSTICS linked = ROW_COUNT;

    -- DISTINCT includes a NULL member as a missing source, unlike COUNT(DISTINCT id).
    IF linked <> (SELECT count(*) FROM (SELECT DISTINCT id FROM unnest(ids) AS wanted(id)) AS requested) THEN
        RAISE EXCEPTION 'observation requires live facts from its own bank and tag'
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
