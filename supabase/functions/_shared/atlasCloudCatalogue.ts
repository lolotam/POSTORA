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

/**
 * A schema URL the platform is willing to read, or null.
 *
 * The catalogue names the schema document of each model, and that URL is
 * preferred over one rebuilt from the model id. It is only read when it points
 * at the schema host: a document somewhere else is never fetched.
 */
export function atlasSchemaUrlOrNull(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  return trimmed.startsWith(ATLAS_SCHEMA_BASE) ? trimmed : null;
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
  /**
   * The values the model's `thinking` field accepts.
   *
   * A model that declares the field can be asked for the fast pass: the
   * value "disabled" skips the deep-thinking phase of prompt optimization,
   * which is what makes a text-to-image call slow.
   *
   * An empty list means the schema was read and declares no such field, so
   * the request must not carry one. An absent field means the schema was
   * never read for this row, which is not the same thing.
   */
  thinking_values?: string[];
  /** The field the input image goes in, when the model takes one. */
  input_image_field?: AtlasImageField;
  /** Whether that field takes an array of images or a single one. */
  input_image_is_array?: boolean;
  /** How many images that field takes. */
  input_image_max?: number;
  /**
   * Whether the model cannot run without an input image.
   *
   * Only the schema's own REQUIRED list says so: a schema that lists the
   * image field as required is an edit model, and sending it a prompt alone
   * would be refused by the provider after it was billed.
   *
   * A minItems of one on an OPTIONAL array does not make the image required:
   * it only says that an array which is sent must not be empty, so a
   * prompt-only request is still a request the model accepts.
   */
  input_image_required?: boolean;
  /** Whether the model can return the image as base64 instead of a URL. */
  allows_base64_output?: boolean;
  /**
   * When these facts were read.
   *
   * The schema is the provider's own document and it changes, so a fact set
   * that is older than `ATLAS_FACTS_MAX_AGE_MS` is read again.
   */
  facts_read_at?: string;
}

/**
 * The keys a schema read fills in.
 *
 * Everything else in a row's `metadata.atlas` is the catalogue's own
 * (categories, edit, price, schema URL), which the catalogue decides and the
 * sync always refreshes. These are the schema's, and they are only replaced
 * when the schema was read again.
 */
export const ATLAS_FACT_FIELDS = [
  "ratio_field",
  "aspect_ratio_values",
  "size_values",
  "size_format",
  "thinking_values",
  "input_image_field",
  "input_image_is_array",
  "input_image_max",
  "input_image_required",
  "allows_base64_output",
  "facts_read_at",
] as const;

/**
 * How long a schema read stays valid.
 *
 * The schema is the provider's own document and it changes: a model that
 * starts taking two images, or stops taking one, must not be frozen on the
 * facts of a sync weeks ago.
 */
export const ATLAS_FACTS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The fields an input image can arrive in, in the order they are preferred. */
const IMAGE_FIELDS: AtlasImageField[] = ["images", "image_urls", "reference_images", "image"];

type Row = Record<string, unknown>;

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];

/**
 * A pixel size: "1024x1024" or "2048*2048".
 *
 * Both sides must be a positive number: a size of "0x0" describes no image,
 * and a value like "1024x1024x1024" is not a size at all.
 */
const isPixelSize = (value: string): boolean => {
  const match = /^(\d+)[xX*](\d+)$/.exec(value);
  if (!match) return false;
  return Number(match[1]) > 0 && Number(match[2]) > 0;
};

/** An aspect ratio: "16:9" (a decimal is allowed on either side). */
const isRatio = (value: string): boolean => /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(value);

interface SchemaProperty {
  type?: unknown;
  enum?: unknown;
  items?: unknown;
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

  // The thinking field. A model that declares it can be asked for the fast
  // pass: "disabled" skips the deep-thinking phase of prompt optimization,
  // which is what makes a text-to-image call slow (live test on 2026-12-07).
  //
  // The list is empty when the schema declares no such field, which is not
  // the same as a schema that was never read: a field the model does not
  // declare is refused by the provider.
  const thinking = property(properties, "thinking");
  facts.thinking_values = thinking ? stringList(thinking.enum) : [];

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
    // An edit model: the schema REQUIRES its image field. Such a model cannot
    // run from a prompt alone, and a request sent without an image is refused
    // upstream AFTER it was billed.
    //
    // Only the REQUIRED list decides this. A minItems of one on an optional
    // array does not: the field may be left out entirely, so the model still
    // accepts a prompt on its own, and refusing it here would send a
    // prompt-only request that the provider would have answered.
    facts.input_image_required = required.includes(chosen);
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
  /**
   * The schema document of each model, when the catalogue named one.
   *
   * The provider's own URL is read then, and not one rebuilt from the model
   * id. A URL that does not point at the schema host is ignored.
   */
  schemaUrls?: Map<string, string>;
}

/** How long one schema request may take. */
export const ATLAS_SCHEMA_TIMEOUT_MS = 5_000;
/** How many schema requests run at the same time. */
export const ATLAS_SCHEMA_CONCURRENCY = 12;
/**
 * How long the whole schema read may take.
 *
 * The read runs inside a caller's own deadline (the health check has 13
 * seconds, the admin sync about 25), so the budget stays well below the
 * shortest of them: what is not read in time is read by the next sync, and
 * the facts that were read are already stored.
 */
export const ATLAS_SCHEMA_BUDGET_MS = 8_000;

/**
 * The schema facts of the given models.
 *
 * Bounded on purpose: every request has its own timeout, only a few run at
 * once, and the whole read stops when the budget is spent or the caller's
 * signal is aborted. A model whose schema could not be read is simply absent
 * from the result, and its row keeps the fallback the request path uses for a
 * row synced before the facts existed.
 *
 * Whatever was read is returned even when the read was cut short, so a sync
 * that ran out of time still stores what it learned; the next sync reads the
 * rest.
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
  const deadline = started + budgetMs;
  let next = 0;

  const readOne = async (modelId: string): Promise<void> => {
    // The caller's deadline comes first: an aborted request must not start,
    // and a request that would outlive the budget is cut short, so the whole
    // read stays inside the time the caller is willing to wait.
    const remaining = deadline - Date.now();
    if (remaining <= 0 || options.signal?.aborted) return;
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, remaining)));
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const url = atlasSchemaUrlOrNull(options.schemaUrls?.get(modelId)) ?? atlasSchemaUrl(modelId);
      const response = await fetchImpl(url, { signal, redirect: "error" });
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
      if (options.signal?.aborted) return;
      const index = next++;
      if (index >= modelIds.length) return;
      if (Date.now() >= deadline) return;
      await readOne(modelIds[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, modelIds.length) }, worker));
  return facts;
}
