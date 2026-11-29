# WhatsApp permanent delete requires workspace admin: implementation plan

**Goal.** Deleting a WhatsApp number from Postora must require workspace role `admin` or above, and the rule must hold when the browser talks to the database directly. Issue `lolotam/POSTORA#527`, item 1 only.

**Tier.** HEAVY (permissions change, with a migration). This plan goes to one debate round before implementation. The PR contains a migration and a permissions change, so it merges only after a production database snapshot (receipt kept) and Waleed's card approval, once every other gate is green.

**Out of scope, staying separate.** Items 2, 3 and 4 of #527 are not part of this work: logging a Direct QR device out before the row is dropped (item 2), the account-level claim that stops a reconnect and a delete racing across tabs (item 3), and the test of whether Embedded Signup offers a deleted Meta number again (item 4). Nothing below changes their behaviour.

**Required reading for the implementer.** `ARCHITECTURE.md` in full, with §11 (frontend role checks are UX only), §12 to §16 (Edge Function shape, auth, validation, error handling), §23 (migrations, `SECURITY DEFINER`), §24 (service role), §32 (stable error codes, no message parsing) and the "Zero Dead Modules" rule in §1. Then `CLAUDE.md` sections "Delivery tiers" and "Edge Functions".

---

## 1. Evidence: what can delete a WhatsApp `social_accounts` row today

All facts below were read from `origin/main` at `369cd43c`. `supabase/tests/baseline_schema.sql` is the committed dump of the production schema; the live database was not queried, so step 0 of the deploy order confirms it.

### 1.1 Policies, grants and triggers

| Fact | Source |
| --- | --- |
| `"Users can delete own social accounts"`: `FOR DELETE USING (auth.uid() = user_id)`. No role, no platform, no workspace term. | `supabase/migrations/20260101204652_…sql:120`, baseline line 17768 |
| `"Users can update own social accounts"`: `FOR UPDATE USING (auth.uid() = user_id)`. No column limit and no `WITH CHECK`. | same migration `:116`, baseline line 18206 |
| `authenticated` holds `GRANT ALL` on the table. No column-level grant exists. | baseline line 22988 |
| No policy is `FOR ALL`, and none is `RESTRICTIVE`. RLS is enabled, not forced. | baseline lines 17202 to 18563, migration `:88` |
| No trigger checks who deletes a row or who changes `workspace_id` or `platform`. The existing `BEFORE DELETE` triggers only clean up scheduled messages and YouTube upload sessions. | `20261002090000_…sql:68`, `20261118120000_…sql:4227` |
| WhatsApp rows always have a workspace: `CHECK (platform <> 'whatsapp' OR workspace_id IS NOT NULL)`, validated in the same migration. | `20260813120000_partner_api_foundation.sql:13` and `:21`, baseline line 7790 |
| `public.workspace_role(p_workspace_id, p_user_id default auth.uid())` returns the caller's role. It is `SECURITY DEFINER` and already used by about twenty policies as `workspace_role(workspace_id) in ('owner','admin')`. `authenticated` may execute it. | `20260726000001_…sql:461`, `:916` onward, `:1170` |

### 1.2 Every path that removes a WhatsApp row

