type RemainingRead = (ownerId: string, signal: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }>;

export async function checkBatchQuota(
  userId: string,
  count: number,
  readRemaining: RemainingRead,
): Promise<"allowed" | "insufficient" | "unavailable"> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Quota read timed out"));
      }, 5_000);
    });
    const { data, error } = await Promise.race([readRemaining(userId, controller.signal), timeout]);
    if (error !== null) return "unavailable";
    // The remaining-slots RPC returns SQL NULL for admins and unlimited plans.
    if (data === null) return "allowed";
    if (typeof data !== "number" || !Number.isSafeInteger(data) || data < 0) return "unavailable";
    return data >= count ? "allowed" : "insufficient";
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}
