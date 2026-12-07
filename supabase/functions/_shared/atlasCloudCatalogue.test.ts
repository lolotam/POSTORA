// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  ATLAS_SCHEMA_BUDGET_MS, atlasCategoriesAreEdit, atlasSchemaUrl, atlasSchemaUrlOrNull,
  parseAtlasSchemaFacts, readAtlasModelFacts,
} from "./atlasCloudCatalogue.ts";

/** The schema of a model that takes an aspect ratio and an array of images. */
const EDIT_SCHEMA = {
  components: {
    schemas: {
      Input: {
        required: ["model", "prompt", "images"],
        properties: {
          model: { type: "string" },
          prompt: { type: "string" },
          images: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
          size: { type: "string", enum: ["1024x1024", "2048x1152", "1152x2048"] },
          enable_base64_output: { type: "boolean" },
        },
      },
    },
  },
};

Deno.test("a schema URL is the model id with its slashes as dashes", () => {
  assertEquals(
    atlasSchemaUrl("openai/gpt-image-2/text-to-image"),
    "https://static.atlascloud.ai/model/schema/openai-gpt-image-2-text-to-image.json",
  );
});

Deno.test("a schema that takes a pixel size says so, and the format is read from the sizes", () => {
  const facts = parseAtlasSchemaFacts({
    components: { schemas: { Input: { properties: { size: { type: "string", enum: ["2048*2048", "2496*1664"] } } } } },
  });
  assertEquals(facts?.ratio_field, "size");
  assertEquals(facts?.size_format, "W*H");
  assertEquals(facts?.size_values, ["2048*2048", "2496*1664"]);
});

Deno.test("a resolution enum is not a shape, so the model gets no shape field", () => {
  // "1K"/"2K" is a resolution, not a size: sending a pixel size would be refused.
  const facts = parseAtlasSchemaFacts({
    components: { schemas: { Input: { properties: { size: { type: "string", enum: ["1K", "2K"] } } } } },
  });
  assertEquals(facts?.ratio_field, null);
  assertEquals(facts?.size_values, undefined);
});

Deno.test("an aspect ratio model keeps the ratios its schema lists", () => {
  const facts = parseAtlasSchemaFacts({
    components: { schemas: { Input: { properties: { aspect_ratio: { type: "string", enum: ["auto", "1:1", "16:9"] } } } } },
  });
  assertEquals(facts?.ratio_field, "aspect_ratio");
  assertEquals(facts?.aspect_ratio_values, ["1:1", "16:9"]);
});

Deno.test("the required input image field wins over an optional one", () => {
  const facts = parseAtlasSchemaFacts({
    components: {
      schemas: {
        Input: {
          required: ["model", "image"],
          properties: { image: { type: "string" }, images: { type: "array", items: { type: "string" } } },
        },
      },
    },
  });
  assertEquals(facts?.input_image_field, "image");
  assertEquals(facts?.input_image_is_array, false);
});

Deno.test("an array input image field is recorded as one, with its limit", () => {
  const facts = parseAtlasSchemaFacts(EDIT_SCHEMA);
  assertEquals(facts?.input_image_field, "images");
  assertEquals(facts?.input_image_is_array, true);
  assertEquals(facts?.input_image_max, 10);
});

Deno.test("a schema that requires its image field says the model cannot run without one", () => {
  // EDIT_SCHEMA requires "images" and asks for at least one item: the model is
  // an edit model, and a request without an image is refused upstream AFTER it
  // was billed.
  assertEquals(parseAtlasSchemaFacts(EDIT_SCHEMA)?.input_image_required, true);
});