| # | Path | Runs as | Admin check today |
| --- | --- | --- | --- |
| P1 | `src/hooks/useDeleteDisconnectedWhatsApp.ts`: the red X on "Previously connected" (PR #526). Direct `DELETE` filtered on id, `user_id`, `platform`, `is_active = false`. | browser, RLS | none |
| P2 | `src/hooks/useSocialProfiles.tsx` `useDisconnectAccountFromProfile`, reached from `src/pages/Profiles.tsx` through `DeleteWhatsAppAccountDialog`. Deletes `ai_agent_tools` for the account, then deletes the row by id. For `evolution_qr` it calls `whatsapp-oauth` `disconnect` first, which is admin-gated. For `cloud_api` and `coexistence` it calls nothing first, so it deletes an **active** Meta number with no check. | browser, RLS | only for Direct QR |
| P3 | Any hand-written PostgREST `DELETE` with the user's own JWT. | browser, RLS | none |
| P4 | Cascade from `social_profiles`: `social_accounts.social_profile_id` is `ON DELETE CASCADE`, and `"Users can delete own social profiles"` is `auth.uid() = user_id`. Deleting your own profile removes the WhatsApp accounts in it. A cascade does not evaluate RLS on `social_accounts`. The owner can also first point the row at one of their profiles (`src/hooks/oauth/oauthUtils.ts:40` does this legitimately). | browser, cascade | none |
| P5 | Laundering by `UPDATE`: the row owner sets `workspace_id` to their personal workspace, where they are `owner`, then deletes. This defeats a role check in SQL and in the edge function alike. Changing `platform` away from `'whatsapp'` defeats a platform-scoped rule the same way. Composite foreign keys block the update only when child rows happen to exist. | browser, RLS | none |
| P6 | `whatsapp-evolution-bridge` `removeProvisionedAccount` (`index.ts:190`): rollback of a failed QR provisioning. | service role | not user-driven |
| P7 | `_shared/pendingQrCleanupPorts.ts` `deleteIfPending`: never-paired `pending_%` rows only. | service role | caller-scoped |
| P8 | Cascade from `auth.users` (`user_id`) and from `workspaces` (`workspace_id`). Workspace delete is already owner-only by policy. | cascade | parent's own rule |
| P9 | `src/hooks/useQuotas.tsx:730` bulk user delete. There is no app-admin `DELETE` policy, so it only ever matches the caller's own rows. | browser, RLS | none (own rows) |

P6 to P8 are not user-authorised deletes of somebody's shared number and must keep working unchanged.

### 1.3 Answer to the key question

A new edge action alone is bypassable through P1 (old tab), P2, P3, P4 and P5. **A migration is required.** The delete of an inactive row (item 1 as written) cannot be closed on its own: the owner may set `is_active = true` and use P2 or P3, so the rule has to cover every client delete of a WhatsApp row, active or not.

---

## 2. Decisions

**D1. The database is the boundary; the edge action is the product path.** Both ship in one PR.
- Database: two triggers on `public.social_accounts` (D2, D3).
- Edge: new action `delete_disconnected` in `whatsapp-oauth`, with the same `requireWhatsAppWorkspaceAccess(..., "admin")` call that `disconnect` and `reconnect` use, then a service-role delete.
- Why keep the edge action when the database already refuses: it returns stable codes for 403, 404 and 409, it records who deleted which number, and items 2 and 3 of #527 need a server-side place to run before the delete.

**D2. A `BEFORE DELETE` trigger, not a policy.** A policy (even `RESTRICTIVE`) does not see the profile cascade (P4), and a refused delete under RLS is a silent zero-row result. The trigger refuses with SQLSTATE `42501`.
- It judges only requests that carry a browser JWT (`auth.role()` is `authenticated` or `anon`). It reads the JWT, not `current_user`, because a cascade runs as the table owner, so `current_user` cannot show the browser caller.
- Service-role requests, cron, GoTrue and `psql` carry no browser JWT and pass untouched (P6, P7, user deletion by the Auth admin API).
- It lets the row go when its workspace row or its user row no longer exists: that is a cascade from a parent delete that has its own authorisation (P8).
- Otherwise it requires `workspace_role(OLD.workspace_id, auth.uid())` to be `owner` or `admin`.

**D3. A `BEFORE UPDATE` guard closes P5.** A client role may not change `platform` or `workspace_id` on a row that is, or would become, a WhatsApp account. It uses the house pattern (`current_user NOT IN ('authenticated','anon')` passes), so `SECURITY DEFINER` functions and service-role code are unaffected. No browser code writes either column. Checked: the only browser updates of `social_accounts` set `social_profile_id` (`oauthUtils.ts:40`), `is_active` (`useSocialAccounts.tsx:91`, `TikTokAuth.tsx:108`), and `alerts_snoozed`, `needs_reauth`, `failure_count`, `last_refresh_error` (`AdminTokenHealth.tsx:203`, `:221`). There is no browser insert or upsert.

**D4. The edge delete admits any workspace admin, not only the row's `user_id`.** This matches `disconnect` and `reconnect`. The UI lists only the signed-in user's own rows, so it does not widen what the UI offers, but the API does widen. Open question 3.

**D5. Status codes and body.** Errors are `{ error: string, code: string }`; success is `{ success: true }`.

| Case | Status | `code` |
| --- | --- | --- |
| deleted | 200 | none |
| `social_account_id` missing or not a UUID | 400 | `invalid_request` |
| member of the workspace below `admin` | 403 | `requires_admin` |
| account does not exist, is not WhatsApp, or the caller is not a member of its workspace | 404 | `not_found` |
| account is active, or vanished between the check and the delete | 404 | `not_deleted` |
| a retained record still points at it (`23503`), for example `partner_dispatch_intents` (`ON DELETE RESTRICT`) or an account-scoped connector (`ai_agent_tools_account_same_owner_platform`, no action) | 409 | `blocked_by_records` |
| anything else | 500 | none, sanitised by the existing `catch` |

The active check is the delete's own `is_active = false` filter, so the answer and the delete cannot disagree. The 404 for a non-member is deliberate (non-enumerable), and it is what a user removed from the workspace gets.

**D6. Client behaviour that must not change.** `DELETE_BLOCKED_BY_RECORDS = "blocked_by_records"` keeps its name and value; an unmatched delete still rejects with `"not_deleted"`; `"not_signed_in"` still rejects before any request; `onSettled` keeps the same six invalidations; the mutation's shape (`mutate`, `isPending`, `variables`) is unchanged, so the one-delete-at-a-time lock in `WhatsAppSetup.tsx` (`isDeleting`) keeps working without edits.

**D7. The Profiles delete (P2) is fixed in the same PR**, because the migration changes what it does. Without a change, a non-admin on a Meta number would lose their connectors (deleted first) and then be refused. The hook asks `workspace_role` first for WhatsApp rows and stops before touching anything. That call is a UX precheck; the trigger is the authority.

**D8. What a non-admin sees.**
- "Previously connected" (P1): destructive toast. Title reuses `setup.deleteForeverBlocked` ("الرقم ده مينفعش يتحذف"). Description is one new key, `setup.deleteForeverNeedsAdmin`.
- Profiles dialog (P2): the dialog's inline error, one new key `deleteWhatsApp.needsAdmin` in `accounts.json`.
- A removed member gets 404 and therefore the existing generic `setup.deleteForeverFailed` with `setup.tryAgain`.
- Deleting a social profile that holds a WhatsApp number they do not administer fails with the profile page's existing generic error. No new copy.

**Rejected.**
- Edge action only: bypassable (section 1.3).
- `RESTRICTIVE` policy `USING (platform <> 'whatsapp')` and route everything through the edge: leaves P4 open, and during the deploy window an old tab on Profiles would delete connectors and then report a false success for admins too.
- Database only, hook maps `42501`: smallest change and a real alternative. It gives no record of who deleted a number and no server-side step for items 2 and 3. Open question 1.

**Known residuals, not fixed here.**
- The update policy still lets the row owner set `is_active`, tokens and metadata directly, which goes around the admin check on `disconnect` and `reconnect`. It needs its own issue; the manager files it after the debate.
- The delete trigger lets a row go when its user row is gone (D2). So when the connector's Postora account is deleted, the shared number they connected goes with it, whatever their role. No self-service account delete exists today (`auth.admin.deleteUser` is called only from `partner-api/platform/workspaces.ts` and `_shared/humanAgentOps.ts`, both service-side), so a user cannot trigger this alone. Re-homing a shared number before its connector is deleted is a separate design.

---

## 3. Files

| File | Change |
| --- | --- |
| `supabase/migrations/20261129120000_whatsapp_delete_requires_workspace_admin.sql` | new: two trigger functions, two triggers |
| `supabase/tests/whatsapp_delete_requires_admin.sql` | new: SQL suite |
| `scripts/db-harness.sh` | add the suite to `SUITES` |
| `supabase/tests/README.md` | one row in the suite table |
| `supabase/functions/_shared/whatsappDeleteDisconnected.ts` | new: the action's logic |
| `supabase/functions/_shared/whatsappDeleteDisconnected.test.ts` | new: Deno tests |
| `supabase/functions/whatsapp-oauth/index.ts` | body type, one action block that calls the module |
| `.github/workflows/ci.yml` | one step that typechecks and runs the new Deno test (test registration only) |
| `src/hooks/useDeleteDisconnectedWhatsApp.ts` | call the edge action, map codes |
| `src/hooks/__tests__/useDeleteDisconnectedWhatsApp.test.tsx` | rewritten for `functions.invoke` |
| `src/components/messaging/WhatsAppSetup.tsx` | one extra branch in `handleConfirmDelete` `onError` |
| `src/components/messaging/__tests__/WhatsAppSetup.qrReconnect.test.tsx` | add `DELETE_REQUIRES_ADMIN` to the hook mock; one test |
| `src/hooks/useSocialProfiles.tsx` | WhatsApp precheck in `useDisconnectAccountFromProfile` |
| `src/hooks/__tests__/useSocialProfiles.disconnect.test.tsx` | tests for the precheck |
| `src/components/profiles/DeleteWhatsAppAccountDialog.tsx` | `deleteAccountError` maps `42501` |
| `src/i18n/locales/ar/whatsapp.json`, `src/i18n/locales/ar/accounts.json` | one key each |

No table or column changes, so `src/integrations/supabase/types.ts` is untouched. Never commit `graphify-out/`, logs or `.env*`.

---

## 4. Implementation steps

Branch from `origin/main` with `--no-track`. Commit scoped (`git add <new files>` first, then `git commit -- <files>`).

### Step 1. Migration

Create `supabase/migrations/20261129120000_whatsapp_delete_requires_workspace_admin.sql` with exactly this content. If a newer migration exists on `main` by then, raise the timestamp so this file sorts last.

```sql
-- Deleting a WhatsApp number requires workspace role admin or above (#527 item 1).
--
-- WHY. "Users can delete own social accounts" lets the user who connected a
-- number delete it for as long as the row carries their user_id, whatever
-- their role in the workspace has become. The same holds for a cascade from
-- their own social_profiles row, and the owner update policy lets them move
-- the row to a workspace they administer first. A policy cannot see a
-- cascade, and a refused delete under RLS is a silent zero-row result, so
-- the rule lives in triggers.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1.
-- Rollback (no data is changed by this migration):
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_requires_admin ON public.social_accounts;
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_scope_client_guard ON public.social_accounts;
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_delete_requires_admin();
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_scope_client_guard();

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_delete_requires_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.platform IS DISTINCT FROM 'whatsapp' THEN
    RETURN OLD;
  END IF;

  -- The JWT role, not current_user: a cascade from social_profiles runs as the
  -- table owner, so current_user cannot show the browser that started it.
  -- Service-role requests, cron, the Auth service and psql carry no browser
  -- JWT and are not judged here.
  IF coalesce(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
    RETURN OLD;
  END IF;

  -- The workspace or the user is itself being deleted. That delete has its own
  -- authorisation (workspace owner, account deletion) and must not be blocked.
  IF OLD.workspace_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.workspaces w WHERE w.id = OLD.workspace_id) THEN
    RETURN OLD;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id) THEN
    RETURN OLD;
  END IF;

  -- A missing membership or a NULL workspace yields NULL, which is refused.
  IF public.workspace_role(OLD.workspace_id, auth.uid()) IN ('owner', 'admin') THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'social_accounts: deleting a WhatsApp account requires workspace role admin or above'
    USING ERRCODE = '42501';
END;
$function$;

REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_delete_requires_admin()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_requires_admin ON public.social_accounts;
CREATE TRIGGER social_accounts_whatsapp_delete_requires_admin
  BEFORE DELETE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_delete_requires_admin();

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_scope_client_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- current_user, as in whatsapp_scheduled_messages_client_guard: inside a
  -- SECURITY DEFINER function the JWT role is still 'authenticated', but
  -- current_user is the function owner, and those callers are trusted.
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF (OLD.platform = 'whatsapp' OR NEW.platform = 'whatsapp')
     AND (NEW.platform IS DISTINCT FROM OLD.platform
          OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id) THEN
    RAISE EXCEPTION 'social_accounts: clients may not change the platform or workspace of a WhatsApp account'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_scope_client_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS social_accounts_whatsapp_scope_client_guard ON public.social_accounts;
CREATE TRIGGER social_accounts_whatsapp_scope_client_guard
  BEFORE UPDATE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_scope_client_guard();

COMMIT;
```

Notes for the implementer:
- Do not edit any existing migration and do not touch the existing policies.
- `BEFORE DELETE` triggers fire in name order. This one sorts before `whatsapp_scheduled_drop_resting_on_account_delete` and `youtube_upload_terminalize_account_sessions`, so a refusal happens before their side effects.
- If `REVOKE … FROM … service_role` breaks the trigger for service-role deletes in the harness (it should not: a trigger function is not called through `EXECUTE` privilege checks of the deleting role when it is `SECURITY DEFINER` owned by the migration role, and `20261105120000` uses the same revoke), stop and report instead of removing the revoke.

### Step 2. SQL suite

Create `supabase/tests/whatsapp_delete_requires_admin.sql`. Copy the shape of `supabase/tests/whatsapp_account_continuity.sql`: one transaction, synthetic UUIDs and `@example.invalid` emails, labelled `ASSERT`s, expected refusals in nested `BEGIN … EXCEPTION WHEN insufficient_privilege` blocks that `RAISE … USING ERRCODE = 'assert_failure'` when the statement is wrongly accepted, `ROLLBACK`, and a last line `\echo '=== whatsapp_delete_requires_admin: ALL CHECKS PASSED ==='`.

Every expected refusal must also check the message, because a missing table grant raises `42501` too and would pass for the wrong reason. Inside the handler: `ASSERT SQLERRM LIKE '%requires workspace role admin%', '<label> refused by the delete trigger';` for the delete cases, and `ASSERT SQLERRM LIKE '%may not change the platform or workspace%', '<label> refused by the scope guard';` for the update cases.

`SET LOCAL ROLE` cannot run inside a `DO` block. Switch identity at top level, as that file does:

```sql
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', '<user uuid>', 'role', 'authenticated')::text, true);
```

Use `RESET ROLE;` before fixture work and before the final checks. Without `SET LOCAL ROLE authenticated` plus the claims, the superuser bypasses RLS and the test proves nothing.

Fixture: users A and B; workspace W owned by A; B is a member of W with role `agent`; B's personal workspace PB (B is `owner`); a `social_profiles` row of B. Rows in `social_accounts`, all with `user_id = B` unless stated: `wa_inactive` (whatsapp, W, `is_active = false`), `wa_active` (whatsapp, W, active), `wa_in_profile` (whatsapp, W, `social_profile_id` = B's profile), `fb_b` (facebook, no workspace), and `wa_a` (whatsapp, W, `user_id = A`, inactive). Look at how `whatsapp_workspace_crm.sql` and `whatsapp_account_continuity.sql` create workspaces and members, and reuse that; do not fight `prevent_last_workspace_owner`.

