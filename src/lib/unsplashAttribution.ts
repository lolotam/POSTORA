/**
 * Unsplash Attribution Utilities
 * 
 * These utilities ensure proper attribution for Unsplash images as required
 * by Unsplash API guidelines. Attribution MUST appear in the social post text.
 * 
 * Format: "Photo by [Photographer Name] on Unsplash"
 */

export interface UnsplashAttributionData {
  photoId?: string;
  photographerName: string;
  photographerUsername?: string;
  photographerProfileUrl: string;
  unsplashUrl: string;
  downloadUrl?: string;
}

/**
 * Generate the attribution text to append to captions
 * This format is required by Unsplash API guidelines
 */
export function generateAttributionText(photographerName: string): string {
  return `\n\n📷 Photo by ${photographerName} on Unsplash`;
}

/**
 * Generate attribution text with link (for platforms that support links)
 */
export function generateAttributionTextWithLinks(
  photographerName: string,
  photographerUrl: string
): string {
  return `\n\n📷 Photo by ${photographerName} on Unsplash\n${photographerUrl}`;
}

/**
 * Check if a caption contains valid Unsplash attribution
 */
export function hasValidAttribution(caption: string, photographerName: string): boolean {
  if (!photographerName) return true; // No Unsplash image, no attribution needed
  
  // Check for various valid attribution formats
  const patterns = [
    // Standard format
    `Photo by ${photographerName} on Unsplash`,
    // With emoji
    `📷 Photo by ${photographerName} on Unsplash`,
    // Lowercase variations
    `photo by ${photographerName.toLowerCase()} on unsplash`,
  ];
  
  const lowerCaption = caption.toLowerCase();
  return patterns.some(pattern => 
    lowerCaption.includes(pattern.toLowerCase())
  );
}

/**
 * Extract existing attribution from caption (to preserve it during edits)
 */
export function extractAttribution(caption: string): string | null {
  // Match various attribution patterns
  const patterns = [
    /\n\n?📷?\s*Photo by .+? on Unsplash(?:\n.+)?$/i,
    /Photo by .+? on Unsplash$/i,
  ];
  
  for (const pattern of patterns) {
    const match = caption.match(pattern);
    if (match) return match[0];
  }
  
  return null;
}

/**
 * A credit line on its own: the optional camera marker, the words, and the
 * photographer, with nothing else on the line. Horizontal spaces around the
 * line are ignored; anything else sharing the line is the creator's own
 * text, even when it ends with the credit words.
 */
const CREDIT_LINE_PATTERN = /^📷?\s*Photo by .* on Unsplash$/iu;

/**
 * A known attribution link, the one line a credit replacement may also take:
 * the Unsplash profile or photo URL an attribution carries, or the Unsplash
 * referral URL this app appends. The line must be the link alone — the URL
 * parser would otherwise silently encode the prose beside it into the path —
 * the host must be exactly `unsplash.com` (or its `www` form), the path must
 * be a profile or a photo page, and a bare-host query must be exactly the
 * app's two referral parameters — no other or repeated parameters and no
 * fragment. Any other line after a credit — words, a CTA, hashtags, a
 * collection, a blog subdomain, a lookalike host, an arbitrary query or
 * another Unsplash page such as a `unsplash.community` address — is the
 * creator's own text and is never removed.
 */
function isAttributionLinkLine(line: string): boolean {
  const candidate = line.trim();
  if (!/^https?:\/\//i.test(candidate)) return false;
  if (/\s/.test(candidate)) return false;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "unsplash.com" && host !== "www.unsplash.com") return false;
  if (/^\/@[^/]+$/.test(url.pathname) || /^\/photos\/[^/]+$/.test(url.pathname)) {
    return true;
  }
  return (
    (url.pathname === "/" || url.pathname === "") &&
    url.hash === "" &&
    Array.from(url.searchParams.keys()).length === 2 &&
    url.searchParams.get("utm_source") === "postora" &&
    url.searchParams.get("utm_medium") === "referral"
  );
}

/**
 * Remove attribution from caption (for replacement or editing).
 *
 * Only the identifiable credit lines go, each with the blank line that
 * introduced it and the known attribution link it carries. The credit can
 * sit above the creator's own text, so the removal is line-based: replacing
 * a stale credit must never consume the prose around it.
 */
export function removeAttribution(caption: string): string {
  const kept: string[] = [];
  let afterCredit = false;
  for (const line of caption.split("\n")) {
    const content = line.replace(/\r$/, "");
    if (afterCredit && isAttributionLinkLine(content)) {
      // The link line the credit carried goes with it.
      afterCredit = false;
      continue;
    }
    afterCredit = false;
    if (CREDIT_LINE_PATTERN.test(content.trim())) {
      // The blank line that introduced the credit goes with it, and the
      // line terminator before the credit loses its CR with it.
      if (kept.length > 0 && kept[kept.length - 1].trim() === "") {
        kept.pop();
      }
      if (kept.length > 0) {
        kept[kept.length - 1] = kept[kept.length - 1].replace(/\r$/, "");
      }
      afterCredit = true;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/**
 * Append attribution to caption if not already present
 */
export function appendAttribution(caption: string, photographerName: string): string {
  if (!photographerName) return caption;
  
  // Check if attribution already exists
  if (hasValidAttribution(caption, photographerName)) {
    return caption;
  }
  
  // Remove any existing (possibly different) attribution first
  const cleanCaption = removeAttribution(caption);
  
  // Append new attribution
  return cleanCaption + generateAttributionText(photographerName);
}

/**
 * Get the required attribution for files (returns first Unsplash attribution found)
 */
export function getRequiredAttribution(files: Array<{
  mediaSource?: string;
  photographerName?: string;
  photographerUrl?: string;
  unsplashUrl?: string;
}>): UnsplashAttributionData | null {
  const unsplashFile = files.find(f => 
    f.mediaSource === 'unsplash' && f.photographerName
  );
  
  if (!unsplashFile) return null;
  
  return {
    photographerName: unsplashFile.photographerName!,
    photographerProfileUrl: unsplashFile.photographerUrl || '',
    unsplashUrl: unsplashFile.unsplashUrl || 'https://unsplash.com?utm_source=postora&utm_medium=referral',
  };
}

/**
 * Validate that caption has proper attribution for Unsplash images
 * Returns error message if validation fails, null if valid
 */
export function validateCaptionAttribution(
  caption: string,
  files: Array<{
    mediaSource?: string;
    photographerName?: string;
  }>
): string | null {
  const unsplashFile = files.find(f => 
    f.mediaSource === 'unsplash' && f.photographerName
  );
  
  if (!unsplashFile) return null; // No Unsplash images, no validation needed
  
  if (!hasValidAttribution(caption, unsplashFile.photographerName!)) {
    return `Unsplash attribution is required. Please include "Photo by ${unsplashFile.photographerName} on Unsplash" in your caption.`;
  }
  
  return null;
}
