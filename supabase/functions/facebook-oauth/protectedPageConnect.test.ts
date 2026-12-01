import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  FACEBOOK_CREDENTIAL_MODE_SETTING_KEY,
  LIFECYCLE_PREREQUISITE_CODE,
  LIFECYCLE_PREREQUISITE_STATUS,
  PROTECTED_AUTHORITY_UNAVAILABLE_CODE,
  createAppSettingLookup,
  isLifecycleRefusal,
  isMetaOAuthRefusal,
} from "../_shared/facebookCredentialMode.ts";
import {
  MAX_PICKER_CANDIDATES,
  beginOAuthRequest,
  buildProtectedPageCandidates,
  continueOAuthRequest,
  oauthTripwirePorts,
  projectFacebookPicker,
  type OAuthLifecyclePorts,
} from "./protectedPageConnect.ts";
import { PROTECTED_PILOT_USERS_SETTING_KEY, type AuthorityReaderClient } from "../_shared/protectedAccountCutover.ts";

const ACTIONS = [
  "authorize",
  "callback",
  "get_pending_selection",
  "list_pages",
  "store_page",
  "store_account",
  "store_instagram",
  "store_ig_account",
  "clear_pending_selection",
] as const;

const FLOWS = ["facebook_oauth", "instagram_business_oauth", "instagram_oauth"] as const;

function countingPorts(): { ports: OAuthLifecyclePorts; calls: Record<string, number> } {
  const calls = { provider: 0, stash: 0, mutate: 0, legacy: 0 };
  const bump = (name: keyof typeof calls) => () => {
    calls[name] += 1;
    throw new Error(`${name} invoked`);
  };
  return {
    calls,
    ports: {
      provider: bump("provider"),
      stash: bump("stash"),
      mutateAccount: bump("mutate"),
    },
  };
}

function protectedLookup() {
  return createAppSettingLookup(async (key) => {
    if (key === FACEBOOK_CREDENTIAL_MODE_SETTING_KEY) {
      return { data: { value: "protected" }, error: null };
    }
    return { data: null, error: null };
  });
}

Deno.test("protected oauth actions refuse before provider, stash, and account mutation", async () => {
  for (const flow of FLOWS) {
    for (const action of ACTIONS) {
      const { ports, calls } = countingPorts();
      let legacyCalls = 0;
      const decision = await beginOAuthRequest({
        lookup: protectedLookup(),
        flow,
        action,
        ports,
        legacy: async () => {
          legacyCalls += 1;
          throw new Error("legacy oauth invoked");
        },
      });

      assertEquals(isLifecycleRefusal(decision), true);
      if (!isLifecycleRefusal(decision)) continue;
      assertEquals(decision.errorCode, LIFECYCLE_PREREQUISITE_CODE);
      assertEquals(decision.status, LIFECYCLE_PREREQUISITE_STATUS);
      assertEquals(decision.flow, flow);
      assertEquals(decision.action, action);
      assertEquals(calls, { provider: 0, stash: 0, mutate: 0, legacy: 0 });
      assertEquals(legacyCalls, 0);
    }
  }
});

Deno.test("protected mode does not call the production tripwire ports", async () => {
  const decision = await continueOAuthRequest({
    mode: "protected",
    flow: "instagram_business_oauth",
    action: "store_ig_account",
    ports: oauthTripwirePorts(),
    legacy: async () => {
      throw new Error("legacy oauth invoked");
    },
  });
  assertEquals(isLifecycleRefusal(decision), true);
});

Deno.test("legacy mode runs only the legacy continuation", async () => {
  const { ports, calls } = countingPorts();
  const decision = await continueOAuthRequest({
    mode: "legacy",
    flow: "facebook_oauth",
    action: "store_page",
    ports,
    legacy: async () => "legacy-continued",
  });
  assertEquals(decision, "legacy-continued");
  assertEquals(calls.provider, 0);
  assertEquals(calls.stash, 0);
  assertEquals(calls.mutate, 0);
});

