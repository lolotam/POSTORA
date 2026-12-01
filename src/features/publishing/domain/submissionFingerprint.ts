/**
 * The immutable intent of a submission.
 *
 * A submission is identified by what it publishes, not by how it was sent: the
 * platforms, the accounts, the media, the caption and every stored publishing
 * setting. The fingerprint is a stable digest of that intent, so a reload
 * after a lost acknowledgement can recognise its own submission and refuse
 * anything that changed.
 *
 * The digest is built here rather than in the composer, because the rules it
 * encodes (what counts as intent, what a caption contributes) must not drift
 * between the code that writes the fingerprint and the code that compares it.
 */

/** Stable JSON for an immutable intent: object keys sorted, array order kept. */
export function canonicalIntentJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalIntentJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalIntentJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Deterministic non-reversible UTF-8 content digest so submit_fingerprint never stores raw subtitle cues. */
export function captionContentDigest(content: string): { content_digest: string; byte_length: number } {
  const bytes = new TextEncoder().encode(content);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const hex1 = h1.toString(16).padStart(8, "0");
  const hex2 = h2.toString(16).padStart(8, "0");
  return {
    content_digest: `fnv1a64:${hex1}${hex2}:${bytes.byteLength}`,
    byte_length: bytes.length,
  };
}

/**
 * The settings part of the fingerprint.
 *
 * Two normalisations make a submission recognisable as its own:
 *   - a caption is digested, never stored;
 *   - a cover that was never chosen is absent, not null, so a post submitted
 *     before the cover existed still matches its own fingerprint. A cover that
 *     WAS chosen is intent, and it stays.
 */
export function fingerprintYoutubeSettings(youtubeSettings: Record<string, unknown>): Record<string, unknown> {
  const { instagram_cover_url: cover, ...withoutCover } = youtubeSettings;
  const settings = cover ? { ...withoutCover, instagram_cover_url: cover } : withoutCover;

  const rawCaption = settings.youtube_caption;
  if (!rawCaption || typeof rawCaption !== "object" || Array.isArray(rawCaption)) {
    return settings;
  }
  const record = rawCaption as Record<string, unknown>;
  if (typeof record.content !== "string") {
    return settings;
  }
  const { content, ...restCaption } = record;
  return {
    ...settings,
    youtube_caption: {
      ...restCaption,
      ...captionContentDigest(content),
    },
  };
}

/**
 * The stored fingerprint with a settled caption summary, so a submission whose
 * caption was scrubbed on settlement still matches its own fingerprint.
 */
export function normalizeStoredFingerprintCaptionSummary(storedFingerprint: unknown): string | null {
  if (typeof storedFingerprint !== "string") return null;
  try {
    const parsed = JSON.parse(storedFingerprint) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const yt = parsed.youtube as Record<string, unknown> | undefined;
    if (!yt || typeof yt !== "object" || Array.isArray(yt)) return null;
    const rawCaption = yt.youtube_caption as Record<string, unknown> | undefined;
    if (!rawCaption || typeof rawCaption !== "object" || Array.isArray(rawCaption)) return null;
    return canonicalIntentJson({
      ...parsed,
      youtube: {
        ...yt,
        youtube_caption: {
          language: typeof rawCaption.language === "string" ? rawCaption.language : "",
          name: typeof rawCaption.name === "string" ? rawCaption.name : "",
          format: rawCaption.format === "srt" || rawCaption.format === "vtt" ? rawCaption.format : "vtt",
        },
      },
    });
  } catch {
    return null;
  }
}