Cases, each with its own label:

| Label | Acting as | Statement | Expected |
| --- | --- | --- | --- |
| D1 | B (`agent`) | delete `wa_inactive` | `42501`, row still there |
| D2 | B | delete `wa_active` | `42501`, row still there |
| D3 | B | delete `fb_b` | one row deleted |
| D4 | B | delete own `social_profiles` row holding `wa_in_profile` | `42501`, profile and account both still there |
| U1 | B | `UPDATE … SET workspace_id = PB` on `wa_inactive` | `42501` |
| U2 | B | `UPDATE … SET platform = 'facebook'` on `wa_inactive` | `42501` |
| U3 | B | `UPDATE … SET social_profile_id = NULL` on `wa_in_profile` | allowed (the guard is narrow) |
| U4 | `service_role` | `UPDATE … SET workspace_id = PB` on a WhatsApp row, then set it back | allowed (`exchange_signup` writes `workspace_id` on reconnect) |
| D5 | A (`owner`) | delete `wa_a` | one row deleted |
| D6 | B, after B's membership in W is removed as superuser | delete `wa_inactive` | `42501` |
| D7 | `service_role` (`SET LOCAL ROLE service_role`, claims `role: service_role`) | delete `wa_active` | one row deleted |
| D8 | B, after B's role in W is raised to `admin` as superuser (run before D6, on a WhatsApp row of B's kept for this case) | delete that row | one row deleted |
| C1 | A (`owner`), claims of A | `DELETE FROM public.workspaces WHERE id = W` | succeeds, remaining WhatsApp rows of W are gone |
| C2 | superuser with the claims of a non-admin `authenticated` user still set (models a definer self-delete) | `DELETE FROM auth.users WHERE id = <that user>` with a WhatsApp row of theirs in a workspace they do not administer | succeeds, the row is gone |
| S1 | superuser | both triggers exist in `pg_trigger` for `public.social_accounts`, and `has_function_privilege('authenticated', 'public.social_accounts_whatsapp_delete_requires_admin()', 'EXECUTE')` is false | holds |

