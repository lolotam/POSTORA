import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { extractErrorLiterals } from "../supabase/functions/mcp/errorCodeExtractor.mjs";

const ROOT = resolve(import.meta.dirname, "..");

const SOURCE_FILES = [
  "supabase/functions/mcp/confirmGate.ts",
  "supabase/functions/mcp/index.ts",
  "supabase/functions/n8n-api/index.ts",
  "supabase/functions/n8n-api/postActions.ts",
  "supabase/functions/n8n-api/serviceProxy.ts",
  "supabase/functions/n8n-api/optOutGate.ts",
  "supabase/functions/_shared/mediaQuotaError.ts",
];

export function extractBackendErrorCodes(rootDir = ROOT) {
  const byFile = {};
  for (const relPath of SOURCE_FILES) {
    const abs = resolve(rootDir, relPath);
    const source = readFileSync(abs, "utf8");
    byFile[relPath] = extractErrorLiterals(source);
  }
  return {
    generatedBy: "scripts/mcp-backend-error-codes.mjs",
    byFile,
  };
}

if (import.meta.main) {
  const mode = process.argv.includes("--check") ? "check" : "write";
  const snapshotPath = resolve(
    ROOT,
    "supabase/functions/mcp/__snapshots__/backendErrorCodes.json",
  );
  const generated = `${JSON.stringify(extractBackendErrorCodes(ROOT), null, 2)}\n`;

  if (mode === "check") {
    const current = readFileSync(snapshotPath, "utf8").replaceAll("\r\n", "\n");
    if (current !== generated) {
      console.error(
        "backendErrorCodes.json is out of date. Run: node scripts/mcp-backend-error-codes.mjs",
      );
      process.exit(1);
    }
    console.log("backendErrorCodes.json is up to date.");
  } else {
    writeFileSync(snapshotPath, generated, "utf8");
    console.log(`Wrote ${snapshotPath}`);
  }
}
