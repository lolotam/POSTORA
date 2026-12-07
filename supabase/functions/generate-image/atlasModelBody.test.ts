// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { ATLAS_ASPECT_RATIOS, buildAtlasModelBody } from "./atlasModelBody.ts";
import type { AtlasModelFacts } from "../_shared/atlasCloudCatalogue.ts";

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

Deno.test("the stored facts decide the shape, not the model id", () => {
  // gpt-image-2's own schema: it takes a size, and the sizes are its own.
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: ["1024x1024", "1536x1024", "1024x1536", "2048x1152", "1152x2048"],
    size_format: "WxH",
  };
  assertEquals(buildAtlasModelBody(GPT_IMAGE_2, "16:9", facts), { size: "2048x1152" });
  assertEquals(buildAtlasModelBody(GPT_IMAGE_2, "1:1", facts), { size: "1024x1024" });
  // The model id says nothing any more: another model with the same facts
  // answers the same way.
  assertEquals(buildAtlasModelBody("some-vendor/some-model/text-to-image", "16:9", facts), { size: "2048x1152" });
});

Deno.test("a stored aspect ratio that the model does not offer falls back to the closest one", () => {
  const facts: AtlasModelFacts = {
    ratio_field: "aspect_ratio",
    aspect_ratio_values: ["1:1", "16:9", "9:16"],
  };
  assertEquals(buildAtlasModelBody("any/model", "4:5", facts), { aspect_ratio: "1:1" });
  assertEquals(buildAtlasModelBody("any/model", "16:9", facts), { aspect_ratio: "16:9" });
});

Deno.test("a model whose schema declares no shape field gets no shape at all", () => {
  // Sending a field the model does not declare is refused by the provider.
  const facts: AtlasModelFacts = { ratio_field: null };
  assertEquals(buildAtlasModelBody(GPT_IMAGE_2, "16:9", facts), {});
  assertEquals(buildAtlasModelBody(NANO_BANANA_2, "16:9", facts), {});
});

Deno.test("a size model with the facts never answers with an aspect ratio", () => {
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: ["2048*2048", "2496*1664", "1664*2496"],
    size_format: "W*H",
  };
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    const body = buildAtlasModelBody(SEEDREAM, ratio, facts);
    assertEquals(body.aspect_ratio, undefined, ratio);
    assertEquals(typeof body.size, "string", ratio);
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

Deno.test("the model's own size limits still apply to the sizes a sync stored", () => {
  // gpt-image-2's schema lists sizes outside the band the platform works
  // with: the 768-wide shapes and everything above 2048px. A sync must not
  // lower the resolution we ask for, nor move the request to a costlier
  // size, so the limits hold over the synced list too.
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: [
      "1024x1024",
      "1024x768",
      "768x1024",
      "1024x1536",
      "1536x1024",
      "2048x2048",
      "2048x1152",
      "1152x2048",
      "2560x1088",
      "1088x2560",
      "2880x2160",
      "2160x2880",
      "3840x2160",
      "2160x3840",
    ],
    size_format: "WxH",
  };
  // 4:3 is answered by the 1536x1024 shape, not by the 2880x2160 one the
  // synced list holds.
  assertEquals(buildAtlasModelBody(GPT_IMAGE_2, "4:3", facts), { size: "1536x1024" });
  // 21:9 is answered by the 2048x1152 shape, not by the 2560x1088 one.
  assertEquals(buildAtlasModelBody(GPT_IMAGE_2, "21:9", facts), { size: "2048x1152" });
});

Deno.test("a model with no limits of its own uses the synced sizes as they are", () => {
  // A model that has no entry in the table has no band, so the schema's own
  // list decides: the closest shape it holds is the one asked for.
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: ["1024x1024", "2560x1088", "2880x2160"],
    size_format: "WxH",
  };
  assertEquals(buildAtlasModelBody("some-vendor/some-model/text-to-image", "21:9", facts), {
    size: "2560x1088",
  });
  assertEquals(buildAtlasModelBody("some-vendor/some-model/text-to-image", "4:3", facts), {
    size: "2880x2160",
  });
});

