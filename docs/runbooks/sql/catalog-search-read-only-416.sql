-- Reference only for issue #416. Do not run this against a customer project
-- without the owner's separate approval. Nothing here connects to or activates
-- a remote endpoint.
--
-- PostgREST 12.2.11 runs a POST /rpc call to a STABLE function in a READ ONLY
-- transaction, and a GET to any volatility class in a READ ONLY transaction.
-- This dedicated wrapper is the only function the optional Supabase connector
-- setting `rpc_body_endpoint` may address:
--   <project origin>/rest/v1/rpc/postora_catalog_search_v1
--
-- Prerequisites the operator must verify on the target project first:
--   1. `public.agent_search_products(q text, max_results integer)` already
--      exists, is reviewed, returns SETOF jsonb (or the compatible row form
--      documented for that project), does not write, and is executable by anon.
--   2. The target project is PostgREST 12.2.11 (or a verified equivalent) and
--      the function below is STABLE, SECURITY INVOKER with a fixed search_path.
--   3. No proxy, edge worker or PostgREST log configuration records request
--      bodies for this route; catalog text must stay out of URLs and logs.
--   4. Verify in isolation that the wrapper rejects a write attempt and leaves
--      data unchanged, both through PostgREST POST and GET, before enabling the
--      setting. A function name alone is not evidence that a remote endpoint is
--      read-only.
--   5. Keep `rpc_body_endpoint` unset until all checks pass. Activation is a
--      separate operator action; this file does not claim it happened.
--
-- Rollback: clear `rpc_body_endpoint` (or save the form's cleared marker "-")
-- only after disabling the connector; never silently route opted-in searches
-- through the legacy GET path. Drop the wrapper after traffic is disabled.

begin;

create or replace function public.postora_catalog_search_v1(
  q text,
  max_results integer
)
returns setof jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  -- Refuse to run unless PostgREST opened a read-only transaction for this call.
  if coalesce(current_setting('transaction_read_only', true), '') <> 'on' then
    raise exception 'catalog search requires a read-only transaction'
      using errcode = 'PT409';
  end if;

  -- Fixed reference only: no dynamic SQL and no caller-selectable function.
  return query
    select *
    from public.agent_search_products(q, max_results);
end;
$$;

revoke all on function public.postora_catalog_search_v1(text, integer) from public;
grant execute on function public.postora_catalog_search_v1(text, integer) to anon;

commit;
