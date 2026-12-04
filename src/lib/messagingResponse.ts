const INVALID_MESSAGING_RESPONSE = "Invalid response from messaging service";

/** Extracts the human-readable error message from a messaging-api JSON payload. */
export function readMessagingErrorMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const root = payload as Record<string, unknown>;
  for (const candidate of [root, root.data]) {
    if (!candidate || typeof candidate !== "object") continue;
    const obj = candidate as Record<string, unknown>;
    if (typeof obj.error === "string" && obj.error) return obj.error;
    if (obj.error && typeof obj.error === "object") {
      const msg = (obj.error as Record<string, unknown>).message;
      if (typeof msg === "string" && msg) return msg;
    }
    if (typeof obj.message === "string" && obj.message) return obj.message;
  }
  return undefined;
}

/** Parses a messaging-api JSON response, failing loudly when a 2xx body is invalid. */
export async function parseMessagingResponse(res: Response): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (res.ok) {
      throw new Error(INVALID_MESSAGING_RESPONSE);
    }
    return { error: res.statusText };
  }

  return parsed as Record<string, unknown>;
}
