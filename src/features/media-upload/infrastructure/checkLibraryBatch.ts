import { supabase } from "@/integrations/supabase/client";

const quotaCode = "MEDIA_QUOTA_DAILY_EXCEEDED";
const unavailable = "Could not check the upload limit. Please try again.";

async function requestBatch(count: number, signal: AbortSignal) {
  const { data, error } = await supabase.functions.invoke("media-direct-upload", {
    body: { action: "check_batch", count }, signal,
  });
  if (error) {
    const response = error.context;
    if (response instanceof Response && response.status === 429 && (await response.json())?.code === quotaCode) {
      return "insufficient";
    }
    return "unavailable";
  }
  if (data?.code === quotaCode) return "insufficient";
  return data?.success === true && data.allowed === true ? "allowed" : "unavailable";
}

export async function checkLibraryBatch(count: number): Promise<void> {
  if (count < 2) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The deadline includes reading an error body, not just receiving headers.
    const timeout = new Promise<"unavailable">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("unavailable");
      }, 10_000);
    });
    const decision = await Promise.race([requestBatch(count, controller.signal).catch(() => "unavailable"), timeout]);
    if (decision === "insufficient") throw new Error("Not enough daily uploads remaining for this batch.");
    if (decision !== "allowed") throw new Error(unavailable);
  } finally {
    clearTimeout(timer);
  }
}
