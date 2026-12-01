/**
 * The media a post carries.
 *
 * The composer and the worker must agree on what a post publishes: the picker
 * offers a Reel cover for the media the worker will really send, and the
 * submission sends exactly that media. Both read the same parser, so they
 * cannot drift apart.
 */

/** One media item the post carries. */
export interface MediaIntakeEntry {
  kind: "image" | "video";
  /** The URL the item is fetched from. */
  url: string;
}

export interface UrlMediaInput {
  urlMediaType: "images" | "video";
  imageUrls: string;
  videoUrl: string;
}

/**
 * The media the URL mode contributes, in the order the submission adds it.
 *
 * The chosen mode is the only one that counts: image URLs left over from
 * another mode are not published, so they are not media either.
 */
export function urlMediaEntries(input: UrlMediaInput): MediaIntakeEntry[] {
  if (input.urlMediaType === "images") {
    return input.imageUrls
      .split("\n")
      .map((url) => url.trim())
      .filter(Boolean)
      .map((url) => ({ kind: "image" as const, url }));
  }
  const video = input.videoUrl.trim();
  return video ? [{ kind: "video" as const, url: video }] : [];
}

/**
 * The kinds of the media a post publishes, in order.
 *
 * The local files come first and the URL media after them, the way the
 * submission saves them. The first item decides whether the post is a Reel.
 */
export function effectiveMediaKinds(input: {
  fileTypes: string[];
  uploadMethod: string;
  urlMedia: UrlMediaInput;
}): string[] {
  const kinds: string[] = [...input.fileTypes];
  if (input.uploadMethod === "url") {
    kinds.push(...urlMediaEntries(input.urlMedia).map((entry) => entry.kind));
  }
  return kinds;
}
