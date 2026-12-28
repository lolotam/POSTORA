BEGIN;
SET LOCAL plpgsql.check_asserts = on;
SET LOCAL search_path = pg_catalog;

DO $$
DECLARE
  owner_a uuid := gen_random_uuid();
  owner_b uuid := gen_random_uuid();
  thread_a uuid := gen_random_uuid();
  other_thread_a uuid := gen_random_uuid();
  thread_b uuid := gen_random_uuid();
  message_a uuid := gen_random_uuid();
  message_b uuid := gen_random_uuid();
  rejected_message uuid := gen_random_uuid();
  failed_constraint text;
  surviving_thread jsonb;
  surviving_message jsonb;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (owner_a, owner_a || '@example.invalid'),
    (owner_b, owner_b || '@example.invalid');
  INSERT INTO public.ai_threads (id, user_id, platform, conversation_id) VALUES
    (thread_a, owner_a, 'whatsapp', thread_a::text),
    (other_thread_a, owner_a, 'whatsapp', other_thread_a::text),
    (thread_b, owner_b, 'whatsapp', thread_b::text);
  INSERT INTO public.ai_thread_messages (id, thread_id, user_id, role, content)
  VALUES (message_b, thread_b, owner_b, 'user', 'Owner B');
  SELECT to_jsonb(t) INTO STRICT surviving_thread FROM public.ai_threads t WHERE id = thread_b;
  SELECT to_jsonb(m) INTO STRICT surviving_message FROM public.ai_thread_messages m WHERE id = message_b;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_a, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  ASSERT auth.uid() IS NOT DISTINCT FROM owner_a AND row_security_active('public.ai_thread_messages'),
    'authenticated fixture must use owner A JWT with active RLS';

  INSERT INTO public.ai_thread_messages (id, thread_id, user_id, role, content)
  VALUES (message_a, thread_a, owner_a, 'user', 'Owner A');
  UPDATE public.ai_thread_messages SET thread_id = other_thread_a WHERE id = message_a;
  ASSERT FOUND, 'authenticated same-owner move must update the message';

  BEGIN
    INSERT INTO public.ai_thread_messages (id, thread_id, user_id, role)
    VALUES (rejected_message, thread_b, owner_a, 'user');
    RAISE EXCEPTION 'authenticated insert accepted a mismatched thread owner' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    ASSERT failed_constraint IS NOT DISTINCT FROM 'ai_thread_messages_thread_id_fkey',
      'authenticated insert must fail on the message-to-thread foreign key';
  END;

  BEGIN
    UPDATE public.ai_thread_messages SET thread_id = thread_b WHERE id = message_a;
    RAISE EXCEPTION 'authenticated update did not reject a mismatched thread owner' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    ASSERT failed_constraint IS NOT DISTINCT FROM 'ai_thread_messages_thread_id_fkey',
      'authenticated update must fail on the message-to-thread foreign key';
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;
  ASSERT NOT row_security_active('public.ai_thread_messages') AND NOT row_security_active('public.ai_threads'),
    'service_role fixtures must exercise constraints without RLS';

  BEGIN
    INSERT INTO public.ai_thread_messages (id, thread_id, user_id, role)
    VALUES (rejected_message, thread_b, owner_a, 'user');
    RAISE EXCEPTION 'service_role insert accepted a mismatched thread owner' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    ASSERT failed_constraint IS NOT DISTINCT FROM 'ai_thread_messages_thread_id_fkey',
      'service_role insert must fail on the message-to-thread foreign key';
  END;

  BEGIN
    UPDATE public.ai_thread_messages SET user_id = owner_b WHERE id = message_a;
    RAISE EXCEPTION 'service_role update did not reject a mismatched message owner' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    ASSERT failed_constraint IS NOT DISTINCT FROM 'ai_thread_messages_thread_id_fkey',
      'service_role update must fail on the message-to-thread foreign key';
  END;

  BEGIN
    UPDATE public.ai_threads SET user_id = owner_b WHERE id = other_thread_a;
    RAISE EXCEPTION 'service_role changed a thread owner with a live message' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    ASSERT failed_constraint IS NOT DISTINCT FROM 'ai_thread_messages_thread_id_fkey',
      'thread owner update must fail on the message-to-thread foreign key';
  END;
  RESET ROLE;
  SET LOCAL row_security = off;

  ASSERT NOT EXISTS (SELECT FROM public.ai_thread_messages WHERE id = rejected_message),
    'neither rejected insert may leave a row';
  ASSERT EXISTS (SELECT FROM public.ai_thread_messages
    WHERE id = message_a AND thread_id = other_thread_a AND user_id = owner_a AND content = 'Owner A'),
    'the same-owner move must persist and refused updates must leave the message intact';
  ASSERT EXISTS (SELECT FROM public.ai_threads WHERE id = other_thread_a AND user_id = owner_a),
    'refused parent update must leave the thread owner intact';

  DELETE FROM public.ai_threads WHERE id = other_thread_a;
  ASSERT FOUND AND NOT EXISTS (SELECT FROM public.ai_thread_messages WHERE id = message_a),
    'thread deletion must cascade to its messages';
  ASSERT (SELECT to_jsonb(t) FROM public.ai_threads t WHERE id = thread_b) IS NOT DISTINCT FROM surviving_thread
     AND (SELECT to_jsonb(m) FROM public.ai_thread_messages m WHERE id = message_b) IS NOT DISTINCT FROM surviving_message,
    'thread deletion must leave owner B thread and message intact';

  INSERT INTO public.ai_thread_messages (id, thread_id, user_id, role)
  VALUES (message_a, thread_a, owner_a, 'user');
  DELETE FROM auth.users WHERE id = owner_a;
  ASSERT FOUND
    AND NOT EXISTS (SELECT FROM public.ai_threads WHERE id = thread_a)
    AND NOT EXISTS (SELECT FROM public.ai_thread_messages WHERE id = message_a),
    'auth user deletion must cascade to the remaining thread and message';
  ASSERT (SELECT to_jsonb(t) FROM public.ai_threads t WHERE id = thread_b) IS NOT DISTINCT FROM surviving_thread
     AND (SELECT to_jsonb(m) FROM public.ai_thread_messages m WHERE id = message_b) IS NOT DISTINCT FROM surviving_message,
    'auth user deletion must leave owner B thread and message intact';

  ASSERT EXISTS (SELECT FROM pg_constraint
    WHERE conrelid = 'public.ai_threads'::regclass AND conname = 'ai_threads_id_user_id_key'
      AND contype = 'u' AND convalidated AND pg_get_constraintdef(oid) = 'UNIQUE (id, user_id)'),
    'the named parent key must be validated and cover id and user_id';
  ASSERT EXISTS (SELECT FROM pg_constraint
    WHERE conrelid = 'public.ai_thread_messages'::regclass AND conname = 'ai_thread_messages_thread_id_fkey'
      AND contype = 'f' AND convalidated
      AND pg_get_constraintdef(oid) = 'FOREIGN KEY (thread_id, user_id) REFERENCES public.ai_threads(id, user_id) ON DELETE CASCADE'),
    'the named message foreign key must be validated, pair owners, and cascade deletes';
END $$;

ROLLBACK;
\echo '=== ai_thread_message_owner: ALL CHECKS PASSED ==='