Deno.test("a schema that REQUIRES its image field says the model cannot run without one", () => {
  // The REQUIRED list is the only thing that says so. The field may be left
  // out of the request entirely, so the model is an edit model and a request
  // without an image is refused upstream AFTER it was billed.
  const facts = parseAtlasSchemaFacts({
    components: {
      schemas: {
        Input: {
          required: ["model", "prompt", "images"],
          properties: { images: { type: "array", items: { type: "string" } } },
        },
      },
    },
  });
  assertEquals(facts?.input_image_field, "images");
  assertEquals(facts?.input_image_required, true);
});

Deno.test("an optional image array with a minItems of one is still optional", () => {
  // minItems says an array that IS sent must not be empty. It does not say the
  // array has to be sent: the field is not in the REQUIRED list, so a
  // prompt-only request is one this model accepts.
  const facts = parseAtlasSchemaFacts({
    components: {
      schemas: {
        Input: {
          properties: { images: { type: "array", items: { type: "string" }, minItems: 1 } },
        },
      },
    },
  });
  assertEquals(facts?.input_image_field, "images");
  assertEquals(facts?.input_image_is_array, true);
  assertEquals(facts?.input_image_required, false);
});

Deno.test("a schema whose image field is optional says the model can run without one", () => {
  const facts = parseAtlasSchemaFacts({
    components: {
      schemas: {
        Input: {
          required: ["model", "prompt"],
          properties: { image: { type: "string" } },
        },
      },
    },
  });
  assertEquals(facts?.input_image_field, "image");
  assertEquals(facts?.input_image_required, false);
});

Deno.test("a model that takes no image at all does not need one", () => {
  const facts = parseAtlasSchemaFacts({
    components: { schemas: { Input: { properties: { prompt: { type: "string" } } } } },
  });
  assertEquals(facts?.input_image_required, undefined);
});

Deno.test("base64 output is recorded only when the schema declares it", () => {
  assertEquals(parseAtlasSchemaFacts(EDIT_SCHEMA)?.allows_base64_output, true);
  const without = parseAtlasSchemaFacts({
    components: { schemas: { Input: { properties: { prompt: { type: "string" } } } } },
  });
  assertEquals(without?.allows_base64_output, false);
});

Deno.test("the thinking values are recorded, and an empty list means the schema declares no such field", () => {
  // A model whose schema declares a thinking enum can be asked to skip the
  // pass, so the values it accepts are a fact of the schema. The list is
  // empty when the schema declares no such field, which is not the same as
  // a schema that was never read.
  const withThinking = parseAtlasSchemaFacts({
    components: {
      schemas: {
        Input: {
          properties: {
            prompt: { type: "string" },
            thinking: { type: "string", enum: ["enabled", "disabled"] },
          },
        },
      },
    },
  });
  assertEquals(withThinking?.thinking_values, ["enabled", "disabled"]);
  const without = parseAtlasSchemaFacts({
    components: { schemas: { Input: { properties: { prompt: { type: "string" } } } } },
  });
  assertEquals(without?.thinking_values, []);
});

Deno.test("a document without an Input schema says nothing", () => {
  assertEquals(parseAtlasSchemaFacts({}), null);
  assertEquals(parseAtlasSchemaFacts(null), null);
});

Deno.test("an edit model is recognised by its categories", () => {
  assertEquals(atlasCategoriesAreEdit(["IMAGE-TO-IMAGE"]), true);
  assertEquals(atlasCategoriesAreEdit(["TEXT-TO-IMAGE,IMAGE-TO-IMAGE"]), true);
  assertEquals(atlasCategoriesAreEdit(["TEXT-TO-IMAGE"]), false);
});