C1 and C2 need their own fixture rows; build a second workspace and a third user for them so earlier cases do not consume the data. If C1 or C2 fails, **stop and report**. Do not weaken the trigger to make them pass: the answer decides the design (open question 2).

Then:
- In `scripts/db-harness.sh`, add `whatsapp_delete_requires_admin.sql` to the `SUITES=(` array on the line after `whatsapp_disconnect_alerts.sql`. The harness fails on a suite that exists on disk and is in no list.
- In `supabase/tests/README.md`, add one row to the suite table: ``| `whatsapp_delete_requires_admin.sql` | WhatsApp row delete needs workspace admin: direct, profile cascade, scope laundering, service role and parent cascades; rolls back |``.

Run `bash scripts/db-harness.sh '<disposable database URL>'` as the README describes. Never point it at production.

### Step 3. Edge module

Create `supabase/functions/_shared/whatsappDeleteDisconnected.ts`:

```ts
import {
  requireWhatsAppWorkspaceAccess,
  WhatsAppAccessError,
  type WhatsAppWorkspaceAccessClient,
} from "./whatsappWorkspaceAccess.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOREIGN_KEY_VIOLATION = "23503";

export type WhatsAppDeleteCode =
  | "invalid_request"
  | "requires_admin"
  | "not_found"
  | "not_deleted"
  | "blocked_by_records";

// Structural types, like whatsappDisconnect.ts: the module needs the one query it
// issues, and a hand-written fake of exactly this shape keeps the tests dependency-free.
export interface WhatsAppDeleteFilter {
  eq(column: string, value: unknown): WhatsAppDeleteFilter;
  select(columns: string): PromiseLike<{ data: unknown; error: unknown }>;
}

export interface WhatsAppDeleteAdmin {
  from(table: string): { delete(): WhatsAppDeleteFilter };
}

export interface WhatsAppDeleteDeps {
  accessClient: WhatsAppWorkspaceAccessClient;
  admin: WhatsAppDeleteAdmin;
}

export type WhatsAppDeleteResult =
  | { status: 200; body: { success: true }; deleted: { accountId: string; workspaceId: string } }
  | { status: 400 | 403 | 404 | 409; body: { error: string; code: WhatsAppDeleteCode } };

function refusal(
  status: 400 | 403 | 404 | 409,
  code: WhatsAppDeleteCode,
  error: string,
): WhatsAppDeleteResult {
  return { status, body: { error, code } };
}

/**
 * Permanently deletes a disconnected WhatsApp account for a workspace admin.
 *
 * The delete repeats every condition in its own filter (id, platform, inactive,
 * workspace), so a row that was reactivated or moved after the access check
 * matches nothing instead of being removed. Zero rows is a refusal, never a success.
 * Unexpected errors are thrown for the entrypoint to sanitise.
 */
export async function deleteDisconnectedWhatsAppAccount(
  input: { userId: string; socialAccountId: unknown },
  deps: WhatsAppDeleteDeps,
): Promise<WhatsAppDeleteResult> {
  const { socialAccountId } = input;
  if (typeof socialAccountId !== "string" || !UUID_PATTERN.test(socialAccountId)) {
    return refusal(400, "invalid_request", "Invalid social_account_id");
  }

  let workspaceId: string;
  try {
    const access = await requireWhatsAppWorkspaceAccess(
      deps.accessClient, input.userId, socialAccountId, "admin",
    );
    workspaceId = access.workspaceId;
  } catch (err) {
    if (!(err instanceof WhatsAppAccessError)) throw err;
    return err.status === 403
      ? refusal(403, "requires_admin", "WhatsApp workspace role 'admin' or above required")
      : refusal(404, "not_found", "WhatsApp account not found");
  }

  const { data, error } = await deps.admin
    .from("social_accounts")
    .delete()
    .eq("id", socialAccountId)
    .eq("platform", "whatsapp")
    .eq("is_active", false)
    .eq("workspace_id", workspaceId)
    .select("id");

  if (error) {
    // A record Postora has to keep still points at the account. Retrying cannot clear it.
    if ((error as { code?: unknown }).code === FOREIGN_KEY_VIOLATION) {
      return refusal(409, "blocked_by_records", "Retained records still reference this WhatsApp account");
    }
    throw error;
  }
  if (!Array.isArray(data) || data.length === 0) {
    return refusal(404, "not_deleted", "WhatsApp account is not disconnected or no longer exists");
  }

  return { status: 200, body: { success: true }, deleted: { accountId: socialAccountId, workspaceId } };
}
```

