/**
 * Which credential a generation request may spend.
 *
 * "platform" is Postora's subscription, "byo" is the user's own Higgsfield
 * account. A request that names neither keeps the legacy routing: the admin
 * chain, with the user's own connection when one exists. The server trusts
 * the request body alone, so a caller that sends no source can never be
 * switched to another payer by a saved preference.
 */
export type ImageRoute = "platform" | "byo" | "legacy";

export function routeFor(bodySource: unknown): ImageRoute {
  if (bodySource === "byo") return "byo";
  if (bodySource === "platform") return "platform";
  return "legacy";
}
