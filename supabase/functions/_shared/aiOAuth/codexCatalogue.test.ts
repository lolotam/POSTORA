import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { listLiveOAuthModels, toMappedOAuthCatalog } from "./models.ts";

// WHY this suite exists
// The Codex catalogue used to be refused as a whole when a single entry could
// not be read. The cost of that refusal was that every newer model stopped
// reaching the picker while the older ones stayed, which is exactly the
// "the newest models are missing" report from the admin.

Deno.test("a Codex entry this parser cannot read no longer costs the whole catalogue", async () => {
  const result = await listLiveOAuthModels(
    "openai-codex",
    "codex-tok",
    async () => Response.json({
      models: [
        { slug: "gpt-5.6-luna", display_name: "GPT-5.6 Luna", visibility: "list", priority: 1 },
        { model: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list", priority: 2 },
        { display_name: "an entry without an id" },
      ],
    }),
  );

  // The answer stays partial, so nothing is retired on the strength of an
  // entry nobody could read.
  assertEquals(result.source, "fallback");
  assertEquals(result.partial, true);
  assertEquals(result.error, "Invalid model catalogue response");
  // The newest model is read even though it names itself under another key.
  assertEquals(result.models.map((m) => m.id), ["gpt-5.6-luna", "gpt-6.2-sol"]);
  // The catalogue was only read in part, so the caller syncs it additively.
  assertEquals(result.incomplete, true);
});

Deno.test("a null entry in the Codex catalogue keeps the catalogue incomplete", async () => {
  const result = await listLiveOAuthModels(
    "openai-codex",
    "codex-tok",
    async () => Response.json({
      models: [
        null,
        { slug: "gpt-5.6-luna", display_name: "GPT-5.6 Luna", visibility: "list", priority: 1 },
      ],
    }),
  );

  // An entry that is not an object at all cannot be read either, so it counts
  // as unreadable: the catalogue stays incomplete and nothing is retired on
  // the strength of it.
  assertEquals(result.source, "fallback");
  assertEquals(result.partial, true);
  assertEquals(result.error, "Invalid model catalogue response");
  assertEquals(result.incomplete, true);
  // The model that could be read still reaches the catalogue.
  assertEquals(result.models.map((m) => m.id), ["gpt-5.6-luna"]);
});

Deno.test("two entries that name the same model are synced once", async () => {
  const result = await listLiveOAuthModels(
    "openai-codex",
    "codex-tok",
    async () => Response.json({
      models: [
        { slug: "gpt-5.6-luna", display_name: "GPT-5.6 Luna", visibility: "list", priority: 1 },
        { id: "gpt-5.6-luna", display_name: "GPT-5.6 Luna again", visibility: "list", priority: 2 },
      ],
    }),
  );

  // A duplicated model_id fails the whole sync, so the first entry keeps it.
  assertEquals(result.models.map((m) => m.id), ["gpt-5.6-luna"]);

  const mapped = toMappedOAuthCatalog([
    { id: "gpt-5.6-luna", name: "Luna", description: null, contextWindow: null },
    { id: "gpt-5.6-luna", name: "Luna again", description: null, contextWindow: null },
  ]);
  assertEquals(mapped.models.map((m) => m.model_id), ["gpt-5.6-luna"]);
});

Deno.test("a Codex payload that names no model at all is still refused", async () => {
  const result = await listLiveOAuthModels(
    "openai-codex",
    "codex-tok",
    async () => Response.json({ models: [{ display_name: "an entry without an id" }] }),
  );

  assertEquals(result.source, "fallback");
  assertEquals(result.error !== null, true);
  assertEquals(result.incomplete, undefined);
  assertEquals(result.models, []);
});

Deno.test("a complete Codex catalogue is not marked incomplete", async () => {
  const result = await listLiveOAuthModels(
    "openai-codex",
    "codex-tok",
    async () => Response.json({
      models: [
        { slug: "gpt-5.6-luna", display_name: "GPT-5.6 Luna", visibility: "list", priority: 1 },
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list", priority: 2 },
      ],
    }),
  );

  assertEquals(result.source, "live");
  assertEquals(result.incomplete, undefined);
});

Deno.test("each catalogue row keeps its own model's name and context", () => {
  const mapped = toMappedOAuthCatalog([
    { id: "gpt-5.6-luna", name: "Luna", description: "first", contextWindow: 10 },
    { id: "gpt-6.2-sol", name: "Sol", description: "second", contextWindow: 20 },
  ]);

  assertEquals(mapped.models.map((m) => [m.model_id, m.name, m.description, m.context_limit]), [
    ["gpt-5.6-luna", "Luna", "first", 10],
    ["gpt-6.2-sol", "Sol", "second", 20],
  ]);
  assertEquals(mapped.managedCapabilities, ["chat"]);
});

Deno.test("a partly read catalogue syncs additively and retires nothing", () => {
  const mapped = toMappedOAuthCatalog(
    [{ id: "gpt-6.2-sol", name: "Sol", description: null, contextWindow: null }],
    { addOnly: true },
  );

  assertEquals(mapped.models.map((m) => m.model_id), ["gpt-6.2-sol"]);
  // An empty managed set never deactivates a row for being absent.
  assertEquals(mapped.managedCapabilities, []);
});
