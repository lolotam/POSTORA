# Social account ownership and WhatsApp writes (#529)

Heavy: tenant boundary and permissions. Base `56d394af`. The Spec Kit scripts and templates are absent; this document covers specification, clarification, plan, tasks and consistency checks. No change to connection UI, workspace roles, tokens, or other tenants' data is authorized.

## Required behavior

1. A non-null profile must match the account owner on insert and update, including trusted writes. A legitimate owner can link another owned profile or unlink. Preserve profile deletion cascades and the existing WhatsApp connector/admin and operation-claim checks. Reject existing mismatches without rewriting any row.
2. Direct `authenticated` and `anon` writes cannot create a WhatsApp connection or change its identity, credentials, metadata, active state or scope. The connector must use the authorized server path even when an admin. Preserve account health controls, owned profile links, other platforms' disconnect behavior, and trusted server writes. Do not grant new access.

## Evidence and design

The existing [scope trigger](../../supabase/migrations/20261129120000_whatsapp_delete_requires_connector_admin.sql) only checks platform and workspace. The old profile foreign key checks ID alone. The parent already has `UNIQUE (id,user_id)`. Read-only preflight found no mismatched links, not a guarantee about future writes. The [existing suite](../../supabase/tests/whatsapp_delete_requires_connector_admin.sql) deliberately pins the foreign fixture and direct number update (P1/U4); replace those expectations with refusal tests rather than removing coverage.

- Replace the existing profile foreign key atomically under its original name with `(social_profile_id,user_id) REFERENCES public.social_profiles(id,user_id) ON DELETE CASCADE`. Validate all data, preserve nullable links and avoid a second ambiguous PostgREST relationship. Update the generated account relationship; the public view omits `user_id` and its consumer selects only flat columns. Named joins in useSocialAccounts, useHistoryAccounts, AdminUserDetail and n8n must keep working. Reload schema after DDL.
- Keep the existing scope and deletion triggers. Add a dedicated security-invoker guard for direct WhatsApp inserts and updates, fixed search path, no callable grants, `42501` without identifiers. Allow only profile, health controls (`alerts_snoozed`, `needs_reauth`, `failure_count`, `last_refresh_error`) and automatic `updated_at` changes on those updates. Preserve the existing platform/workspace refusal. The generic disconnect hook has no active caller; Profiles and useWhatsAppConnect invoke whatsapp-oauth. TikTokAuth disconnects TikTok, oauthUtils links profiles, AdminTokenHealth updates health fields. No direct browser WhatsApp insert was found.

## Independent challenge resolution

- Update `social_accounts` relationship columns to the ordered pair above. Remove the obsolete single-column relationship from `public_social_accounts` types without projecting `user_id` or changing the view.
- Check `current_user` in a `SECURITY INVOKER` trigger. Check `NEW` on insert and both `OLD` and `NEW` on update. Revoke execute from `PUBLIC, anon, authenticated, service_role`. Keep the old scope refusal for platform/workspace changes. P1 must prove refusal of the foreign link followed by successful profile deletion with the other account intact. U4 must prove the rejected number remains unchanged.
- Before merge, run all four named embeds against isolated PostgREST 12.2.11 after applying the migration and again after restoring the old FK and reloading the schema cache. Require the correct joined profile values at both stages, not just HTTP success or matching query strings.

## Tasks and gates

1. Independent plan challenge, then independent SQL tests in the registered suite. Prove refusal with an unchanged row, cross-owner insert/update including a non-WhatsApp account and trusted writer, legitimate links and deletion, trusted WhatsApp writes and ordinary client operations. Keep prior delete and operation-claim checks. Exercise repeat application in isolation.
2. Implement only a new migration (`20261228065000` reserved) and affected generated relationships. Verify synthetic PostgreSQL fixtures, SQL harness, named joins and app typecheck. Confirm no mismatch, no stale references or unrelated changes. Independent review and Codex on the tested SHA before merge.
3. Release separately after approval: check current constraints, grants, existing mismatches and dependent joins; take a restricted verified backup and rehearse forward and reverse in isolation. Use a single transaction with bounded locks and statement timeout. Stop on drift, violations or timeout. This schema change is outside the function-only release helper. Verify validated FK, trigger, privileges, joins and ownership counts after application. No production probes that mutate data.
4. Recovery under separate approval: in one transaction remove only the new trigger and function, replace the composite FK with the captured original single-column FK and cascade under the same name, then notify PostgREST. Compare catalog and counts with the receipt. This restores the previous permission gap, not a data repair. No automatic rollback or production application on merge.