Deno.test("a schema that cannot be read is skipped, and the rest are still read", async () => {
  const seen: string[] = [];
  const fetchImpl = ((url: string) => {
    seen.push(String(url));
    if (String(url).includes("missing")) return Promise.resolve(new Response("not found", { status: 404 }));
    return Promise.resolve(new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  const facts = await readAtlasModelFacts(["a/b/text-to-image", "a/missing/text-to-image"], { fetchImpl });
  assertEquals([...facts.keys()], ["a/b/text-to-image"]);
  assertEquals(seen.length, 2);
});

Deno.test("the schema read runs a few requests at a time, not all at once", async () => {
  let running = 0;
  let peak = 0;
  const fetchImpl = (async () => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    return new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 });
  }) as unknown as typeof fetch;
  const ids = Array.from({ length: 8 }, (_, i) => `vendor/model-${i}/text-to-image`);
  await readAtlasModelFacts(ids, { fetchImpl, concurrency: 3 });
  assertEquals(peak <= 3, true);
});

Deno.test("the schema read stops when its budget is spent", async () => {
  let asked = 0;
  const fetchImpl = (async () => {
    asked++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 });
  }) as unknown as typeof fetch;
  const ids = Array.from({ length: 40 }, (_, i) => `vendor/model-${i}/text-to-image`);
  await readAtlasModelFacts(ids, { fetchImpl, concurrency: 2, budgetMs: 1 });
  assertEquals(asked < 40, true);
});

// ── Adversarial: a schema that cannot be read, and a schema that says nothing useful ──

Deno.test("adversarial: a schema that times out is skipped, and the other models are still read", async () => {
  // A schema host that accepts the connection and then stalls must not hold the
  // sync: the request carries its own timeout, so the model is dropped and the
  // rest of the catalogue is still read.
  const fetchImpl = ((url: string, init?: RequestInit) => {
    if (!String(url).includes("slow")) {
      return Promise.resolve(new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 }));
    }
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => reject(new DOMException("The operation was aborted.", "TimeoutError"));
      if (!signal) return;
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
  }) as unknown as typeof fetch;
  const facts = await readAtlasModelFacts(["a/slow/text-to-image", "a/fast/text-to-image"], {
    fetchImpl,
    timeoutMs: 30,
  });
  assertEquals([...facts.keys()], ["a/fast/text-to-image"]);
});

