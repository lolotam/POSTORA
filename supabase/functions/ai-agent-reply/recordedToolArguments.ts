/**
 * Tool arguments safe to persist as tool metadata.
 *
 * Catalog searches opted into the POST endpoint carry the customer's words in
 * the request body. The execution call still receives the raw arguments; only
 * the persisted copy drops `parameters.query` when an `rpc_body_endpoint` is
 * configured (including an invalid nonempty value), so the query is never
 * recorded in tool metadata or logs. Missing, blank and the card's cleared
 * marker "-" keep the legacy metadata unchanged.
 */
export function recordedToolArguments(
  tool: { connector_type?: unknown; settings?: unknown } | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!tool || tool.connector_type !== "supabase") return args;
  if (!tool.settings || typeof tool.settings !== "object" || Array.isArray(tool.settings)) return args;
  const rawEndpoint = (tool.settings as Record<string, unknown>).rpc_body_endpoint;
  if (rawEndpoint == null || args?.capability !== "search_products") return args;
  if (typeof rawEndpoint === "string" && ["", "-"].includes(rawEndpoint.trim())) return args;
  const parameters = args.parameters;
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return args;
  if (!("query" in (parameters as Record<string, unknown>))) return args;
  const { query: _query, ...rest } = parameters as Record<string, unknown>;
  return { ...args, parameters: rest };
}
