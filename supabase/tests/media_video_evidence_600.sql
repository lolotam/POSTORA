\set ON_ERROR_STOP on
BEGIN;
SET LOCAL plpgsql.check_asserts = on;

DO $video_evidence$
DECLARE
  owner_id constant uuid := 'b6000000-0000-4000-8000-000000000001';
  other_id constant uuid := 'b6000000-0000-4000-8000-000000000002';
  legacy_id constant uuid := 'b6000000-0000-4000-8000-000000000003';
  evidence_id constant uuid := 'b6000000-0000-4000-8000-000000000004';
  workspace constant uuid := 'b6000000-0000-4000-8000-000000000005';
  post_id constant uuid := 'b6000000-0000-4000-8000-000000000006';
  refused_id constant uuid := 'b6000000-0000-4000-8000-000000000007';
  unpinned_id constant uuid := 'b6000000-0000-4000-8000-000000000008';
  deletable_id constant uuid := 'b6000000-0000-4000-8000-000000000009';
  new_upload_id constant uuid := 'b6000000-0000-4000-8000-000000000010';
  positive constant jsonb := '{"video_track_confirmed":true,"video_track_version":1}';
  negative constant jsonb := '{"video_track_confirmed":false,"video_track_version":3}';
  unverified constant jsonb := '{"video_track_confirmed":null}';
  note constant jsonb := '{"label":"owner edit"}';
  v_assignment text;
  v_metadata jsonb;
  v_before public.media_files%ROWTYPE;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (owner_id, 'video-evidence-owner@example.invalid'),
    (other_id, 'video-evidence-other@example.invalid');
  UPDATE public.user_quotas SET max_media_uploads_per_day = -1
    WHERE user_id IN (owner_id, other_id);
  INSERT INTO public.workspaces (id, name, owner_id)
    VALUES (workspace, 'Video evidence fixture', owner_id);

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  INSERT INTO public.media_files (id, user_id, file_path, file_type, file_size, mime_type, metadata)
    VALUES (legacy_id, owner_id, 'video-evidence/legacy.mp4', 'video', 4096, 'video/mp4', '{}');
  UPDATE public.media_files SET file_path = 'video-evidence/legacy-renamed.mp4' WHERE id = legacy_id;
  ASSERT FOUND, 'V1 owner can rename a keyless upload';
  UPDATE public.media_files SET metadata = '["video_track_confirmed","video_track_version"]' WHERE id = legacy_id;
  ASSERT (SELECT file_path = 'video-evidence/legacy-renamed.mp4'
                 AND metadata = '["video_track_confirmed","video_track_version"]'::jsonb
            FROM public.media_files WHERE id = legacy_id), 'V1 array elements are not top-level evidence';

  BEGIN
    UPDATE public.media_files SET metadata = positive WHERE id = legacy_id;
    RAISE EXCEPTION 'V2 owner update accepted client-supplied evidence';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  ASSERT (SELECT metadata FROM public.media_files WHERE id = legacy_id)
    = '["video_track_confirmed","video_track_version"]'::jsonb, 'V2 refused update left the legacy row intact';

  FOREACH v_metadata IN ARRAY ARRAY[positive, unverified, '{"video_track_version":1}'::jsonb] LOOP
    BEGIN
      INSERT INTO public.media_files (id, user_id, file_path, file_type, metadata)
        VALUES (refused_id, owner_id, 'video-evidence/refused.mp4', 'video', v_metadata);
      RAISE EXCEPTION 'V3 owner insert accepted client-supplied evidence: %', v_metadata;
    EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
    END;
  END LOOP;
  ASSERT NOT EXISTS (SELECT FROM public.media_files WHERE id = refused_id), 'V3 no refused insert persisted';

  RESET ROLE;
  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  INSERT INTO public.media_files
    (id, user_id, file_path, file_type, file_size, mime_type, current_object_version, metadata)
    VALUES (evidence_id, owner_id, 'video-evidence/proved.mp4', 'video', 4096, 'video/mp4', 1, positive),
           (unpinned_id, owner_id, 'video-evidence/unpinned.mp4', 'video', 4096, 'video/mp4', 1, positive || note);
  ASSERT (SELECT metadata = positive AND current_object_version = 1
            FROM public.media_files WHERE id = evidence_id), 'V4 trusted insert stored positive evidence';
  UPDATE public.media_files SET file_path = 'video-evidence/unpinned-renamed.mp4' WHERE id = unpinned_id;
  ASSERT (SELECT file_path = 'video-evidence/unpinned-renamed.mp4' AND current_object_version = 1
                 AND metadata = unverified || note
            FROM public.media_files WHERE id = unpinned_id), 'V4 a trusted rename without a bump cannot carry old evidence';

  RESET ROLE;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  UPDATE public.media_files SET metadata = metadata || note, folder_path = '/video-evidence' WHERE id = evidence_id;
  ASSERT FOUND, 'V5 owner can edit unrelated metadata';
  SELECT * INTO STRICT v_before FROM public.media_files WHERE id = evidence_id;
  ASSERT v_before.folder_path = '/video-evidence' AND v_before.metadata = positive || note,
    'V5 owner folder and metadata edits preserved evidence';

  FOREACH v_assignment IN ARRAY ARRAY[
    'metadata = metadata - ''video_track_confirmed'' - ''video_track_version''',
    'metadata = metadata || ''{"video_track_confirmed":false}''::jsonb',
    'metadata = metadata || ''{"video_track_version":"1"}''::jsonb',
    'file_path = ''video-evidence/client.mp4''',
    'storage_bucket = ''partner-media''',
    'cloudinary_public_id = ''video-evidence/client''',
    'current_object_version = 2',
    'file_type = ''image''',
    'mime_type = ''image/jpeg''',
    'file_size = 4097',
    'metadata = metadata || ''{"content_sha256":"' || repeat('a', 64) || '"}''::jsonb',
    format('workspace_id = %L', workspace),
    format('id = %L', refused_id),
    format('user_id = %L', other_id)
  ] LOOP
    BEGIN
      EXECUTE 'UPDATE public.media_files SET ' || v_assignment || ' WHERE id = $1' USING evidence_id;
      RAISE EXCEPTION 'V6 owner update did not return 42501 for: %', v_assignment;
    EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
    END;
  END LOOP;
  ASSERT (SELECT m = v_before FROM public.media_files m WHERE id = evidence_id),
    'V6 protected writes left the full row intact';

  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', other_id, 'role', 'authenticated')::text, true);
  ASSERT NOT EXISTS (SELECT FROM public.media_files WHERE id = evidence_id), 'V7 other owner cannot read the row';
  UPDATE public.media_files SET metadata = '{}' WHERE id = evidence_id;
  ASSERT NOT FOUND, 'V7 other owner cannot update the row';

  RESET ROLE;
  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  ASSERT (SELECT m = v_before FROM public.media_files m WHERE id = evidence_id),
    'V7 cross-owner write left the full row intact';

  RESET ROLE;
  INSERT INTO public.posts (id, user_id, platforms, media_file_ids)
    VALUES (post_id, owner_id, ARRAY['youtube'], ARRAY[evidence_id]);
  INSERT INTO public.youtube_upload_sessions
    (user_id, post_id, media_file_id, media_object_version, media_size, total_bytes,
     upload_body, upload_settings, content_fence, state)
    VALUES (owner_id, post_id, evidence_id, 1, 4096, 4096, '{}', '{}', '{}', 'open');

  SET LOCAL ROLE service_role;
  UPDATE public.media_files SET file_path = 'video-evidence/renamed.mp4' WHERE id = evidence_id;
  ASSERT (SELECT file_path = 'video-evidence/renamed.mp4' AND current_object_version = 2
                 AND metadata = unverified || note
            FROM public.media_files WHERE id = evidence_id), 'V8 guard bumped stored version and invalidated old evidence';

  -- The statement leaves version 2 untouched; the admitted identity guard advances it to 3.
  UPDATE public.media_files
     SET file_path = 'video-evidence/replaced.mp4', workspace_id = workspace, metadata = negative || note
   WHERE id = evidence_id;
  ASSERT (SELECT file_path = 'video-evidence/replaced.mp4' AND workspace_id = workspace
                 AND current_object_version = 3 AND metadata = negative || note
            FROM public.media_files WHERE id = evidence_id), 'V9 fresh negative evidence matches the final stored version';
  UPDATE public.media_files SET metadata = metadata || '{"worker_edit":true}' WHERE id = evidence_id;
  ASSERT (SELECT metadata = negative || note || '{"worker_edit":true}'::jsonb
            FROM public.media_files WHERE id = evidence_id), 'V9 unrelated trusted write preserves negative evidence';

  RESET ROLE;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  BEGIN
    UPDATE public.media_files SET metadata = metadata - 'video_track_confirmed' - 'video_track_version'
      WHERE id = evidence_id;
    RAISE EXCEPTION 'V10 owner removed negative evidence';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  ASSERT (SELECT metadata = negative || note || '{"worker_edit":true}'::jsonb
            FROM public.media_files WHERE id = evidence_id), 'V10 negative evidence survived refusal';

  RESET ROLE;
  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  UPDATE public.media_files
     SET file_type = 'image', mime_type = 'image/jpeg', current_object_version = 4, metadata = note
   WHERE id = evidence_id;
  ASSERT (SELECT file_type = 'image' AND mime_type = 'image/jpeg' AND current_object_version = 4
                 AND metadata = unverified || note
            FROM public.media_files WHERE id = evidence_id), 'V11 omitted evidence on non-video swap is not legacy';

  RESET ROLE;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  BEGIN
    UPDATE public.media_files SET metadata = metadata - 'video_track_confirmed' WHERE id = evidence_id;
    RAISE EXCEPTION 'V12 owner removed JSON null evidence';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  ASSERT (SELECT metadata = unverified || note FROM public.media_files WHERE id = evidence_id),
    'V12 explicit JSON null survived refusal';
  RESET ROLE;

  ASSERT EXISTS (
    SELECT FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public.media_files'::regclass AND t.tgname = 'media_video_evidence_guard'
      AND NOT p.prosecdef
      AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
      AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
  ), 'V13 evidence trigger is invoker-only and not client executable';

  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  INSERT INTO public.media_files (id, user_id, file_path, file_type, file_size, mime_type, metadata)
    VALUES (deletable_id, owner_id, 'video-evidence/deletable.mp4', 'video', 4096, 'video/mp4', positive);
  ASSERT (SELECT metadata = positive FROM public.media_files WHERE id = deletable_id),
    'V14 unreferenced media had evidence before deletion';

  RESET ROLE;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  DELETE FROM public.media_files WHERE id = deletable_id;
  ASSERT FOUND, 'V14 owner can delete unreferenced media with evidence';
  INSERT INTO public.media_files (id, user_id, file_path, file_type, file_size, mime_type, metadata)
    VALUES (new_upload_id, owner_id, 'video-evidence/new-upload.mp4', 'video', 4096, 'video/mp4', '{}');

  RESET ROLE;
  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  ASSERT NOT EXISTS (SELECT FROM public.media_files WHERE id = deletable_id),
    'V14 deleted media is absent';
  ASSERT (SELECT user_id = owner_id AND file_path = 'video-evidence/new-upload.mp4' AND metadata = '{}'::jsonb
            FROM public.media_files WHERE id = new_upload_id), 'V14 ordinary keyless upload persisted';
  RESET ROLE;

  ASSERT to_regclass('media_evidence_private.protected_ids') IS NOT NULL,
    'V14 private protected ID registry is missing';
  ASSERT EXISTS (
    SELECT FROM media_evidence_private.protected_ids WHERE media_file_id = deletable_id
  ), 'V14 protected UUID remains reserved after deletion';
  ASSERT NOT EXISTS (
    SELECT FROM media_evidence_private.protected_ids WHERE media_file_id = new_upload_id
  ), 'V14 ordinary keyless upload UUID is not reserved';
  ASSERT NOT EXISTS (
    SELECT FROM (VALUES ('anon'::name), ('authenticated'::name)) AS browser_roles(role_name)
    WHERE has_any_column_privilege(role_name, 'media_evidence_private.protected_ids', 'SELECT, INSERT, UPDATE')
       OR has_table_privilege(role_name, 'media_evidence_private.protected_ids', 'DELETE, TRUNCATE, TRIGGER')
  ), 'V14 browser roles have no read or mutation grants on the private registry';
END
$video_evidence$;

ROLLBACK;
\echo '=== media_video_evidence_600: ALL CHECKS PASSED ==='