Deno.test("adversarial: a schema that answers with broken JSON is skipped, not fatal", async () => {
  const fetchImpl = ((url: string) => {
    if (String(url).includes("broken")) {
      return Promise.resolve(new Response("<html>not json at all</html>", { status: 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  const facts = await readAtlasModelFacts(["a/broken/text-to-image", "a/ok/text-to-image"], { fetchImpl });
  assertEquals([...facts.keys()], ["a/ok/text-to-image"]);
});

Deno.test("adversarial: a schema that declares fields we do not know says so, and nothing is invented", () => {
  // A schema we do not understand must not be turned into a shape field or an
  // input-image field: sending a field the model does not declare is refused
  // by the provider.
  const facts = parseAtlasSchemaFacts({
    components: {
      schemas: {
        Input: {
          properties: {
            width: { type: "integer" },
            height: { type: "integer" },
            resolution: { type: "string", enum: ["1K", "2K"] },
            guidance: { type: "number" },
          },
        },
      },
    },
  });
  assertEquals(facts?.ratio_field, null);
  assertEquals(facts?.input_image_field, undefined);
  assertEquals(facts?.allows_base64_output, false);
});

Deno.test("adversarial: a schema whose properties are not an object says nothing", () => {
  assertEquals(parseAtlasSchemaFacts({ components: { schemas: { Input: { properties: [] } } } }), null);
  assertEquals(parseAtlasSchemaFacts({ components: { schemas: { Input: {} } } }), null);
  assertEquals(parseAtlasSchemaFacts({ components: { schemas: { Input: "nope" } } }), null);
});

Deno.test("adversarial: the schema is fetched as a public document: no credential, and no redirect", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = ((url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    return Promise.resolve(new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 }));
  }) as unknown as typeof fetch;
  await readAtlasModelFacts(["a/b/text-to-image"], { fetchImpl });
  assertEquals(seen.length, 1);
  // A redirect could carry the request to another host, so it is refused.
  assertEquals(seen[0].init.redirect, "error");
  const headers = new Headers(seen[0].init.headers as HeadersInit | undefined);
  assertEquals(headers.get("authorization"), null);
  assertEquals(headers.get("x-api-key"), null);
});

Deno.test("adversarial: no models means no schema request at all", async () => {
  let asked = 0;
  const fetchImpl = (async () => {
    asked++;
    return new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 });
  }) as unknown as typeof fetch;
  const facts = await readAtlasModelFacts([], { fetchImpl });
  assertEquals(asked, 0);
  assertEquals(facts.size, 0);
});

Deno.test("adversarial: a cancelled sync stops the schema reads", async () => {
  const controller = new AbortController();
  controller.abort();
  const fetchImpl = ((_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const fail = () => reject(new DOMException("aborted", "AbortError"));
      if (!signal) return;
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
  }) as unknown as typeof fetch;
  const facts = await readAtlasModelFacts(["a/b/text-to-image"], { fetchImpl, signal: controller.signal });
  assertEquals(facts.size, 0);
});

Deno.test("adversarial: a schema that answers with a 404 is skipped and leaves no half-written fact", async () => {
  const fetchImpl = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
  const facts = await readAtlasModelFacts(["a/b/text-to-image"], { fetchImpl });
  assertEquals(facts.size, 0);
});

Deno.test("a schema URL is only read when it points at the schema host", () => {
  assertEquals(
    atlasSchemaUrlOrNull("https://static.atlascloud.ai/model/schema/a-b.json"),
    "https://static.atlascloud.ai/model/schema/a-b.json",
  );
  // A document somewhere else is never fetched, however it is spelled.
  for (const url of [
    "https://evil.example/model/schema/a-b.json",
    "https://static.atlascloud.ai.evil.example/a.json",
    "http://static.atlascloud.ai/model/schema/a-b.json",
    "",
    null,
    42,
  ]) {
    assertEquals(atlasSchemaUrlOrNull(url), null, String(url));
  }
});

Deno.test("the schema read's own budget stays below the caller's deadline", () => {
  // The health check gives the read 13 seconds and the admin sync about 25.
  // The read must be well inside the shortest of them.
  assertEquals(ATLAS_SCHEMA_BUDGET_MS < 10_000, true);
});

Deno.test("adversarial: a slow catalogue is read inside the caller's deadline, and what was read is returned", async () => {
  // The caller aborts after 13 seconds. The read must be back long before
  // that, with the facts it managed to read: the next sync reads the rest, so
  // the sync converges instead of losing a whole catalogue.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 13_000);
  const ids = Array.from({ length: 60 }, (_, i) => `vendor/model-${i}/text-to-image`);
  const fetchImpl = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return new Response(JSON.stringify(EDIT_SCHEMA), { status: 200 });
  }) as unknown as typeof fetch;
  const started = Date.now();
  try {
    const facts = await readAtlasModelFacts(ids, { fetchImpl, signal: controller.signal, budgetMs: 200, concurrency: 2 });
    const elapsed = Date.now() - started;
    assertEquals(elapsed < 13_000, true);
    // The read was cut short, and what it read is still there.
    assertEquals(facts.size > 0, true);
    assertEquals(facts.size < ids.length, true);
  } finally {
    clearTimeout(timer);
  }
});

Deno.test("adversarial: one schema request never outlives the budget", async () => {
  // A request that would run past the budget is cut short with it, so the
  // read as a whole stays inside the time the caller waits.
  let asked = 0;
  const fetchImpl = ((_url: string, init?: RequestInit) => {
    asked++;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => reject(new DOMException("aborted", "TimeoutError"));
      if (!signal) return;
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
  }) as unknown as typeof fetch;
  const facts = await readAtlasModelFacts(["a/slow/text-to-image"], { fetchImpl, budgetMs: 60, timeoutMs: 60_000 });
  assertEquals(facts.size, 0);
  assertEquals(asked, 1);
});
