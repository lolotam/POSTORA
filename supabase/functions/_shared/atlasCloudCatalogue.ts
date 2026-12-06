// The AtlasCloud image catalogue and the per-model schema facts behind it.
//
// WHY this file exists
// AtlasCloud has no "list of capabilities" endpoint. Its catalogue says what a
// model IS (its categories), and a separate JSON schema per model says what the
// request looks like: which field carries the shape (an aspect ratio or a pixel
// size), which field carries the input image, and whether the output can be
// returned as base64. Those facts decide the request body, so they are read at
// SYNC time and stored on the model row; the request itself never guesses.
//
// The schemas are public documents on a CDN host that carries no credential, so
// they are read with a plain, bounded fetch (timeout, concurrency cap and a
// wall-clock budget) rather than through the provider-credential policy.

/** The whole catalogue. Public: no key is needed to read it. */
export const ATLAS_CATALOGUE_URL = "https://api.atlascloud.ai/api/v1/models";

/** Where a model's schema lives. The model id's slashes become dashes. */
export const ATLAS_SCHEMA_BASE = "https://static.atlascloud.ai/model/schema/";

/** The schema document of one model. */
export function atlasSchemaUrl(modelId: string): string {
  return `${ATLAS_SCHEMA_BASE}${modelId.replace(/\//g, "-")}.json`;
}

/** The field a request uses to say what shape the image should have. */
export type AtlasRatioField = "aspect_ratio" | "size";

/** How a model writes its pixel sizes: "1024x1024" or "1024*1024". */
export type AtlasSizeFormat = "WxH" | "W*H";

/** The fields a model can take its input image in. */
export type AtlasImageField = "image" | "images" | "image_urls" | "reference_images";

/**
 * What a model's schema says, reduced to the facts a request needs.
 *
 * These live on the model row (metadata.atlas), so the request path reads them
 * instead of re-fetching a schema on every generation.
 */
export interface AtlasModelFacts {
  /** The field that carries the shape, or null when the model takes no shape. */
  ratio_field: AtlasRatioField | null;
  /** Every aspect ratio the model accepts, when it takes one. */
  aspect_ratio_values?: string[];
  /** Every pixel size the model accepts, when it takes one. */
  size_values?: string[];
  /** How those sizes are written. */
  size_format?: AtlasSizeFormat;
  /** The field the input image goes in, when the model takes one. */
  input_image_field?: AtlasImageField;
  /** Whether that field takes an array of images or a single one. */
  input_image_is_array?: boolean;
  /** How many images that field takes. */
  input_image_max?: number;
  /** Whether the model can return the image as base64 instead of a URL. */
  allows_base64_output?: boolean;
}

/** The fields an input image can arrive in, in the order they are preferred. */
const IMAGE_FIELDS: AtlasImageField[] = ["images", "image_urls", "reference_images", "image"];

type Row = Record<string, unknown>;

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];

/** A pixel size: "1024x1024" or "2048*2048". */
const isPixelSize = (value: string): boolean => /^\d+([xX*])\d+$/.test(value);

/** An aspect ratio: "16:9" (a decimal is allowed on either side). */
const isRatio = (value: string): boolean => /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(value);

interface SchemaProperty {
  type?: unknown;
  enum?: unknown;
  items?: unknown;
  minItems?: unknown;
  maxItems?: unknown;
}

const property = (props: Row, name: string): SchemaProperty | null => {
  const raw = props[name];
  return raw && typeof raw === "object" ? (raw as SchemaProperty) : null;
};

/**
 * The facts of one model's schema, or null when the document says nothing
 * usable (a missing document, or one without an Input schema).
 */
