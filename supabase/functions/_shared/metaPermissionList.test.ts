import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

import { readMetaPermissionList } from "./metaPermissionList.ts";

/**
 * The Meta permission list, read strictly.
 *
 * The permission list decides what the capability record claims about the
 * grant, so a read that was not validated can publish a claim that nobody
 * made: an error answer that carries an array would become "Meta granted
 * nothing", and a granted entry without a usable name would become a granted
 * scope that does not exist.
 */

Deno.test("a valid list answers with the granted permissions", () => {
  const read = readMetaPermissionList(true, {
    data: [
      { permission: "instagram_manage_insights", status: "granted" },
      { permission: "instagram_basic", status: "declined" },
      { permission: "instagram_manage_messages", status: "granted" },
    ],
  });

  assertEquals(read.grantedScopes, ["instagram_manage_insights", "instagram_manage_messages"]);
  assertEquals(read.errorCode, null);
});

Deno.test("a valid empty list is an authoritative empty grant", () => {
  const read = readMetaPermissionList(true, { data: [] });

  assertEquals(read.grantedScopes, []);
  assertEquals(read.errorCode, null);
});

Deno.test("a failed response is not an empty grant", () => {
  const read = readMetaPermissionList(false, { data: [] });

  assertEquals(read.grantedScopes, null);
  assertEquals(read.errorCode, "permissions_http_error");
});

Deno.test("an error answer is not an empty grant", () => {
  const read = readMetaPermissionList(true, {
    error: { message: "Invalid OAuth access token" },
    data: [],
  });

  assertEquals(read.grantedScopes, null);
  assertEquals(read.errorCode, "permissions_response_invalid");
});

Deno.test("an answer without a list is not an empty grant", () => {
  const read = readMetaPermissionList(true, { permissions: [] });

  assertEquals(read.grantedScopes, null);
  assertEquals(read.errorCode, "permissions_list_invalid");
});

Deno.test("a malformed entry is not an empty grant", () => {
  const withoutName = readMetaPermissionList(true, {
    data: [{ status: "granted" }],
  });
  assertEquals(withoutName.grantedScopes, null);
  assertEquals(withoutName.errorCode, "permissions_entry_invalid");

  const withoutStatus = readMetaPermissionList(true, {
    data: [{ permission: "instagram_basic" }],
  });
  assertEquals(withoutStatus.grantedScopes, null);
  assertEquals(withoutStatus.errorCode, "permissions_entry_invalid");

  const unknownStatus = readMetaPermissionList(true, {
    data: [{ permission: "instagram_basic", status: "maybe" }],
  });
  assertEquals(unknownStatus.grantedScopes, null);
  assertEquals(unknownStatus.errorCode, "permissions_entry_invalid");

  const notAnEntry = readMetaPermissionList(true, { data: ["instagram_basic"] });
  assertEquals(notAnEntry.grantedScopes, null);
  assertEquals(notAnEntry.errorCode, "permissions_entry_invalid");
});
