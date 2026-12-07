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

/**
 * The size each ratio resolves to for Seedream.
 *
 * The model's schema bills by the pixel count: up to 2.61M pixels is the
 * 1.5K tier, and above it the model bills at the 2K tier and takes much
 * longer, which is how a Seedream request came to time out on the gateway
 * (live test on 2026-12-07).
 *
 * The tier is a preference, not a cap. A ratio the 1.5K tier holds stays
 * there, and a ratio it does not hold is asked for in the 2K tier rather
 * than answered with a shape of another ratio: 3:2 is 2496*1664, 2:3 is
 * 1664*2496 and 21:9 is 3136*1344, all of them the exact shape of the
 * ratio that was asked for. The 1.5K tier's own 3:4 and 4:3 shapes stay
 * within two percent of the ratio, so they answer 3:4 and 4:3.
 */
const SEEDREAM_SIZES: Record<string, string> = {
  "1:1": "1536*1536",
  "3:2": "2496*1664",
  "2:3": "1664*2496",
  "3:4": "1328*1776",
  "4:3": "1776*1328",
  "4:5": "1776*2368",
  "5:4": "2368*1776",
  "9:16": "1152*2048",
  "16:9": "2048*1152",
  "21:9": "3136*1344",
};

/** Every size the Seedream schema lists, in the order it lists them. */
const SEEDREAM_ALL_SIZES = [
  "2048*2048",
  "2368*1776",
  "1776*2368",
  "2816*1584",
  "1584*2816",
  "2496*1664",
  "1664*2496",
  "3136*1344",
  "1024*1024",
  "1536*1536",
  "1776*1328",
  "1328*1776",
  "2048*1152",
  "1152*2048",
];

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
  // 2026-12-06). Its thinking pass is skipped on the way, because that
  // pass is where the time goes (live test on 2026-12-07).
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    const body = buildAtlasModelBody(SEEDREAM, ratio);
    assertEquals(body, { size: SEEDREAM_SIZES[ratio], thinking: "disabled" }, ratio);
  }
});

// ── The thinking pass ──────────────────────────────────────────────────────

Deno.test("seedream is asked to skip its thinking pass on every request", () => {
  // The pass is where the time goes for a text-to-image call: Seedream timed
  // out on the gateway with it on (live test on 2026-12-07). The request
  // therefore always asks for it to be off, whatever shape it carries.
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    assertEquals(buildAtlasModelBody(SEEDREAM, ratio).thinking, "disabled", ratio);
  }
  assertEquals(buildAtlasModelBody(SEEDREAM, undefined).thinking, "disabled");
});

Deno.test("a model on the fast list is asked to skip its thinking pass", () => {
  // The fast list is small on purpose: skipping the pass is a statement about
  // one model's own latency, so only a model that was measured that way is
  // asked for it. A model added later keeps its own default.
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: SEEDREAM_ALL_SIZES,
    size_format: "W*H",
    thinking_values: ["enabled", "disabled"],
  };
  assertEquals(buildAtlasModelBody(SEEDREAM, "16:9", facts), {
    size: "2048*1152",
    thinking: "disabled",
  });
});

Deno.test("a model that is not on the fast list is asked for no thinking field", () => {
  // Its schema declares the value, but the model was never measured, so the
  // request leaves the model's own default alone.
  const facts: AtlasModelFacts = {
    ratio_field: "aspect_ratio",
    aspect_ratio_values: ["1:1", "16:9"],
    thinking_values: ["enabled", "disabled"],
  };
  assertEquals(buildAtlasModelBody("some-vendor/some-model/text-to-image", "16:9", facts), {
    aspect_ratio: "16:9",
  });
});

Deno.test("an edit is asked for no thinking field, so the model keeps its default", () => {
  // The pass is where a text-to-image call spends its time; an edit is barely
  // faster without it, so it keeps the default the provider applies.
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: SEEDREAM_ALL_SIZES,
    size_format: "W*H",
    thinking_values: ["enabled", "disabled"],
  };
  assertEquals(buildAtlasModelBody(SEEDREAM, "16:9", facts, { editing: true }), {
    size: "2048*1152",
  });
});

Deno.test("a schema whose thinking enum holds no disabled value gets no thinking field", () => {
  // The schema was read and says which values it takes, so the request
  // carries nothing: a value the model does not accept is refused.
  const facts: AtlasModelFacts = {
    ratio_field: "aspect_ratio",
    aspect_ratio_values: ["1:1", "16:9"],
    thinking_values: ["enabled"],
  };
  assertEquals(buildAtlasModelBody("some-vendor/some-model/text-to-image", "16:9", facts), {
    aspect_ratio: "16:9",
  });
});

Deno.test("a schema that declares no thinking field gets no thinking field", () => {
  // The schema was read and declares no such field, which is not the same
  // as a schema that was never read: a field the model does not declare is
  // refused by the provider.
  const facts: AtlasModelFacts = {
    ratio_field: "aspect_ratio",
    aspect_ratio_values: ["1:1", "16:9"],
    thinking_values: [],
  };
  assertEquals(buildAtlasModelBody("some-vendor/some-model/text-to-image", "16:9", facts), {
    aspect_ratio: "16:9",
  });
});

