// Which scope an MCP tool needs, and whether the caller's grant covers it.
//
// An API-key caller holds every scope: the key belongs to the owner and the
// owner may do everything the tools offer. An OAuth token holds only what it
// was granted at the consent screen, and a tool the token was not granted is
// refused before it runs.
//
// Every tool needs a scope over OAuth. TOOL_SCOPES names the scope each tool
// needs, and a tool that is not in the table is refused as well: nobody
// classified it, so it may not run over OAuth. An API-key caller may still
// run it, because that key is the owner's own and the owner may do
// everything the tools offer.
//
// A tool may need more than one scope. generate_image spends AI quota AND
// writes the image to the media library, so it needs posts:write and
// media:write. An array in the table means the tool needs ALL of the scopes
// it names, and the refusal names the first one the grant does not hold.
//
// A tool may also need a scope only for SOME of the calls made to it.
// create_post always writes a post, so it always needs posts:write, and it
// always needs media:write as well: its schema is .passthrough(), so it can
// upload media inline through several fields, and a deny-list over open input
// lets every field it does not name slip through. The media scope is required
// for every call (fail closed) and is not guessed from field names. A
// webhook_url registers a callback that receives the post's results, and that
// is webhooks:manage. The webhook check asks for the scope on exactly the
// values the n8n-api create-post handler stores: it keeps whatever
// webhook_url it is given whenever that value is truthy, so a carried value
// needs the scope, not only a string that looks like a URL.
// argumentScopes names the scopes a call needs because of its arguments, so
// what a call needs depends on what the call carries.
//
// comments:write, messages:write, comments:read and messages:read are
// advertised in the authorization server metadata, but no token can be granted
// them yet: the consent screen that could show them ships after the frontend
// freeze. Over OAuth the comment and DM reads answer 403 until then, like the
// comment and DM writes.
// NOT_YET_GRANTABLE_SCOPES names them, so a refusal can tell the caller what
// to do instead of sending it to a reconnect that cannot produce the scope.
// The set itself lives in ../_shared/mcpScopes.ts, which the mcp-oauth
// function imports too, so the two deployed functions cannot drift apart.

import { NOT_YET_GRANTABLE_SCOPES } from "../_shared/mcpScopes.ts";
import { DEFAULT_WEBHOOK_EVENTS, TOOL_REGISTRY, type ToolRegistryEntry } from "./toolRegistry.ts";

export { NOT_YET_GRANTABLE_SCOPES };

/**
 * What the caller is allowed to do.
 *
 * - `{ kind: "all" }`: an API-key caller. It holds every scope.
 * - `{ kind: "granted", scopes }`: an OAuth token. It holds exactly the
 *   scopes it was granted.
 */
export type ScopeGrant =
  | { kind: "all" }
  | { kind: "granted"; scopes: ReadonlySet<string> };

// The sentinel a missing scope carries when the tool is not in the table at
// all. It is not a scope: no token can be granted it, and no reconnect can
// produce it, so a refusal that carries it may not tell the caller to
// reconnect.
export const UNCLASSIFIED_TOOL = "unclassified";

// The scope each tool needs, derived from TOOL_REGISTRY so the registry stays
// the single source of truth while keeping this exported shape unchanged.
//
// A string is the one scope the tool needs. An array is every scope the tool
// needs: the tool may not run unless the grant holds all of them.
export const TOOL_SCOPES: Readonly<Record<string, string | readonly string[]>> = Object.fromEntries(
  Object.values(TOOL_REGISTRY).map((entry) => [
    entry.name,
    entry.scopes.length === 1 ? entry.scopes[0] : [...entry.scopes],
  ]),
);

/**
 * Whether a webhook_url carries anything that registers a callback.
 *
 * The n8n-api create-post handler stores whatever webhook_url it is handed:
 * `if (webhook_url) { metadata.webhook_url = webhook_url; }`, so the scope
 * is asked for on exactly the values the handler stores. A truthy array or
 * object registers a callback exactly as a string does.
 *
 * The values left out are exactly the falsy ones: undefined, null, false,
 * 0, NaN, and the empty string "". A string that holds only whitespace is
 * truthy, so the handler stores it and it needs the scope as well.
 */
function carriesWebhookUrl(value: unknown): boolean {
  return Boolean(value);
}

