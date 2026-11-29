# WhatsApp permanent delete requires the connector to be a workspace admin: implementation plan

**Goal.** Deleting a WhatsApp number from Postora is allowed only to the user who connected it, and only while that user holds workspace role `admin` or above in the number's workspace. The rule must hold when the browser talks to the database directly. Issue `lolotam/POSTORA#527`, item 1 only.

**The single rule (use these words in the migration comment, the edge docblock and both PR bodies).** A signed-in user may delete a WhatsApp `social_accounts` row only when `row.user_id` is that user **and** that user's role in `row.workspace_id` is `owner` or `admin`. Service-role code and parent cascades from a deleted workspace or a deleted user are not judged by this rule.

**Delivery.** Two pull requests, in this order.

| PR | Contents | Tier | Who merges |
| --- | --- | --- | --- |
| PR-A | Edge action `delete_disconnected`, both browser delete paths routed through it, UI copy, the `useQuotas` false-success fix, Deno and Vitest tests. **No migration.** | HEAVY (permissions) | Waleed's card approval, after every other gate is green |
| PR-B | One migration (two triggers) and its SQL suite. Applied to production **last**, after PR-A is merged, deployed and soaked. | HEAVY (migration, permissions) | Waleed's card approval, after a production snapshot with a kept receipt |

Why two PRs: the delete trigger refuses a direct browser delete by a non-admin. The frontend that is live today deletes the account's connectors (`ai_agent_tools`) first and the account row second. If the trigger existed while that frontend is still running in someone's tab, a non-admin would lose their connectors and then be refused, and the connectors cannot be brought back. PR-A removes that pre-delete for WhatsApp rows before the trigger exists.

**Out of scope, staying separate.** Items 2, 3 and 4 of #527: logging a Direct QR device out before the row is dropped, the account-level claim that stops a reconnect and a delete racing across tabs, and the test of whether Embedded Signup offers a deleted Meta number again. Nothing below changes their behaviour.

**Required reading for the implementer.** `ARCHITECTURE.md` in full, with §1 ("Zero Dead Modules"), §11 (frontend role checks are UX only), §12 to §16 (Edge Function shape, auth, validation, error handling), §23 (migrations, `SECURITY DEFINER`), §24 (service role) and §32 (stable error codes, no message parsing). Then `CLAUDE.md` sections "Delivery tiers" and "Edge Functions".

---

## 1. Evidence

Every fact below was read from `origin/main` at `369cd43c` and cites a migration or source file. `supabase/tests/baseline_schema.sql` is **not** production: its first line is `BASELINE_MIGRATION: 20260830120300_partner_api_least_privilege_grants.sql`, so it is a dump as of that migration and is not cited here. The live database was not queried. Section 4.4 step 0 confirms each fact on production, read-only, before anything is applied.

### 1.1 Policies, constraints and triggers on `public.social_accounts`

| Fact | Source |
| --- | --- |
| RLS is enabled. Five policies remain after the migrations: own-row `SELECT`, `INSERT`, `UPDATE`, `DELETE`, plus `"Admins can view all social accounts"` (`SELECT`). A sixth, `"Anyone can view accounts of public profiles"`, was created and later dropped. None is `FOR ALL`, none is `RESTRICTIVE`. | `20260101204652_…sql:88` and `:108` to `:122`, `20260109075731_…sql`; created in `20260101232253_…sql`, dropped in `20260109055816_…sql:20` |
| `"Users can delete own social accounts"`: `FOR DELETE USING (auth.uid() = user_id)`. No role, platform or workspace term. | `20260101204652_…sql:120` |
| `"Users can update own social accounts"`: `FOR UPDATE USING (auth.uid() = user_id)`, no `WITH CHECK`. Postgres then applies the `USING` expression to the new row as well, so the row's connector cannot hand the row to another `user_id`. | `20260101204652_…sql:116` |
| `user_id` references `auth.users(id) ON DELETE CASCADE`. | `20260101204652_…sql` (table definition) |
| `social_profile_id` references `social_profiles(id) ON DELETE CASCADE`; `"Users can delete own social profiles"` is own-row. | `20260101224551_…sql:28`, `:39` |
| `workspace_id` references `workspaces(id) ON DELETE CASCADE`. Deleting a workspace is owner-only by policy. | `20260726000001_…sql:115`, `:919` |
| WhatsApp rows always carry a workspace: `CHECK (platform <> 'whatsapp' OR workspace_id IS NOT NULL)`, validated in the same migration. | `20260813120000_partner_api_foundation.sql:13`, `:21` |
| `public.get_whatsapp_account_setup_summary` is owner-only and its `connectors` key is `count(*)` of `ai_agent_tools` rows whose `social_account_id` is the account, which are exactly the rows the connector foreign key protects. | `20261004100000_…sql:13`, `:36` |
| `public.workspace_role(p_workspace_id, p_user_id default auth.uid())` returns the member's role or NULL. `SECURITY DEFINER`, `search_path = public, pg_temp`. | `20260726000001_…sql:461` |
| No trigger checks who deletes a row or who changes `workspace_id` or `platform`. The two `BEFORE DELETE` triggers only tidy scheduled messages and YouTube upload sessions. | `20261002090000_…sql:68`, `20261118120000_…sql:4227` |
| No SQL function deletes from `social_accounts`. The only `DELETE FROM public.social_accounts` in the migrations is a one-off block. | `20260318110457_…sql:53` |
| Foreign keys that refuse the delete (`23503`) include at least `ai_agent_tools_account_same_owner_platform` (no `ON DELETE` action) and `partner_dispatch_intents` (`ON DELETE RESTRICT`). `ai_agent_configs` cascades. The list was not checked to be complete; the action treats every `23503` the same way. | `20260831130000_…sql:86`, `20260901120000_…sql:88`, `20260828190000_…sql:147` |

### 1.2 Every path that removes a WhatsApp row

| # | Path | Runs as | Check today | After PR-A | After PR-B |
| --- | --- | --- | --- | --- | --- |
| P1 | `src/hooks/useDeleteDisconnectedWhatsApp.ts`: the red X on "Previously connected". Direct `DELETE` filtered on id, `user_id`, `platform`, `is_active = false`. | browser, RLS | connector only | edge action, the rule | same |
| P2 | `src/hooks/useSocialProfiles.tsx` `useDisconnectAccountFromProfile`, reached from `src/pages/Profiles.tsx` through `DeleteWhatsAppAccountDialog`. Deletes `ai_agent_tools` for the account, then the row by id. For `evolution_qr` it calls `whatsapp-oauth` `disconnect` first (admin-gated). For `cloud_api` and `coexistence` it calls nothing first, so it deletes an **active** Meta number. | browser, RLS | connector only (admin only for Direct QR) | edge action, the rule; no connector pre-delete | same |
| P3 | A hand-written PostgREST `DELETE` with the user's own JWT, or a tab still running the old frontend. | browser, RLS | connector only | unchanged | refused unless the rule holds |
| P4 | Cascade from the user's own `social_profiles` row. A cascade does not evaluate RLS on `social_accounts`. | browser, cascade | connector only | unchanged | refused unless the rule holds |
| P5 | Laundering by `UPDATE`: the connector sets `workspace_id` to their personal workspace (where they are `owner`) or changes `platform`, then deletes. | browser, RLS | none | unchanged | the update is refused |
| P6 | `whatsapp-evolution-bridge` `removeProvisionedAccount`: rollback of a failed QR provisioning. | service role | not user-driven | unchanged | unchanged |
| P7 | `_shared/pendingQrCleanupPorts.ts` `deleteIfPending`: never-paired `pending_%` rows. | service role | caller-scoped | unchanged | unchanged |
| P8 | Cascade from `workspaces` (the workspace owner deletes the workspace in the browser) and from `auth.users`. | cascade | the parent's own rule | unchanged | unchanged |
| P9 | `src/hooks/useQuotas.tsx:730` bulk user delete: seven direct deletes whose errors are ignored, then a success toast. No app-admin `DELETE` policy exists, so the `social_accounts` delete only ever matches the caller's own rows. | browser, RLS | connector only | errors are checked | a refusal surfaces as an error |

Facts that shape the design:

- **The Profiles page lists active accounts only.** `useAllSocialAccounts` filters `.eq("user_id", user.id).eq("is_active", true)` (`src/hooks/useSocialProfiles.tsx:124`). So P2 always starts from an active row, and the caller is always the connector.
- **`auth.admin.deleteUser` is called only from service-side code** (`supabase/functions/partner-api/platform/workspaces.ts:113`, `supabase/functions/_shared/humanAgentOps.ts:81`). GoTrue performs that delete on its own database connection, which carries no request JWT claims. No browser code and no SQL function deletes from `auth.users`.
- **An app admin can see other users' rows** (`"Admins can view all social accounts"`), and `useReconnectableWhatsApp` has no `user_id` filter, so the "Previously connected" list can show an app admin a number they did not connect. The refusal for that case needs its own copy.
- **Deleting a social profile is not offered in the UI.** `useDeleteProfile` (`src/hooks/useSocialProfiles.tsx`) is exported but has no production caller, and no page moves an account out of a profile. P4 is therefore reachable only by a hand-written request, and there is no screen on which to explain its refusal.
- **Old tabs are not forced to reload.** `src/lib/staleChunk.tsx` prompts for a reload only when a dynamic import fails after a deploy. A tab that never requests a new chunk keeps running the old delete code.

