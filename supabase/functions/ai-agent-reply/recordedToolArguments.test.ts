import { assertEquals, assertMatch } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { recordedToolArguments } from "./recordedToolArguments.ts";

const ENDPOINT = "https://catalog.example.com/rest/v1/rpc/postora_catalog_search_v1";
const QUERY = "عبارة اختبار اصطناعية";

function argsFor(capability = "search_products") {
  return Object.freeze({ capability, parameters: Object.freeze({ query: QUERY, limit: 3 }) });
}

for (const [label, endpoint] of [["opted in", ENDPOINT], ["invalid but configured", `${ENDPOINT}?stale=1`]]) {
  Deno.test(`recorded arguments: ${label} catalog search omits query without changing the execution input`, () => {
    const args = argsFor();
    const recorded = recordedToolArguments({ connector_type: "supabase", settings: { rpc_body_endpoint: endpoint } }, args);

    assertEquals(recorded, { capability: "search_products", parameters: { limit: 3 } });
    assertEquals(JSON.stringify(recorded).includes(QUERY), false);
    assertEquals(args.parameters.query, QUERY);
  });
}

Deno.test("recorded arguments: unrelated tools, capabilities and legacy GET settings keep their metadata", () => {
  const configured = { rpc_body_endpoint: ENDPOINT };
  for (const [tool, args] of [
    [undefined, argsFor()],
    [{ connector_type: "woocommerce", settings: configured }, argsFor()],
    [{ connector_type: "supabase", settings: configured }, argsFor("lookup_orders")],
    [{ connector_type: "supabase", settings: {} }, argsFor()],
    [{ connector_type: "supabase", settings: { rpc_body_endpoint: "" } }, argsFor()],
    [{ connector_type: "supabase", settings: { rpc_body_endpoint: "-" } }, argsFor()],
  ] as const) {
    assertEquals(recordedToolArguments(tool, args), args);
  }
});

Deno.test("recorded arguments: reply records sanitized arguments before execution and passes raw args to the connector", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertMatch(source, /executedToolCalls\.push\(\{\s*name:\s*toolCall\.function\.name,\s*arguments:\s*recordedToolArguments\(customTool,\s*args\),?\s*\}\);[\s\S]*?executeRoutedCustomTool\(\s*toolContext,\s*customTool,\s*args\s*,/);
  assertMatch(source, /tool_calls:\s*executedToolCalls\.length\s*\?\s*executedToolCalls\s*:\s*null/);
});
