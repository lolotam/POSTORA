-- TikTok review draft creation: one durable acceptance per owner request key
-- (#245, Phase 9.1).
--
-- WHY THIS EXISTS. The review workspace's create action is the two-argument
-- tiktok_review_create_draft, which always inserts: a lost response or a
-- retry after a timeout creates a second draft for one click. The owner
-- selected ONE durable effect for the same accepted creation: the same
-- owner and request key returns the original draft in its CURRENT state and
-- never inserts or updates a row again. A fresh key is a deliberate new
-- creation and still creates a new draft.
--
-- THE RECEIPT. public.tiktok_review_draft_requests holds identifiers only:
-- owning user, client request key, account id and draft id. It is keyed by
-- (user_id, request_id) so a second acceptance of the same key is impossible
-- in the database, whatever the caller believes. It deliberately has NO
-- foreign key to social_accounts and NO foreign key to the drafts table:
-- account deletion cascades to drafts and must stay possible, and the receipt
-- has to outlive the draft it names. A deleted accepted draft is refused with
-- TIKTOK_REVIEW_DRAFT_NOT_FOUND and is never recreated under the same key.
-- The receipt dies with the owning auth user (ON DELETE CASCADE); there is
-- no expiry that would reopen an accepted operation.
--
-- THE RPC. tiktok_review_create_draft_once(user, account, request) is
-- SECURITY INVOKER with a pinned search_path and service_role-only EXECUTE.
-- In one call:
--   1. It reserves the (user, request) receipt with a generated draft id via
--      INSERT ... ON CONFLICT DO NOTHING. A concurrent caller with the same
--      key waits on that speculative insert, so the winner's commit decides
--      which side of the race each caller lands on.
--   2. The winner (receipt inserted) must name an owned, active TikTok
--      account; a refusal raises TIKTOK_REVIEW_ACCOUNT_NOT_FOUND and rolls
--      the receipt back with the statement. It then inserts the draft with
--      the reserved id; the composite FK is the structural backstop, and a
--      concurrent account deletion surfacing as a foreign key violation is
--      reported with the same refusal.
--   3. A loser (receipt not inserted) re-reads the winner's receipt. A
--      different account for the same key is refused with
--      TIKTOK_REVIEW_REQUEST_CONFLICT before any state is examined. A
--      matching account returns the draft's current row (archived, submitted
--      - whatever it is now) without an UPDATE; a draft that is gone (account
--      deletion cascade) is refused with TIKTOK_REVIEW_DRAFT_NOT_FOUND and
--      never recreated.
-- Activity is required only for a NEW insert: replay works after the account
-- is disconnected or deactivated.
--
-- LOCKS. Every lock wait inside the RPC is bounded by a 3-second lock_timeout
-- set on the function (restored automatically when the function exits). The
-- speculative wait for a concurrent same-key acceptance ends when that
-- transaction commits or aborts; the receipt primary key is the fence, so no
-- advisory lock is taken. The INSERT statements still take their ordinary row
-- locks on the new table, their FK checks take key-share locks on the
-- referenced auth.users and social_accounts rows, and the replay SELECT is a
-- plain read.
--
-- SERVICE ROLE ONLY. RLS is on with no policy at all. Every privilege is
-- revoked from PUBLIC, anon, authenticated and service_role (Supabase default
-- privileges hand new public tables ALL to service_role as well as to the
-- browser roles), so the table carries no grants beyond the explicit SELECT
-- and INSERT granted to service_role. Neither any browser role nor any
-- service_role caller holds UPDATE, DELETE, TRUNCATE or REFERENCES on it;
-- deleting the owning auth user removes receipts through the ON DELETE
-- CASCADE foreign key. The existing unkeyed tiktok_review_create_draft and
-- its grants and callers are untouched.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1. Additive DDL only: no
-- existing row is read or rewritten. The FK to auth.users means CREATE TABLE
-- takes a brief lock on auth.users, and the RPC itself takes no explicit
-- lock.
--
-- Rollback (no destructive DDL, ALL receipts preserved):
--   A row in public.tiktok_review_draft_requests is the only durable record
--   that an accepted creation happened. A rollback NEVER drops that table,
--   NEVER deletes, truncates or rewrites a receipt, and NEVER recreates a
--   draft from one: deleting a receipt would reopen its accepted key.
--   First revert the UI and the Edge function to refuse the distinct
--   `create_once` action while keeping keyed capability and this schema. Only
--   if the database entry point itself must be removed:
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   SET LOCAL statement_timeout = '30s';
--   DROP FUNCTION IF EXISTS public.tiktok_review_create_draft_once(uuid, uuid, uuid);
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;
--   The receipt table stays in place, keeps its service_role SELECT/INSERT
--   grants, and holds every receipt; it is not literally read-only, it is
--   simply no longer written by the removed entry point. This file is
--   re-runnable (CREATE TABLE IF NOT EXISTS, CREATE OR REPLACE).

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.tiktok_review_draft_requests (
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  social_account_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  CONSTRAINT tiktok_review_draft_requests_pkey PRIMARY KEY (user_id, request_id)
);

