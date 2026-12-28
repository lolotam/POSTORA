/**
 * Tool arguments safe to persist as tool metadata.
 *
 * The adapter reloads connector settings after the reply starts, so the
 * reply's snapshot cannot tell which transport will execute a catalog search.
 * Every Supabase catalog search -- including legacy GET -- therefore records a
 * copy with `parameters.query` dropped, while the execution call still
 * receives the raw arguments. Unrelated tools and capabilities keep their
 * metadata unchanged.
 */
export function recordedToolArguments(
  tool: { connector_type?: unknown; settings?: unknown } | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!tool || tool.connector_type !== "supabase") return args;
  if (args?.capability !== "search_products") return args;
  const parameters = args.parameters;
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return args;
  if (!("query" in (parameters as Record<string, unknown>))) return args;
  const { query: _query, ...rest } = parameters as Record<string, unknown>;
  return { ...args, parameters: rest };
}