/**
 * The extra scopes a call needs because of its arguments.
 *
 * A tool may need a scope only for some of the calls made to it:
 *
 * - create_post needs webhooks:manage when it carries a webhook_url: that
 *   registers a callback which receives the post's results, and registering
 *   a callback is webhook management. The n8n-api create-post handler reads
 *   only webhook_url for callbacks, and it stores whatever webhook_url it is
 *   given whenever that value is truthy, so the scope is asked for on
 *   exactly the values that are stored: an array or an object registers a
 *   callback as well as a string does, and a string of only whitespace is
 *   stored as well.
 *
 * The media scope create_post needs is NOT decided here. Its schema is
 * .passthrough(), so it can upload media inline through several fields, and a
 * deny-list over open input lets every upload field it does not name slip
 * through. The media scope is therefore required for every call and lives in
 * TOOL_SCOPES.
 *
 * The arguments are untrusted input, so they are read defensively: arguments
 * that are not an object carry nothing at all.
 *
 * Any other tool needs no extra scope today.
 */
export function argumentScopes(tool: string, args: unknown): string[] {
  if (!Object.hasOwn(TOOL_REGISTRY, tool)) return [];
  const entry: ToolRegistryEntry = TOOL_REGISTRY[tool as keyof typeof TOOL_REGISTRY];
  const rules = entry.conditionalScopes;
  if (!rules || rules.length === 0) return [];
  if (typeof args !== "object" || args === null || Array.isArray(args)) return [];

  const call = args as Record<string, unknown>;
  const scopes: string[] = [];

  // A webhook_url registers a callback that receives the post's results, and
  // the n8n-api create-post handler stores whatever webhook_url it is given
  // whenever that value is truthy, whatever its type. The check therefore
  // asks for the scope on exactly the values the handler stores, and only a
  // falsy value is left out.
  for (const rule of rules) {
    if (rule.whenEventPrefixes) {
      // Evaluate omitted events against the exact default subscription list stored
      // by register_webhook so default scope requirements can never drift.
      const effectiveEvents = call[rule.when] !== undefined
        ? call[rule.when]
        : (tool === "register_webhook" && rule.when === "events" ? DEFAULT_WEBHOOK_EVENTS : undefined);
      if (
        Array.isArray(effectiveEvents) &&
        effectiveEvents.some(
          (event) =>
            typeof event === "string" &&
            rule.whenEventPrefixes!.some((prefix) =>
              prefix === "*" ? event === "*" : event.startsWith(prefix)
            ),
        )
      ) {
        scopes.push(rule.scope);
      }
      continue;
    }
    if (!Object.hasOwn(call, rule.when)) continue;
    const argValue = call[rule.when];
    if (carriesWebhookUrl(argValue)) {
      scopes.push(rule.scope);
    }
  }

  return scopes;
}

/**
 * The scope the caller is missing for a tool, or null when the call may run.
 *
 * - an API-key grant holds every scope: null.
 * - a tool that is not in the table: UNCLASSIFIED_TOOL, so a tool nobody
 *   classified is refused over OAuth instead of running ungated.
 * - a tool that is in the table and the grant holds every scope it needs:
 *   null.
 * - a tool that is in the table and the grant does not hold every scope it
 *   needs: the FIRST scope that is missing, which is what the refusal names.
 *   A tool that needs one scope behaves as it always did.
 *
 * The scopes the table names are checked first and the scopes the arguments
 * call for (see argumentScopes) after them: the table says what the tool
 * always needs, and the arguments say what this call adds on top of that.
 * Arguments that are not passed are not read, so a call whose arguments were
 * not handed over is judged on the table alone.
 */
export function missingScope(
  grant: ScopeGrant,
  tool: string,
  args?: unknown,
): string | null {
  if (grant.kind === "all") return null;

  // The lookup is annotated, so a tool that is not in the table reads as
  // "no scope" instead of as a value that cannot be compared to undefined.
  const required: string | readonly string[] | undefined = TOOL_SCOPES[tool];
  if (required === undefined) return UNCLASSIFIED_TOOL;

  // A tool mapped to an array needs ALL of the scopes it names, so the first
  // one the grant does not hold (or that is not grantable yet) is the one the
  // refusal names. Even if a stale or misissued token carries a reserved scope,
  // it must be rejected at runtime until the consent screen ships it.
  const scopes = typeof required === "string" ? [required] : required;
  for (const scope of scopes) {
    if (NOT_YET_GRANTABLE_SCOPES.has(scope) || !grant.scopes.has(scope)) return scope;
  }

  // The scopes this call needs because of the arguments it carries.
  for (const scope of argumentScopes(tool, args)) {
    if (NOT_YET_GRANTABLE_SCOPES.has(scope) || !grant.scopes.has(scope)) return scope;
  }

  return null;
}