// ── Adversarial: stored facts that are wrong, empty or unknown ──

Deno.test("adversarial: a stored fact with no values at all asks for no shape", () => {
  // A schema that declares the field but lists no values says nothing about
  // which value to send, so the request must carry no shape field rather than
  // one the provider would refuse.
  const noValues: AtlasModelFacts = { ratio_field: "aspect_ratio" };
  assertEquals(buildAtlasModelBody("any/model", "16:9", noValues), {});
  const noSizes: AtlasModelFacts = { ratio_field: "size" };
  assertEquals(buildAtlasModelBody("any/model", "16:9", noSizes), {});
});

Deno.test("adversarial: a stored fact whose field name we do not know asks for no shape", () => {
  // The facts come from a schema we do not control. An unknown field name must
  // not be turned into a shape field: sending a field the model does not
  // declare is refused by the provider.
  const unknown = { ratio_field: "width" } as unknown as AtlasModelFacts;
  assertEquals(buildAtlasModelBody("any/model", "16:9", unknown), {});
  const empty = {} as unknown as AtlasModelFacts;
  assertEquals(buildAtlasModelBody("any/model", "16:9", empty), {});
});

Deno.test("adversarial: an aspect ratio the stored values only list as a keyword is not sent", () => {
  // "auto" is not a ratio: the value list was filtered when the schema was
  // read, and a stored list that still holds it must not be matched.
  const facts: AtlasModelFacts = { ratio_field: "aspect_ratio", aspect_ratio_values: ["auto", "16:9"] };
  assertEquals(buildAtlasModelBody("any/model", "4:5", facts), { aspect_ratio: "16:9" });
  assertEquals(buildAtlasModelBody("any/model", "16:9", facts), { aspect_ratio: "16:9" });
});

Deno.test("adversarial: the shape field the facts declare wins over the one the model id suggests", () => {
  // gpt-image-2 takes a size, but a stored fact that says "aspect_ratio" is the
  // model's own schema and wins. The two shapes must never be mixed.
  const facts: AtlasModelFacts = { ratio_field: "aspect_ratio", aspect_ratio_values: ["1:1", "16:9"] };
  const body = buildAtlasModelBody(GPT_IMAGE_2, "16:9", facts);
  assertEquals(body.aspect_ratio, "16:9");
  assertEquals(body.size, undefined);
});

Deno.test("adversarial: a stored size whose format disagrees with its values still yields the model's own value", () => {
  // A wrong format must not rewrite the size into something the model never
  // declared: the value is read from the value itself, so the size that comes
  // out is the schema's own, and the one that matches the ratio.
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: ["2048*2048", "2496*1664"],
    size_format: "WxH",
  };
  const body = buildAtlasModelBody(SEEDREAM, "16:9", facts);
  assertEquals(body.size, "2496*1664");
  assertEquals(body.aspect_ratio, undefined);
});

Deno.test("adversarial: a ratio we do not offer is left out even when the facts are known", () => {
  const facts: AtlasModelFacts = { ratio_field: "aspect_ratio", aspect_ratio_values: ["1:1", "16:9"] };
  for (const ratio of ["2:1", "", "16:10", "1:1 "]) {
    assertEquals(buildAtlasModelBody("any/model", ratio, facts), {}, ratio);
  }
});

Deno.test("adversarial: facts never produce both a size and an aspect ratio", () => {
  const shapes: AtlasModelFacts[] = [
    { ratio_field: "size", size_values: ["1024x1024"], size_format: "WxH" },
    { ratio_field: "aspect_ratio", aspect_ratio_values: ["1:1"] },
    { ratio_field: null },
  ];
  for (const facts of shapes) {
    for (const ratio of ATLAS_ASPECT_RATIOS) {
      const body = buildAtlasModelBody("any/model", ratio, facts);
      assertEquals(Object.keys(body).length <= 1, true, ratio);
      assertEquals(Object.keys(body).includes("size") && Object.keys(body).includes("aspect_ratio"), false, ratio);
    }
  }
});
