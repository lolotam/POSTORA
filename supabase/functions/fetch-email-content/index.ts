import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  attachmentDownloadFailureLogMetadata,
  attachmentFailureLogMetadata,
  storeEmailAttachment,
} from "../_shared/emailAttachmentStorage.ts";
import { logToDatabase } from "../_shared/logging.ts";
import { downloadResendAttachment, isValidResendEmailId, readResendAttachmentList } from "../_shared/resendAttachmentList.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Fetch full inbound email content from Resend Receiving API
async function fetchEmailContent(
  emailId: string,
  apiKey: string
): Promise<{
  text: string;
  html: string | null;
}> {
  // Refused before any request: `.`/`..` would collapse into another Resend API path.
  if (!isValidResendEmailId(emailId)) throw new Error("Invalid Resend email id");

  const response = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, {
    method: "GET",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Email fetch failed");
  }

  const json = await response.json();
  const email = (json?.data ?? json) as { text?: string; html?: string | null };

  return {
    text: typeof email?.text === "string" ? email.text : "",
    html: typeof email?.html === "string" ? email.html : null,
  };
}

type StoredInboundAttachment = {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  url: string;
  publicId: string;
};

function logDownloadFailure(supabase: Parameters<typeof logToDatabase>[0], filename: string, status: number | null) {
  return logToDatabase(supabase, {
    level: "error",
    category: "system",
    source: "fetch-email-content",
    message: "Inbound email attachment could not be downloaded",
    metadata: attachmentDownloadFailureLogMetadata(filename, status),
  });
}

// Fetch inbound attachments from Resend Receiving API and store them in Openinary.
// `failed` counts attachments that could not be stored, so the caller can report it.
async function fetchAndStoreAttachments(
  emailId: string,
  apiKey: string,
  supabase: Parameters<typeof logToDatabase>[0]
): Promise<{ stored: StoredInboundAttachment[]; failed: number }> {

  const list = await readResendAttachmentList(emailId, apiKey);
  if (!list.ok) {
    // Not "no attachments": the list itself could not be read, so count it as a failure.
    await logToDatabase(supabase, {
      level: "error",
      category: "system",
      source: "fetch-email-content",
      message: "Inbound email attachment list could not be read",
      metadata: { code: "list_failed", status: list.status },
    });
    return { stored: [], failed: 1 };
  }

  if (list.attachments.length === 0) {
    return { stored: [], failed: 0 };
  }

  const storedAttachments: StoredInboundAttachment[] = [];
  let failed = 0;

  for (const [index, attachment] of list.attachments.entries()) {
    const { filename, contentType, downloadUrl } = attachment;
    try {
      if (!downloadUrl) {
        failed++;
        await logDownloadFailure(supabase, filename, null);
        continue;
      }

      const fileResponse = await downloadResendAttachment(downloadUrl, apiKey);
      if (!fileResponse) {
        failed++;
        await logDownloadFailure(supabase, filename, null);
        continue;
      }

      if (!fileResponse.ok) {
        failed++;
        await logDownloadFailure(supabase, filename, fileResponse.status);
        continue;
      }

      const fileBlob = await fileResponse.blob();
      const fileBuffer = await fileBlob.arrayBuffer();

      const result = await storeEmailAttachment({
        bytes: new Uint8Array(fileBuffer),
        filename,
        contentType,
        folder: `admin/email/inbound/${emailId}`,
        uniqueKey: attachment.id || String(index),
      });

      storedAttachments.push({
        id: crypto.randomUUID(),
        filename,
        content_type: contentType,
        size: fileBlob.size,
        url: result.url,
        publicId: result.publicId,
      });

    } catch (attError) {
      failed++;
      await logToDatabase(supabase, {
        level: "error",
        category: "system",
        source: "fetch-email-content",
        message: "Inbound email attachment could not be stored",
        metadata: { code: attachmentFailureLogMetadata(filename, attError).code },
      });
    }
  }

  return { stored: storedAttachments, failed };
}


