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
    source_tags varchar[] := ARRAY[
        'global', 'node:lab', 'project:/example.test/team/app', 'harness:grimoire', 'protocol:legendlore:v1'
    ];
    observation_tags varchar[] := ARRAY['global'];
    sample_tags varchar[];
    sample_scopes jsonb;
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
    INSERT INTO public.memory_units (id, bank_id, tags, text, event_date, observation_scopes) VALUES
        (alpha, first_bank, source_tags, 'synthetic source A', now(),
         '[["project:/example.test/team/app"], ["global"], ["node:lab"]]'),
        (alpha2, first_bank, ARRAY['harness:omp', 'global', 'protocol:legendlore:v1'],
         'synthetic source B', now(), '[["global"]]'),
        (beta, first_bank, ARRAY['project:/example.test/team/app', 'harness:grimoire', 'protocol:legendlore:v1'],
         'synthetic other scope', now(), '[["project:/example.test/team/app"]]'),
        (other_bank, second_bank, source_tags, 'synthetic other bank', now(),
         '[["global"], ["node:lab"], ["project:/example.test/team/app"]]');
    INSERT INTO public.memory_units (id, bank_id, tags, text, event_date, fact_type, source_memory_ids)
        VALUES (observation, first_bank, observation_tags, 'synthetic observation', now(), 'observation', ARRAY[alpha]);
    UPDATE public.memory_units SET source_memory_ids = ARRAY[alpha, alpha2] WHERE id = observation;
    UPDATE public.memory_units
        SET text = 'synthetic corrected fact', fact_type = 'experience', tags = array_prepend(source_tags[5], source_tags[1:4])
        WHERE id = alpha;

    FOR sample_tags IN SELECT value FROM (VALUES
        (NULL::varchar[]), (ARRAY[]::varchar[]),
        (ARRAY[['global'], ['node:lab']]::varchar[]),
        (ARRAY['global', NULL]::varchar[]), (ARRAY['global', '']::varchar[]), (ARRAY['global', E' \t']::varchar[]),
        (ARRAY['harness:grimoire', 'protocol:legendlore:v1']::varchar[]), (ARRAY['project:']::varchar[])
    ) AS samples(value) LOOP
        BEGIN
            INSERT INTO public.memory_units (bank_id, tags, text, event_date)
                VALUES (first_bank, sample_tags, 'synthetic rejected fact', now());
            RAISE EXCEPTION 'scope guard accepted an invalid tag array';
        EXCEPTION WHEN check_violation OR not_null_violation THEN
            GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
            IF SQLSTATE = '23502' THEN
                GET STACKED DIAGNOSTICS rejected_by = COLUMN_NAME;
                IF sample_tags IS NOT NULL OR rejected_by <> 'tags' THEN RAISE; END IF;
            ELSIF rejected_by <> 'grimoire_lab_tags' THEN
                RAISE;
            END IF;
        END;
    END LOOP;

    FOR sample_scopes IN SELECT value::jsonb FROM (VALUES
        ('[["global"], ["node:lab"], ["project:/example.test/team/other"]]'),
        ('[["global"], ["node:lab"]]'),
        ('[["global", "node:lab"], ["project:/example.test/team/app"]]'),
        ('[["global"], ["node:lab"], ["project:/example.test/team/app"], []]'),
        ('[["global"], ["node:lab"], ["project:/example.test/team/app"], ["harness:grimoire"]]'),
        ('[["global"], ["node:lab"], ["project:/example.test/team/app"], ["protocol:legendlore:v1"]]'),
        ('"per_tag"')
    ) AS samples(value) LOOP
        BEGIN
            UPDATE public.memory_units SET observation_scopes = sample_scopes WHERE id = alpha;
            RAISE EXCEPTION 'scope guard accepted unsafe consolidation scopes';
        EXCEPTION WHEN check_violation THEN
            GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
            IF rejected_by <> 'grimoire_lab_observation_scope' THEN RAISE; END IF;
        END;
    END LOOP;

    BEGIN
        INSERT INTO public.memory_units (bank_id, tags, text, event_date, fact_type, source_memory_ids)
            VALUES (first_bank, ARRAY['global', 'harness:grimoire'], 'synthetic rejected observation', now(),
                    'observation', ARRAY[alpha]);
        RAISE EXCEPTION 'scope guard accepted an observation scoped to a harness';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_tags' THEN RAISE; END IF;
    END;

    BEGIN
        INSERT INTO public.memory_units (bank_id, tags, text, event_date, fact_type, source_memory_ids)
            VALUES (first_bank, observation_tags, 'synthetic rejected observation', now(), 'observation', ARRAY[]::uuid[]);
        RAISE EXCEPTION 'scope guard accepted an observation without proof';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_observation_evidence' THEN RAISE; END IF;
    END;

    BEGIN
        INSERT INTO public.memory_units (bank_id, tags, text, event_date, fact_type, source_memory_ids)
            VALUES (first_bank, ARRAY['global', 'node:lab'], 'synthetic rejected observation', now(),
                    'observation', ARRAY[alpha, alpha2]);
        RAISE EXCEPTION 'scope guard accepted a source that only covers part of an observation scope';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_source_scope' THEN RAISE; END IF;
    END;

    FOR sample_sources IN SELECT value FROM (VALUES
        (ARRAY[alpha, beta]), (ARRAY[alpha, other_bank]), (ARRAY[alpha, observation]),
        (ARRAY[alpha, gen_random_uuid()]), (ARRAY[alpha, NULL])
    ) AS samples(value) LOOP
        BEGIN
            INSERT INTO public.memory_units (bank_id, tags, text, event_date, fact_type, source_memory_ids)
                VALUES (first_bank, observation_tags, 'synthetic rejected observation', now(), 'observation', sample_sources);
            RAISE EXCEPTION 'scope guard accepted an incompatible source on insert';
        EXCEPTION WHEN check_violation THEN
            GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
            IF rejected_by <> 'grimoire_lab_source_scope' THEN RAISE; END IF;
        END;
        BEGIN
            UPDATE public.memory_units SET source_memory_ids = sample_sources WHERE id = observation;
            RAISE EXCEPTION 'scope guard accepted an incompatible source on update';
        EXCEPTION WHEN check_violation THEN
            GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
            IF rejected_by <> 'grimoire_lab_source_scope' THEN RAISE; END IF;
        END;
    END LOOP;

    BEGIN
        UPDATE public.memory_units SET tags = array_remove(tags, 'node:lab') WHERE id = alpha;
        RAISE EXCEPTION 'scope guard accepted a source tag change';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_scope_immutable' THEN RAISE; END IF;
    END;
    BEGIN
        UPDATE public.memory_units SET bank_id = second_bank WHERE id = alpha;
        RAISE EXCEPTION 'scope guard accepted a source bank change';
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
        RAISE EXCEPTION 'scope guard accepted deletion that orphaned evidence';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_source_proof' THEN RAISE; END IF;
    END;

    BEGIN
        DELETE FROM public.memory_units WHERE id = alpha;
        INSERT INTO public.memory_units (id, bank_id, tags, text, event_date, fact_type)
            VALUES (alpha, first_bank, ARRAY['node:lab'], 'synthetic replacement fact', now(), 'experience');
        SET CONSTRAINTS grimoire_lab_guard.grimoire_lab_source_proof IMMEDIATE;
        RAISE EXCEPTION 'scope guard accepted replacement with the same id but incompatible scope';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS rejected_by = CONSTRAINT_NAME;
        IF rejected_by <> 'grimoire_lab_source_proof' THEN RAISE; END IF;
    END;

    -- Bulk tag cleanup deletes the facts and their observations together.
    DELETE FROM public.memory_units WHERE bank_id = first_bank AND tags @> observation_tags;
    SET CONSTRAINTS grimoire_lab_guard.grimoire_lab_source_proof IMMEDIATE;
    IF EXISTS (SELECT FROM public.memory_units WHERE id IN (alpha, alpha2, observation))
       OR (SELECT count(*) FROM public.memory_units WHERE id IN (beta, other_bank)) <> 2 THEN
        RAISE EXCEPTION 'scope guard did not preserve tag-scoped cleanup';
    END IF;
END;
$$;

ROLLBACK TO SAVEPOINT grimoire_lab_corpus;
RELEASE SAVEPOINT grimoire_lab_corpus;
\echo scope guard: existing data and rejection/cleanup corpus passed