export function parseAtlasSchemaFacts(schema: unknown): AtlasModelFacts | null {
  const root = schema as { components?: { schemas?: { Input?: { properties?: unknown; required?: unknown } } } } | null;
  const input = root?.components?.schemas?.Input;
  const props = input?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return null;
  const properties = props as Row;
  const required = stringList(input?.required);

  const facts: AtlasModelFacts = { ratio_field: null };

  // The shape field. An aspect ratio wins when the model declares one: it is
  // the field the requested ratio maps onto directly.
  const aspect = property(properties, "aspect_ratio");
  if (aspect) {
    facts.ratio_field = "aspect_ratio";
    const values = stringList(aspect.enum).filter(isRatio);
    if (values.length) facts.aspect_ratio_values = values;
  }
  if (!facts.ratio_field) {
    // A size field whose values are pixel pairs is the shape field. A size
    // field whose values are resolutions ("1K", "2K") is not: that model has no
    // shape of its own, and its default applies.
    const size = property(properties, "size");
    const pixels = stringList(size?.enum).filter(isPixelSize);
    if (pixels.length) {
      facts.ratio_field = "size";
      facts.size_values = pixels;
      facts.size_format = pixels.some((v) => v.includes("*")) ? "W*H" : "WxH";
    }
  }

  // The input image field. A field the schema REQUIRES is the one the model
  // was designed around; without such a field the array fields come first,
  // because they also accept a single image.
  const candidates = IMAGE_FIELDS.filter((name) => property(properties, name) !== null);
  const requiredCandidate = candidates.find((name) => required.includes(name));
  const arrayCandidate = candidates.find((name) => {
    const p = property(properties, name)!;
    return p.type === "array" || p.items !== undefined;
  });
  const chosen = requiredCandidate ?? arrayCandidate ?? candidates[0];
  if (chosen) {
    const chosenSchema = property(properties, chosen)!;
    facts.input_image_field = chosen;
    facts.input_image_is_array = chosenSchema.type === "array" || chosenSchema.items !== undefined;
    if (typeof chosenSchema.maxItems === "number") facts.input_image_max = chosenSchema.maxItems;
  }

  facts.allows_base64_output = Object.prototype.hasOwnProperty.call(properties, "enable_base64_output");
  return facts;
}

/** The categories that mean "this model takes an input image". */
const EDIT_CATEGORY_WORDS = ["IMAGE-TO-IMAGE", "REFERENCE-TO-IMAGE", "EDIT", "IMAGE-EDIT"];

/** Whether a catalogue entry is an edit / image-to-image model. */
export function atlasCategoriesAreEdit(categories: string[]): boolean {
  return categories.some((c) => EDIT_CATEGORY_WORDS.some((word) => c.toUpperCase().includes(word)));
}

export interface AtlasSchemaReadOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** How long one schema request may take. */
  timeoutMs?: number;
  /** How many schema requests run at the same time. */
  concurrency?: number;
  /** How long the whole read may take before the rest is skipped. */
  budgetMs?: number;
}

/** How long one schema request may take. */
export const ATLAS_SCHEMA_TIMEOUT_MS = 5_000;
/** How many schema requests run at the same time. */
export const ATLAS_SCHEMA_CONCURRENCY = 12;
/** How long the whole schema read may take. */
export const ATLAS_SCHEMA_BUDGET_MS = 20_000;

/**
 * The schema facts of the given models.
 *
 * Bounded on purpose: every request has its own timeout, only a few run at
 * once, and the whole read stops when the budget is spent. A model whose schema
 * could not be read is simply absent from the result, and its row keeps the
 * fallback the request path uses for a row synced before the facts existed.
 */
export async function readAtlasModelFacts(
  modelIds: string[],
  options: AtlasSchemaReadOptions = {},
): Promise<Map<string, AtlasModelFacts>> {
  const facts = new Map<string, AtlasModelFacts>();
  if (!modelIds.length) return facts;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? ATLAS_SCHEMA_TIMEOUT_MS;
  const concurrency = Math.max(1, options.concurrency ?? ATLAS_SCHEMA_CONCURRENCY);
  const budgetMs = options.budgetMs ?? ATLAS_SCHEMA_BUDGET_MS;
  const started = Date.now();
  let next = 0;

  const readOne = async (modelId: string): Promise<void> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const response = await fetchImpl(atlasSchemaUrl(modelId), { signal, redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const parsed = parseAtlasSchemaFacts(await response.json());
      if (parsed) facts.set(modelId, parsed);
    } catch {
      // A schema that cannot be read is skipped: the row keeps its fallback and
      // the next sync tries again.
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= modelIds.length) return;
      if (Date.now() - started > budgetMs) return;
      await readOne(modelIds[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, modelIds.length) }, worker));
  return facts;
}
