// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  atlasCategoriesAreEdit, atlasSchemaUrl, parseAtlasSchemaFacts, readAtlasModelFacts,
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

Deno.test("base64 output is recorded only when the schema declares it", () => {
  assertEquals(parseAtlasSchemaFacts(EDIT_SCHEMA)?.allows_base64_output, true);
  const without = parseAtlasSchemaFacts({
    components: { schemas: { Input: { properties: { prompt: { type: "string" } } } } },
  });
  assertEquals(without?.allows_base64_output, false);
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