Do not add a pre-delete of `ai_agent_tools`: PR #526 does not remove connectors first, and an account-scoped connector must keep producing `blocked_by_records`.

### Step 4. Wire the action into `whatsapp-oauth/index.ts`

1. Add the import next to the other `_shared` imports:
   ```ts
   import { deleteDisconnectedWhatsAppAccount, type WhatsAppDeleteAdmin } from "../_shared/whatsappDeleteDisconnected.ts";
   ```
2. Add the body type after `RequestSyncBody` and add it to the union on the `const body = (await req.json()) as …` line:
   ```ts
   interface DeleteDisconnectedBody {
     action: "delete_disconnected";
     social_account_id: string;
   }
   ```
3. Insert this block directly after the `RECONNECT` block and before `REQUEST_SYNC`:
   ```ts
   // ============ DELETE_DISCONNECTED (permanent, workspace admin only) ============
   // The browser no longer deletes the row itself: this is where the role is checked and
   // where the deletion is recorded. The database refuses a direct delete by a non-admin.
   if (body.action === "delete_disconnected") {
     const result = await deleteDisconnectedWhatsAppAccount(
       { userId, socialAccountId: body.social_account_id },
       { accessClient: whatsappAccessClient, admin: admin as unknown as WhatsAppDeleteAdmin },
     );
     if (result.status === 200) {
       console.log("[whatsapp-oauth] account deleted", {
         event: "whatsapp_account_deleted",
         user_id: userId,
         account_id: result.deleted.accountId,
         workspace_id: result.deleted.workspaceId,
       });
     }
     return restrictedJsonResponse(req, result.body, result.status);
   }
   ```
4. Change nothing else in the file. The existing `catch` already returns a sanitised 500 for thrown errors. Do not log tokens, the request body or the Authorization header.

### Step 5. Deno tests

Create `supabase/functions/_shared/whatsappDeleteDisconnected.test.ts`, in the style of `whatsappWorkspaceAccess.test.ts` (reuse its `FakeQuery`/`FakeClient` idea for the access client; write a recording fake for the delete that stores every `eq` pair and resolves a configured `{ data, error }` from `select`). Synthetic ids only. Cases:

1. Workspace `admin`: status 200, body `{ success: true }`, and the recorded filters are exactly `id`, `platform = "whatsapp"`, `is_active = false`, `workspace_id = <the account's workspace>`, with `select("id")`.
2. Workspace `owner`: 200.
3. `agent` and `viewer`: 403, code `requires_admin`, and **no** delete was issued.
4. Caller is not a member of the account's workspace: 404, code `not_found`, no delete issued.
5. Account id that does not exist, and an account whose platform is not `whatsapp`: 404 `not_found`, no delete issued.
6. Delete returns `{ data: [], error: null }` (active account): 404, code `not_deleted`.
7. Delete returns `{ data: null, error: { code: "23503" } }`: 409, code `blocked_by_records`.
8. Delete returns another error: the function rejects with that error (the entrypoint turns it into 500).
9. `socialAccountId` is `undefined`, `""`, `42` or `"not-a-uuid"`: 400 `invalid_request`, and neither the access client nor the delete was touched.

Run, with typechecking on:

```sh
deno check --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.ts
deno test --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.test.ts supabase/functions/_shared/whatsappWorkspaceAccess.test.ts
```

