// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { routeFor } from "./imageSource.ts";

Deno.test("an explicit source routes to the account it names", () => {
  assertEquals(routeFor("platform"), "platform");
  assertEquals(routeFor("byo"), "byo");
});

Deno.test("a request that names no source keeps the legacy routing", () => {
  assertEquals(routeFor(undefined), "legacy");
  assertEquals(routeFor(null), "legacy");
  assertEquals(routeFor(""), "legacy");
  assertEquals(routeFor("admin"), "legacy");
  assertEquals(routeFor(7), "legacy");
});
