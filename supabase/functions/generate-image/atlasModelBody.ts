/**
 * The shape of an AtlasCloud image request: the aspect ratio, or the pixel
 * size, the model was asked for, and whether its thinking pass is skipped.
 *
 * AtlasCloud has no single shape contract. Some models take an `aspect_ratio`
 * ("16:9") and some take a `size` ("1024x1024"), and a model refuses the field
 * it does not declare ("Unknown parameter: aspect_ratio" for gpt-image-2, live
 * test on 2026-12-06). The shape is therefore looked up per model id here, and
 * the request carries exactly the field that model takes.
 *
 * The thinking pass is the same problem one field over. A model whose schema
 * declares a `thinking` field can be asked to skip it, and for a
 * text-to-image call that pass is where the time goes: Seedream timed out on
 * the gateway with it on (live test on 2026-12-07). A model that does not
 * declare the field refuses it, so it is only ever sent to a model that
 * declares it.
 *
 * The module is pure: it turns a requested aspect ratio into the fields the
 * model understands, and touches nothing else.
 */

/** The aspect ratios Postora offers, and the only ones a model is asked for. */
export const ATLAS_ASPECT_RATIOS = [
  "1:1",
  "3:2",
  "2:3",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
] as const;

import type { AtlasModelFacts } from "../_shared/atlasCloudCatalogue.ts";

/**
 * The shape fields of an AtlasCloud image request.
 *
 * At most one of the two shape fields is set: a model takes either an aspect
 * ratio or a pixel size, never both.
 *
 * The thinking field is not a shape: it is a separate switch, and a model
 * that does not declare it must never receive it.
 */
export interface AtlasModelBody {
  aspect_ratio?: string;
  size?: string;
  /**
   * Whether the model's thinking pass runs, when its schema declares one.
   *
   * "disabled" skips the pass, which is what makes a text-to-image call
   * finish inside the request budget.
   */
  thinking?: string;
}

interface AtlasSizeModel {
  /**
   * Every size the model's schema accepts.
   *
   * Each value carries its own separator ("1024x1024" or "1024*1024"), so
   * nothing has to know which format a model writes its sizes in.
   */
  sizes: readonly string[];
  /** Sizes below this on the short side are not asked for. */
  minShortSide?: number;
  /**
   * Sizes above this on the long side are not asked for: they cost more, and
   * the shapes inside the band already cover every ratio we offer.
   */
  maxLongSide?: number;
  /**
   * Sizes with more pixels than this are not asked for.
   *
   * A model whose schema bills by the pixel count has a tier above this one,
   * and the tier below it is faster.
   */
  maxPixels?: number;
}

/**
 * OpenAI GPT Image 2 on AtlasCloud.
 *
 * The sizes are the ones the model's schema lists (live test on 2026-12-06):
 * https://static.atlascloud.ai/model/schema/openai-gpt-image-2-text-to-image.json
 *
 * Two groups of that list are kept out of the choice. The 768-wide shapes
 * (1024x768, 768x1024) are below the resolution the platform works with, and
 * the shapes above 2048px cost more than the ones we ask for. What is left is
 * the band 1024..2048, which still holds a size for every ratio we offer.
 */