Deno.test("a token-bearing action is not copied into the refusal", async () => {
  const secret = "EAABwzLixnjYBO7ZBsecretValueThatIsLongEnough";
  const decision = await continueOAuthRequest({
    mode: "protected",
    flow: "instagram_oauth",
    action: `callback?access_token=${secret}`,
    ports: oauthTripwirePorts(),
    legacy: async () => {
      throw new Error("legacy oauth invoked");
    },
  });
  assertEquals(isLifecycleRefusal(decision), true);
  if (!isLifecycleRefusal(decision)) return;
  assertEquals(decision.action, "unknown");
  assertEquals(decision.error.includes(secret), false);
  assertEquals(decision.error.includes("access_token"), false);
});

// ---------------------------------------------------------------------------
// Per-account cutover: the protected pilot list under a global `legacy`.
// ---------------------------------------------------------------------------

const PILOT_USER = "0f200001-0000-4000-8000-000000000001";
const OTHER_USER = "0f200002-0000-4000-8000-000000000002";

function legacyLookup(pilot: { value?: unknown; error?: boolean; absent?: boolean } = {}) {
  return createAppSettingLookup(async (key) => {
    if (key === FACEBOOK_CREDENTIAL_MODE_SETTING_KEY) {
      return { data: { value: "legacy" }, error: null };
    }
    if (key === PROTECTED_PILOT_USERS_SETTING_KEY) {
      if (pilot.error) return { data: null, error: { message: "read failed" } };
      if (pilot.absent) return { data: null, error: null };
      return { data: { value: pilot.value ?? [PILOT_USER] }, error: null };
    }
    return { data: null, error: null };
  });
}

async function decide(input: {
  lookup: ReturnType<typeof legacyLookup>;
  flow: (typeof FLOWS)[number];
  action: string;
  userId?: string;
}): Promise<unknown> {
  return await beginOAuthRequest({
    lookup: input.lookup,
    flow: input.flow,
    action: input.action,
    ports: oauthTripwirePorts(),
    legacy: async () => "legacy",
    protected: async () => "protected",
    userId: input.userId,
  });
}

Deno.test("a pilot user starts authorize on the protected branch under a global legacy", async () => {
  for (const flow of FLOWS) {
    assertEquals(
      await decide({ lookup: legacyLookup(), flow, action: "authorize", userId: PILOT_USER }),
      "protected",
    );
  }
});

Deno.test("a user outside the pilot list keeps the legacy authorize", async () => {
  for (const flow of FLOWS) {
    assertEquals(
      await decide({ lookup: legacyLookup(), flow, action: "authorize", userId: OTHER_USER }),
      "legacy",
    );
    assertEquals(
      await decide({ lookup: legacyLookup({ absent: true }), flow, action: "authorize", userId: OTHER_USER }),
      "legacy",
    );
  }
});

Deno.test("the pilot list never moves an action other than authorize", async () => {
  for (const flow of FLOWS) {
    for (const action of ACTIONS.filter((name) => name !== "authorize")) {
      assertEquals(
        await decide({ lookup: legacyLookup(), flow, action, userId: PILOT_USER }),
        "legacy",
      );
    }
  }
});

Deno.test("an unreadable or invalid pilot list reads as nobody", async () => {
  const lookups = [
    legacyLookup({ error: true }),
    legacyLookup({ value: "not-a-list" }),
    legacyLookup({ value: [PILOT_USER, 7] }),
    legacyLookup({ value: ["not-a-uuid"] }),
  ];
  for (const lookup of lookups) {
    assertEquals(
      await decide({ lookup, flow: "instagram_oauth", action: "authorize", userId: PILOT_USER }),
      "legacy",
    );
  }
});

Deno.test("an authorize without a caller identity is never a pilot", async () => {
  assertEquals(
    await decide({ lookup: legacyLookup(), flow: "facebook_oauth", action: "authorize" }),
    "legacy",
  );
});

// ---------------------------------------------------------------------------
// The owner gate: a user who already owns a protected authority reconnects on
// the protected branch. Without it a reconnect would run the legacy writer,
// which does not renew the protected User grant.
// ---------------------------------------------------------------------------

const OWNER_USER = "0f210001-0000-4000-8000-000000000001";
const OWNED_ACCOUNT = "0f21a001-0000-4000-8000-000000000011";

/**
 * The existence-only authority reader.
 *
 * It answers the two authority tables the way the database does: the filter
 * is applied to the rows, and a failed read is an error envelope.
 */