### 1.3 Why both an edge action and a migration

An edge action alone is bypassable through P3, P4 and P5. A database rule alone gives no stable error codes, no record of who deleted which number, and no server-side place for items 2 and 3 of #527. The rule cannot be limited to inactive rows either: the connector can set `is_active = true` and use P3, so the database rule covers every client delete of a WhatsApp row.

---

## 2. Decisions

**D1. The database is the boundary; the edge action is the product path.** PR-A ships the product path and makes the frontend safe for the boundary. PR-B ships the boundary.

**D2. Who may delete.** The single rule at the top. The edge action checks role first, then connector, and repeats `user_id` in the delete's own filter so a row that changed hands between the check and the delete matches nothing.

**D3. Responses of `delete_disconnected`.** Errors are `{ error: string, code: string }`; success is `{ success: true }`.

| Case | Status | `code` |
| --- | --- | --- |
| deleted | 200 | none |
| `social_account_id` missing or not a UUID, or `allow_active` present and not a boolean | 400 | `invalid_request` |
| caller is a member of the workspace below `admin` | 403 | `requires_admin` |
| caller is `admin` or `owner` but did not connect the number | 403 | `requires_connector` |
| account does not exist, is not WhatsApp, or the caller is not a member of its workspace | 404 | `not_found` |
| nothing matched the delete (still active without `allow_active`, or changed since the check) | 404 | `not_deleted` |
| a retained record still points at it (`23503`) | 409 | `blocked_by_records` |
| anything else | 500 | none, sanitised by the entrypoint's existing `catch` |

The 404 for a non-member is deliberate (non-enumerable).

**D4. The Profiles delete passes `allow_active: true`; it does not disconnect Meta numbers first.** Options weighed, with the code they rest on:

- *Disconnect first for every mode.* `disconnectWhatsAppAccount` (`supabase/functions/_shared/whatsappDisconnect.ts:255`) sends `DELETE /{waba_id}/subscribed_apps` for Meta numbers, a WABA-wide remote call the Profiles delete has never made. If the delete is then refused with 409, a healthy Meta number is left disconnected and, because the Profiles page lists active rows only, it disappears from the page that just reported the failure.
- *`allow_active` flag (chosen).* The action drops only the `is_active = false` filter when the body carries `allow_active: true`. Authorisation is identical. A refused delete leaves a Meta number exactly as it was. Remote behaviour for Meta numbers stays what it is today (the row is deleted, nothing is called at Meta).

Direct QR numbers keep calling `disconnect` first, as today (`useSocialProfiles.tsx:238`); that call is what logs the device out, and #527 item 2 owns any change to it. The "Previously connected" delete never sends the flag, so it still cannot remove a live connection.

**D5. No connector pre-delete for WhatsApp rows.** The Profiles hook stops deleting `ai_agent_tools` before a WhatsApp row. A number with an account-scoped connector now answers 409 `blocked_by_records`, and the user is told to remove the connector first. To keep a Direct QR number from being logged out just to hit that 409, the dialog refuses before calling anything when the setup summary it already loaded reports `connectors > 0`. That check is UX only; the foreign key is the authority.

**D6. Client contract that must not change.** `DELETE_BLOCKED_BY_RECORDS = "blocked_by_records"` stays exported from `src/hooks/useDeleteDisconnectedWhatsApp.ts` with the same value; an unmatched delete still rejects with message `"not_deleted"`; `"not_signed_in"` still rejects before any request; `onSettled` keeps the same six invalidations; the mutation's shape (`mutate`, `isPending`, `variables`) is unchanged, so the one-delete-at-a-time lock in `WhatsAppSetup.tsx` keeps working without edits.

**D7. The client reads `code` only.** No HTTP status fallback and no message parsing. An answer without a known code is `delete_failed`.

**D8. `BEFORE DELETE` trigger, keyed on the request JWT (PR-B).** A policy does not see the profile cascade, and a refused delete under RLS is a silent zero-row result. The trigger raises `42501`.

- It reads `auth.role()`, not `current_user`, because a cascade runs as the owner of `social_accounts`, so `current_user` cannot show the browser that started it.
- Requests whose JWT role is neither `authenticated` nor `anon` are not judged: service role, cron, GoTrue and `psql` (P6, P7, user deletion).
- It lets the row go when its workspace row no longer exists: that is the workspace cascade (P8), reachable from the browser and authorised by the workspace's own owner-only policy.
- There is **no** exemption for a missing `auth.users` row. User deletion never carries a browser JWT, so it already passes the role test, and no client can delete from `auth.users`.
- Otherwise it requires `OLD.user_id = auth.uid()` and `workspace_role(OLD.workspace_id, auth.uid())` in (`owner`, `admin`).

**D9. `BEFORE UPDATE` guard on `platform` and `workspace_id` only (PR-B).** It closes P5. It uses `current_user NOT IN ('authenticated','anon')` to pass trusted callers, the house pattern from `whatsapp_scheduled_messages_client_guard` (`20260930100000_…sql:166`): an update has no cascade path to worry about, and a `SECURITY DEFINER` function that legitimately moves a row runs as its owner and must keep working. `user_id` needs no guard (section 1.1). The guard is **not** a scope lock: `is_active`, tokens, `platform_user_id` and metadata stay writable by the connector.

**D10. What the user reads.**

| Where | Case | Copy |
| --- | --- | --- |
| "Previously connected" toast | `requires_admin`, `requires_connector` | title `setup.deleteForeverBlocked` (existing); description new key `setup.deleteForeverNotAllowed` |
| "Previously connected" toast | `blocked_by_records` | existing title and `setup.deleteForeverBlockedDesc` |
| Profiles dialog | `requires_admin`, `requires_connector` | new key `deleteWhatsApp.notAllowed` |
| Profiles dialog | `blocked_by_records`, or `connectors > 0` before any call | `deleteWhatsApp.inUse`, reworded to say what to do |
| either | anything else | existing generic failure |

The recovery path in the copy is the true one under the rule: only the person who connected the number can delete it, and they need the admin role, so the user is told to ask a workspace owner for that role. "Ask a workspace admin to delete it" would be false, because an admin who did not connect the number is refused too.

**Rejected.**

- One PR with the migration: unsafe ordering (see "Why two PRs").
- `RESTRICTIVE` policy instead of a trigger: leaves P4 open and refuses silently.
- Database rule only, hook maps `42501`: no deletion record, no stable codes, no server-side step for items 2 and 3.
- Widening the shared `WhatsAppAccountAccess` type to expose the raw `workspace_id`: see section 6, finding 12.

**Known residuals, not fixed here.**

- **Update-policy hole.** The connector can still write `is_active`, tokens, `platform_user_id` and metadata directly, which goes around the admin check on `disconnect` and `reconnect`. The manager files a separate issue.
- **A number can become undeletable from the product.** If the connector is below `admin`, or has left the workspace, nobody can delete the number in the UI: an admin is not the connector, and the connector is not an admin. Raising the connector's role fixes the first case. The second has no product path; it needs the workspace to be deleted or a service-side delete.
- **Deleting your own social profile** takes an active WhatsApp number with it when the rule holds, with no teardown at Meta or Evolution. That is today's behaviour and stays. It is reachable only by a hand-written request (section 1.2); after PR-B a refused one gets the database's `42501` and no product copy.
- **Direct QR on Profiles, non-admin.** The existing `disconnect` call refuses with a message and no `code`, so the dialog shows its generic failure. Unchanged.
- **Between PR-A and PR-B** the direct paths P3, P4 and P5 stay open, as they are today.

---

## 3. PR-A: edge action and frontend (no migration)

Branch from `origin/main` with `--no-track`. Commit scoped (`git add <new files>`, then `git commit -- <files>`). Never commit `graphify-out/`, logs or `.env*`. Do not create or edit any file under `supabase/migrations/` or `supabase/tests/` in this PR.

### 3.1 Files