COMMENT ON TABLE public.tiktok_review_draft_requests IS
  'Durable acceptance receipt of a keyed TikTok review draft creation: owner, '
  'client request key, account id and draft id only. No foreign key to '
  'social_accounts or tiktok_review_drafts, so account deletion still '
  'cascades the draft while the receipt survives to refuse replay; it dies '
  'with the owning auth user and has no expiry. Service role only.';

ALTER TABLE public.tiktok_review_draft_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tiktok_review_draft_requests
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.tiktok_review_draft_requests
  TO service_role;

CREATE OR REPLACE FUNCTION public.tiktok_review_create_draft_once(
  p_user_id uuid,
  p_social_account_id uuid,
  p_request_id uuid
)
RETURNS public.tiktok_review_drafts
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '3s'
AS $$
DECLARE
  v_receipt public.tiktok_review_draft_requests%ROWTYPE;
  v_draft public.tiktok_review_drafts%ROWTYPE;
  v_draft_id uuid := gen_random_uuid();
  v_reserved integer;
BEGIN
  -- Reserve the key. A concurrent acceptance of the same key is waited out
  -- here (speculative insert), not bypassed: after it commits this insert
  -- inserts nothing and the replay path below reads the winner's receipt.
  INSERT INTO public.tiktok_review_draft_requests
    (user_id, request_id, social_account_id, draft_id)
  VALUES (p_user_id, p_request_id, p_social_account_id, v_draft_id)
  ON CONFLICT (user_id, request_id) DO NOTHING;
  GET DIAGNOSTICS v_reserved = ROW_COUNT;

  IF v_reserved = 1 THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.social_accounts sa
      WHERE sa.id = p_social_account_id
        AND sa.user_id = p_user_id
        AND sa.platform = 'tiktok'
        AND sa.is_active
    ) THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_ACCOUNT_NOT_FOUND' USING ERRCODE = 'P0001';
    END IF;

    BEGIN
      INSERT INTO public.tiktok_review_drafts (id, user_id, social_account_id)
      VALUES (v_draft_id, p_user_id, p_social_account_id)
      RETURNING * INTO v_draft;
    EXCEPTION WHEN foreign_key_violation THEN
      -- The account was deleted between the check above and the FK check.
      -- The raised refusal aborts the statement, so the receipt reservation
      -- above rolls back with it.
      RAISE EXCEPTION 'TIKTOK_REVIEW_ACCOUNT_NOT_FOUND' USING ERRCODE = 'P0001';
    END;

    RETURN v_draft;
  END IF;

  -- Replay: an earlier or concurrent acceptance owns this key.
  SELECT * INTO v_receipt
  FROM public.tiktok_review_draft_requests r
  WHERE r.user_id = p_user_id AND r.request_id = p_request_id;
  IF NOT FOUND THEN
    -- Defensive: the conflicting receipt vanished together with its owner
    -- between the insert and this read. Refuse rather than insert a fresh
    -- draft under a key whose acceptance cannot be proven.
    RAISE EXCEPTION 'TIKTOK_REVIEW_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  IF v_receipt.social_account_id <> p_social_account_id THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_REQUEST_CONFLICT' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_draft
  FROM public.tiktok_review_drafts d
  WHERE d.id = v_receipt.draft_id AND d.user_id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_DRAFT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_draft;
END;
$$;

COMMENT ON FUNCTION public.tiktok_review_create_draft_once(uuid, uuid, uuid) IS
  'Keyed TikTok review draft creation: one durable draft per (owner, request '
  'key). The first call inserts the receipt and the draft atomically; every '
  'replay returns the same draft in its current state with no update, '
  'refuses an account mismatch, and refuses a draft deleted by the account '
  'cascade instead of recreating it. Service role only.';

REVOKE ALL ON FUNCTION public.tiktok_review_create_draft_once(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_review_create_draft_once(uuid, uuid, uuid)
  TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