function authorityReader(
  owned: boolean,
  mode: "ok" | "error" = "ok",
): AuthorityReaderClient {
  return {
    from(table: string) {
      const query = {
        select(_columns: string) {
          return query;
        },
        eq(_column: string, _value: string) {
          return query;
        },
        then(
          ok: (value: unknown) => unknown,
          bad?: (reason: unknown) => unknown,
        ) {
          if (mode === "error") {
            return Promise.resolve({ data: null, error: { message: "denied" } }).then(ok, bad);
          }
          const data = owned && table === "facebook_user_credential_bindings"
            ? [{ social_account_id: OWNED_ACCOUNT, user_id: OWNER_USER }]
            : [];
          return Promise.resolve({ data, error: null }).then(ok, bad);
        },
      };
      return query;
    },
  };
}

async function decideWithAuthority(input: {
  lookup: ReturnType<typeof legacyLookup>;
  flow: (typeof FLOWS)[number];
  action: string;
  userId?: string;
  authorityReader?: AuthorityReaderClient;
}): Promise<unknown> {
  return await beginOAuthRequest({
    lookup: input.lookup,
    flow: input.flow,
    action: input.action,
    ports: oauthTripwirePorts(),
    legacy: async () => "legacy",
    protected: async () => "protected",
    userId: input.userId,
    authorityReader: input.authorityReader,
  });
}

Deno.test("a user who owns a protected authority starts authorize on the protected branch", async () => {
  for (const flow of FLOWS) {
    assertEquals(
      await decideWithAuthority({
        lookup: legacyLookup({ absent: true }),
        flow,
        action: "authorize",
        userId: OWNER_USER,
        authorityReader: authorityReader(true),
      }),
      "protected",
    );
  }
});

Deno.test("a user who owns no protected authority keeps the legacy authorize", async () => {
  for (const flow of FLOWS) {
    assertEquals(
      await decideWithAuthority({
        lookup: legacyLookup({ absent: true }),
        flow,
        action: "authorize",
        userId: OTHER_USER,
        authorityReader: authorityReader(false),
      }),
      "legacy",
    );
  }
});

Deno.test("the owner gate never moves an action other than authorize", async () => {
  for (const flow of FLOWS) {
    for (const action of ACTIONS.filter((name) => name !== "authorize")) {
      assertEquals(
        await decideWithAuthority({
          lookup: legacyLookup({ absent: true }),
          flow,
          action,
          userId: OWNER_USER,
          authorityReader: authorityReader(true),
        }),
        "legacy",
      );
    }
  }
});

Deno.test("a failed authority read refuses the authorize instead of downgrading it", async () => {
  const original = console.error;
  const logs: string[] = [];
  console.error = (...args: unknown[]) => {
    logs.push(
      args
        .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
        .join(" "),
    );
  };
  try {
    for (const flow of FLOWS) {
      const decision = await decideWithAuthority({
        lookup: legacyLookup({ absent: true }),
        flow,
        action: "authorize",
        userId: OWNER_USER,
        authorityReader: authorityReader(true, "error"),
      });
      assertEquals(isLifecycleRefusal(decision), false);
      assertEquals(isMetaOAuthRefusal(decision), true);
      if (!isMetaOAuthRefusal(decision)) continue;
      assertEquals(decision.refused, true);
      assertEquals(decision.errorCode, PROTECTED_AUTHORITY_UNAVAILABLE_CODE);
      // The refusal is an HTTP-level refusal: it carries identifiers only.
      assertEquals(JSON.stringify(decision).includes("token"), false);
    }
  } finally {
    console.error = original;
  }
  assertEquals(logs.some((line) => line.includes("PROTECTED_AUTHORITY_UNAVAILABLE")), true);
  // The refusal is logged as the authority-unavailable event, not as a
  // lifecycle prerequisite.
  assertEquals(logs.some((line) => line.includes("LIFECYCLE_PREREQUISITE")), false);
});

Deno.test("a global protected mode is unchanged by the pilot list", async () => {
  const lookup = createAppSettingLookup(async (key) => {
    if (key === FACEBOOK_CREDENTIAL_MODE_SETTING_KEY) {
      return { data: { value: "protected" }, error: null };
    }
    if (key === PROTECTED_PILOT_USERS_SETTING_KEY) {
      return { data: { value: [] }, error: null };
    }
    return { data: null, error: null };
  });
  assertEquals(
    await decide({ lookup, flow: "instagram_oauth", action: "authorize", userId: OTHER_USER }),
    "protected",
  );
  const refused = await decide({
    lookup,
    flow: "facebook_oauth",
    action: "list_pages",
    userId: PILOT_USER,
  });
  assertEquals(isLifecycleRefusal(refused), true);
});