const GPT_IMAGE_2: AtlasSizeModel = {
  sizes: [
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
  minShortSide: 1024,
  maxLongSide: 2048,
};

/**
 * ByteDance Seedream 5.0 Pro on AtlasCloud.
 *
 * The sizes are the ones the model's schema lists (live test on 2026-12-06):
 * https://static.atlascloud.ai/model/schema/bytedance-seedream-v5.0-pro-text-to-image.json
 *
 * This is the model's own set of resolutions. It carries a shape for every
 * ratio we offer, so the size asked for is the one that matches the ratio
 * rather than a smaller near-match.
 *
 * The two limits keep the request in the 1.5K tier, which is the tier that
 * bills at up to 2.61M pixels. Above it the model bills at the 2K tier and
 * takes much longer, which is how a Seedream request came to time out on the
 * gateway (live test on 2026-12-07). Inside the tier every ratio we offer
 * still has a shape: 1536*1536 is 1:1, 1776*1328 is 4:3, 1328*1776 is 3:4,
 * 2048*1152 is 16:9 and 1152*2048 is 9:16. The shapes of the 2K tier stay
 * in the list on purpose: the limits, not the list, decide what is asked
 * for, and the limits hold over the sizes a sync stores as well.
 */
const SEEDREAM: AtlasSizeModel = {
  sizes: [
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
  maxLongSide: 2048,
  maxPixels: 2_610_000,
};

/**
 * The thinking value a model is asked for when its schema was never read.
 *
 * A row whose schema could not be read carries no facts, so the request has
 * nothing to decide with. The models listed here are the ones whose own
 * schema document was checked, and whose value is therefore known.
 */
const THINKING_MODELS: Record<string, string> = {
  "bytedance/seedream-v5.0-pro/text-to-image": "disabled",
};

/**
 * The models that take a size instead of an aspect ratio.
 *
 * Every other model takes an aspect ratio: the Google Nano Banana models and
 * FLUX 2 Pro (live test on 2026-12-06), and any model id that is not listed
 * here, so a model added later keeps the behaviour the request already had.
 */
const SIZE_MODELS: Record<string, AtlasSizeModel> = {
  "openai/gpt-image-2/text-to-image": GPT_IMAGE_2,
  "bytedance/seedream-v5.0-pro/text-to-image": SEEDREAM,
};

/** One size of a model, read apart from the string it is written in. */
interface Size {
  text: string;
  width: number;
  height: number;
  /** width / height */
  ratio: number;
  /** the longer of the two sides */
  long: number;
  /** width * height */
  area: number;
}

/**
 * The long side of the size we settle on when two sizes share a shape.
 *
 * 1536 is the resolution the platform works with, so a shape asked for twice
 * comes out the same size every time.
 */
const REFERENCE_LONG_SIDE = 1536;

/** Two ratios this close count as the same shape. */
const RATIO_EPSILON = 1e-9;

/**
 * A pixel size written as "1024x1024" or "2048*2048".
 *
 * Both sides must be a positive number, and the separator is read from the
 * value itself: a stored format that disagrees with the value must not turn
 * the size into something the model never declared.
 */
const SIZE_PATTERN = /^(\d+)[xX*](\d+)$/;

function readSize(text: string): Size | null {
  const match = SIZE_PATTERN.exec(text);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0) || !(height > 0)) return null;
  return {
    text,
    width,
    height,
    ratio: width / height,
    long: Math.max(width, height),
    area: width * height,
  };
}

/**
 * Which of two sizes is the better answer for a requested ratio.
 *
 * The shape comes first: the size whose ratio is closest to the requested one
 * wins. The distance is measured in logarithms, so a portrait and its
 * landscape mirror are the same distance away and end up as mirrors of each
 * other.
 *
 * Two sizes of the same shape are then separated by the long side (the one
 * closest to 1536 wins) and finally by the area (the smaller one wins), so the
 * choice never depends on the order of the list.
 */
function compareSizes(a: Size, b: Size, target: number): number {
  const scoreA = Math.abs(Math.log(a.ratio / target));
  const scoreB = Math.abs(Math.log(b.ratio / target));
  if (Math.abs(scoreA - scoreB) > RATIO_EPSILON) return scoreA - scoreB;
  const longA = Math.abs(a.long - REFERENCE_LONG_SIDE);
  const longB = Math.abs(b.long - REFERENCE_LONG_SIDE);
  if (longA !== longB) return longA - longB;
  return a.area - b.area;
}

/**
 * The resolution limits of a model, when the per-model table defines them.
 *
 * The table holds the band the platform works with: the short side below
 * which the resolution is too low, the long side above which the size costs
 * more than we pay for, and the pixel count above which the model bills at
 * its next tier.
 *
 * A sync stores the model's own size list, and that list holds sizes we never
 * ask for (a 768-wide shape, a 4K one). The limits are applied to the synced
 * list as well, so a sync can neither lower the resolution we ask for nor
 * move the request to a costlier size. A model with no table entry has no
 * limits of its own, so its schema list is used as it is.
 */
function sizeLimits(modelId: string): { minShortSide?: number; maxLongSide?: number; maxPixels?: number } {
  const entry = SIZE_MODELS[modelId];
  return {
    minShortSide: entry?.minShortSide,
    maxLongSide: entry?.maxLongSide,
    maxPixels: entry?.maxPixels,
  };
}

/** The size of the model that matches the requested ratio best. */
function sizeForRatio(model: AtlasSizeModel, ratio: string): string {
  const [width, height] = ratio.split(":").map(Number);
  const target = width / height;
  let best: Size | null = null;
  // The smallest size the model offers, kept for the case where the limits
  // leave nothing to choose from.
  let smallest: Size | null = null;
  for (const text of model.sizes) {
    const size = readSize(text);
    // A size that is not a size at all cannot be compared, so it is not asked
    // for either.
    if (!size) continue;
    if (!smallest || size.area < smallest.area) smallest = size;
    if (model.minShortSide !== undefined && Math.min(size.width, size.height) < model.minShortSide) continue;
    if (model.maxLongSide !== undefined && size.long > model.maxLongSide) continue;
    if (model.maxPixels !== undefined && size.area > model.maxPixels) continue;
    if (best === null || compareSizes(size, best, target) < 0) best = size;
  }
  if (best) return best.text;
  // Every size the model offers is outside the limits, so the request still
  // has to name one: the smallest is the fastest the model can do, and it
  // beats the provider's own default, which is not ours to choose.
  return smallest?.text ?? "";
}

