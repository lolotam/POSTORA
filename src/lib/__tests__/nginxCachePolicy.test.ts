import fs from "node:fs";
import { expect, it, describe } from "vitest";

/**
 * Cache-policy regression guards for nginx.conf (Sprint 3 deploy freshness).
 *
 * The old config served index.html with no Cache-Control at all, so browsers
 * heuristically cached stale HTML across deploys, while hashed assets carried
 * a local `add_header Cache-Control` that suppressed inheritance of the nine
 * security headers. These assertions pin the corrected shape.
 */
const nginxConfig = fs.readFileSync("nginx.conf", "utf8");

function stripNginxComments(config: string): string {
  return config
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

const config = stripNginxComments(nginxConfig);

describe("nginx cache policy", () => {
  it("maps $uri to a cache-control variable with the four expected buckets", () => {
    const mapMatch = config.match(/map \$uri \$postora_cache_control\s*\{([\s\S]*?)\n\}/);
    expect(mapMatch).not.toBeNull();
    const mapBody = mapMatch![1];

    expect(mapBody).toContain('default "no-cache, must-revalidate";');
    expect(mapBody).toContain('/version.json "no-store, no-cache, must-revalidate";');
    expect(mapBody).toContain('~^/assets/ "public, max-age=31536000, immutable";');
    expect(mapBody).toContain(
      '~*\\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot|webp)$ "public, max-age=31536000, immutable";',
    );
    // The map must live before the server block so the variable exists.
    expect(config.indexOf("map $uri $postora_cache_control")).toBeLessThan(config.indexOf("server {"));
  });

  it("applies the mapped Cache-Control at server level without `always` so 404s stay uncached", () => {
    expect(config).toMatch(/^\s*add_header Cache-Control \$postora_cache_control;\s*$/m);
    // The header must NOT use `always` — with it, nginx would attach a
    // cacheable Cache-Control even to 404/5xx responses such as a missing
    // old chunk.
    expect(config).not.toMatch(/add_header Cache-Control \$postora_cache_control always;/);
  });

  it("no longer sets expires 1y or a local Cache-Control on the static-asset location", () => {
    expect(config).not.toContain("expires 1y;");
    const staticLocation = config.match(
      /location ~\* \\?\.\(js\|css\|png\|jpg\|jpeg\|gif\|ico\|svg\|woff\|woff2\|ttf\|eot\|webp\)\$ \{([\s\S]*?)\n\s{4}\}/,
    );
    expect(staticLocation).not.toBeNull();
    expect(staticLocation![1]).not.toContain("add_header");
    expect(staticLocation![1]).toContain("try_files $uri =404;");
  });

  it("serves /version.json and /index.html through exact locations without local headers", () => {
    const versionLocation = config.match(/location = \/version\.json \{([\s\S]*?)\n\s{4}\}/);
    const indexLocation = config.match(/location = \/index\.html \{([\s\S]*?)\n\s{4}\}/);
    expect(versionLocation).not.toBeNull();
    expect(indexLocation).not.toBeNull();
    expect(versionLocation![1]).toContain("try_files /version.json =404;");
    expect(indexLocation![1]).toContain("try_files /index.html =404;");
    // No local add_header: both must inherit the nine security headers and
    // the mapped Cache-Control.
    expect(versionLocation![1]).not.toContain("add_header");
    expect(indexLocation![1]).not.toContain("add_header");
  });

  it("keeps all nine security add_header directives with `always`", () => {
    const securityHeaders = [
      'add_header X-Frame-Options "SAMEORIGIN" always;',
      'add_header X-Content-Type-Options "nosniff" always;',
      'add_header X-XSS-Protection "1; mode=block" always;',
      'add_header Referrer-Policy "strict-origin-when-cross-origin" always;',
      'add_header Strict-Transport-Security "max-age=63072000; includeSubDomains; preload" always;',
      'add_header Permissions-Policy "camera=(), microphone=(), geolocation=(self), interest-cohort=()" always;',
      'add_header Cross-Origin-Opener-Policy "same-origin-allow-popups" always;',
      'add_header Cross-Origin-Resource-Policy "cross-origin" always;',
    ];
    for (const header of securityHeaders) {
      expect(config).toContain(header);
    }
    // CSP is byte-checked against public/_headers by cspRegression.test.ts.
    expect(config).toMatch(/^\s*add_header Content-Security-Policy ".*" always;$/m);
  });

  it("keeps the well-known location's own headers untouched", () => {
    const wellKnown = config.match(/location \^~ \/\.well-known\/ \{([\s\S]*?)\n\s{4}\}/);
    expect(wellKnown).not.toBeNull();
    expect(wellKnown![1]).toContain('add_header Access-Control-Allow-Origin "*" always;');
    expect(wellKnown![1]).toContain('add_header Cache-Control "public, max-age=300" always;');
  });
});
