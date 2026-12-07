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
 * declares it. It is only ever sent to a call that generates from a prompt:
 * an edit is barely faster without the pass, so an edit keeps the model's
 * own default.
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
   * finish inside the request budget. An edit request carries no thinking
   * field: the model keeps its own default there.
   */
  thinking?: string;
}

/**
 * One billing tier of a model's sizes.
 *
 * A model whose schema bills by the pixel count has a cheap tier and a dear
 * one above it, and the cheap tier is the faster one.
 */
interface AtlasSizeBand {
  /** Sizes above this on the long side are outside the band. */
  maxLongSide?: number;
  /** Sizes with more pixels than this are outside the band. */
  maxPixels?: number;
}

/**
 * The resolution limits of a model, and the band it prefers.
 *
 * The limits are the band the platform works with: the short side below
 * which the resolution is too low, the long side above which the size costs
 * more than we pay for. The preferred band is the tier the model bills
 * cheaply; a model that names one has a preference, not a limit.
 */
interface AtlasSizeLimits {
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
  /**
   * The band the request prefers, when the model bills by tier.
   *
   * A size inside the band is asked for when its shape fits the ratio that
   * was asked for. A size outside it is asked for only when the band holds
   * no shape that fits: a picture of the shape that was ordered is worth
   * more than the tier it is billed at.
   */
  preferredBand?: AtlasSizeBand;
}

interface AtlasSizeModel extends AtlasSizeLimits {
  /**
   * Every size the model's schema accepts.
   *
   * Each value carries its own separator ("1024x1024" or "1024*1024"), so
   * nothing has to know which format a model writes its sizes in.
   */
  sizes: readonly string[];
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
 * This is the model's own set of resolutions, and it stays whole: the shape
 * the user asked for comes first, so no size is dropped from the list.
 *
 * The band is the 1.5K tier, the tier the model bills at up to 2.61M pixels.
 * It holds a shape for five of the ten ratios we offer (1:1, 3:4, 4:3, 9:16
 * and 16:9), and the request stays in it for those.
 *
 * The band is a preference, not a cap. A ratio the band has no shape for is
 * asked for from the whole list instead, which is how 3:2 becomes 2496*1664,
 * 2:3 becomes 1664*2496 and 21:9 becomes 3136*1344, all of them in the 2K
 * tier. That trade is deliberate: a picture of the shape that was asked for
 * is worth the dearer tier, while asking the band for a near-match hands back
 * a picture with the wrong shape.
 *
 * The band is left only when it holds no shape within two percent of the
 * requested one. 4:5 and 5:4 are the two ratios the model has no shape for
 * at all, so they land on the closest shape it has, exactly like every other
 * ratio that has no exact match.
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
  preferredBand: { maxLongSide: 2048, maxPixels: 2_610_000 },
};

/**
 * The models whose thinking pass the request asks to skip.
 *
 * Skipping the pass is what makes a text-to-image call finish inside the
 * request budget, but it is a statement about one model's own latency, so it
 * is made per model and not for every model whose schema happens to declare
 * the field. A model added later keeps its own default until it is measured
 * the same way.
 *
 * The schema of every model here was read by hand, so the value it takes is
 * known even for a row whose schema the sync never read.
 */
const FAST_THINKING_OFF: ReadonlySet<string> = new Set([
  "bytedance/seedream-v5.0-pro/text-to-image",
]);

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
 * more than we pay for, and the tier the model bills cheaply.
 *
 * A sync stores the model's own size list, and that list holds sizes we never
 * ask for (a 768-wide shape, a 4K one). The limits are applied to the synced
 * list as well, so a sync can neither lower the resolution we ask for nor
 * move the request to a costlier size. A model with no table entry has no
 * limits of its own, so its schema list is used as it is.
 */
function sizeLimits(modelId: string): AtlasSizeLimits {
  const entry = SIZE_MODELS[modelId];
  return {
    minShortSide: entry?.minShortSide,
    maxLongSide: entry?.maxLongSide,
    maxPixels: entry?.maxPixels,
    preferredBand: entry?.preferredBand,
  };
}

/** Whether a size is inside the resolution limits of a model. */
function fitsLimits(limits: AtlasSizeLimits, size: Size): boolean {
  if (limits.minShortSide !== undefined && Math.min(size.width, size.height) < limits.minShortSide) return false;
  if (limits.maxLongSide !== undefined && size.long > limits.maxLongSide) return false;
  if (limits.maxPixels !== undefined && size.area > limits.maxPixels) return false;
  return true;
}

/** Whether a size is inside the tier a model bills cheaply. */
function fitsBand(band: AtlasSizeBand, size: Size): boolean {
  if (band.maxLongSide !== undefined && size.long > band.maxLongSide) return false;
  if (band.maxPixels !== undefined && size.area > band.maxPixels) return false;
  return true;
}

/**
 * How close a size's shape is to the requested one.
 *
 * The distance is measured in logarithms, so a portrait shape and its
 * landscape mirror are the same distance away, and it is a relative one: a
 * 2% difference means the same for every ratio.
 */
