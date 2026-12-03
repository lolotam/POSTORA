/**
 * Extracts API and MCP error code string literals from a TypeScript source file.
 * Shared by scripts/mcp-backend-error-codes.mjs and toolRegistry.test.ts so
 * snapshot generation and live drift checks cannot diverge.
 */
const ERROR_PATTERNS = [
  /\b(?:apiError|proxyError)\s*\([^;]*?,\s*["']([A-Z][A-Z0-9_]{2,}|youtube_[a-z0-9_]+)["']/gs,
  /\berror\s*\(\s*\d{3}\s*,\s*["']([A-Z][A-Z0-9_]{2,})["']/g,
  /,\s*(?:4\d\d|5\d\d)\s*,\s*["']([A-Z][A-Z0-9_]{2,})["']/g,
  /\bcode\s*:\s*["']([A-Z][A-Z0-9_]{2,}|youtube_[a-z0-9_]+)["']/g,
  /\bconst\s+MEDIA_QUOTA_CODE\s*=\s*["']([A-Z][A-Z0-9_]{2,})["']/g,
  /"code"\s*:\s*["']([A-Z][A-Z0-9_]{2,})["']/g,
];

const CODE_DECL_RE = /\bconst\s+code\s*=[^;]+/g;
const QUOTED_UPPER_RE = /["']([A-Z][A-Z0-9_]{2,})["']/g;

/**
 * @param {string} source
 * @returns {string[]}
 */
export function extractErrorLiterals(source) {
  const codes = new Set();
  for (const re of ERROR_PATTERNS) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(source)) !== null) {
      codes.add(match[1]);
    }
  }
  for (const decl of source.matchAll(CODE_DECL_RE)) {
    for (const lit of decl[0].matchAll(QUOTED_UPPER_RE)) {
      codes.add(lit[1]);
    }
  }
  return [...codes].sort();
}
