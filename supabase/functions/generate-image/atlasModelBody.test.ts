// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { ATLAS_ASPECT_RATIOS, buildAtlasModelBody } from "./atlasModelBody.ts";

const GPT_IMAGE_2 = "openai/gpt-image-2/text-to-image";
const SEEDREAM = "bytedance/seedream-v5.0-pro/text-to-image";
const NANO_BANANA_2 = "google/nano-banana-2/text-to-image";
const NANO_BANANA_PRO = "google/nano-banana-pro/text-to-image";
const FLUX_2_PRO = "black-forest-labs/flux-2-pro/text-to-image";

/**
 * The size each ratio resolves to, per model.
 *
 * The expectations are the ones the live models answered on 2026-12-06: a
 * model that takes a size only accepts the sizes its schema lists, and the
 * chosen one is the closest shape it has.
 */
const GPT_IMAGE_2_SIZES: Record<string, string> = {
  "1:1": "1024x1024",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
  "3:4": "1024x1536",
  "4:3": "1536x1024",
  "4:5": "1024x1536",
  "5:4": "1536x1024",
  "9:16": "1152x2048",
  "16:9": "2048x1152",
  "21:9": "2048x1152",
};

const SEEDREAM_SIZES: Record<string, string> = {
  "1:1": "1536*1536",
  "3:2": "2496*1664",
  "2:3": "1664*2496",
  "3:4": "1776*2368",
  "4:3": "2368*1776",
  "4:5": "1776*2368",
  "5:4": "2368*1776",
  "9:16": "1152*2048",
  "16:9": "2048*1152",
  "21:9": "3136*1344",
};

Deno.test("gpt-image-2 gets a size for every ratio, and never an aspect ratio", () => {
  // gpt-image-2 refused "aspect_ratio" outright ("Unknown parameter:
  // aspect_ratio", live test on 2026-12-06), so the shape travels as a size.
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    const body = buildAtlasModelBody(GPT_IMAGE_2, ratio);
    assertEquals(body, { size: GPT_IMAGE_2_SIZES[ratio] }, ratio);
  }
});

Deno.test("seedream gets a size for every ratio, and never an aspect ratio", () => {
  // Seedream has no aspect_ratio either: it takes a size written with an
  // asterisk, and its output comes from a Volcengine host (live test on
  // 2026-12-06).
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    const body = buildAtlasModelBody(SEEDREAM, ratio);
    assertEquals(body, { size: SEEDREAM_SIZES[ratio] }, ratio);
  }
});

Deno.test("a model that takes a size never gets an aspect ratio as well", () => {
  for (const model of [GPT_IMAGE_2, SEEDREAM]) {
    for (const ratio of ATLAS_ASPECT_RATIOS) {
      const body = buildAtlasModelBody(model, ratio);
      assertEquals(body.aspect_ratio, undefined, model);
      assertEquals(typeof body.size, "string", model);
    }
  }
});

Deno.test("the aspect-ratio models keep the aspect ratio and get no size", () => {
  for (const model of [NANO_BANANA_2, NANO_BANANA_PRO, FLUX_2_PRO]) {
    for (const ratio of ATLAS_ASPECT_RATIOS) {
      assertEquals(buildAtlasModelBody(model, ratio), { aspect_ratio: ratio }, model);
    }
  }
});

Deno.test("a model we do not know keeps the aspect ratio it always had", () => {
  // A model added later is asked for an aspect ratio, the way it was before
  // the size models were split out.
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    assertEquals(buildAtlasModelBody("some-vendor/some-model/text-to-image", ratio), { aspect_ratio: ratio }, ratio);
  }
});

Deno.test("a ratio we do not offer is left out, so the provider's own default applies", () => {
  for (const model of [GPT_IMAGE_2, SEEDREAM, NANO_BANANA_2]) {
    for (const ratio of ["2:1", "free", "", "16:10", "1:1 "]) {
      assertEquals(buildAtlasModelBody(model, ratio), {}, `${model} ${ratio}`);
    }
  }
});

Deno.test("a request with no ratio at all carries no shape", () => {
  for (const model of [GPT_IMAGE_2, SEEDREAM, NANO_BANANA_2, "some-vendor/some-model/text-to-image"]) {
    assertEquals(buildAtlasModelBody(model, undefined), {}, model);
  }
});

Deno.test("a size model and an aspect-ratio model never both answer a ratio", () => {
  // The failure this guards: sending aspect_ratio to a model that only takes a
  // size is refused, so the two shapes must stay apart.
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    const size = buildAtlasModelBody(GPT_IMAGE_2, ratio);
    const shape = buildAtlasModelBody(NANO_BANANA_2, ratio);
    assertEquals(Object.keys(size).join(","), "size", ratio);
    assertEquals(Object.keys(shape).join(","), "aspect_ratio", ratio);
  }
});
