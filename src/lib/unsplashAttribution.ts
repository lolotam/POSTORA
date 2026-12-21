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
 * A known attribution link, the one line a credit replacement may also take:
 * the Unsplash profile or photo URL an attribution carries, or the Unsplash
 * referral URL this app appends. The host must end exactly at `unsplash.com`
 * and the path must be a profile or photo path, so any other line after a
 * credit — words, a CTA, hashtags, an arbitrary URL, another Unsplash page
 * such as a collection, a `unsplash.community` address or a lookalike host —
 * is the creator's own text and is never removed.
 */
const ATTRIBUTION_LINK_LINE = String.raw`\r?\nhttps?:\/\/(?:[a-z0-9-]+\.)*unsplash\.com(?:\/(?:@|photos\/)[^\s]*|\?[^\s]*)[ \t]*\r?(?=\n|$)`;

/** The credit line, and the known attribution link it may carry. */
const CREDIT_WITH_LEAD_IN = new RegExp(
  String.raw`(?:\r?\n){1,2}📷?[ \t]*Photo by [^\n]*? on Unsplash[ \t]*\r?(?=\n|$)(?:${ATTRIBUTION_LINK_LINE})?`,
  "giu",
);
const CREDIT_AT_CAPTION_START = new RegExp(
  String.raw`^📷?[ \t]*Photo by [^\n]*? on Unsplash[ \t]*\r?(?=\n|$)(?:${ATTRIBUTION_LINK_LINE})?`,
  "iu",
);

/**
 * Remove attribution from caption (for replacement or editing).
 *
 * Only the identifiable credit line goes, with the blank lines that
 * introduced it and the known attribution link it carries. The credit can sit
 * above the creator's own text, so the match is not anchored to the end of
 * the caption: replacing a stale credit must never consume what follows it.
 */
export function removeAttribution(caption: string): string {
  return caption
    .replace(CREDIT_WITH_LEAD_IN, "")
    .replace(CREDIT_AT_CAPTION_START, "")
    // A credit inside the caption's final line, without a line of its own.
    .replace(/Photo by [^\n]*? on Unsplash$/i, "")
    .trim();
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