| File | Change |
| --- | --- |
| `supabase/functions/_shared/whatsappDeleteDisconnected.ts` | new: the action's logic |
| `supabase/functions/_shared/whatsappDeleteDisconnected.test.ts` | new: Deno tests |
| `supabase/functions/whatsapp-oauth/index.ts` | one import, one body type, one action block |
| `.github/workflows/ci.yml` | one step that typechecks and runs the two Deno test files |
| `src/lib/whatsappAccountDelete.ts` | new: the one client function that calls the action and reads its `code` |
| `src/lib/__tests__/whatsappAccountDelete.test.ts` | new |
| `src/hooks/useDeleteDisconnectedWhatsApp.ts` | call the client function |
| `src/hooks/__tests__/useDeleteDisconnectedWhatsApp.test.tsx` | rewritten for `functions.invoke` |
| `src/components/messaging/WhatsAppSetup.tsx` | one extra branch in `handleConfirmDelete` `onError` |
| `src/components/messaging/__tests__/WhatsAppSetup.qrReconnect.test.tsx` | one test, mock gains the new export |
| `src/hooks/useSocialProfiles.tsx` | WhatsApp branch in `useDisconnectAccountFromProfile` |
| `src/hooks/__tests__/useSocialProfiles.disconnect.test.tsx`, `src/hooks/__tests__/useSocialProfiles.test.tsx` | updated and extended |
| `src/components/profiles/DeleteWhatsAppAccountDialog.tsx` | error mapping by `code`, connector check before confirm |
| `src/components/profiles/__tests__/DeleteWhatsAppAccountDialog.test.tsx` | updated and extended |
| `src/hooks/useQuotas.tsx` | bulk delete checks every error |
| `src/hooks/__tests__/useQuotas.bulkDelete.test.tsx` | new |
| `src/i18n/locales/ar/whatsapp.json`, `src/i18n/locales/ar/accounts.json` | one new key each, one reworded key |

No table or column changes, so `src/integrations/supabase/types.ts` is untouched.

### Step A1. Edge module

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
  | "requires_connector"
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