Deno.test("a model that declares no thinking field of its own is asked for none", () => {
  // None of these models declares the field, so the request must not carry
  // it for them.
  for (const model of [GPT_IMAGE_2, NANO_BANANA_2, NANO_BANANA_PRO, FLUX_2_PRO, "some-vendor/some-model/text-to-image"]) {
    for (const ratio of ATLAS_ASPECT_RATIOS) {
      assertEquals(buildAtlasModelBody(model, ratio).thinking, undefined, model);
    }
  }
});

Deno.test("a row whose schema was never read falls back to the per-model table", () => {
  // A row synced before the facts existed carries no facts at all, so the
  // table answers for it: Seedream still runs without the pass.
  const old: AtlasModelFacts = { ratio_field: "size", size_values: ["1536*1536"], size_format: "W*H" };
  assertEquals(buildAtlasModelBody(SEEDREAM, "1:1", old).thinking, "disabled");
  assertEquals(buildAtlasModelBody(SEEDREAM, "1:1").thinking, "disabled");
});

// ── The size tier ──────────────────────────────────────────────────────────

Deno.test("seedream answers every ratio with the shape that was asked for", () => {
  // The fidelity the request path owes the user: the picture that comes back
  // has the ratio that was asked for, or the closest shape the model has.
  // The 1.5K tier is a preference, not a cap, so a ratio the tier does not
  // hold is asked for in the 2K tier rather than answered with another shape.
  const ratioOf = (size: string): number => {
    const [width, height] = size.split("*").map(Number);
    return width / height;
  };
  const requested = (ratio: string): number => {
    const [width, height] = ratio.split(":").map(Number);
    return width / height;
  };
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    const target = requested(ratio);
    const size = buildAtlasModelBody(SEEDREAM, ratio).size ?? "";
    const chosen = ratioOf(size);
    // The closest shape the model has at all: the one the request must not
    // do better than.
    let nearest = Infinity;
    for (const candidate of SEEDREAM_ALL_SIZES) {
      nearest = Math.min(nearest, Math.abs(Math.log(ratioOf(candidate) / target)));
    }
    const distance = Math.abs(Math.log(chosen / target));
    // Within two percent of the ratio that was asked for, or within two
    // percent of the closest shape the model has.
    const withinTwoPercent = distance <= Math.log(1.02);
    const atTheNearest = Math.abs(Math.log(chosen / target)) <= nearest + Math.log(1.02);
    assertEquals(withinTwoPercent || atTheNearest, true, `${ratio} ${size}`);
  }
});

Deno.test("seedream keeps the 1.5K tier for the ratios the tier holds", () => {
  // The tier is the cheap one, so a request stays in it whenever the tier
  // holds the shape that was asked for.
  for (const ratio of ["1:1", "3:4", "4:3", "9:16", "16:9"]) {
    const size = buildAtlasModelBody(SEEDREAM, ratio).size ?? "";
    const [width, height] = size.split("*").map(Number);
    assertEquals(Math.max(width, height) <= 2048, true, `${ratio} ${size}`);
    assertEquals(width * height <= 2_610_000, true, `${ratio} ${size}`);
  }
});

Deno.test("the tier preference holds over the sizes a sync stored", () => {
  // A sync stores the model's own size list, which holds the 2K shapes too.
  // The tier is a preference of ours rather than of the schema, so it holds
  // over the synced list as well: a sync must not move the request to a
  // shape of another ratio.
  const facts: AtlasModelFacts = {
    ratio_field: "size",
    size_values: [
      "2048*2048",
      "2368*1776",
      "1776*2368",
      "2816*1584",
      "1584*2816",
      "2496*1664",
      "1664*2496",
      "3136*1344",
      "1024*1024",
      "1536*1536",
      "1776*1328",
      "1328*1776",
      "2048*1152",
      "1152*2048",
    ],
    size_format: "W*H",
  };
  for (const ratio of ATLAS_ASPECT_RATIOS) {
    assertEquals(buildAtlasModelBody(SEEDREAM, ratio, facts).size, SEEDREAM_SIZES[ratio], ratio);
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
      const body = buildAtlasModelBody(model, ratio);
      assertEquals(body.size, undefined, `${model} ${ratio}`);
      assertEquals(body.aspect_ratio, undefined, `${model} ${ratio}`);
      // The thinking switch is not a shape, so it stays: a model whose
      // schema declares the field is still asked to skip its pass.
      assertEquals(body.thinking, model === SEEDREAM ? "disabled" : undefined, `${model} ${ratio}`);
    }
  }
});

Deno.test("a request with no ratio at all carries no shape", () => {
  for (const model of [GPT_IMAGE_2, SEEDREAM, NANO_BANANA_2, "some-vendor/some-model/text-to-image"]) {
    const body = buildAtlasModelBody(model, undefined);
    assertEquals(body.size, undefined, model);
    assertEquals(body.aspect_ratio, undefined, model);
    // The thinking switch is not a shape, so it survives a request that
    // names no ratio.
    assertEquals(body.thinking, model === SEEDREAM ? "disabled" : undefined, model);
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
