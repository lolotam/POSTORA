import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

import { discoveryRefusalMessage, resolveDiscoveryAuthority } from "./instagramDiscovery.ts";
import type { ViewerCandidate } from "../_shared/instagramDiscoveryViewer.ts";

/**
 * WHY THIS SUITE EXISTS
 *
 *   The official Meta competitor data reads through `business_discovery`,
 *   which a DIRECT Instagram login cannot reach: it needs a Facebook Page
 *   link.
 *
 *   The producer used to answer "reconnect Instagram" for every refusal, so
 *   an owner who was connected with a direct login was sent into another
 *   direct login and the same refusal came back. The refusal codes have to
 *   tell the three situations apart:
 *
 *     - nothing is connected        -> IG_RECONNECT_REQUIRED
 *     - a direct login is connected  -> IG_PAGE_LINK_REQUIRED
 *     - the page link lacks a scope  -> IG_INSIGHTS_SCOPE_MISSING
 *
 *   Issue #694: that loop is what the analyze tab showed the owner.
 */

const USER_ID = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_ID = "40e7f6d0-e762-4a00-b83e-aa8b56065458";

/** The raw projection the capability read answers with. */
function capabilityOf(overrides: Record<string, unknown> = {}) {
  return {
    social_account_id: ACCOUNT_ID,
    capability_present: true,
    login_kind: "direct",
    permission_read_state: "unknown",
    scopes_authoritative: false,
    granted_scopes: [],
    scopes_read_at: null,
    last_read_failed_at: null,
    last_read_error_code: null,
    credential_generation: 1,
    credential_updated_at: "2026-12-06T03:41:44.419Z",
    generation_reason: "reconnect",
    reconnected_at: "2026-12-06T03:41:44.419Z",
    has_protected_credential: false,
    updated_at: "2026-12-06T03:41:44.419Z",
    ...overrides,
  };
}

function accountOf(overrides: Partial<ViewerCandidate> = {}): ViewerCandidate {
  return {
    id: ACCOUNT_ID,
    user_id: USER_ID,
    platform: "instagram",
    platform_user_id: "17841477444498480",
    access_token: "operational-token",
    platform_username: "@flexitolkw",
    is_active: true,
    needs_reauth: false,
    ig_auth_type: "business_login",
    account_metadata: {},
    connected_at: "2026-12-06T03:37:41.000Z",
    ...overrides,
  };
}

/** The capability reader answers with one projection per account. */
function rpcOf(projection: Record<string, unknown>) {
  return (name: string) => {
    if (name === "read_instagram_account_capability") {
      return Promise.resolve({ data: projection, error: null });
    }
    return Promise.resolve({ data: null, error: { code: "42883", message: "unknown function" } });
  };
}

Deno.test("an owner connected with a direct login is asked for a Facebook Page link", async () => {
  const outcome = await resolveDiscoveryAuthority({
    rpc: rpcOf(capabilityOf({ login_kind: "direct" })) as never,
    accounts: [accountOf()],
    userId: USER_ID,
    username: "somecompetitor",
  });

  assertEquals(outcome.authority, null);
  assertEquals(outcome.refusalCode, "IG_PAGE_LINK_REQUIRED");
});

Deno.test("an owner with no Instagram connection is asked to connect one", async () => {
  const outcome = await resolveDiscoveryAuthority({
    rpc: rpcOf(capabilityOf()) as never,
    accounts: [],
    userId: USER_ID,
    username: "somecompetitor",
  });

  assertEquals(outcome.authority, null);
  assertEquals(outcome.refusalCode, "IG_RECONNECT_REQUIRED");
});

Deno.test("a page link without the insights scope is reported as a scope refusal", async () => {
  const outcome = await resolveDiscoveryAuthority({
    rpc: rpcOf(capabilityOf({
      login_kind: "page_linked",
      permission_read_state: "ok",
      scopes_authoritative: true,
      granted_scopes: ["instagram_basic"],
    })) as never,
    accounts: [accountOf({ ig_auth_type: "facebook_page" })],
    userId: USER_ID,
    username: "somecompetitor",
  });

  assertEquals(outcome.authority, null);
  assertEquals(outcome.refusalCode, "IG_INSIGHTS_SCOPE_MISSING");
});

Deno.test("each refusal names the step the owner actually has to take", () => {
  assertEquals(
    discoveryRefusalMessage("IG_PAGE_LINK_REQUIRED"),
    "Connect your Instagram through a Facebook Page to enable official competitor data.",
  );
  assertEquals(
    discoveryRefusalMessage("IG_RECONNECT_REQUIRED"),
    "Reconnect Instagram to enable official competitor data.",
  );
});