export function mergeAttachments(existing: unknown, stored: StoredInboundAttachment[]) {
  const merged: unknown[] = Array.isArray(existing) ? [...existing] : [];
  const positions = new Map(merged.map((item, index) => [(item as { publicId?: string } | null)?.publicId, index]));
  for (const attachment of stored) {
    const index = positions.get(attachment.publicId);
    if (index === undefined) {
      positions.set(attachment.publicId, merged.length);
      merged.push(attachment);
    } else {
      const previous = merged[index] as { url?: string };
      if (!previous.url) merged[index] = { ...previous, url: attachment.url };
    }
  }
  return merged;
}

export async function handleRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const url = Deno.env.get("SUPABASE_URL")!;
  const supabase = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { db: { retry: false } });
  const headers = { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" };
  const log = (reason: string) => logToDatabase(supabase, {
    category: "edge", level: "warn", source: "fetch-email-content",
    message: "Inbox content recovery incomplete", metadata: { reason },
  });
  const refuse = async (status: number, reason: string) => {
    await log(reason);
    return Response.json({ error: reason }, { status, headers });
  };

  try {
    if (req.method !== "POST") return refuse(405, "method_not_allowed");
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return refuse(401, "unauthorized");
    const { data: { user }, error: authError } = await createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    }).auth.getUser();
    if (authError || !user?.id) return refuse(401, "unauthorized");
    const { data: admin, error: roleError } = await supabase.from("user_roles").select("role")
      .eq("user_id", user.id).eq("role", "admin").maybeSingle();
    if (roleError) return refuse(503, "role_check_failed");
    if (admin?.role !== "admin") return refuse(403, "admin_required");

    const input = await req.json().catch(() => null);
    const messageId = input?.messageId;
    if (typeof messageId !== "string" || Object.keys(input).length !== 1 ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(messageId)) {
      return refuse(400, "invalid_message");
    }
    const scope = { id: messageId, direction: "inbound", message_type: "email" };
    const { data: message, error: readError } = await supabase.from("admin_inbox_messages")
      .select("resend_id,metadata,attachments").match(scope).maybeSingle();
    if (readError) return refuse(503, "message_read_failed");
    if (!message) return refuse(404, "message_unavailable");
    const resendId = message.resend_id || message.metadata?.raw_event?.data?.email_id;
    if (!isValidResendEmailId(resendId)) return refuse(400, "invalid_email_reference");
    const apiKey = Deno.env.get("RESEND_API_KEY");
    if (!apiKey) return refuse(503, "provider_unavailable");

    const content = await fetchEmailContent(resendId, apiKey).catch(() => null);
    if (!content) await log("body_fetch_failed");
    const { stored, failed } = await fetchAndStoreAttachments(resendId, apiKey, supabase).catch(async () => {
      await log("attachment_fetch_failed");
      return { stored: [], failed: 1 };
    });
    const updates: Record<string, unknown> = {};
    if (content?.text.trim()) updates.body = content.text;
    if (content?.html?.trim()) updates.html_body = content.html;
    if (stored.length) updates.attachments = mergeAttachments(message.attachments, stored);
    if (Object.keys(updates).length) {
      if (!message.resend_id) updates.resend_id = resendId;
      const { data: saved, error: writeError } = await supabase.from("admin_inbox_messages")
        .update(updates).match(scope).select("id").maybeSingle();
      if (writeError) return refuse(503, "message_update_failed");
      if (!saved) return refuse(404, "message_unavailable");
    } else if (!content) {
      return refuse(502, "recovery_failed");
    }
    return Response.json({
      success: true,
      fetched: {
        body: Boolean(updates.body || updates.html_body), bodyLength: content?.text.length ?? 0,
        hasHtml: Boolean(updates.html_body), attachments: stored.length, attachments_failed: failed,
      },
    }, { headers });
  } catch {
    return refuse(500, "recovery_failed");
  }
}

if (import.meta.main) serve(handleRequest);