/**
 * The aspect ratio of a "16:9" style value.
 */
function ratioValue(ratio: string): number | null {
  const [width, height] = ratio.split(":").map(Number);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return width / height;
}

/**
 * The ratio of a list that matches the requested one best.
 *
 * The requested ratio wins when the model offers it. Otherwise the closest one
 * does, measured in logarithms, so a portrait and its landscape mirror are the
 * same distance away.
 */
function closestRatio(requested: string, candidates: string[]): string | null {
  const target = ratioValue(requested);
  if (target === null) return null;
  let best: { value: string; distance: number } | null = null;
  for (const candidate of candidates) {
    const value = ratioValue(candidate);
    if (value === null) continue;
    const distance = Math.abs(Math.log(value / target));
    if (distance <= RATIO_EPSILON) return candidate;
    if (!best || distance < best.distance) best = { value: candidate, distance };
  }
  return best?.value ?? null;
}

/**
 * The thinking value the request asks for, when the model declares one.
 *
 * A model's own schema decides: a schema that declares a `thinking` enum
 * holding "disabled" is asked for that value, because skipping the pass is
 * what makes a text-to-image call finish inside the request budget (live
 * test on 2026-12-07: Seedream timed out on the gateway with the pass on).
 *
 * A row whose schema was never read cannot answer that, so the per-model
 * table does: the models listed there are the ones whose schema was read by
 * hand. A schema that was read and declares no such field is believed: the
 * request then carries no thinking field at all, because a field the model
 * does not declare is refused by the provider.
 */
function thinkingFor(modelId: string, facts?: AtlasModelFacts | null): string | undefined {
  const declared = facts?.thinking_values;
  if (Array.isArray(declared)) {
    return declared.includes("disabled") ? "disabled" : undefined;
  }
  return THINKING_MODELS[modelId];
}

/**
 * The shape fields the request carries for this model.
 *
 * The facts the sync stored win: they are the model's own schema, so they say
 * which field the shape travels in and which sizes or ratios it accepts. A
 * model whose facts are not stored (a row synced before the facts existed)
 * falls back to the table above.
 *
 * The resolution LIMITS are not part of the schema, so they do not move: a
 * model with an entry in the table keeps its band (the short side below which
 * the resolution is too low, the long side above which the size costs more)
 * even when the synced list holds sizes outside it. A model with no entry has
 * no limits, so its schema list is used as it is.
 *
 * A model that takes a size gets one, and never an aspect ratio: sending both
 * is what AtlasCloud refused on 2026-12-06. A model that takes an aspect ratio
 * gets that one. A model whose schema declares no shape field gets none at all:
 * sending a field it does not declare is refused.
 *
 * A ratio we do not offer is left out, so the provider's own default applies.
 */
export function buildAtlasModelBody(
  modelId: string,
  aspectRatio: string | undefined,
  facts?: AtlasModelFacts | null,
): AtlasModelBody {
  const shape = buildAtlasShape(modelId, aspectRatio, facts);
  const thinking = thinkingFor(modelId, facts);
  return thinking ? { ...shape, thinking } : shape;
}

/**
 * The shape fields of the request, without the thinking field.
 *
 * The thinking field does not belong here: it is not a shape, and it is
 * decided by the schema rather than by the requested ratio. The caller
 * merges the two.
 */
function buildAtlasShape(
  modelId: string,
  aspectRatio: string | undefined,
  facts?: AtlasModelFacts | null,
): AtlasModelBody {
  const ratio = aspectRatio && (ATLAS_ASPECT_RATIOS as readonly string[]).includes(aspectRatio)
    ? aspectRatio
    : undefined;
  if (facts) {
    if (!ratio) return {};
    if (facts.ratio_field === "aspect_ratio") {
      const value = closestRatio(ratio, facts.aspect_ratio_values ?? []);
      return value ? { aspect_ratio: value } : {};
    }
    if (facts.ratio_field === "size") {
      const sizes = facts.size_values ?? [];
      if (!sizes.length) return {};
      // The value that comes back is the model's own value, written the way
      // the model writes it: the stored format never rewrites it.
      const size = sizeForRatio({ sizes, ...sizeLimits(modelId) }, ratio);
      return size ? { size } : {};
    }
    // The schema declares no shape field, so the request carries none.
    return {};
  }
  if (!ratio) return {};
  const sizeModel = SIZE_MODELS[modelId];
  if (sizeModel) return { size: sizeForRatio(sizeModel, ratio) };
  return { aspect_ratio: ratio };
}