function shapeDistance(size: Size, target: number): number {
  return Math.abs(Math.log(size.ratio / target));
}

/**
 * The size of a list that matches the requested ratio best.
 *
 * The shape comes first: the size whose ratio is closest to the requested one
 * wins. Two sizes of the same shape are then separated by the long side (the
 * one closest to 1536 wins) and finally by the area (the smaller one wins),
 * so the choice never depends on the order of the list.
 */
function bestSize(sizes: Size[], target: number): Size | null {
  let best: Size | null = null;
  for (const size of sizes) {
    if (best === null || compareSizes(size, best, target) < 0) best = size;
  }
  return best;
}

/**
 * The size of the model that matches the requested ratio best.
 *
 * The shape comes first and the resolution second. The shape the model can
 * do best for the requested ratio is the closest ratio it offers at all, and
 * the sizes of that shape (the ones within two percent of it) are the
 * candidates. The preferred tier then decides the resolution among them, so
 * a request keeps the shape that was asked for and still lands in the cheap
 * tier whenever the tier holds that shape.
 *
 * The tier is only left when it holds no size of the shape at all: 3:2,
 * 2:3 and 21:9 have no 1.5K shape, so they are asked for in the 2K tier
 * rather than answered with a 4:3 or a 16:9 shape.
 *
 * The resolution limits are applied first, and they are the platform's own:
 * a size below or above them is not asked for at all. When they leave no
 * size to choose from, the request still has to name one, and the shape
 * decides which one rather than the size of it.
 */
function sizeForRatio(model: AtlasSizeModel, ratio: string): string {
  const target = ratioValue(ratio);
  if (target === null) return "";
  const sizes: Size[] = [];
  for (const text of model.sizes) {
    const size = readSize(text);
    // A size that is not a size at all cannot be compared, so it is not asked
    // for either.
    if (size) sizes.push(size);
  }
  if (!sizes.length) return "";
  const withinLimits = sizes.filter((size) => fitsLimits(model, size));
  // Every size the model offers is outside the limits, so the request still
  // has to name one: the shape decides which one, and it beats the
  // provider's own default, which is not ours to choose.
  const pool = withinLimits.length ? withinLimits : sizes;
  const band = model.preferredBand;
  if (band) {
    // The tier is a preference: it is asked for whenever it holds a shape
    // that answers the request, and only left when it holds none.
    const inBand = pool.filter((size) => fitsBand(band, size) && shapeDistance(size, target) <= Math.log(1.02));
    const best = bestSize(inBand, target);
    if (best) return best.text;
  }
  // The tier holds no shape for this ratio, so the closest shape the model
  // has is asked for instead, even from a dearer tier: a picture of the
  // shape that was asked for is worth the dearer tier, while a near-match
  // from the cheap tier hands back a picture with the wrong shape.
  const best = bestSize(pool, target);
  return best?.text ?? "";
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
 * The thinking value the request asks for, when the model is one of ours.
 *
 * Only a model on the fast list is asked to skip its pass, and only for a
 * call that generates from a prompt: skipping the pass is what makes a
 * text-to-image call finish inside the request budget (live test on
 * 2026-12-07: Seedream timed out on the gateway with the pass on), while an
 * edit is barely faster without it, so an edit keeps the model's default.
 *
 * The list is small on purpose. A model whose schema declares a `thinking`
 * enum is not asked to skip the pass on the strength of that alone: the value
 * is a statement about one model's own latency, and a model added later keeps
 * its own default until it is measured the same way.
 *
 * The model's own schema still decides whether the value may be sent at all:
 * a schema that was read and declares no such field is believed, so the
 * request carries no thinking field, because a field the model does not
 * declare is refused by the provider.
 */
function thinkingFor(
  modelId: string,
  facts: AtlasModelFacts | null | undefined,
  editing: boolean,
): string | undefined {
  if (editing) return undefined;
  if (!FAST_THINKING_OFF.has(modelId)) return undefined;
  const declared = facts?.thinking_values;
  if (Array.isArray(declared)) {
    return declared.includes("disabled") ? "disabled" : undefined;
  }
  return "disabled";
}

/**
 * What the caller knows about the request beyond its shape.
 */
export interface AtlasBodyOptions {
  /**
   * Whether the request edits an image instead of generating one from a
   * prompt.
   *
   * A request that carries a reference image is an edit, and an edit keeps
   * the model's own thinking default: the pass is where a text-to-image call
   * spends its time, and skipping it there buys nothing.
   */
  editing?: boolean;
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
 *
 * The options carry what the caller knows about the request beyond its shape:
 * an edit keeps the model's own thinking default, because the thinking pass is
 * where a text-to-image call spends its time and skipping it there buys
 * nothing.
 */
export function buildAtlasModelBody(
  modelId: string,
  aspectRatio: string | undefined,
  facts?: AtlasModelFacts | null,
  options?: AtlasBodyOptions,
): AtlasModelBody {
  const shape = buildAtlasShape(modelId, aspectRatio, facts);
  const thinking = thinkingFor(modelId, facts, options?.editing === true);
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