Register it in CI. The Deno job in `.github/workflows/ci.yml` lists test files one by one, so a new test file that is not listed never runs. Directly after the step named "Typecheck and test the WhatsApp disconnect alerts", add:

```yaml
      - name: Typecheck and test the WhatsApp permanent delete
        run: |
          set -euo pipefail
          fn="supabase/functions"
          deno check --node-modules-dir=none "${fn}/_shared/whatsappDeleteDisconnected.ts" "${fn}/_shared/whatsappWorkspaceAccess.ts"
          deno test --node-modules-dir=none "${fn}/_shared/whatsappDeleteDisconnected.test.ts" "${fn}/_shared/whatsappWorkspaceAccess.test.ts"
```

`whatsappWorkspaceAccess.test.ts` exists but is in no CI step today; this step starts running it. If it fails on `main` as it stands, report that instead of editing it. This is the only CI edit: it registers a test and changes no job structure, cache or gate.

### Step 6. Hook

Replace `src/hooks/useDeleteDisconnectedWhatsApp.ts` with:

```ts
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/integrations/supabase/client";

export const DELETE_BLOCKED_BY_RECORDS = "blocked_by_records";
export const DELETE_REQUIRES_ADMIN = "requires_admin";
const NOT_DELETED = "not_deleted";

// A non-2xx answer arrives as an error whose `context` is the Response. Its JSON body
// carries the stable `code`; the error's own message is generic and is never parsed.
async function readRefusal(error: unknown): Promise<{ status: number | null; code: string | null }> {
  const context = (error as { context?: unknown } | null)?.context;
  if (!context || typeof (context as Response).clone !== "function") return { status: null, code: null };
  const response = context as Response;
  const body = await response.clone().json().catch(() => null);
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : null;
  return { status: response.status, code: typeof code === "string" ? code : null };
}

/**
 * Permanently deletes a WhatsApp number that was already disconnected.
 *
 * The row is the root of the account's conversations, messages and agent setup (they
 * cascade from it), so there is no way back. The delete runs in whatsapp-oauth, which
 * requires workspace role admin or above and only removes an inactive WhatsApp row. The
 * database refuses a direct delete by anyone below admin, so this call is the only way in.
 *
 * A request that deleted nothing is an error, not a success: the list would otherwise
 * report a deletion that never happened.
 */
export function useDeleteDisconnectedWhatsApp() {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      if (!user) throw new Error("not_signed_in");
      const { data, error } = await supabase.functions.invoke("whatsapp-oauth", {
        body: { action: "delete_disconnected", social_account_id: socialAccountId },
      });
      if (error) {
        const { status, code } = await readRefusal(error);
        // A record Postora has to keep still points at the account. Retrying cannot clear it.
        if (code === "blocked_by_records" || status === 409) throw new Error(DELETE_BLOCKED_BY_RECORDS);
        if (code === "requires_admin" || status === 403) throw new Error(DELETE_REQUIRES_ADMIN);
        if (status === 404) throw new Error(NOT_DELETED);
        throw new Error("delete_failed");
      }
      if (!data?.success) throw new Error(NOT_DELETED);
      return socialAccountId;
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable"] });
      queryClient.invalidateQueries({ queryKey: ["whatsapp-reconnectable-qr"] });
      queryClient.invalidateQueries({ queryKey: ["social_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging_accounts"] });
      queryClient.invalidateQueries({ queryKey: ["messaging-conversations"] });
      queryClient.invalidateQueries({ queryKey: ["accounts-needing-reauth"] });
    },
  });
}
```

Rewrite `src/hooks/__tests__/useDeleteDisconnectedWhatsApp.test.tsx`. Mock `supabase.functions.invoke` instead of `supabase.from`. A refusal is `{ data: null, error: Object.assign(new Error("Edge Function returned a non-2xx status code"), { context: new Response(JSON.stringify({ error: "…", code }), { status }) }) }`. Cases:

1. Success: `invoke` called once with `"whatsapp-oauth"` and `{ body: { action: "delete_disconnected", social_account_id: "acc-1" } }`; resolves to `"acc-1"`.
2. 404 with code `not_deleted` rejects with `"not_deleted"`; 404 with code `not_found` does too.
3. 409 with code `blocked_by_records` rejects with `DELETE_BLOCKED_BY_RECORDS`.
4. 403 with code `requires_admin` rejects with `DELETE_REQUIRES_ADMIN`.
5. 500 with no code rejects with `"delete_failed"`, and so does an error with no `context` (network failure).
6. 200 with a body that lacks `success` rejects with `"not_deleted"`.
7. No signed-in user rejects with `"not_signed_in"` and `invoke` is not called.
8. Keep the existing `it.each` over success and failure that asserts both disconnected lists are invalidated, and extend it to assert all six query keys.

### Step 7. Toast for a non-admin in `WhatsAppSetup.tsx`

1. Import `DELETE_REQUIRES_ADMIN` next to `DELETE_BLOCKED_BY_RECORDS`.
2. In `handleConfirmDelete`, replace the `onError` body with:
   ```ts
   onError: (error) => {
     const blocked = error.message === DELETE_BLOCKED_BY_RECORDS;
     const needsAdmin = error.message === DELETE_REQUIRES_ADMIN;
     let description = t("setup.tryAgain", "Please try again.");
     if (blocked) {
       description = t("setup.deleteForeverBlockedDesc", "Postora has to keep records that still point at it, such as Partner API history. Disconnecting it is enough.");
     } else if (needsAdmin) {
       description = t("setup.deleteForeverNeedsAdmin", "Only a workspace admin can delete this number.");
     }
     toast({ platform: "whatsapp",
       title: blocked || needsAdmin
         ? t("setup.deleteForeverBlocked", "This number can't be deleted")
         : t("setup.deleteForeverFailed", "Couldn't delete the number"),
       description,
       variant: "destructive",
     });
   },
   ```
