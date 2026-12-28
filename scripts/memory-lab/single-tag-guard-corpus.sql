-- The launcher runs this in the guard install transaction. Even successful
-- synthetic writes are rolled back; any missed rejection aborts startup.
SAVEPOINT grimoire_lab_corpus;

DO $$
DECLARE
    first_bank text := 'guard-test-' || gen_random_uuid();
    second_bank text := 'guard-test-' || gen_random_uuid();
    rawless_bank text := 'guard-rawless-' || gen_random_uuid();
    rawless_doc text := 'guard-rawless-doc-' || gen_random_uuid();
    rawless_chunk text := 'guard-rawless-chunk-' || gen_random_uuid();
    alpha uuid := gen_random_uuid();
    alpha2 uuid := gen_random_uuid();
    beta uuid := gen_random_uuid();
    other_bank uuid := gen_random_uuid();
    observation uuid := gen_random_uuid();
    sample_tags varchar[];
    sample_sources uuid[];
    rejected_by text;
BEGIN
    INSERT INTO public.banks (bank_id) VALUES (first_bank), (second_bank);
    INSERT INTO public.banks (bank_id, config)
        VALUES (rawless_bank, '{"store_document_text": false, "recall_include_chunks": false}'::jsonb);
    INSERT INTO public.documents (id, bank_id, original_text)
        VALUES (rawless_doc, rawless_bank, '');
    INSERT INTO public.chunks (chunk_id, document_id, bank_id, chunk_index, chunk_text)
        VALUES (rawless_chunk, rawless_doc, rawless_bank, 0, '');
    INSERT INTO public.memory_units (id, bank_id, tags, text, event_date) VALUES
        (alpha, first_bank, ARRAY['alpha'], 'synthetic source A', now()),
        (alpha2, first_bank, ARRAY['alpha'], 'synthetic source B', now()),
        (beta, first_bank, ARRAY['beta'], 'synthetic other tag', now()),
        (other_bank, second_bank, ARRAY['alpha'], 'synthetic other bank', now());
    INSERT INTO public.memory_units (id, bank_id, tags, text, event_date, fact_type, source_memory_ids)
        VALUES (observation, first_bank, ARRAY['alpha'], 'synthetic observation', now(), 'observation', ARRAY[alpha]);
    UPDATE public.memory_units SET source_memory_ids = ARRAY[alpha, alpha2] WHERE id = observation;
    UPDATE public.memory_units SET text = 'synthetic corrected fact', fact_type = 'experience' WHERE id = alpha;

    FOR sample_tags IN SELECT value FROM (VALUES (
        ARRAY[]::varchar[]), (ARRAY['alpha', 'beta']::varchar[]),
        (ARRAY[NULL]::varchar[]), (ARRAY['']::varchar[]), (ARRAY[E' \t']::varchar[])
    ) AS samples(value) LOOP
        BEGIN
            INSERT INTO public.memory_units (bank_id, tags, text, event_date)
                VALUES (first_bank, sample_tags, 'synthetic rejected fact', now());
            RAISE EXCEPTION 'single-tag guard accepted an invalid tag array';
        EXCEPTION WHEN check_violation THEN
            GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
            IF rejected_by <> 'grimoire_lab_single_tag' THEN RAISE; END IF;
        END;
    END LOOP;

    BEGIN
        INSERT INTO public.memory_units (bank_id, tags, text, event_date, observation_scopes)
            VALUES (first_bank, ARRAY['alpha'], 'synthetic rejected scope', now(), '[["beta"]]');
        RAISE EXCEPTION 'single-tag guard accepted consolidation into another tag';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_observation_scope' THEN RAISE; END IF;
    END;

    BEGIN
        INSERT INTO public.memory_units (bank_id, tags, text, event_date, fact_type, source_memory_ids)
            VALUES (first_bank, ARRAY['alpha'], 'synthetic rejected observation', now(), 'observation', ARRAY[]::uuid[]);
        RAISE EXCEPTION 'single-tag guard accepted an observation without proof';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_observation_evidence' THEN RAISE; END IF;
    END;

    FOR sample_sources IN SELECT value FROM (VALUES
        (ARRAY[alpha, beta]), (ARRAY[alpha, other_bank]), (ARRAY[alpha, observation]),
        (ARRAY[alpha, gen_random_uuid()]), (ARRAY[alpha, NULL])
    ) AS samples(value) LOOP
        BEGIN
            INSERT INTO public.memory_units (bank_id, tags, text, event_date, fact_type, source_memory_ids)
                VALUES (first_bank, ARRAY['alpha'], 'synthetic rejected observation', now(), 'observation', sample_sources);
            RAISE EXCEPTION 'single-tag guard accepted an incompatible source on insert';
        EXCEPTION WHEN check_violation THEN
            GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
            IF rejected_by <> 'grimoire_lab_source_scope' THEN RAISE; END IF;
        END;
        BEGIN
            UPDATE public.memory_units SET source_memory_ids = sample_sources WHERE id = observation;
            RAISE EXCEPTION 'single-tag guard accepted an incompatible source on update';
        EXCEPTION WHEN check_violation THEN
            GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
            IF rejected_by <> 'grimoire_lab_source_scope' THEN RAISE; END IF;
        END;
    END LOOP;

    BEGIN
        UPDATE public.memory_units SET tags = ARRAY['beta'] WHERE id = alpha;
        RAISE EXCEPTION 'single-tag guard accepted a source tag change';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_scope_immutable' THEN RAISE; END IF;
    END;
    BEGIN
        UPDATE public.memory_units SET bank_id = second_bank WHERE id = alpha;
        RAISE EXCEPTION 'single-tag guard accepted a source bank change';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_scope_immutable' THEN RAISE; END IF;
    END;

    BEGIN
        INSERT INTO public.documents (id, bank_id, original_text)
            VALUES (rawless_doc || '-raw', rawless_bank, 'synthetic raw document');
        RAISE EXCEPTION 'rawless guard accepted a raw document insert';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_rawless_document' THEN RAISE; END IF;
    END;
    BEGIN
        UPDATE public.documents SET original_text = 'synthetic raw document' WHERE id = rawless_doc;
        RAISE EXCEPTION 'rawless guard accepted a raw document update';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_rawless_document' THEN RAISE; END IF;
    END;
    BEGIN
        INSERT INTO public.chunks (chunk_id, document_id, bank_id, chunk_index, chunk_text)
            VALUES (rawless_chunk || '-raw', rawless_doc, rawless_bank, 1, 'synthetic raw chunk');
        RAISE EXCEPTION 'rawless guard accepted a raw chunk insert';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_rawless_chunk' THEN RAISE; END IF;
    END;
    BEGIN
        UPDATE public.chunks SET chunk_text = 'synthetic raw chunk' WHERE chunk_id = rawless_chunk;
        RAISE EXCEPTION 'rawless guard accepted a raw chunk update';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_rawless_chunk' THEN RAISE; END IF;
    END;
    BEGIN
        INSERT INTO public.banks (bank_id, config)
            VALUES (rawless_bank || '-bad', '{"store_document_text": true}'::jsonb);
        RAISE EXCEPTION 'rawless guard accepted raw bank configuration on insert';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_rawless_config' THEN RAISE; END IF;
    END;
    BEGIN
        UPDATE public.banks SET config = '{"HINDSIGHT_API_STORE_DOCUMENT_TEXT": true}'::jsonb
            WHERE bank_id = rawless_bank;
        RAISE EXCEPTION 'rawless guard accepted raw bank configuration on update';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_rawless_config' THEN RAISE; END IF;
    END;
    BEGIN
        UPDATE public.banks SET config = '{"recall_include_chunks": true}'::jsonb
            WHERE bank_id = rawless_bank;
        RAISE EXCEPTION 'rawless guard accepted raw chunk configuration on update';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_rawless_config' THEN RAISE; END IF;
    END;
    UPDATE public.documents SET original_text = NULL WHERE id = rawless_doc;
    UPDATE public.chunks SET chunk_text = '' WHERE chunk_id = rawless_chunk;

    BEGIN
        DELETE FROM public.memory_units WHERE id = alpha;
        SET CONSTRAINTS grimoire_lab_guard.grimoire_lab_source_proof IMMEDIATE;
        RAISE EXCEPTION 'single-tag guard accepted deletion that orphaned evidence';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_source_proof' THEN RAISE; END IF;
    END;

    -- Bulk tag cleanup deletes the facts and their observations together.
    DELETE FROM public.memory_units WHERE bank_id = first_bank AND tags = ARRAY['alpha']::varchar[];
    SET CONSTRAINTS grimoire_lab_guard.grimoire_lab_source_proof IMMEDIATE;
    IF EXISTS (SELECT FROM public.memory_units WHERE id IN (alpha, alpha2, observation))
       OR (SELECT count(*) FROM public.memory_units WHERE id IN (beta, other_bank)) <> 2 THEN
        RAISE EXCEPTION 'single-tag guard did not preserve tag-scoped cleanup';
    END IF;
END;
$$;

ROLLBACK TO SAVEPOINT grimoire_lab_corpus;
RELEASE SAVEPOINT grimoire_lab_corpus;
\echo single-tag guard: existing data and rejection/cleanup corpus passed
