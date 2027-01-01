import type { InboxMessage } from "@/hooks/useAdminInbox";
import { sanitizeEmailHtml } from "@/lib/sanitizeHtml";

export function emailPreview(message: InboxMessage, limit: number) {
  let text = message.body?.trim();
  if (!text && message.html_body?.trim()) {
    // Template contents remain inert: previewing an email must not load its images.
    const template = document.createElement("template");
    template.innerHTML = sanitizeEmailHtml(message.html_body);
    text = template.content.textContent?.trim();
  }
  if (!text) return "";
  text = text.replace(/\s+/g, " ");
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function canFetchContent(message: InboxMessage) {
  if (message.direction !== "inbound" || message.message_type !== "email" ||
      message.body?.trim() || message.html_body?.trim()) return false;
  const metadata = message.metadata as { raw_event?: { data?: { email_id?: unknown } } } | null;
  const reference = message.resend_id || metadata?.raw_event?.data?.email_id;
  return typeof reference === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(reference);
}