3. In `src/i18n/locales/ar/whatsapp.json`, inside `setup`, add after `deleteForeverInFlight` (keys are alphabetical): `"deleteForeverNeedsAdmin": "لازم تكون أدمن في مساحة العمل عشان تحذف الرقم ده.",`. Before writing, search the `ar` locale files for the term already used for "workspace" and use that term if it differs from "مساحة العمل".
4. In `src/components/messaging/__tests__/WhatsAppSetup.qrReconnect.test.tsx`, add `DELETE_REQUIRES_ADMIN: "requires_admin"` to the `vi.mock("@/hooks/useDeleteDisconnectedWhatsApp", …)` factory. Add one test that confirms a delete, calls the captured `onError` with `new Error("requires_admin")`, and asserts the toast was called with the `setup.deleteForeverNeedsAdmin` description and `variant: "destructive"`. Follow how the file's existing delete tests reach `deleteMutate`'s options; if none do, read the second argument of `deleteMutate.mock.calls[0]`.

Do not hide or disable the X for non-admins in this PR. `useUserRole` is the app role, not the workspace role, and a hidden button is not authorisation.

### Step 8. Profiles delete (`useDisconnectAccountFromProfile`)

In `src/hooks/useSocialProfiles.tsx`:

1. Add `workspace_id` to the lookup select: `.select("platform, auth_provider, connection_mode, workspace_id")`.
2. Directly after `if (lookupError) throw lookupError;`, before the TikTok block, add:
   ```ts
   if (account?.platform === "whatsapp") {
     // Asked first because the steps below delete this account's connectors before the row.
     // The database refuses the row delete for anyone below workspace admin, so without this
     // a refused delete would already have removed the connectors. UX only: the trigger decides.
     const { data: role, error: roleError } = await supabase.rpc("workspace_role", {
       p_workspace_id: account.workspace_id,
     });
     if (roleError) throw roleError;
     if (role !== "owner" && role !== "admin") {
       throw Object.assign(new Error("requires_admin"), { code: "42501" });
     }
   }
   ```
3. Leave the rest of the function as it is. A refusal by the trigger itself (stale role) reaches the dialog as a PostgREST error with `code: "42501"`.

In `src/components/profiles/DeleteWhatsAppAccountDialog.tsx`, in `deleteAccountError`, add before the final `return`:

```ts
// 42501 = insufficient privilege: the database, or the check before it, refused because
// the signed-in user is below admin in the account's workspace.
if ((error as { code?: string } | null)?.code === "42501") {
  return {
    key: "deleteWhatsApp.needsAdmin",
    message: "Only a workspace admin can delete this WhatsApp account.",
  };
}
```

In `src/i18n/locales/ar/accounts.json`, inside `deleteWhatsApp`, add `"needsAdmin": "حذف هذا الحساب يتطلب صلاحية مسؤول في مساحة العمل.",` (this file uses formal Arabic; keep that register).

Tests in `src/hooks/__tests__/useSocialProfiles.disconnect.test.tsx` (extend `mockTables` so the account row carries `workspace_id`, and add `rpc: vi.fn()` to the supabase mock):

1. WhatsApp, role `agent`: rejects, the error has `code === "42501"`, and neither `ai_agent_tools` nor `social_accounts` delete was called, and `functions.invoke` was not called.
2. WhatsApp, role `admin`: `rpc` called with `"workspace_role"` and the account's `workspace_id`; the existing flow runs as before.
3. WhatsApp, `rpc` returns an error: rejects with it, nothing deleted.
4. A non-WhatsApp platform: `rpc` is never called.
5. Existing tests keep passing; set the mocked role to `"owner"` where they delete a WhatsApp account.

Add a case to the dialog's tests, or to the nearest existing test of `deleteAccountError`, for `{ code: "42501" }` returning the `deleteWhatsApp.needsAdmin` key. If no test of `deleteAccountError` exists, add a small one beside the component.

### Step 9. Gates, in this order

```sh
npx vitest run src/hooks/__tests__/useDeleteDisconnectedWhatsApp.test.tsx src/hooks/__tests__/useSocialProfiles.disconnect.test.tsx src/components/messaging/__tests__/WhatsAppSetup.qrReconnect.test.tsx
npm run test
npm run lint
npm run typecheck
npm run build
deno check --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.ts
deno test --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.test.ts supabase/functions/_shared/whatsappWorkspaceAccess.test.ts supabase/functions/_shared/whatsappDisconnect.test.ts
bash scripts/db-harness.sh '<disposable database URL>'
```

Then the implementer runs `clean-code-guard`, `test-guard` and `waleed-security-reviewer` (Heavy tier) and fixes what they raise. The manager runs `/code-review` once on the whole PR. Report every command's real result; a failing gate is reported as failing.

Zero-dead-modules check to state in the PR body: `deleteDisconnectedWhatsAppAccount` is called from `supabase/functions/whatsapp-oauth/index.ts`; the hook is called from `src/components/messaging/WhatsAppSetup.tsx`.

---

## 5. Test list

| Layer | File | Proves |
| --- | --- | --- |
| SQL | `supabase/tests/whatsapp_delete_requires_admin.sql` | D1 to D7, U1 to U3, C1, C2, S1 in step 2 |
| Deno | `_shared/whatsappDeleteDisconnected.test.ts` | every status and code in D5, the delete's filters, no delete on a refusal |
| Vitest | `useDeleteDisconnectedWhatsApp.test.tsx` | request shape, code mapping, preserved error names, the six invalidations |
| Vitest | `WhatsAppSetup.qrReconnect.test.tsx` | the non-admin toast |
| Vitest | `useSocialProfiles.disconnect.test.tsx` | precheck stops before any delete; other platforms untouched |
| Vitest | dialog error mapping | `42501` maps to `deleteWhatsApp.needsAdmin` |
| Manual, after deploy | section 7 step 6 | the real path on production |

