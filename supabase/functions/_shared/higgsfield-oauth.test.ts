import { assertEquals, assertRejects } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { consumeOAuthState, HIGGSFIELD_PROVIDER_CODE } from "./higgsfield-oauth.ts";

type Row = {
  state: string;
  provider_code: string;
  code_verifier: string;
  redirect_uri: string;
  scope_kind: "platform" | "user";
  user_id: string | null;
  return_to: string | null;
  expires_at: string;
};

function fakeStateDb(initialRows: Row[]) {
  const rows = initialRows.map((r) => ({ ...r }));
  const db = {
    from(table: string) {
      assertEquals(table, "oauth_states");
      return {
        delete() {
          const filters: Array<(r: Row) => boolean> = [];
          const builder = {
            eq(col: keyof Row, val: unknown) {
              filters.push((r) => r[col] === val);
              return builder;
            },
            gt(col: keyof Row, val: string) {
              filters.push((r) => String(r[col] ?? "") > val);
              return builder;
            },
            select(_cols: string) {
              return {
                maybeSingle: async () => {
                  const idx = rows.findIndex((r) => filters.every((fn) => fn(r)));
                  if (idx < 0) return { data: null, error: null };
                  const [deleted] = rows.splice(idx, 1);
                  return { data: deleted, error: null };
                },
              };
            },
          };
          return builder;
        },
      };
    },
  };
  return { db, rows };
}

Deno.test("consumeOAuthState leaves non-Higgsfield and wrong-scope state rows untouched", async () => {
  const future = new Date(Date.now() + 600_000).toISOString();
  const { db, rows } = fakeStateDb([
    {
      state: "ai-user-state",
      provider_code: "anthropic",
      code_verifier: "v-ai",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      scope_kind: "user",
      user_id: "user-1",
      return_to: null,
      expires_at: future,
    },
    {
      state: "hf-platform-state",
      provider_code: HIGGSFIELD_PROVIDER_CODE,
      code_verifier: "v-hf-p",
      redirect_uri: "https://postora.cloud/admin/oauth/higgsfield/callback",
      scope_kind: "platform",
      user_id: null,
      return_to: "/admin/settings",
      expires_at: future,
    },
    {
      state: "hf-user-state",
      provider_code: HIGGSFIELD_PROVIDER_CODE,
      code_verifier: "v-hf-u",
      redirect_uri: "https://postora.cloud/admin/oauth/higgsfield/callback",
      scope_kind: "user",
      user_id: "user-1",
      return_to: "/settings",
      expires_at: future,
    },
  ]);

  // 1. A non-Higgsfield AI OAuth state is never consumed (with or without expectedScope).
  assertEquals(await consumeOAuthState(db, "ai-user-state", undefined, "user-1", true), null);
  assertEquals(await consumeOAuthState(db, "ai-user-state", "user", "user-1", true), null);
  assertEquals(rows.some((r) => r.state === "ai-user-state"), true);

  // 2. Wrong expectedScope leaves the Higgsfield state untouched.
  assertEquals(await consumeOAuthState(db, "hf-platform-state", "user", "user-1", true), null);
  assertEquals(rows.some((r) => r.state === "hf-platform-state"), true);

  assertEquals(await consumeOAuthState(db, "hf-user-state", "platform", "user-1", true), null);
  assertEquals(rows.some((r) => r.state === "hf-user-state"), true);

  // 3. Matching provider_code and scope consumes the state and enforces ownership.
  await assertRejects(
    () => consumeOAuthState(db, "hf-platform-state", "platform", "user-1", false),
    Error,
    "admin access",
  );
  const consumedUser = await consumeOAuthState(db, "hf-user-state", "user", "user-1", false);
  assertEquals(consumedUser?.state, "hf-user-state");
  assertEquals(rows.some((r) => r.state === "hf-user-state"), false);
  assertEquals(rows.some((r) => r.state === "ai-user-state"), true);
});