function managedPage(id: string, instagramId: string | null) {
  return {
    id,
    name: `Page ${id}`,
    accessToken: `token-${id}`,
    instagram: instagramId === null ? null : { id: instagramId, username: null, profilePictureUrl: null },
  };
}

Deno.test("a Page with a linked Instagram offers the owner both the linked and the Page-only key", () => {
  const candidates = buildProtectedPageCandidates({
    flow: "facebook_page",
    pages: [managedPage("p1", "ig1"), managedPage("p2", null)],
    facebookUserId: "fb-user",
  });
  assertEquals(
    candidates.map((candidate) => [candidate.facebook_page_id, candidate.candidate_kind, candidate.ig_user_id ?? null]),
    [["p1", "page_only", null], ["p1", "page_plus_ig", "ig1"], ["p2", "page_only", null]],
  );
});

Deno.test("the Instagram flow offers only the linked Instagram accounts", () => {
  const candidates = buildProtectedPageCandidates({
    flow: "instagram_page_linked",
    pages: [managedPage("p1", "ig1"), managedPage("p2", null)],
    facebookUserId: "fb-user",
  });
  assertEquals(candidates.map((candidate) => candidate.candidate_kind), ["ig_only"]);
});

// MergePilot on PR #380 (2026-11-05): dropping Page-only alternatives past the
// stash limit left those Pages without a choice, so the picker connected their
// Instagram without asking. The Page-only key is the one every Page keeps.
Deno.test("past the stash limit every Page keeps its Page-only key and the last Pages lose the Instagram key", () => {
  const pages = Array.from({ length: 30 }, (_, index) => managedPage(`p${index}`, `ig${index}`));
  const candidates = buildProtectedPageCandidates({ flow: "facebook_page", pages, facebookUserId: "fb-user" });
  assertEquals(candidates.length, MAX_PICKER_CANDIDATES);
  const pageOnly = candidates.filter((candidate) => candidate.candidate_kind === "page_only");
  const withInstagram = candidates.filter((candidate) => candidate.candidate_kind === "page_plus_ig");
  assertEquals(pageOnly.map((candidate) => candidate.facebook_page_id), pages.map((page) => page.id));
  assertEquals(withInstagram.map((candidate) => candidate.facebook_page_id), pages.slice(0, 20).map((page) => page.id));
});

Deno.test("a Page whose Instagram key was left out is projected as a plain Page", () => {
  const projected = projectFacebookPicker({
    attempt_id: "attempt-1",
    flow: "facebook_page",
    intent: "connect",
    social_profile_id: null,
    expired: false,
    committed_selection_keys: [],
    candidates: [{
      selection_key: "only-p1",
      ig_user_id: null,
      ig_username: null,
      ig_profile_picture_url: null,
      facebook_page_id: "p1",
      facebook_page_name: "Page p1",
    }],
  });
  assertEquals(
    projected.pages.map((page) => [page.selection_key, page.has_instagram, page.facebook_only_selection_key]),
    [["only-p1", false, null]],
  );
});

Deno.test("the picker shows a linked Page once and carries its Page-only key", () => {
  const candidate = (key: string, pageId: string | null, igId: string | null) => ({
    selection_key: key,
    ig_user_id: igId,
    ig_username: igId === null ? null : `user_${igId}`,
    ig_profile_picture_url: null,
    facebook_page_id: pageId,
    facebook_page_name: pageId === null ? null : `Page ${pageId}`,
  });
  const projected = projectFacebookPicker({
    attempt_id: "attempt-1",
    flow: "facebook_page",
    intent: "connect",
    social_profile_id: null,
    expired: false,
    committed_selection_keys: [],
    candidates: [
      candidate("linked-p1", "p1", "ig1"),
      candidate("plain-p2", "p2", null),
      candidate("only-p1", "p1", null),
    ],
  });
  assertEquals(
    projected.pages.map((page) => [page.id, page.selection_key, page.facebook_only_selection_key, page.ig_username]),
    [["p1", "linked-p1", "only-p1", "user_ig1"], ["p2", "plain-p2", null, null]],
  );
});