---

## 6. Risks

| Risk | Why it matters | Handling |
| --- | --- | --- |
| The delete trigger fires inside cascades | A wrong rule would block deleting a workspace or a user | Parent-gone exemptions; C1 and C2 prove them. Failing either stops the work. |
| `auth.role()` inside a cascade | The design assumes the JWT settings are readable there and `current_user` is not the browser role | D4 in the SQL suite proves the cascade is caught |
| A definer RPC called with a user JWT deletes a WhatsApp row | It would now be judged by the caller's role | Checked with single-line and split-line searches: no SQL function deletes from `social_accounts`; the only `DELETE FROM public.social_accounts` in the migrations is a one-off block in `20260318110457_…sql:53`. Deploy step 0 rechecks the live functions. |
| Deleting a social profile now fails for a non-admin when it holds a shared WhatsApp number | New refusal on an existing feature | Intended (P4). Generic error only; mention in the PR body. |
| Old tabs and the window between migration and deploy | The live frontend still deletes directly | Admins: unchanged. Non-admins: P1 shows the generic "Couldn't delete the number"; P2 on a Meta number deletes their connectors and then shows the dialog's generic failure. No false success. The window closes when the new frontend is live. |
| New frontend live before the edge code | `delete_disconnected` answers 400 "Unknown action" | Hook shows the generic failure, nothing is deleted. Section 7 confirms the edge code first. |
| API now lets any workspace admin delete | Wider than "only the connector" | D4, open question 3 |
| `is_active` and token updates stay owner-writable | Admin checks on disconnect and reconnect remain bypassable | Named residual; separate issue |
| The live schema differs from the baseline dump | The plan's evidence is the dump | Deploy step 0 queries `pg_policies` and `pg_trigger` first |

---

## 7. Deploy order

Waleed's card approval and the snapshot come **before** the merge. The migration is applied **before** the merge, because merging ships the edge code and the frontend.

0. **Confirm the live schema (read-only).** On production, list the policies and triggers of `public.social_accounts` (`pg_policies`, `pg_trigger`), confirm no function body in `pg_proc` deletes from `social_accounts`, confirm `select count(*) from public.social_accounts where platform = 'whatsapp' and workspace_id is null` is `0`, and confirm no trigger with the two new names exists. Any difference from section 1.1 goes back to the manager before anything is applied.
1. **Snapshot.** `pg_dump` of the production database, per the project's snapshot procedure. Keep the receipt (file name, size, checksum, time) for the merge report.
2. **Apply the migration** as `supabase_admin` with `ON_ERROR_STOP=1`. It only creates functions and triggers and holds a short lock (`lock_timeout = '5s'`); if the lock times out, retry, do not raise the timeout.
3. **Verify from the catalog only.** Both triggers present and enabled (`pg_trigger.tgenabled = 'O'`), both functions present with the expected `prosecdef`. Do not probe with a delete against a real number, not even inside a transaction that is rolled back; the harness suite is the behavioural proof.
4. **Merge** after the card approval, with CI green on the exact head commit.
5. **Edge code.** Do not assume it synced. Compare the SHA256 of `whatsapp-oauth/index.ts`, `_shared/whatsappDeleteDisconnected.ts` and `_shared/whatsappWorkspaceAccess.ts` in the functions volume with `git show origin/main:<path>`, as `docs/runbooks/deploy-edge-function.md` describes. If they do not match within a few minutes of the merge, deploy by that runbook (copy from a fetched ref, verify hashes, `docker compose up -d --no-deps functions`). Never `npx supabase functions deploy`.
6. **Frontend** deploys through Dokploy on the push to `main`. Then smoke-test on production with the pilot user in the logged-in browser: delete a disposable disconnected number as a workspace admin (row gone, list refreshed, success toast), and confirm with a direct request that a non-admin gets 403 `requires_admin`.
7. **Report** with the snapshot receipt, the hashes, and the plan summary the delivery tiers require.

## 8. Rollback

- **Database.** Run the four `DROP` statements at the top of the migration file in one transaction. The migration changes no data, so nothing needs restoring; the snapshot is for the unexpected.
- **Edge and frontend.** Revert the merge commit. The reverted hook deletes directly again and the reverted edge function no longer knows the action. Order when rolling back everything: revert the code first, then drop the triggers, so the database never stops refusing while the new code is still live.
- Rolling back only the code and keeping the triggers is safe: it is the state of the deploy window described in section 6.

---

## 9. Open questions for the debate round

0. **Scope.** Item 1 as written covers one button. Closing it for real grew to every client delete of a WhatsApp row: the Profiles delete, the `social_profiles` cascade and a guard on `workspace_id`/`platform`. Accept that scope in one PR, or split it?
1. **Edge action plus database guard, or database guard alone?** With the triggers in place the direct delete is already safe, and the hook could map `42501` to the non-admin message with no edge change. The edge action adds a deletion record, stable 403/404/409 codes, and the place items 2 and 3 of #527 will need. Is that worth the extra surface now?
2. **Is a JWT-keyed `BEFORE DELETE` trigger the right mechanism, and does the guard on `workspace_id`/`platform` belong in this PR?** The trigger is the only thing that sees the `social_profiles` cascade, but it fires inside every cascade and relies on parent-gone exemptions. The alternative is a `RESTRICTIVE` policy plus a narrower fix for the profile cascade. Related: the owner update policy still allows `is_active` and token writes, which bypasses the admin check on disconnect and reconnect; fix here or in its own issue?
3. **Who may delete?** The edge delete admits any workspace admin, including one who did not connect the number, while the row's connector now needs admin too. The Profiles delete and the profile delete change behaviour for non-admins as a result. Is "admin of the account's workspace" the whole rule, or should it be "the connector **and** admin"?