export interface WhatsAppDeleteInput {
  userId: string;
  socialAccountId: unknown;
  allowActive?: unknown;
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
 * Permanently deletes a WhatsApp account.
 *
 * The rule: only the user who connected the number may delete it, and only while they
 * hold workspace role admin or above in the number's workspace.
 *
 * By default only a disconnected (inactive) row can match. `allowActive` drops that one
 * filter for the Profiles page, which lists live numbers; authorisation is the same.
 *
 * The delete repeats every condition in its own filter (id, connector, platform,
 * workspace, and inactive unless allowed), so a row that changed after the access check
 * matches nothing instead of being removed. Zero rows is a refusal, never a success.
 * A WhatsApp row always has a workspace (social_accounts_whatsapp_needs_workspace); a
 * row without one cannot match the workspace filter and is refused, not deleted.
 * Unexpected errors are thrown for the entrypoint to sanitise.
 */
export async function deleteDisconnectedWhatsAppAccount(
  input: WhatsAppDeleteInput,
  deps: WhatsAppDeleteDeps,
): Promise<WhatsAppDeleteResult> {
  const { socialAccountId, allowActive } = input;
  if (typeof socialAccountId !== "string" || !UUID_PATTERN.test(socialAccountId)) {
    return refusal(400, "invalid_request", "Invalid social_account_id");
  }
  if (allowActive !== undefined && typeof allowActive !== "boolean") {
    return refusal(400, "invalid_request", "Invalid allow_active");
  }

  let workspaceId: string;
  try {
    const access = await requireWhatsAppWorkspaceAccess(
      deps.accessClient, input.userId, socialAccountId, "admin",
    );
    if (access.ownerId !== input.userId) {
      return refusal(403, "requires_connector", "Only the user who connected this WhatsApp account can delete it");
    }
    workspaceId = access.workspaceId;
  } catch (err) {
    if (!(err instanceof WhatsAppAccessError)) throw err;
    return err.status === 403
      ? refusal(403, "requires_admin", "WhatsApp workspace role 'admin' or above required")
      : refusal(404, "not_found", "WhatsApp account not found");
  }

  let filter = deps.admin
    .from("social_accounts")
    .delete()
    .eq("id", socialAccountId)
    .eq("user_id", input.userId)
    .eq("platform", "whatsapp")
    .eq("workspace_id", workspaceId);
  if (allowActive !== true) filter = filter.eq("is_active", false);
  const { data, error } = await filter.select("id");

  if (error) {
    // A record Postora has to keep still points at the account. Retrying cannot clear it.
    if ((error as { code?: unknown }).code === FOREIGN_KEY_VIOLATION) {
      return refusal(409, "blocked_by_records", "Records that must be kept or removed first still reference this WhatsApp account");
    }
    throw error;
  }
  if (!Array.isArray(data) || data.length === 0) {
    return refusal(404, "not_deleted", "WhatsApp account is not disconnected or no longer exists");
  }

  return { status: 200, body: { success: true }, deleted: { accountId: socialAccountId, workspaceId } };
}
```

Do not add a delete of `ai_agent_tools` anywhere in this module.

### Step A2. Wire the action into `supabase/functions/whatsapp-oauth/index.ts`

1. Add the import next to the other `_shared` imports:
   ```ts
   import { deleteDisconnectedWhatsAppAccount, type WhatsAppDeleteAdmin } from "../_shared/whatsappDeleteDisconnected.ts";
   ```
2. Add the body type after `RequestSyncBody`, and add `| DeleteDisconnectedBody` to the union on the `const body = (await req.json()) as …` line:
   ```ts
   interface DeleteDisconnectedBody {
     action: "delete_disconnected";
     social_account_id: string;
     allow_active?: boolean;
   }
   ```
3. Insert this block directly after the `RECONNECT` block and before the `REQUEST_SYNC` block:
   ```ts
   // ============ DELETE_DISCONNECTED (permanent) ============
   // Only the user who connected the number may delete it, and only while they hold
   // workspace role admin or above. The browser does not delete the row itself: this is
   // where the rule is checked and where the deletion is recorded.
   if (body.action === "delete_disconnected") {
     const result = await deleteDisconnectedWhatsAppAccount(
       { userId, socialAccountId: body.social_account_id, allowActive: body.allow_active },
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
4. Change nothing else in the file. Do not log tokens, the request body or the Authorization header.

### Step A3. Deno tests and CI registration

Create `supabase/functions/_shared/whatsappDeleteDisconnected.test.ts`. Import assertions from `https://deno.land/std@0.224.0/assert/mod.ts` (the version `whatsappDisconnect.test.ts` uses). For the access client, copy the `FakeQuery`/`FakeClient` idea from `whatsappWorkspaceAccess.test.ts`. For the delete, write a recording fake that stores every `eq` pair in order and resolves a configured `{ data, error }` from `select`. Synthetic ids only. Cases:

1. Connector with role `admin`: 200, body `{ success: true }`; recorded filters are exactly `id`, `user_id = <caller>`, `platform = "whatsapp"`, `workspace_id = <account workspace>`, `is_active = false`; `select("id")` was called.
2. Connector with role `owner`: 200.
3. Connector with role `agent`, and with role `viewer`: 403 `requires_admin`; no delete issued.
4. Caller is `admin` and caller is `owner`, account's `user_id` is someone else: 403 `requires_connector`; no delete issued.
5. Caller is not a member of the account's workspace: 404 `not_found`; no delete issued.
6. Account id that does not exist, and an account whose platform is not `whatsapp`: 404 `not_found`; no delete issued.
7. `allowActive: true`: 200, and the recorded filters contain **no** `is_active` pair.
8. `allowActive: false` and `allowActive` omitted: the `is_active = false` pair is present.
9. Delete returns `{ data: [], error: null }`: 404 `not_deleted`.
10. Delete returns `{ data: null, error: { code: "23503" } }`: 409 `blocked_by_records`.
11. Delete returns another error: the function rejects with that same error.
12. `socialAccountId` is `undefined`, `""`, `42` or `"not-a-uuid"`: 400 `invalid_request`; neither the access client nor the delete was touched.
13. `allowActive` is `"true"` or `1`: 400 `invalid_request`; nothing touched.
14. Account row with `workspace_id: null` whose connector owns a personal workspace: the delete is issued with `workspace_id = <that personal workspace id>` (this pins the fail-closed behaviour described in the docblock).

Run:

```sh
deno check --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.ts supabase/functions/_shared/whatsappWorkspaceAccess.ts
deno test --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.test.ts supabase/functions/_shared/whatsappWorkspaceAccess.test.ts
```

CI. The Deno job lists test files one by one, so an unlisted test never runs. `whatsappWorkspaceAccess.test.ts` is in no CI step today. It was run on `main` (`369cd43c`) with Deno 2.9.8, the version the job pins, using exactly the command above: 11 passed, 0 failed. It imports `std@0.208.0` and the WhatsApp steps run without a lock file or `--frozen`, so the version difference from the new test is not a problem. Register both. In `.github/workflows/ci.yml`, directly after the step named "Typecheck and test the WhatsApp disconnect alerts", add:

```yaml
      - name: Typecheck and test the WhatsApp permanent delete
        run: |
          set -euo pipefail
          fn="supabase/functions"
          deno check --node-modules-dir=none "${fn}/_shared/whatsappDeleteDisconnected.ts" "${fn}/_shared/whatsappWorkspaceAccess.ts"
          deno test --node-modules-dir=none "${fn}/_shared/whatsappDeleteDisconnected.test.ts" "${fn}/_shared/whatsappWorkspaceAccess.test.ts"
```

If `whatsappWorkspaceAccess.test.ts` fails on the branch, do not edit it: remove it from the two lines above, keep the new test file, and report the failure. This is the only CI edit; it changes no job structure, cache or gate.

### Step A4. The client function

Create `src/lib/whatsappAccountDelete.ts`:

```ts
import { supabase } from "@/integrations/supabase/client";

export const DELETE_BLOCKED_BY_RECORDS = "blocked_by_records";
export const DELETE_REQUIRES_ADMIN = "requires_admin";
export const DELETE_REQUIRES_CONNECTOR = "requires_connector";
export const DELETE_NOT_DELETED = "not_deleted";
export const DELETE_FAILED = "delete_failed";

export type WhatsAppDeleteFailure =
  | typeof DELETE_BLOCKED_BY_RECORDS
  | typeof DELETE_REQUIRES_ADMIN
  | typeof DELETE_REQUIRES_CONNECTOR
  | typeof DELETE_NOT_DELETED
  | typeof DELETE_FAILED;

// What each server code means to the client. `not_found` and `not_deleted` are the same
// outcome for the user: nothing was deleted.
const FAILURE_BY_SERVER_CODE: Record<string, WhatsAppDeleteFailure> = {
  blocked_by_records: DELETE_BLOCKED_BY_RECORDS,
  requires_admin: DELETE_REQUIRES_ADMIN,
  requires_connector: DELETE_REQUIRES_CONNECTOR,
  not_deleted: DELETE_NOT_DELETED,
  not_found: DELETE_NOT_DELETED,
};

/** A refused or failed delete. `message` and `code` are the same stable value. */
export class WhatsAppDeleteError extends Error {
  constructor(public readonly code: WhatsAppDeleteFailure) {
    super(code);
    this.name = "WhatsAppDeleteError";
  }
}

// A non-2xx answer arrives as an error whose `context` is the Response. Only the `code`
// field of its JSON body is read: no status fallback and no message parsing.
async function readFailure(error: unknown): Promise<WhatsAppDeleteFailure> {
  const context = (error as { context?: unknown } | null)?.context;
  if (!context || typeof (context as Response).clone !== "function") return DELETE_FAILED;
  const body = await (context as Response).clone().json().catch(() => null);
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : null;
  // Object.hasOwn, so a code such as "constructor" cannot match an inherited property.
  if (typeof code !== "string" || !Object.hasOwn(FAILURE_BY_SERVER_CODE, code)) return DELETE_FAILED;
  return FAILURE_BY_SERVER_CODE[code];
}

/**
 * Asks whatsapp-oauth to permanently delete a WhatsApp account. The server allows it only
 * for the user who connected the number while they are a workspace admin or above.
 * `allowActive` is for the Profiles page, which lists live numbers.
 * Resolves on a confirmed delete; every other outcome rejects with WhatsAppDeleteError.
 */
export async function requestWhatsAppAccountDelete(
  socialAccountId: string,
  options: { allowActive?: boolean } = {},
): Promise<void> {
  const { data, error } = await supabase.functions.invoke("whatsapp-oauth", {
    body: {
      action: "delete_disconnected",
      social_account_id: socialAccountId,
      ...(options.allowActive ? { allow_active: true } : {}),
    },
  });
  if (error) throw new WhatsAppDeleteError(await readFailure(error));
  if (!data?.success) throw new WhatsAppDeleteError(DELETE_NOT_DELETED);
}
```

Tests in `src/lib/__tests__/whatsappAccountDelete.test.ts` (mock `@/integrations/supabase/client` with `functions.invoke`). A refusal is `{ data: null, error: Object.assign(new Error("Edge Function returned a non-2xx status code"), { context: new Response(JSON.stringify({ error: "…", code }), { status }) }) }`:

1. Success without options: `invoke` called once with `"whatsapp-oauth"` and `{ body: { action: "delete_disconnected", social_account_id: "acc-1" } }` (no `allow_active` key); resolves.
2. `{ allowActive: true }`: the body carries `allow_active: true`.
3. One case per server code: `blocked_by_records`, `requires_admin`, `requires_connector`, `not_deleted` each reject with that `code`; `not_found` rejects with `not_deleted`. `error.message` equals `error.code`.
4. Status 403 with **no** `code` in the body rejects with `delete_failed` (proves there is no status fallback). Same for 409 and 404 without a code.
5. 500 with no code, an unknown code, a body that is not JSON, and an error with no `context` all reject with `delete_failed`.
6. 200 with a body that lacks `success` rejects with `not_deleted`.

### Step A5. `useDeleteDisconnectedWhatsApp`

Replace `src/hooks/useDeleteDisconnectedWhatsApp.ts` with:

```ts
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";
import { requestWhatsAppAccountDelete } from "@/lib/whatsappAccountDelete";

export {
  DELETE_BLOCKED_BY_RECORDS,
  DELETE_REQUIRES_ADMIN,
  DELETE_REQUIRES_CONNECTOR,
} from "@/lib/whatsappAccountDelete";

/**
 * Permanently deletes a WhatsApp number that was already disconnected.
 *
 * The row is the root of the account's conversations, messages and agent setup (they
 * cascade from it), so there is no way back. The delete runs in whatsapp-oauth, which
 * allows it only for the user who connected the number while they are a workspace admin
 * or above, and only removes an inactive WhatsApp row.
 *
 * A request that deleted nothing rejects: the list would otherwise report a deletion
 * that never happened. The rejection's message is one of the stable DELETE_* values.
 */
export function useDeleteDisconnectedWhatsApp() {
  const { user } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (socialAccountId: string) => {
      if (!user) throw new Error("not_signed_in");
      await requestWhatsAppAccountDelete(socialAccountId);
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

Rewrite `src/hooks/__tests__/useDeleteDisconnectedWhatsApp.test.tsx` to mock `supabase.functions.invoke` instead of `supabase.from`:

1. Success resolves to `"acc-1"`, and the request body has no `allow_active` key.
2. A 409 with code `blocked_by_records` rejects with message `DELETE_BLOCKED_BY_RECORDS`.
3. A 403 with code `requires_admin` rejects with message `DELETE_REQUIRES_ADMIN`; with code `requires_connector`, `DELETE_REQUIRES_CONNECTOR`.
4. A 404 with code `not_deleted` rejects with message `"not_deleted"`.
5. No signed-in user rejects with `"not_signed_in"` and `invoke` is not called.
6. Keep the existing `it.each` over success and failure, extended to assert all six query keys are invalidated.

### Step A6. Toast in `WhatsAppSetup.tsx`

1. Import `DELETE_REQUIRES_ADMIN` and `DELETE_REQUIRES_CONNECTOR` next to `DELETE_BLOCKED_BY_RECORDS`.
2. In `handleConfirmDelete`, replace the `onError` body with:
   ```ts
   onError: (error) => {
     const blocked = error.message === DELETE_BLOCKED_BY_RECORDS;
     const notAllowed = error.message === DELETE_REQUIRES_ADMIN || error.message === DELETE_REQUIRES_CONNECTOR;
     let description = t("setup.tryAgain", "Please try again.");
     if (blocked) {
       description = t("setup.deleteForeverBlockedDesc", "Postora has to keep records that still point at it, such as Partner API history. Disconnecting it is enough.");
     } else if (notAllowed) {
       description = t("setup.deleteForeverNotAllowed", "Only the person who connected this number can delete it, and they need the admin role in the workspace. Ask the workspace owner to make you an admin.");
     }
     toast({ platform: "whatsapp",
       title: blocked || notAllowed
         ? t("setup.deleteForeverBlocked", "This number can't be deleted")
         : t("setup.deleteForeverFailed", "Couldn't delete the number"),
       description,
       variant: "destructive",
     });
   },
   ```
3. In `src/i18n/locales/ar/whatsapp.json`, inside `setup`, add after `deleteForeverInFlight` (keys are alphabetical): `"deleteForeverNotAllowed": "اللي يقدر يحذف الرقم ده هو اللي ربطه بس، ولازم يكون أدمن في مساحة العمل. اطلب من صاحب مساحة العمل يخليك أدمن.",`. Before writing, search the `ar` locale files for the terms already used for "workspace" and "admin" and use those if they differ.
4. In `src/components/messaging/__tests__/WhatsAppSetup.qrReconnect.test.tsx`, add `DELETE_REQUIRES_ADMIN: "requires_admin"` and `DELETE_REQUIRES_CONNECTOR: "requires_connector"` to the `vi.mock("@/hooks/useDeleteDisconnectedWhatsApp", …)` factory. Add one `it.each` over the two messages that confirms a delete, calls the captured `onError` with `new Error(<message>)`, and asserts the toast received the `setup.deleteForeverNotAllowed` description and `variant: "destructive"`. Reach the options through the second argument of `deleteMutate.mock.calls[0]`, as the file's existing delete tests do.

Do not hide or disable the X for non-admins. `useUserRole` is the app role, not the workspace role, and a hidden button is not authorisation.

### Step A7. Profiles delete

In `src/hooks/useSocialProfiles.tsx`:

1. Add the import: `import { requestWhatsAppAccountDelete } from "@/lib/whatsappAccountDelete";`.
2. Add this function above `useDisconnectAccountFromProfile`, and **move** the body of the existing `if (account?.platform === "whatsapp" && account.connection_mode === "evolution_qr") { … }` block into it unchanged (its comment included), where marked:
   ```ts
   // WhatsApp rows are never deleted from the browser: whatsapp-oauth checks that the caller
   // connected the number and is a workspace admin, then deletes it. The account's connectors
   // are not removed first. If one still points at the account the server answers
   // blocked_by_records and nothing is lost; deleting them up front would be unrecoverable
   // whenever the account delete is then refused.
   async function deleteWhatsAppAccount(accountId: string, connectionMode: string | null): Promise<void> {
     if (connectionMode === "evolution_qr") {
       // <the existing Evolution QR disconnect call and its fail-closed throw, moved here>
     }
     // The Profiles page lists live numbers, so the delete must be allowed to match an active row.
     await requestWhatsAppAccountDelete(accountId, { allowActive: true });
   }
   ```
3. In the `mutationFn`, directly after `if (lookupError) throw lookupError;`, add:
   ```ts
   if (account?.platform === "whatsapp") {
     await deleteWhatsAppAccount(accountId, account.connection_mode);
     return;
   }
   ```
4. Delete the original Evolution QR block from its old position. Leave the `ai_agent_tools` pre-delete and the direct row delete exactly as they are: after this change they run for every platform except WhatsApp.

In `src/components/profiles/DeleteWhatsAppAccountDialog.tsx`:

1. Replace `deleteAccountError` with a mapping on the stable code (the `23503` branch goes: a WhatsApp delete no longer reaches PostgREST from this dialog):
   ```ts
   // One place decides what a refused delete means: the key is what the dialog translates,
   // the message is the English fallback. The codes are the stable values whatsapp-oauth
   // answers with (see src/lib/whatsappAccountDelete.ts).
   export function deleteAccountError(error: unknown): { key: string; message: string } {
     const code = (error as { code?: unknown } | null)?.code;
     if (code === DELETE_BLOCKED_BY_RECORDS) return ACCOUNT_IN_USE;
     if (code === DELETE_REQUIRES_ADMIN || code === DELETE_REQUIRES_CONNECTOR) {
       return {
         key: "deleteWhatsApp.notAllowed",
         message: "Only the person who connected this account can delete it, and they need the admin role in the workspace. Ask the workspace owner to make you an admin.",
       };
     }
     return { key: "deleteWhatsApp.failed", message: "The account could not be deleted. Try again." };
   }
   ```
   with, above it:
   ```ts
   const ACCOUNT_IN_USE = {
     key: "deleteWhatsApp.inUse",
     message: "This account can't be deleted while connectors or partner integrations use it. Remove its connectors first, or disconnect it on the WhatsApp page instead.",
   };
   ```
   Import the three constants from `@/lib/whatsappAccountDelete`.
2. In `handleConfirm`, before `setDeleting(true)`, add:
   ```ts
   // A connector still bound to this account makes the server refuse the delete. Saying so
   // now avoids logging a Direct QR device out for a delete that cannot finish. UX only:
   // the server decides.
   if ((summary.data?.connectors ?? 0) > 0) {
     setErrorText(t(ACCOUNT_IN_USE.key, ACCOUNT_IN_USE.message));
     return;
   }
   ```
   `connectors` is the count of `ai_agent_tools` rows bound to the account (section 1.1), the same rows that make the server answer `blocked_by_records`.
3. In `src/i18n/locales/ar/accounts.json`, inside `deleteWhatsApp` (this file uses formal Arabic; keep that register):
   - reword `inUse` to: `"لا يمكن حذف هذا الحساب بينما تستخدمه موصّلات أو تكاملات شركاء. احذف الموصّلات المرتبطة به أولًا، أو افصله من صفحة واتساب بدلًا من ذلك."`
   - add `"notAllowed": "لا يمكن حذف هذا الحساب إلا لمن ربطه، بشرط أن يكون مسؤولًا في مساحة العمل. اطلب من مالك مساحة العمل منحك صلاحية المسؤول.",`

Tests.

`src/hooks/__tests__/useSocialProfiles.disconnect.test.tsx` and `useSocialProfiles.test.tsx` (both mock `supabase.from` and `functions.invoke`; a successful delete is `invoke` resolving `{ data: { success: true }, error: null }`):

1. WhatsApp `cloud_api`: `invoke` called exactly once, with `"whatsapp-oauth"` and body `{ action: "delete_disconnected", social_account_id, allow_active: true }`; **no** `from("ai_agent_tools")` delete and **no** `from("social_accounts")` delete was issued.
2. WhatsApp `coexistence`: same as 1.
3. WhatsApp `evolution_qr`: `invoke` called twice, first with `action: "disconnect"`, then with `action: "delete_disconnected"` and `allow_active: true`; no direct deletes.
4. WhatsApp `evolution_qr`, `disconnect` fails: rejects, and `delete_disconnected` was never requested.
5. WhatsApp, delete refused with code `blocked_by_records`: rejects with an error whose `code` is `"blocked_by_records"`; no direct deletes.
6. WhatsApp, delete refused with `requires_admin`: rejects with `code === "requires_admin"`.
7. A non-WhatsApp platform (use `facebook`): the `ai_agent_tools` delete and the row delete still run, in that order, and `delete_disconnected` is never requested.
8. Update every existing test that expected a WhatsApp row to be deleted through `from("social_accounts")` so it expects the action instead. Do not delete a test without replacing what it proved.

`src/components/profiles/__tests__/DeleteWhatsAppAccountDialog.test.tsx`:

1. Change the existing "23503" test to reject with `{ code: "blocked_by_records" }` and expect the `inUse` text.
2. `{ code: "requires_admin" }` and `{ code: "requires_connector" }` show the `notAllowed` text and the dialog stays open.
3. Summary with `connectors: 1`: clicking confirm shows the `inUse` text and `onConfirm` is **not** called.
4. Summary with `connectors: 0`: `onConfirm` is called once (the existing test, kept).

### Step A8. `useQuotas` bulk delete stops claiming false success

In `src/hooks/useQuotas.tsx`, replace the body of `bulkDeleteUsersMutation`'s `mutationFn` with a version that checks every result. Keep the order and the tables exactly as they are:

```ts
mutationFn: async (userIds: string[]) => {
  // Each step must succeed before the next: a refused step used to be ignored and the
  // toast still reported the users as deleted.
  const { data: posts, error: postsError } = await supabase.from("posts").select("id").in("user_id", userIds);
  if (postsError) throw postsError;
  const steps = [
    () => supabase.from("platform_posts").delete().in("post_id", (posts ?? []).map((post) => post.id)),
    () => supabase.from("posts").delete().in("user_id", userIds),
    () => supabase.from("social_accounts").delete().in("user_id", userIds),
    () => supabase.from("social_profiles").delete().in("user_id", userIds),
    () => supabase.from("user_quotas").delete().in("user_id", userIds),
    () => supabase.from("user_roles").delete().in("user_id", userIds),
    () => supabase.from("profiles").delete().in("id", userIds),
  ];
  for (const step of steps) {
    const { error } = await step();
    if (error) throw error;
  }
  // Note: The actual auth.users deletion requires Supabase Admin API
  // which is not available from the client
},
```

This is the minimal fix: it reports a step the database refused. It does not detect a delete that RLS silently filtered to zero rows, and it does not make this path able to delete other users' rows; both are outside this plan.

Add `src/hooks/__tests__/useQuotas.bulkDelete.test.tsx`, following the setup of `useQuotas.readError.test.tsx`:

1. Every step succeeds: the success toast is shown once.
2. The `social_accounts` delete returns `{ error: { code: "42501", message: "refused" } }`: the success toast is **not** shown, the error toast is, and the later steps (`social_profiles` onward) were not issued.
3. The first `posts` select fails: nothing is deleted.

### Step A9. Gates for PR-A, in this order

```sh
npx vitest run src/lib/__tests__/whatsappAccountDelete.test.ts src/hooks/__tests__/useDeleteDisconnectedWhatsApp.test.tsx src/hooks/__tests__/useSocialProfiles.disconnect.test.tsx src/hooks/__tests__/useSocialProfiles.test.tsx src/hooks/__tests__/useQuotas.bulkDelete.test.tsx src/components/profiles/__tests__/DeleteWhatsAppAccountDialog.test.tsx src/components/messaging/__tests__/WhatsAppSetup.qrReconnect.test.tsx
npm run test
npm run lint
npm run typecheck
npm run build
deno check --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.ts
deno test --node-modules-dir=none supabase/functions/_shared/whatsappDeleteDisconnected.test.ts supabase/functions/_shared/whatsappWorkspaceAccess.test.ts supabase/functions/_shared/whatsappDisconnect.test.ts
```

Then the implementer runs `clean-code-guard`, `test-guard` and `waleed-security-reviewer` and fixes what they raise. The manager runs `/code-review` once on the whole PR. Report every command's real result; a failing gate is reported as failing.

PR body must state: the tier (HEAVY, permissions, no migration); the single rule in its exact words; that the database does not enforce the rule until PR-B; the zero-dead-modules call sites (`deleteDisconnectedWhatsAppAccount` is called from `supabase/functions/whatsapp-oauth/index.ts`; `requestWhatsAppAccountDelete` is called from `src/hooks/useDeleteDisconnectedWhatsApp.ts` and `src/hooks/useSocialProfiles.tsx`); and the behaviour change on Profiles (a WhatsApp number with an account-scoped connector is refused until the connector is removed).

### 3.2 Deploy and rollback of PR-A

1. Merge after the card approval with CI green on the exact head commit.
2. **Edge code.** Compare the SHA256 of `whatsapp-oauth/index.ts`, `_shared/whatsappDeleteDisconnected.ts` and `_shared/whatsappWorkspaceAccess.ts` in the functions volume with `git show origin/main:<path>`, as `docs/runbooks/deploy-edge-function.md` describes. If they do not match within a few minutes of the merge, deploy by that runbook (copy from a fetched ref, verify hashes, `docker compose up -d --no-deps functions`). Never `npx supabase functions deploy`.
3. **Frontend** deploys through Dokploy on the push to `main`. If it goes live before the edge code, `delete_disconnected` is answered with an error that carries no `code`, the user sees the generic failure, and nothing is deleted.
4. **Smoke test on production**, pilot user in the logged-in browser: delete a disposable disconnected number as its connector with the admin role (row gone, list refreshed, success toast); on Profiles, delete a disposable number with no connectors (gone) and try one with a connector (the `inUse` text, number still active). With a direct request, confirm an `agent` gets 403 `requires_admin`.
5. Record the time the new frontend went live. The PR-B soak (section 4.4) counts from it.

**Rollback of PR-A while PR-B is not applied:** revert the merge commit and redeploy. The reverted frontend deletes directly again, which the database still allows. Safe.

---

## 4. PR-B: the migration, applied last

Branch from `origin/main` after PR-A is merged, with `--no-track`. This PR contains only the four files below.

### 4.1 Files

| File | Change |
| --- | --- |
| `supabase/migrations/20261129120000_whatsapp_delete_requires_connector_admin.sql` | new |
| `supabase/tests/whatsapp_delete_requires_connector_admin.sql` | new: SQL suite |
| `scripts/db-harness.sh` | add the suite to `SUITES` |
| `supabase/tests/README.md` | one row in the suite table |

If a newer migration exists on `main` by then, raise the timestamp so this file sorts last. Do not edit any existing migration or policy.

### 4.2 Migration, in full

```sql
-- Deleting a WhatsApp number: only the user who connected it, and only while that
-- user holds workspace role admin or above (#527 item 1).
--
-- THE RULE. A signed-in user may delete a WhatsApp social_accounts row only when
-- row.user_id is that user AND that user's role in row.workspace_id is owner or
-- admin. Service-role code and the cascade from a deleted workspace or a deleted
-- user are not judged by this rule. whatsapp-oauth (action delete_disconnected)
-- applies the same rule and is the product path; this file is the boundary.
--
-- WHY TRIGGERS. "Users can delete own social accounts" lets the connector delete
-- the row whatever their role has become, and so does a cascade from their own
-- social_profiles row. A policy does not see a cascade, and a delete refused by
-- RLS is a silent zero-row result. The connector could also move the row to a
-- workspace they own, or change its platform, before deleting it.
--
-- WHAT THE UPDATE GUARD IS NOT. It stops a client changing platform or
-- workspace_id on a WhatsApp row, which is what the delete rule keys on. It is
-- NOT a scope lock: is_active, tokens, platform_user_id and metadata remain
-- writable by the connector through "Users can update own social accounts".
-- user_id needs no guard: that policy has no WITH CHECK, so its USING expression
-- is applied to the new row and a client cannot hand the row to another user.
--
-- APPLY LAST. Apply only after the frontend that routes WhatsApp deletes through
-- whatsapp-oauth is live. The earlier frontend deletes the account's connectors
-- before the row, so a refusal here would leave them deleted.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1.
-- Rollback (no data is changed by this migration):
--   BEGIN;
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_requires_connector_admin ON public.social_accounts;
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_scope_client_guard ON public.social_accounts;
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_delete_requires_connector_admin();
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_scope_client_guard();
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_delete_requires_connector_admin()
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
  -- owner of social_accounts, so current_user cannot show the browser that
  -- started it. Service-role requests, cron, the Auth service (user deletion)
  -- and psql carry no browser JWT and are not judged here.
  IF coalesce(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
    RETURN OLD;
  END IF;

  -- The workspace itself is being deleted, which its owner may do from the
  -- browser. That delete has its own authorisation and must not be blocked.
  -- This function must be owned by a role that reads public.workspaces without
  -- RLS; otherwise this test would see no row and let every delete through.
  IF OLD.workspace_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.workspaces w WHERE w.id = OLD.workspace_id) THEN
    RETURN OLD;
  END IF;

  -- A missing membership, a NULL workspace or a NULL auth.uid() is refused.
  IF OLD.user_id = auth.uid()
     AND public.workspace_role(OLD.workspace_id, auth.uid()) IN ('owner', 'admin') THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'social_accounts: a WhatsApp account can be deleted only by the user who connected it, with workspace role admin or above'
    USING ERRCODE = '42501';
END;
$function$;

REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_delete_requires_connector_admin()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_requires_connector_admin ON public.social_accounts;
CREATE TRIGGER social_accounts_whatsapp_delete_requires_connector_admin
  BEFORE DELETE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_delete_requires_connector_admin();

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_scope_client_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- current_user here, unlike the delete trigger: no cascade updates these
  -- columns, and a SECURITY DEFINER function that moves a row runs as its owner
  -- while its JWT role is still 'authenticated'. Those callers are trusted, as
  -- in whatsapp_scheduled_messages_client_guard.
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

- A `BEFORE` trigger that raises aborts the whole statement, and everything the statement did is rolled back with it, including any change another `BEFORE DELETE` trigger on the row had already made. No `AFTER` trigger and no cascade runs. So a refusal leaves nothing half-done, whatever order the triggers fire in.
- If the `REVOKE … FROM … service_role` makes a service-role delete fail in the harness (it should not: trigger functions are not subject to the deleting role's `EXECUTE` privilege, and `20261105120000` uses the same revoke), stop and report instead of removing the revoke.
- If any case in 4.3 fails, **stop and report**. Do not weaken either trigger to make a case pass.

### 4.3 SQL suite

Create `supabase/tests/whatsapp_delete_requires_connector_admin.sql`. Copy the shape of `supabase/tests/whatsapp_account_continuity.sql`: one transaction, synthetic UUIDs and `@example.invalid` emails, labelled `ASSERT`s, expected refusals in nested `BEGIN … EXCEPTION WHEN insufficient_privilege` blocks that `RAISE … USING ERRCODE = 'assert_failure'` when the statement is wrongly accepted, `ROLLBACK`, and a last line `\echo '=== whatsapp_delete_requires_connector_admin: ALL CHECKS PASSED ==='`.

Every expected refusal also checks the message, because a missing table grant raises `42501` too. Delete cases: `ASSERT SQLERRM LIKE '%only by the user who connected it%', '<label> refused by the delete trigger';`. Update cases: `ASSERT SQLERRM LIKE '%may not change the platform or workspace%', '<label> refused by the scope guard';`.

Two identity modes. `SET LOCAL ROLE` cannot run inside a `DO` block, so switch at top level, as that file does.

- **Mode R (browser-shaped, RLS on):**
  ```sql
  SET LOCAL ROLE authenticated;
  SELECT set_config('request.jwt.claims',
    json_build_object('sub', '<user uuid>', 'role', 'authenticated')::text, true);
  ```
- **Mode S (superuser with claims, RLS bypassed):** `RESET ROLE;` then the same `set_config`. The trigger still reads `auth.uid()` and `auth.role()` from the claims, so this mode shows what the trigger alone decides. It is the only way to observe a non-connector's delete, which RLS hides in mode R.
- **No claims:** `RESET ROLE;` and `SELECT set_config('request.jwt.claims', '', true);`.

Use `RESET ROLE;` and clear the claims before fixture work and before the final checks.

Fixture. Look at how `whatsapp_workspace_crm.sql` and `whatsapp_account_continuity.sql` create users, workspaces and members and reuse that; do not fight `prevent_last_workspace_owner`.

- Users A, B, C, E. Workspace W: A is `owner`, C is `admin`, B is `agent`, E is `agent`. Workspace PB: B's personal workspace (B is `owner`). One `social_profiles` row each for B and C.
- Workspace W2 for C1: owner A2, member M2 (`agent`).
- WhatsApp rows in W unless stated. Give each case its own row so no case consumes another's data.

| Row | `user_id` | Notes |
| --- | --- | --- |
| `wa_b_inactive` | B | `is_active = false` |
| `wa_b_active` | B | active |
| `wa_b_profile` | B | in B's profile |
| `wa_b_promote` | B | for R10 |
| `wa_b_removed` | B | for R9 |
| `wa_b_s` | B | for S4's profile (put it in a second profile of B) |
| `fb_b` | B | `facebook`, no workspace |
| `wa_c` | C | for R5 |
| `wa_c_profile` | C | in C's profile |
| `wa_c_s1`, `wa_c_s3` | C | for the mode S cases |
| `wa_a` | A | for R6 |
| `wa_e` | E | for C2 |
| `wa_m2` | M2 | in W2, for C1 |

Cases, each with its own label:

| Label | Mode, acting as | Statement | Expected |
| --- | --- | --- | --- |
| R1 | R, B (`agent`, connector) | delete `wa_b_inactive` | `42501` with the trigger's message; row still there |
| R2 | R, B | delete `wa_b_active` | `42501`; row still there |
| R3 | R, B | delete `fb_b` | one row deleted |
| R4 | R, B | delete B's profile holding `wa_b_profile` | `42501`; profile and account both still there |
| R5 | R, C (`admin`, connector) | delete `wa_c` | one row deleted |
| R6 | R, A (`owner`, connector) | delete `wa_a` | one row deleted |
| R7 | R, C | delete C's profile holding `wa_c_profile` | succeeds; the account is gone |
| R8 | R, A (`owner`, not the connector) | delete `wa_b_inactive` | zero rows, no error (RLS hides the row; the trigger is not reached); row still there |
| R10 | R, B, after B's role in W is raised to `admin` as superuser | delete `wa_b_promote` | one row deleted. Set B back to `agent` afterwards. |
| R9 | R, B, after B's membership in W is removed as superuser | delete `wa_b_removed` | `42501`; row still there. This also proves the workspace test does not fail open. Run it after every other case that needs B in W. |
| U1 | R, B | `UPDATE … SET workspace_id = PB` on `wa_b_inactive` | `42501` with the guard's message |
| U2 | R, B | `UPDATE … SET platform = 'facebook'` on `wa_b_inactive` | `42501` |
| U3 | R, B | `UPDATE … SET social_profile_id = NULL` on `wa_b_profile` (run after R4) | allowed |
| U4 | R, B | `UPDATE … SET platform_user_id = <another synthetic value>` on `wa_b_inactive` | allowed (documents that the guard is not a scope lock) |
| U5 | `SET LOCAL ROLE service_role`, claims `role: service_role` | `UPDATE … SET workspace_id = PB` on a WhatsApp row, then set it back | allowed (`exchange_signup` writes `workspace_id` on reconnect) |
| S1 | S, claims of A (`owner`, not the connector) | delete `wa_c_s1` | `42501` with the trigger's message; row still there |
| S2 | S, claims of B (`agent`, not the connector) | delete `wa_c_s1` | `42501`; row still there |
| S3 | S, claims of C (`admin`, connector) | delete `wa_c_s3` | one row deleted |
| S4 | S, claims of B (`agent`, connector) | delete B's second profile holding `wa_b_s` | `42501`; profile and account both still there |
| S5 | `SET LOCAL ROLE service_role`, claims `role: service_role` | delete `wa_b_active` | one row deleted |
| S6 | no claims, superuser | delete `wa_c_s1` | one row deleted |
| C1 | R, A2 (owner of W2) | `DELETE FROM public.workspaces WHERE id = W2` | succeeds; `wa_m2`, which A2 did not connect, is gone |
| C2 | no claims, superuser | `DELETE FROM auth.users WHERE id = E` | succeeds; `wa_e` is gone |
| K1 | superuser | both triggers exist in `pg_trigger` for `public.social_accounts` with `tgenabled = 'O'`; `has_function_privilege('authenticated', 'public.social_accounts_whatsapp_delete_requires_connector_admin()', 'EXECUTE')` is false | holds |

Then:

- In `scripts/db-harness.sh`, add `whatsapp_delete_requires_connector_admin.sql` to the `SUITES=(` array on the line after `whatsapp_disconnect_alerts.sql`. The harness fails on a suite that exists on disk and is in no list.
- In `supabase/tests/README.md`, add one row to the suite table: ``| `whatsapp_delete_requires_connector_admin.sql` | WhatsApp row delete needs the connector with workspace admin: direct, profile cascade, non-connector admins, scope laundering, service role, workspace and user cascades; rolls back |``.

Gate: `bash scripts/db-harness.sh '<disposable database URL>'`, as the README describes. Never point it at production. The implementer then runs `test-guard` and `waleed-security-reviewer`; the manager runs `/code-review` once.

PR body must state: the tier (HEAVY, migration and permissions); the single rule in its exact words; that the update guard is not a scope lock; that the migration is applied to production last, by the runbook in this plan; and that a direct request to delete a social profile holding a WhatsApp number is now refused when the rule does not hold (no UI offers that delete).

### 4.4 Apply-last runbook

Preconditions: PR-A is merged, its edge code and frontend are verified live (section 3.2), and at least 48 hours have passed since that frontend went live. The soak matters because old tabs are not forced to reload (section 1.2). Waleed's card approval covers both merging PR-B and applying it.

0. **Pre-flight on production, read-only.** Any difference from what is written here goes back to the manager before anything is applied.
   1. Policies and triggers of `public.social_accounts` (`pg_policies`, `pg_trigger`) match section 1.1; no `FOR ALL` and no `RESTRICTIVE` policy; RLS enabled.
   2. `social_accounts_whatsapp_needs_workspace` exists with `convalidated = true`, and `select count(*) from public.social_accounts where platform = 'whatsapp' and workspace_id is null` is `0`.
   3. No function body in `pg_proc` deletes from `social_accounts`, and none changes `workspace_id` or `platform` of a row while running as `authenticated` (search `prosrc` for `social_accounts`).
   4. No trigger or function with the two new names exists.
   5. `pg_get_functiondef('auth.role()'::regprocedure)` and `auth.uid()` read `request.jwt.claims` (or `request.jwt.claim.role` / `.sub`).
   6. **The role that will own the two functions** (the role the migration is applied as, `supabase_admin`) can read `public.workspaces` and `public.workspace_members` without RLS: `rolsuper` or `rolbypassrls` is true for it in `pg_roles`, or it owns those tables and `relforcerowsecurity` is false for them. Also `has_table_privilege('<role>', 'public.workspaces', 'SELECT')` is true. `auth.users` is not read by either function, so no privilege on it is needed.
   7. **Who the new rule would refuse today.** List WhatsApp rows whose connector is not `owner` or `admin` in the row's workspace:
      ```sql
      select sa.id, sa.user_id, sa.workspace_id, sa.connection_mode, sa.is_active, m.role
      from public.social_accounts sa
      left join public.workspace_members m
        on m.workspace_id = sa.workspace_id and m.user_id = sa.user_id
      where sa.platform = 'whatsapp'
        and coalesce(m.role, '') not in ('owner', 'admin');
      ```
      Zero rows: no user can be refused, so no old tab can lose connectors; proceed. One or more rows: report them to the manager. Those connectors are the only users an old tab could hurt, and they are also the numbers that become undeletable from the product (section 2, residuals). The manager decides whether to wait longer or raise their role first.
1. **Snapshot.** `pg_dump` of the production database, per the project's snapshot procedure. Keep the receipt (file name, size, checksum, time) for the merge report.
2. **Merge PR-B** with CI green on the exact head commit. The merge ships no edge or frontend change.
3. **Apply the migration** as `supabase_admin` with `ON_ERROR_STOP=1`, reading the file with `git show origin/main:<path>` from a fetched ref. It creates two functions and two triggers and holds a short lock (`lock_timeout = '5s'`); if the lock times out, retry, do not raise the timeout.
4. **Verify from the catalog only.** Both triggers present with `tgenabled = 'O'`; both functions present, the delete function with `prosecdef = true` and the guard with `prosecdef = false`; the delete function's `proowner` is the role checked in step 0.6. Do not probe with a delete against a real number, not even inside a transaction that is rolled back; the harness suite is the behavioural proof.
5. **Smoke test** with the pilot user in the logged-in browser: delete a disposable disconnected number as its admin connector (still works, through the edge action). Nothing else.
6. **Report** with the snapshot receipt, the pre-flight results (including the count from step 0.7) and the plan summary the delivery tiers require.

---

## 5. Combined order and rollback

### 5.1 Order

| # | Step | Gate |
| --- | --- | --- |
| 1 | PR-A implemented, reviewed, CI green | Waleed's card |
| 2 | PR-A merged; edge hashes verified; frontend live; smoke test | section 3.2 |
| 3 | Soak, at least 48 hours from the frontend going live | clock |
| 4 | PR-B implemented and reviewed (can be prepared during the soak) | harness suite green |
| 5 | Pre-flight on production, read-only | section 4.4 step 0 |
| 6 | Snapshot, then merge PR-B, then apply the migration | Waleed's card, receipt kept |
| 7 | Catalog verification, smoke test, report | section 4.4 steps 4 to 6 |

The migration is never applied before step 2 is complete.

### 5.2 Rollback

| State | What is safe | How |
| --- | --- | --- |
| PR-A live, PR-B not applied | Reverting PR-A | Revert the merge commit and redeploy. The old frontend deletes directly; the database allows it. |
| Both live, problem with the triggers | Dropping the triggers alone | Run the rollback block at the top of the migration file. No data was changed, so nothing is restored; the snapshot is for the unexpected. PR-A keeps working: its product path never depended on the triggers. |
| Both live, problem with PR-A | **Not** reverting PR-A alone | Drop the triggers **first**, then revert PR-A. |

Reverting PR-A while the triggers stay is **unsafe**: it brings back the frontend that deletes an account's connectors and then asks the database for a delete the trigger refuses. That is the irreversible connector loss the two-PR split exists to prevent. The order when taking everything back is always triggers first, code second.

---

## 6. Decisions after review

Each finding from the independent review, and what this plan does with it. Every claim was re-checked against `origin/main`; the reviewer's citations were not taken as authority.

| # | Finding | Outcome | Reason |
| --- | --- | --- | --- |
| 1 | P1: trigger and edge enforced different rules | Accepted | Both now enforce the single rule (connector and admin); the same sentence is in the migration header, the edge docblock and both PR bodies. |
| 2 | P1: drop the `auth.users` exemption from the delete trigger | Accepted | User deletion runs on GoTrue's own connection with no JWT claims and already passes the role test; no client can delete from `auth.users`. The `workspaces` exemption stays because a browser can reach it. C2 now asserts the cascade with no claims. |
| 3 | P1: the SQL suite must observe the rule, with superuser-with-claims cases | Adjusted | Added mode S and cases S1 to S6, the profile-cascade mirror S4, and a browser-shaped C1. Outcomes are recomputed for the single rule: a workspace owner deleting a member's number is now refused (S1), where the reviewer expected success under the earlier rule. |
| 4 | P1: route the Profiles WhatsApp delete through the action, stop pre-deleting connectors, surface 409 | Accepted | Step A7. Profiles lists active rows only, so the action takes `allow_active` instead of disconnecting Meta numbers first (D4): no new WABA-wide call, and a refused delete leaves the number as it was. |
| 5 | P2: `baseline_schema.sql` is not production | Accepted | Section 1 cites migration files only; production is confirmed read-only in runbook step 0. |
| 6 | P2: do not add a Deno CI step whose outcome is unknown; mind std versions | Accepted | `whatsappWorkspaceAccess.test.ts` was run on `main` with CI's Deno 2.9.8: 11 passed. The new test uses `std@0.224.0`; the WhatsApp steps use no lock file. Fallback is written into step A3. |
| 7 | P2: the scope guard is not column complete (`platform_user_id`) | Rejected for this work | Owner decision 3: the wider update-policy hole is a separate issue. The guard stays on `platform` and `workspace_id`, and the migration header says it is not a scope lock. |
| 8 | P2: UI copy must give the recovery path ("ask a workspace admin" / "remove the number from the profile first") | Adjusted, second half rejected | Copy added with the path that is true under the single rule: the connector needs the admin role, so "ask the workspace owner to make you an admin"; "ask a workspace admin" would be false. The 409 copy now says "remove its connectors first". No copy for a refused profile delete: `useDeleteProfile` has no production caller and no page moves a number out of a profile, so there is no screen to put it on and no such recovery path to offer. |
| 9 | P2: `useQuotas.tsx:730` ignores the delete error | Accepted | Step A8, minimal: every step's error is checked and the success toast no longer fires on a refusal. Zero-row deletes filtered by RLS are stated as not covered. |
| 10 | P2: the hook must key on `code` only | Accepted | One client function reads `code` and nothing else; a test proves a 403 without a code is `delete_failed`. |
| 11 | P2: step 0 must check the trigger function owner can SELECT `public.workspaces` and `auth.users` | Adjusted | Step 0.6 checks the owner reads `workspaces` and `workspace_members` without RLS (a fail-open risk, also proven by R9). `auth.users` is no longer read, so it needs no privilege. |
| 12 | P3: the edge delete filter must handle a NULL row `workspace_id` | Adjusted | The validated CHECK constraint makes a WhatsApp row without a workspace impossible (step 0.2 confirms it live). The filter uses the resolved workspace and so fails closed (`not_deleted`) for such a row; test 14 pins it. Exposing the raw value would widen a shared type used by every WhatsApp action for an unreachable case. |
| 13 | P3: replace the trigger-name-ordering paragraph | Accepted | Replaced by the real reason: a `BEFORE` refusal aborts the statement and rolls back everything it did, and no `AFTER` effect runs. |
| 14 | P3: document why the delete trigger reads `auth.role()` and the update guard `current_user` | Accepted | D8 and D9, and the comments inside both functions. |

Owner decisions applied: two PRs with the migration applied last and the rollback order inverted (sections 3 to 5); the single rule, with `user_id` in the edge delete filter (D2); the update-policy hole listed only as a residual.

---

## 7. Test list

| Layer | File | PR | Proves |
| --- | --- | --- | --- |
| Deno | `_shared/whatsappDeleteDisconnected.test.ts` | A | every status and code in D3, the delete's filters, `allow_active`, no delete on a refusal |
| Vitest | `src/lib/__tests__/whatsappAccountDelete.test.ts` | A | request shape, `code`-only mapping |
| Vitest | `useDeleteDisconnectedWhatsApp.test.tsx` | A | preserved error names, the six invalidations |
| Vitest | `WhatsAppSetup.qrReconnect.test.tsx` | A | the not-allowed toast |
| Vitest | `useSocialProfiles.disconnect.test.tsx`, `useSocialProfiles.test.tsx` | A | WhatsApp goes through the action with no connector pre-delete; other platforms unchanged |
| Vitest | `DeleteWhatsAppAccountDialog.test.tsx` | A | code mapping, connector check before confirm |
| Vitest | `useQuotas.bulkDelete.test.tsx` | A | no success toast after a refused step |
| SQL | `supabase/tests/whatsapp_delete_requires_connector_admin.sql` | B | all cases in 4.3 |
| Manual | sections 3.2 step 4 and 4.4 step 5 | A, B | the real path on production |

## 8. Risks

| Risk | Handling |
| --- | --- |
| An old tab deletes connectors and is then refused by the trigger | Two PRs, 48-hour soak, and pre-flight step 0.7, which shows whether any user can be refused at all |
| The delete trigger fires inside cascades | Workspace-gone exemption; C1 and C2 prove both parent cascades; R4, R7 and S4 prove the profile cascade |
| The workspace test fails open if the function owner is subject to RLS | Runbook step 0.6 and catalog check in step 4; R9 proves it in the harness |
| A definer function called with a user JWT deletes a WhatsApp row | None exists in the migrations (section 1.1); step 0.3 rechecks production |
| A number becomes undeletable from the product | Named residual; step 0.7 lists the affected numbers before PR-B is applied |
| Profiles now refuses a number that has a connector | Intended (D5); the dialog says what to do and checks before any call |
| New frontend live before the edge code | Generic failure, nothing deleted; section 3.2 verifies the edge code |
| `is_active` and token updates stay connector-writable | Named residual; separate issue |
