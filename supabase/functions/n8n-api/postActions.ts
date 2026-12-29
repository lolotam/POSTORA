// The use cases behind the n8n API routes for posts and accounts. Each one is a pure
// async function that returns an ActionResult (status + JSON body); toResponse is the
// only adapter that turns one into an HTTP response.
//
// This function runs with the service role, so RLS is not the boundary: every query and
// every write on `posts` carries .eq("user_id", userId).
//
// A refusal is a decision, not a fault: every route that refuses work writes one
// system_logs row (route, code, status and ids only) before it answers, so a refusal
// nobody watched still leaves a trace.
import { z } from "npm:zod@3.23.8";
import { validateRequestBody } from "../_shared/validate.ts";
import { containsSensitiveInfo } from "../_shared/errorSanitizer.ts";
import { restrictedCorsHeaders } from "../_shared/cors.ts";
import { fetchWithTimeout } from "../_shared/request-timeout.ts";
import { quotaRefusalAnswer, readQuotaRefusal } from "../_shared/quotaRefusal.ts";
import { isValidUuid } from "./requestGuards.ts";
import { recordApiRefusal } from "./refusalLog.ts";
import {
  applyOwnedWorkspaceFilter,
  asReadSupabase,
  fetchAllPaged,
  loadOwnedWorkspaceIdsForOwner,
  type ReadSupabaseClient,
} from "./readRouteHelpers.ts";
import {
  deletePublishedPost,
  readJsonWithin,
  type DeleteAccount,
  type PlatformDeleteDeps,
} from "./platformPostDelete.ts";
import { deletePostMedia } from "./postMediaDelete.ts";

export interface ActionResult {
  status: number;
  body: Record<string, unknown>;
}

export interface PostActionDeps {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  fetcher: typeof fetch;
  now: () => Date;
  supabaseUrl: string;
  serviceRoleKey: string;
  /**
   * The deadline for one suggestion call, headers and body together. It is
   * the production default unless a test asks for a shorter wait.
   */
  bestTimesTimeoutMs?: number;
  /**
   * The deadline for one dispatch to the publishing service. It is the
   * production default unless a test asks for a shorter wait.
   */
  retryDispatchTimeoutMs?: number;
}

export function defaultPostActionDeps(
  // deno-lint-ignore no-explicit-any
  supabase: any,
): PostActionDeps {
  return {
    supabase,
    fetcher: fetch,
    now: () => new Date(),
    // The two secrets are read when they are used, not when the deps are
    // built: a route that only refuses needs the client alone, and its
    // refusal row must not depend on the environment being readable.
    get supabaseUrl() {
      return Deno.env.get("SUPABASE_URL") ?? "";
    },
    get serviceRoleKey() {
      return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    },
  };
}

export function toResponse(req: Request, result: ActionResult): Response {
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { ...restrictedCorsHeaders(req), "Content-Type": "application/json" },
  });
}

function ok(body: Record<string, unknown>, status = 200): ActionResult {
  return { status, body: { success: true, ...body } };
}

function error(
  status: number,
  code: string,
  message: string,
  details?: unknown,
): ActionResult {
  return {
    status,
    body: {
      success: false,
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
    },
  };
}

// One message whether the id does not exist or belongs to somebody else: the difference
// is the caller's business, not something the API hands out.
const NOT_FOUND = error(404, "POST_NOT_FOUND", "Post not found.");

const SCHEDULED_STATUSES = ["scheduled", "pending"];

const PostIdSchema = z.object({ post_id: z.string() });

const RescheduleSchema = z.object({
  post_id: z.string(),
  scheduled_at: z.string(),
});

// Every platform costs one AI call, so the list is short: six platforms are six
// suggestions, not one history shared by six.
const BEST_TIMES_MAX_PLATFORMS = 6;

const BestTimesSchema = z.object({
  platforms: z.array(z.string().min(1).max(50)).min(1).max(BEST_TIMES_MAX_PLATFORMS),
});

// The deadline for one suggestion call, headers and body together. The edge
// worker that runs this function is killed at roughly 60 s, and this clock
// only starts once the authentication, the rate limit and the account and
// history reads are done, so the budget stays well below that limit: the
// route has to still be alive to answer its own 504 and to log it.
const BEST_TIMES_TIMEOUT_MS = 45_000;

// The body of the answer did not arrive in time. It is an error of its own so
// that a body that never comes is not mistaken for a body that could not be
// read: the first is a service that did not answer, the second is a service
// that answered with something broken.
class SuggestionTimeout extends Error {
  constructor() {
    super("Request timed out");
    this.name = "SuggestionTimeout";
  }
}

// The body of the answer, when it is a JSON object, and null when it is not
// one. A body that is not JSON at all is a failed read, not an empty result.
function parseJsonObject(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  return parsed as Record<string, unknown>;
}

// The body of the answer, before the deadline runs out. A body that never
// arrives is a timeout, and a body that could not be read is a failure: the
// two are told apart, because a service that did not answer and a service that
// answered with something broken are not the same fault.
//
// The deadline also cancels the body it did not get. A service that stalls
// after its headers arrived would otherwise keep the connection open long
// after the caller was answered 504.
type BodyRead =
  | { kind: "ok"; text: string }
  | { kind: "timeout" }
  | { kind: "failed" };

// The whole body, read chunk by chunk. The body is read through an explicit
// reader and not through response.text(): a read that runs into the deadline
// has to be cancellable, and a body that response.text() has locked cannot be
// cancelled any more.
async function readWholeBody(
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
): Promise<string> {
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let chunk = await reader.read();
  while (!chunk.done) {
    // A chunk can end in the middle of a character, so the decoder keeps what
    // is left of it until a later chunk says more.
    text += decoder.decode(chunk.value, { stream: true });
    chunk = await reader.read();
  }
  // The last characters of the body are flushed here: the decoder was still
  // holding them.
  return text + decoder.decode();
}

// The body is given up, so the connection to the service is released: a
// service that never answers must not keep it open behind the answer the
// caller already got. The cancel goes through the reader, because the reader
// is what holds the body, and a body that is locked cannot be cancelled any
// other way. A cancel that fails is not a new failure: the caller is
// answered 504 either way.
async function cancelBody(
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
): Promise<void> {
  if (!reader) return;
  try {
    await reader.cancel();
  } catch {
    // Swallowed on purpose: cancelling must never turn the timeout into
    // another error.
  }
}

async function readBodyBeforeDeadline(
  response: Response,
  remainingMs: number,
): Promise<BodyRead> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The reader is taken inside the try: a body that was read already throws
    // here, and that is a failed read like any other.
    reader = response.body?.getReader();
    const text = await Promise.race([
      readWholeBody(reader),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SuggestionTimeout()), remainingMs);
      }),
    ]);
    return { kind: "ok", text };
  } catch (thrown) {
    if (thrown instanceof SuggestionTimeout) {
      // The body is cancelled before the 504 goes out, so a stalled service
      // does not keep the connection open behind the answer.
      await cancelBody(reader);
      return { kind: "timeout" };
    }
    return { kind: "failed" };
  } finally {
    // The timer is cleared either way: a deadline nobody waits for any more
    // must not keep the edge awake.
    if (timer !== undefined) clearTimeout(timer);
  }
}

// A scheduled time has to be a whole instant. A date with nothing else
// ("2027-01-01Z") is read by Date.parse as midnight, and an hour with no
// minutes ("2027-01-01T10Z") is not a time at all: both would publish the post
// at a moment the caller never asked for. An instant without an explicit offset
// is ambiguous too: two machines read it as two different instants, and the
// post would publish at the wrong hour. A trailing Z or a +HH:MM offset is
// required.
const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;

function invalidBody(failure: { details: unknown }): ActionResult {
  return error(400, "INVALID_REQUEST", "Invalid request body", failure.details);
}

function actionErrorCode(result: ActionResult): string {
  const failure = result.body.error as { code?: unknown } | undefined;
  return typeof failure?.code === "string" ? failure.code : "ERROR";
}

// What a refusal is about: the owner, and the ids that were in play. Nothing
// else is ever recorded, so an id that the caller made up is not written down.
interface RefusalSubject {
  userId: string;
  postId?: string;
  accountId?: string;
}

// The readable half of a refusal: ids and the route. The caller's raw input
// is never echoed, so an id that is not a uuid never reaches the log.
function describeSubject(route: string, subject: RefusalSubject): string {
  const user = `user ${subject.userId}`;
  if (subject.postId) return `post ${subject.postId}, ${user}`;
  if (subject.accountId && isValidUuid(subject.accountId)) {
    return `account ${subject.accountId}, ${user}`;
  }
  if (route === "accounts/health") return `account unknown, ${user}`;
  if (route.startsWith("posts/")) return `post unknown, ${user}`;
  return user;
}

// The durable half of a refusal: one system_logs row per refusal, so a
// refusal nobody watched still leaves a trace (project rule: every early
// return that refuses work writes a log row). The row itself is written by
// the one writer (./refusalLog.ts), so the route, the code, the status and
// the ids live in exactly one place: never the request body, never a token,
// never the error text the caller was given.
async function writeRefusalRow(
  deps: PostActionDeps,
  route: string,
  subject: RefusalSubject,
  result: ActionResult,
): Promise<void> {
  await recordApiRefusal(deps.supabase, {
    userId: subject.userId,
    route,
    code: actionErrorCode(result),
    status: result.status,
    postId: subject.postId,
    accountId: subject.accountId,
  });
}

// Every refusal leaves a line behind and a row in the database. Ids only:
// never a token, never a request body.
async function refuse(
  deps: PostActionDeps,
  route: string,
  subject: RefusalSubject,
  result: ActionResult,
): Promise<ActionResult> {
  console.warn(
    `[n8n-api] ${route}: ${actionErrorCode(result)} (${describeSubject(route, subject)})`,
  );
  await writeRefusalRow(deps, route, subject, result);
  return result;
}

// A refusal is logged; a server fault is not, because the fault was already logged
// where it happened.
async function refuseOrFail(
  deps: PostActionDeps,
  route: string,
  subject: RefusalSubject,
  result: ActionResult,
): Promise<ActionResult> {
  if (result.status >= 500) return result;
  return await refuse(deps, route, subject, result);
}

// One answer for every caller that hands over something that is not a post id,
// so the wording of the refusal cannot drift between routes.
function invalidPostId(): ActionResult {
  return error(
    400,
    "INVALID_POST_ID",
    "post_id must be a Postora post UUID (from list_posts or get_post).",
  );
}

function requirePostId(body: unknown): string | ActionResult {
  const parsed = validateRequestBody(PostIdSchema, body);
  if (!parsed.success) return invalidBody(parsed);
  if (!isValidUuid(parsed.data.post_id)) {
    return invalidPostId();
  }
  // The trimmed id is the one that is used: the guard validates a trimmed
  // value, so the trimmed value is what reaches the query and the log.
  return parsed.data.post_id.trim();
}

// The body is read by the handler, not by the router. When the router parsed
// it first, a malformed or truncated body threw out of the route, the router's
// outer catch answered with a generic 500, and the rate-limit headers were
// dropped on the way out. A body that cannot be parsed is the caller's
// mistake, so it gets the same stable 400 every other refusal gets.
async function parseBody(
  readBody: () => Promise<unknown>,
): Promise<{ body: unknown } | ActionResult> {
  try {
    return { body: await readBody() };
  } catch {
    return error(400, "INVALID_REQUEST", "The request body is not valid JSON.");
  }
}

interface PostRow {
  id: string;
  status: string;
  scheduled_at?: string | null;
  metadata?: Record<string, unknown> | null;
  media_file_ids?: string[] | null;
}

// Every post use case needs the same owned read, and every one of them has to
// refuse the same way when the row is missing or unreadable.
async function readOwnedPost(
  deps: PostActionDeps,
  route: string,
  postId: string,
  userId: string,
  columns: string,
): Promise<PostRow | ActionResult> {
  const { data, error: readError } = await deps.supabase
    .from("posts")
    .select(columns)
    .eq("id", postId)
    .eq("user_id", userId)
    .maybeSingle();

  if (readError) {
    console.error(`[n8n-api] ${route}: reading post ${postId} failed: ${readError.message}`);
    return error(500, "INTERNAL_ERROR", "Reading the post failed. Please try again.");
  }
  if (!data) return await refuse(deps, route, { userId, postId }, NOT_FOUND);
  return data as PostRow;
}

// The helpers below answer with either a row or an ActionResult, so the caller has
// to tell them apart before it goes on.
function isActionResult(value: unknown): value is ActionResult {
  return typeof value === "object" && value !== null &&
    "status" in value && "body" in value;
}

function isFutureScheduled(
  post: { status?: string | null; scheduled_at?: string | null },
  now: Date,
): boolean {
  return SCHEDULED_STATUSES.includes(String(post.status)) &&
    typeof post.scheduled_at === "string" &&
    post.scheduled_at.length > 0 &&
    Date.parse(post.scheduled_at) > now.getTime();
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

// The database refuses a write to a TikTok review post that is locked: the
// trigger raises P0001 with the DETAIL 'TIKTOK_REVIEW_POST_LOCKED'. That is a
// decision, not a fault, so it is answered with a 409 and not with a 500.
// PostgREST carries the DETAIL in `details`; the other two places are read
// as well, because the same text can arrive in any of them.
const TIKTOK_PUBLISH_LOCK_DETAIL = "TIKTOK_REVIEW_POST_LOCKED";

function isTikTokPublishLock(
  err: { code?: unknown; details?: unknown; detail?: unknown; message?: unknown } | null,
): boolean {
  if (!err || err.code !== "P0001") return false;
  return [err.details, err.detail, err.message].some((value) =>
    typeof value === "string" && value.includes(TIKTOK_PUBLISH_LOCK_DETAIL)
  );
}

// The answer carries the database's own message when that message is safe to
// show, because the same lock marker covers both a post that is mid-publish
// (transient) and a post that has already gone to TikTok (permanent); a message
// that is empty, carries the marker itself, or trips the sensitive-info check
// falls back to a fixed wording.
function tiktokLockMessage(err: { message?: unknown } | null): string {
  const message = typeof err?.message === "string" ? err.message.trim() : "";
  if (
    message === "" ||
    message.includes(TIKTOK_PUBLISH_LOCK_DETAIL) ||
    containsSensitiveInfo(message)
  ) {
    return "This TikTok post can't be changed right now.";
  }
  return message;
}

// ── the two writes, on the database clock ─────────────────────────────────────

// The cancel and the reschedule are one RPC each, so the deadline is compared
// with now() inside the database: the clock that decides whether a post is
// still in the future is the clock the scheduler publishes on, not the clock of
// the edge worker that answered the request (issue #281). The compare-and-set
// against the scheduler lives in the same place, so the two can never disagree.
//
// PostgREST answers PGRST202 when the function is not in the schema cache: the
// migration that creates it has not been applied to this database yet. The
// migrations are applied by the owner separately from the deploys of this
// function, so the two can be apart for a while. The fallback below keeps the
// route working on the old app-clock path until the migration lands, and it
// disappears with it.
const RPC_MISSING_CODE = "PGRST202";

function isMissingRpc(err: { code?: unknown } | null): boolean {
  return err !== null && err !== undefined && err.code === RPC_MISSING_CODE;
}

// ── 1. posts/cancel ────────────────────────────────────────────────────────────

// The refusal the cancel made before the RPC existed: the post is not a
// scheduled post in the future, so it may not be cancelled.
function notScheduledCancelRefusal(post: PostRow): ActionResult {
  return error(
    409,
    "POST_NOT_SCHEDULED",
    "Only a scheduled post whose time has not come yet can be cancelled.",
    { status: post.status, scheduled_at: post.scheduled_at ?? null },
  );
}

export async function cancelScheduledPost(
  deps: PostActionDeps,
  userId: string,
  body: unknown,
): Promise<ActionResult> {
  const route = "posts/cancel";
  const postId = requirePostId(body);
  if (typeof postId !== "string") {
    return await refuse(deps, route, { userId }, postId);
  }

  const read = await readOwnedPost(deps, route, postId, userId, "id, status, scheduled_at");
  if (isActionResult(read)) return read;
  const post = read;

  // The write goes first and the database decides: the RPC compares the
  // deadline with now() inside the database, so the clock of the edge worker
  // that answered the request cannot refuse a cancel the database allows.
  const outcome = await cancelScheduledRow(deps, route, { postId, userId });

  if (outcome.kind === "missing") {
    // The migration that creates the RPC has not been applied to this
    // database yet: the deadline is read on the edge clock, as it was before
    // the RPC existed.
    if (!isFutureScheduled(post, deps.now())) {
      return await refuse(deps, route, { userId, postId }, notScheduledCancelRefusal(post));
    }
    const refusal = await cancelScheduledRowOnAppClock(deps, route, { postId, userId });
    if (refusal) return await refuseOrFail(deps, route, { userId, postId }, refusal);
    return ok({ post_id: postId, cancelled: true });
  }

  if (outcome.kind === "not_deleted") {
    // The database deleted no row: the post is no longer a scheduled post in
    // the future, so its time has come or the scheduler took it.
    if (!SCHEDULED_STATUSES.includes(post.status)) {
      return await refuse(deps, route, { userId, postId }, notScheduledCancelRefusal(post));
    }
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_STATE_CHANGED",
        "The post changed while it was being cancelled (it may already be publishing). Check get_post.",
      ),
    );
  }

  if (outcome.kind === "refused") {
    return await refuseOrFail(deps, route, { userId, postId }, outcome.result);
  }

  return ok({ post_id: postId, cancelled: true });
}

// The answer of the cancel: the row is gone, the row is still there, the
// function is not in the database yet, or the database refused.
type CancelOutcome =
  | { kind: "cancelled" }
  | { kind: "not_deleted" }
  | { kind: "missing" }
  | { kind: "refused"; result: ActionResult };

// Compare-and-set: the scheduler claims the same row by flipping it to `processing`,
// so the delete only lands while the post is still scheduled for the future. The
// platform_posts rows go with it through the existing ON DELETE CASCADE.
async function cancelScheduledRow(
  deps: PostActionDeps,
  route: string,
  request: { postId: string; userId: string },
): Promise<CancelOutcome> {
  const { data: cancelled, error: cancelError } = await deps.supabase.rpc(
    "mcp_cancel_scheduled_post",
    { p_user_id: request.userId, p_post_id: request.postId },
  );

  if (cancelError) {
    if (isMissingRpc(cancelError)) {
      console.warn(
        `[n8n-api] ${route}: mcp_cancel_scheduled_post is not in the database yet, falling back to the app-clock delete`,
      );
      return { kind: "missing" };
    }
    // The database refused the delete on purpose, so the caller is told what
    // the database said instead of being handed a fault.
    if (isTikTokPublishLock(cancelError)) {
      console.warn(
        `[n8n-api] ${route}: post ${request.postId} is locked by a TikTok publish and cannot be changed`,
      );
      return {
        kind: "refused",
        result: error(409, "POST_LOCKED", tiktokLockMessage(cancelError)),
      };
    }
    console.error(
      `[n8n-api] ${route}: deleting post ${request.postId} failed: ${cancelError.message}`,
    );
    return {
      kind: "refused",
      result: error(500, "INTERNAL_ERROR", "Cancelling the post failed. Please try again."),
    };
  }
  // The row was not deleted: the post is no longer a scheduled post in the
  // future, so the scheduler has it (or its time has come).
  if (cancelled !== true) return { kind: "not_deleted" };
  return { kind: "cancelled" };
}

// The path the route used before the RPC existed: the deadline is read on the
// edge clock. It runs only while the migration that creates the RPC has not
// been applied to this database.
async function cancelScheduledRowOnAppClock(
  deps: PostActionDeps,
  route: string,
  request: { postId: string; userId: string },
): Promise<ActionResult | null> {
  // The deadline is checked at the moment of the write, not when the request
  // began: a post whose time came while it was being read must not be deleted.
  const writeNow = deps.now();
  const { data: deleted, error: deleteError } = await deps.supabase
    .from("posts")
    .delete()
    .eq("id", request.postId)
    .eq("user_id", request.userId)
    .in("status", SCHEDULED_STATUSES)
    .gt("scheduled_at", writeNow.toISOString())
    .select("id");

  if (deleteError) {
    // The database refused the delete on purpose, so the caller is told what
    // the database said instead of being handed a fault.
    if (isTikTokPublishLock(deleteError)) {
      console.warn(
        `[n8n-api] ${route}: post ${request.postId} is locked by a TikTok publish and cannot be changed`,
      );
      return error(
        409,
        "POST_LOCKED",
        tiktokLockMessage(deleteError),
      );
    }
    console.error(
      `[n8n-api] ${route}: deleting post ${request.postId} failed: ${deleteError.message}`,
    );
    return error(500, "INTERNAL_ERROR", "Cancelling the post failed. Please try again.");
  }
  if (!deleted || deleted.length === 0) {
    return error(
      409,
      "POST_STATE_CHANGED",
      "The post changed while it was being cancelled (it may already be publishing). Check get_post.",
    );
  }
  return null;
}

// ── 2. posts/reschedule ────────────────────────────────────────────────────────

// A post created by the TikTok review flow is bound to the instant the user
// consented to: process-post refuses to publish it when posts.scheduled_at no
// longer matches the consented instant on the review submission, so a reschedule
// here would break the publish instead of moving it.
const CONSENT_BOUND_POST = error(
  409,
  "CONSENT_BOUND_POST",
  "This post was scheduled through the TikTok review consent flow; reschedule it from the Postora dashboard so the consent is renewed.",
);

// The review submission a TikTok review post was created through. A post that
// carries one may not be moved from here.
function isConsentBoundPost(post: PostRow): boolean {
  const submissionId = post.metadata?.tiktok_review_submission_id;
  return typeof submissionId === "string" && submissionId.length > 0;
}

// The refusal a reschedule made before the RPC existed: the post is not a
// scheduled post in the future, so it may not be moved.
function notScheduledRescheduleRefusal(): ActionResult {
  return error(
    409,
    "POST_NOT_SCHEDULED",
    "Only a scheduled post whose time has not come yet can be rescheduled.",
  );
}

// The furthest ahead a post may be moved: two years from now. A date years
// away is not a schedule, it is a row that sits in the queue for a time
// nobody is going to see.
const MAX_RESCHEDULE_AHEAD_MS = 730 * 24 * 60 * 60 * 1000;

export async function reschedulePost(
  deps: PostActionDeps,
  userId: string,
  body: unknown,
): Promise<ActionResult> {
  const route = "posts/reschedule";
  const parsed = validateRequestBody(RescheduleSchema, body);
  if (!parsed.success) {
    return await refuse(deps, route, { userId }, invalidBody(parsed));
  }
  const { post_id: rawPostId, scheduled_at: scheduledAt } = parsed.data;
  if (!isValidUuid(rawPostId)) {
    return await refuse(deps, route, { userId }, invalidPostId());
  }
  // The trimmed id is the one that is used: the guard validates a trimmed
  // value, so the trimmed value is what reaches the query and the log.
  const postId = rawPostId.trim();

  // Only the shape of the instant is checked here, before the post is even
  // read: a time that cannot be published at all is the caller's mistake, not
  // the post's state. Whether it is still in the future is the database's
  // answer, not the edge clock's.
  const malformed = scheduledAtRefusal(scheduledAt);
  if (malformed) {
    return await refuse(deps, route, { userId, postId }, malformed);
  }

  // Checked before the post is read, so a date nobody can publish to costs
  // nothing.
  if (Date.parse(scheduledAt) > deps.now().getTime() + MAX_RESCHEDULE_AHEAD_MS) {
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(400, "SCHEDULED_AT_TOO_FAR", "scheduled_at must be within 2 years from now."),
    );
  }

  const read = await readOwnedPost(deps, route, postId, userId, "id, status, scheduled_at, metadata");
  if (isActionResult(read)) return read;
  const post = read;

  // The consent of a TikTok review post covers one account and one publish
  // instant, so the post may not be moved from here.
  if (isConsentBoundPost(post)) {
    return await refuse(deps, route, { userId, postId }, CONSENT_BOUND_POST);
  }

  // Only the instant is written. The timezone is a label for the UI, and
  // rebuilding the whole metadata object from an earlier read would overwrite a
  // dashboard edit that landed in the meantime.
  const payload: Record<string, unknown> = {
    scheduled_at: new Date(scheduledAt).toISOString(),
  };

  // The move goes first and the database decides: the RPC compares the
  // deadline with now() inside the database, so the clock of the edge worker
  // that answered the request cannot refuse a reschedule the database allows.
  const outcome = await rescheduleRow(deps, route, { postId, userId, payload });

  if (outcome.kind === "updated") {
    return ok({ post: outcome.post, previous_scheduled_at: post.scheduled_at });
  }
  if (outcome.kind === "in_past") {
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(400, "SCHEDULED_AT_IN_PAST", "scheduled_at must be in the future."),
    );
  }
  if (outcome.kind === "unchanged") {
    // The database moved no row: the post is not a scheduled post any more.
    if (!SCHEDULED_STATUSES.includes(post.status)) {
      return await refuse(deps, route, { userId, postId }, notScheduledRescheduleRefusal());
    }
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_STATE_CHANGED",
        "The post changed while it was being rescheduled (it may already be publishing). Check get_post.",
      ),
    );
  }
  if (outcome.kind === "missing") {
    // The migration that creates the RPC has not been applied to this database
    // yet: the deadline is read on the edge clock, as it was before the RPC
    // existed.
    const now = deps.now();
    if (Date.parse(scheduledAt) <= now.getTime()) {
      return await refuse(
        deps,
        route,
        { userId, postId },
        error(400, "SCHEDULED_AT_IN_PAST", "scheduled_at must be in the future."),
      );
    }
    if (!isFutureScheduled(post, now)) {
      return await refuse(deps, route, { userId, postId }, notScheduledRescheduleRefusal());
    }
    const fallback = await rescheduleRowOnAppClock(deps, route, { postId, userId, payload });
    if (isActionResult(fallback)) {
      return await refuseOrFail(deps, route, { userId, postId }, fallback);
    }
    return ok({ post: fallback.post, previous_scheduled_at: post.scheduled_at });
  }
  return await refuseOrFail(deps, route, { userId, postId }, outcome.result);
}

// The offset of an ISO 8601 instant in minutes, or null when the string does
// not end in one. A Z offset is zero minutes.
function offsetMinutesOf(value: string): number | null {
  if (/z$/i.test(value)) return 0;
  const match = /([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

// Date.parse accepts a day the calendar does not have: "2026-02-30" is read
// as the second of March, so the post would be published on a day nobody asked
// for. The written date is checked against the calendar instead: the parsed
// instant, shifted by the offset that was written (nothing for a Z), has to
// land on the same year, month and day.
function hasRealCalendarDate(value: string): boolean {
  const written = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  const offsetMinutes = offsetMinutesOf(value);
  if (!written || offsetMinutes === null) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const local = new Date(parsed + offsetMinutes * 60_000);
  return local.getUTCFullYear() === Number(written[1]) &&
    local.getUTCMonth() + 1 === Number(written[2]) &&
    local.getUTCDate() === Number(written[3]);
}

// The shape of the requested instant is checked before the post is even read:
// a time that cannot be published at all is the caller's mistake, not the
// post's state.
//
// Only the shape is checked here. Whether the instant is still in the future
// is the database's answer, not the edge clock's: the clock that decides is
// the clock the scheduler publishes on.
function scheduledAtRefusal(scheduledAt: string): ActionResult | null {
  if (
    !ISO_DATE_TIME_RE.test(scheduledAt) ||
    !Number.isFinite(Date.parse(scheduledAt)) ||
    !hasRealCalendarDate(scheduledAt)
  ) {
    return error(
      400,
      "INVALID_SCHEDULED_AT",
      "scheduled_at must be an ISO 8601 timestamp with a UTC offset, e.g. 2026-06-05T14:30:00Z or 2026-06-05T17:30:00+03:00.",
    );
  }
  return null;
}

// The answer of the reschedule: the post was moved, the requested instant has
// come, the database moved no row, the function is not in the database yet, or
// the database refused.
type RescheduleOutcome =
  | { kind: "updated"; post: Record<string, unknown> }
  | { kind: "in_past" }
  | { kind: "unchanged" }
  | { kind: "missing" }
  | { kind: "refused"; result: ActionResult };

async function rescheduleRow(
  deps: PostActionDeps,
  route: string,
  request: {
    postId: string;
    userId: string;
    payload: Record<string, unknown>;
  },
): Promise<RescheduleOutcome> {
  const requestedAt = String(request.payload.scheduled_at);
  const { data: outcome, error: rescheduleError } = await deps.supabase.rpc(
    "mcp_reschedule_post",
    {
      p_user_id: request.userId,
      p_post_id: request.postId,
      p_scheduled_at: requestedAt,
    },
  );

  if (rescheduleError) {
    if (isMissingRpc(rescheduleError)) {
      console.warn(
        `[n8n-api] ${route}: mcp_reschedule_post is not in the database yet, falling back to the app-clock update`,
      );
      return { kind: "missing" };
    }
    // The database refused the update on purpose, so the caller is told what
    // the database said instead of being handed a fault.
    if (isTikTokPublishLock(rescheduleError)) {
      console.warn(
        `[n8n-api] ${route}: post ${request.postId} is locked by a TikTok publish and cannot be changed`,
      );
      return {
        kind: "refused",
        result: error(409, "POST_LOCKED", tiktokLockMessage(rescheduleError)),
      };
    }
    // A refusal of the quota of section 4.9 is a refusal the caller can act
    // on, and it carries the quota object with it. It is not a fault, so it
    // must not be answered as one.
    const refusal = readQuotaRefusal(rescheduleError);
    if (refusal) {
      const answer = quotaRefusalAnswer(refusal);
      return {
        kind: "refused",
        result: error(answer.status, answer.code, answer.message, answer.quota ?? undefined),
      };
    }
    console.error(
      `[n8n-api] ${route}: updating post ${request.postId} failed: ${rescheduleError.message}`,
    );
    return {
      kind: "refused",
      result: error(500, "INTERNAL_ERROR", "Rescheduling the post failed. Please try again."),
    };
  }

  const result = (outcome ?? {}) as { outcome?: unknown; post?: unknown };
  if (result.outcome === "updated") {
    if (typeof result.post !== "object" || result.post === null) {
      // The database moved the post but did not say where it went to: that is
      // a failed read, not a reschedule the caller may trust.
      console.error(
        `[n8n-api] ${route}: the database updated post ${request.postId} without returning it`,
      );
      return {
        kind: "refused",
        result: error(500, "INTERNAL_ERROR", "Rescheduling the post failed. Please try again."),
      };
    }
    return { kind: "updated", post: result.post as Record<string, unknown> };
  }
  if (result.outcome === "in_past") return { kind: "in_past" };
  if (result.outcome === "unchanged") return { kind: "unchanged" };
  console.error(
    `[n8n-api] ${route}: the database answered an unknown reschedule outcome for post ${request.postId}`,
  );
  return {
    kind: "refused",
    result: error(500, "INTERNAL_ERROR", "Rescheduling the post failed. Please try again."),
  };
}

// The path the route used before the RPC existed: the deadline is read on the
// edge clock. It runs only while the migration that creates the RPC has not
// been applied to this database.
async function rescheduleRowOnAppClock(
  deps: PostActionDeps,
  route: string,
  request: {
    postId: string;
    userId: string;
    payload: Record<string, unknown>;
  },
): Promise<{ post: Record<string, unknown> } | ActionResult> {
  // Both instants are checked at the moment of the write, not when the request
  // began: the clock is read again here, so a time that passed while the post
  // was being read cannot slip through.
  const writeNow = deps.now();
  const requestedAt = Date.parse(String(request.payload.scheduled_at));
  if (requestedAt <= writeNow.getTime()) {
    return error(400, "SCHEDULED_AT_IN_PAST", "scheduled_at must be in the future.");
  }

  const { data: rows, error: updateError } = await deps.supabase
    .from("posts")
    .update(request.payload)
    .eq("id", request.postId)
    .eq("user_id", request.userId)
    .in("status", SCHEDULED_STATUSES)
    .gt("scheduled_at", writeNow.toISOString())
    .select("id, status, scheduled_at");

  if (updateError) {
    // The database refused the update on purpose, so the caller is told what
    // the database said instead of being handed a fault.
    if (isTikTokPublishLock(updateError)) {
      console.warn(
        `[n8n-api] ${route}: post ${request.postId} is locked by a TikTok publish and cannot be changed`,
      );
      return error(
        409,
        "POST_LOCKED",
        tiktokLockMessage(updateError),
      );
    }
    // The app-clock fallback has the same refusals as the RPC path: a quota
    // refusal is a refusal the caller can act on, not a fault.
    const refusal = readQuotaRefusal(updateError);
    if (refusal) {
      const answer = quotaRefusalAnswer(refusal);
      return error(answer.status, answer.code, answer.message, answer.quota ?? undefined);
    }
    console.error(
      `[n8n-api] ${route}: updating post ${request.postId} failed: ${updateError.message}`,
    );
    return error(500, "INTERNAL_ERROR", "Rescheduling the post failed. Please try again.");
  }
  if (!rows || rows.length === 0) {
    return error(
      409,
      "POST_STATE_CHANGED",
      "The post changed while it was being rescheduled (it may already be publishing). Check get_post.",
    );
  }
  return { post: rows[0] };
}

// ── 3. accounts/health ─────────────────────────────────────────────────────────

export type RefreshErrorCode =
  | "TOKEN_EXPIRED"
  | "PERMISSION_REVOKED"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "UNKNOWN_ERROR";

const VALID_HEALTH_PLATFORMS = new Set([
  "facebook",
  "instagram",
  "tiktok",
  "twitter",
  "linkedin",
  "youtube",
  "pinterest",
  "threads",
  "bluesky",
  "whatsapp",
  "reddit",
]);

export function classifyRefreshErrorCode(lastRefreshError: string | null): RefreshErrorCode | null {
  if (!lastRefreshError || !lastRefreshError.trim()) return null;
  const lower = lastRefreshError.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("429") || lower.includes("too many")) {
    return "RATE_LIMITED";
  }
  if (
    lower.includes("500") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("timeout") ||
    lower.includes("timed out")
  ) {
    return "UPSTREAM_ERROR";
  }
  if (lower.includes("revoked") || lower.includes("permission") || lower.includes("unauthorized")) {
    return "PERMISSION_REVOKED";
  }
  if (lower.includes("expired") || lower.includes("invalid_grant") || lower.includes("invalid_token")) {
    return "TOKEN_EXPIRED";
  }
  return "UNKNOWN_ERROR";
}

function evaluateAccountHealth(
  account: Record<string, unknown>,
  nowMs: number,
) {
  const expiresMs = account.token_expires_at ? Date.parse(String(account.token_expires_at)) : NaN;
  const tokenExpired = Number.isFinite(expiresMs) ? expiresMs <= nowMs : null;
  const daysUntilExpiry = Number.isFinite(expiresMs)
    ? Math.floor((expiresMs - nowMs) / 86_400_000)
    : null;
  const lastRefreshError = typeof account.last_refresh_error === "string"
    ? (containsSensitiveInfo(account.last_refresh_error) ? "redacted" : account.last_refresh_error)
    : null;
  const needsReauth = account.needs_reauth === true;
  const isActive = account.is_active === true;

  // An account that is inactive, needs a reconnect or carries an expired token
  // is not healthy. A token whose expiry is unknown is neither healthy nor
  // unhealthy: the answer is null, so the caller reads an indeterminate state
  // instead of a "healthy" nobody has checked.
  const healthy = !isActive || needsReauth || tokenExpired === true
    ? false
    : tokenExpired === null
    ? null
    : true;

  return {
    id: account.id,
    platform: account.platform,
    platform_username: account.platform_username ?? null,
    is_active: account.is_active,
    needs_reauth: needsReauth,
    failure_count: account.failure_count ?? 0,
    last_refresh_error: lastRefreshError,
    refresh_error_code: classifyRefreshErrorCode(typeof account.last_refresh_error === "string" ? account.last_refresh_error : null),
    token_expires_at: account.token_expires_at ?? null,
    token_expired: tokenExpired,
    days_until_expiry: daysUntilExpiry,
    healthy,
  };
}

export async function checkAccountHealth(
  deps: PostActionDeps,
  userId: string,
  accountId: string | null,
): Promise<ActionResult> {
  const route = "accounts/health";
  if (!accountId) {
    return await refuse(
      deps,
      route,
      { userId },
      error(400, "INVALID_ACCOUNT_ID", "social_account_id is required."),
    );
  }
  if (!isValidUuid(accountId)) {
    // The id the caller sent is not a uuid, so it is not recorded: only a
    // real account uuid is written down. It is not echoed back either: the
    // answer says what a valid id looks like, not what the caller sent.
    return await refuse(
      deps,
      route,
      { userId },
      error(
        400,
        "INVALID_ACCOUNT_ID",
        "social_account_id must be a Postora account UUID (from GET /api/v1/accounts).",
      ),
    );
  }

  // Never the tokens: this answer is read by a workflow, not by a person with a
  // permission problem to solve.
  const { data, error: readError } = await deps.supabase
    .from("social_accounts")
    .select("id, platform, platform_username, is_active, needs_reauth, failure_count, last_refresh_error, token_expires_at")
    .eq("id", accountId)
    .eq("user_id", userId)
    .maybeSingle();

  if (readError) {
    console.error(`[n8n-api] ${route}: reading social account ${accountId} failed: ${readError.message}`);
    return error(500, "INTERNAL_ERROR", "Reading the social account failed. Please try again.");
  }
  if (!data) {
    return await refuse(
      deps,
      route,
      { userId, accountId },
      error(
        404,
        "ACCOUNT_NOT_FOUND",
        "Social account not found or not owned by the authenticated user.",
      ),
    );
  }

  const evaluated = evaluateAccountHealth(data as Record<string, unknown>, deps.now().getTime());

  return ok({
    account: {
      id: evaluated.id,
      platform: evaluated.platform,
      platform_username: evaluated.platform_username,
      is_active: evaluated.is_active,
      needs_reauth: evaluated.needs_reauth,
      failure_count: evaluated.failure_count,
      last_refresh_error: evaluated.last_refresh_error,
      token_expires_at: evaluated.token_expires_at,
      token_expired: evaluated.token_expired,
      days_until_expiry: evaluated.days_until_expiry,
      healthy: evaluated.healthy,
    },
  });
}

export async function checkAllAccountsHealth(
  deps: PostActionDeps,
  userId: string,
  options: { platform?: string | null; onlyUnhealthy?: boolean } = {},
): Promise<ActionResult> {
  const route = "/api/v1/accounts/health/all";
  const platform = options.platform?.trim() || null;
  if (platform && !VALID_HEALTH_PLATFORMS.has(platform)) {
    return await refuse(
      deps,
      route,
      { userId },
      error(400, "INVALID_PLATFORM", "Unsupported platform filter."),
    );
  }

  const readSupabase = asReadSupabase(deps.supabase);
  const wsRes = await loadOwnedWorkspaceIdsForOwner(readSupabase, userId);
  if (!wsRes.ok) {
    console.error(`[n8n-api] ${route}: reading owned workspaces failed: ${wsRes.error.message}`);
    return error(500, "INTERNAL_ERROR", "Reading social accounts failed. Please try again.");
  }

  const { rows, error: readError } = await fetchAllPaged(() => {
    let query = readSupabase
      .from("social_accounts")
      .select("id, platform, is_active, needs_reauth, failure_count, last_refresh_error, token_expires_at")
      .eq("user_id", userId);

    query = applyOwnedWorkspaceFilter(query, wsRes.ids);

    if (platform) {
      query = query.eq("platform", platform);
    }

    return query
      .order("connected_at", { ascending: false })
      .order("id", { ascending: true });
  });

  if (readError) {
    console.error(`[n8n-api] ${route}: reading social accounts failed: ${readError.message}`);
    return error(500, "INTERNAL_ERROR", "Reading social accounts failed. Please try again.");
  }

  const nowMs = deps.now().getTime();
  const allAccounts = rows.map((row) => {
    const evaluated = evaluateAccountHealth(row, nowMs);
    // New Phase 2 read tool omits raw platform_username and raw last_refresh_error
    // per Rule 2 (no third-party text on /mcp read tools).
    return {
      id: evaluated.id,
      platform: evaluated.platform,
      is_active: evaluated.is_active,
      needs_reauth: evaluated.needs_reauth,
      failure_count: evaluated.failure_count,
      refresh_error_code: evaluated.refresh_error_code,
      token_expires_at: evaluated.token_expires_at,
      token_expired: evaluated.token_expired,
      days_until_expiry: evaluated.days_until_expiry,
      healthy: evaluated.healthy,
    };
  });

  const summary = {
    total: allAccounts.length,
    healthy: allAccounts.filter((a) => a.healthy === true).length,
    unhealthy: allAccounts.filter((a) => a.healthy === false).length,
    indeterminate: allAccounts.filter((a) => a.healthy === null).length,
  };

  const accounts = options.onlyUnhealthy
    ? allAccounts.filter((a) => a.healthy === false)
    : allAccounts;

  return ok({
    summary,
    accounts,
  });
}

// ── 4. best-times ──────────────────────────────────────────────────────────────

export interface PostingHistogram {
  hourCounts: Record<number, number>;
  dayCounts: Record<number, number>;
  totalPosts: number;
}

export function computePostingHistogram(
  postedAts: string[],
  timeZone: string,
): PostingHistogram {
  const hourCounts: Record<number, number> = {};
  const dayCounts: Record<number, number> = {};
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
    weekday: "short",
  });
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  let totalPosts = 0;

  for (const postedAt of postedAts) {
    const date = new Date(postedAt);
    if (Number.isNaN(date.getTime())) continue;
    const parts = formatter.formatToParts(date);
    const hourPart = parts.find((part) => part.type === "hour");
    const weekdayPart = parts.find((part) => part.type === "weekday");
    if (!hourPart || !weekdayPart) continue;
    const hour = Number(hourPart.value);
    const day = weekdays.indexOf(weekdayPart.value);
    if (!Number.isFinite(hour) || day < 0) continue;
    hourCounts[hour] = (hourCounts[hour] ?? 0) + 1;
    dayCounts[day] = (dayCounts[day] ?? 0) + 1;
    totalPosts += 1;
  }

  return { hourCounts, dayCounts, totalPosts };
}

// The day a suggestion names is a weekday: "Funday" is not a day the caller
// can schedule on, and an empty one is not a day either. The model's spelling
// is not trusted, so the day is checked against the seven real ones instead of
// against a pattern that would accept any word.
const BEST_TIME_DAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

// The time is a wall-clock time in one of the two formats a caller writes: the
// 12-hour format the model is asked for ("11:00 AM") and the 24-hour format
// ("18:30"). "25:90" is not a time, and neither is "13:00 PM": the hour of a
// 12-hour clock never goes past twelve, and the minutes never past fifty-nine.
const BEST_TIME_12_HOUR_RE = /^(0?[1-9]|1[0-2]):[0-5]\d\s?(AM|PM)$/i;
const BEST_TIME_24_HOUR_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

function isBestTimeDay(value: string): boolean {
  return BEST_TIME_DAYS.includes(value.trim().toLowerCase());
}

function isBestTimeClock(value: string): boolean {
  const trimmed = value.trim();
  return BEST_TIME_12_HOUR_RE.test(trimmed) || BEST_TIME_24_HOUR_RE.test(trimmed);
}

// A suggestion is only usable when every field the caller schedules from is
// there and carries a value: the platform, the day, the time, a score between
// 0 and 100, and the reason. The model is asked for that shape, but the answer
// is whatever came back, so the shape is checked rather than assumed.
export function isBestTimeSuggestion(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  // A field of the right type is not enough: an empty platform, day, time or
  // reason carries nothing the caller can schedule from, so it is refused the
  // same way a missing field is.
  if (typeof item.platform !== "string" || item.platform.trim().length === 0) return false;
  if (typeof item.day !== "string" || !isBestTimeDay(item.day)) return false;
  if (typeof item.time !== "string" || !isBestTimeClock(item.time)) return false;
  if (typeof item.reason !== "string" || item.reason.trim().length === 0) return false;
  return typeof item.score === "number" &&
    Number.isFinite(item.score) &&
    item.score >= 0 &&
    item.score <= 100;
}

// One platform, one history, one AI call. The suggestion service takes a
// single historicalData, so a platform asked about on its own is the only way
// to keep an Instagram post out of a TikTok suggestion.
async function requestSuggestions(
  deps: PostActionDeps,
  route: string,
  request: {
    platform: string;
    historicalData: PostingHistogram;
    userId: string;
  },
): Promise<{ suggestions: unknown[] } | ActionResult> {
  const { platform, historicalData, userId } = request;

  // The deadline is one deadline for the whole call: the headers and the body
  // together. The clock starts before the request goes out, because a body
  // that stalls after the headers arrived would otherwise be read for as long
  // as the service keeps the connection open.
  const timeoutMs = deps.bestTimesTimeoutMs ?? BEST_TIMES_TIMEOUT_MS;
  const startedAt = deps.now().getTime();

  // The suggestion service is called with the service role, so it has no user JWT
  // to read the caller from. The id of the API-key owner travels in the body
  // instead, so the AI call is logged against that user and not against nobody.
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${deps.supabaseUrl}/functions/v1/suggest-best-times`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deps.serviceRoleKey}`,
        },
        body: JSON.stringify({
          platforms: [platform],
          historicalData,
          user_id: userId,
        }),
      },
      timeoutMs,
      deps.fetcher,
    );
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    if (message === "Request timed out") {
      console.error(`[n8n-api] ${route}: the suggestion service did not answer within ${timeoutMs / 1000}s for ${platform} (user ${userId})`);
      return error(
        504,
        "BEST_TIMES_TIMEOUT",
        "The suggestion service did not answer in time. Try again.",
      );
    }
    console.error(`[n8n-api] ${route}: the suggestion service could not be reached for ${platform}`);
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }

  if (!response.ok) {
    console.error(`[n8n-api] ${route}: the suggestion service answered ${response.status} for ${platform}`);
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }

  // The body gets the rest of the same deadline. A body that never arrives is
  // a service that did not answer in time, not a service that had nothing to
  // say, so it is the same 504 the fetch timeout answers with.
  const remainingMs = Math.max(0, timeoutMs - (deps.now().getTime() - startedAt));
  const bodyRead = await readBodyBeforeDeadline(response, remainingMs);
  if (bodyRead.kind === "timeout") {
    console.error(`[n8n-api] ${route}: the suggestion service did not answer within ${timeoutMs / 1000}s for ${platform} (user ${userId})`);
    return error(
      504,
      "BEST_TIMES_TIMEOUT",
      "The suggestion service did not answer in time. Try again.",
    );
  }
  if (bodyRead.kind === "failed") {
    console.error(`[n8n-api] ${route}: the suggestion service's answer could not be read for ${platform} (user ${userId})`);
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }
  const bodyText = bodyRead.text;

  // A 2xx with a body that carries no suggestion list is a failed read, not an
  // empty result: answering 200 with no suggestions would tell the caller the
  // service had nothing to say, when in fact it never answered. An empty list
  // from the service is a failed read too: the service answered, and the
  // answer held nothing the caller can schedule.
  const json = parseJsonObject(bodyText);
  if (json === null || !Array.isArray(json.suggestions)) {
    console.error(`[n8n-api] ${route}: the suggestion service answered without a suggestions list for ${platform} (user ${userId})`);
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }

  // The service flags an answer it could not read: the list is empty because
  // the model's answer failed to parse, not because there was nothing to say.
  // That is a failed read too, so it is a 502 and never a 200 that carries no
  // suggestions.
  if (json.parse_failed === true) {
    console.error(`[n8n-api] best-times: the suggestion service could not read the model's answer (user ${userId})`);
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }

  // The service flags an answer that held nothing to schedule: the model
  // answered with an empty list, which the service recorded as a failed call.
  // It is a failed read here as well, so it is a 502 and never a 200 that
  // carries no suggestions.
  if (json.empty_result === true) {
    console.error(`[n8n-api] best-times: the suggestion service answered with an empty result (user ${userId})`);
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }

  // The service was asked about one platform, so every suggestion it answers
  // with has to be for that platform: a suggestion for another platform is not
  // an answer to this question. The platform the service answered with is
  // compared the way the request was written: trimmed and lowercased, so a
  // suggestion for " Instagram " is an answer about Instagram. A suggestion
  // that does not carry every field the caller schedules from is dropped for
  // the same reason.
  const returned = (json.suggestions as unknown[]) ?? [];

  // An empty list is a failed read, not an empty result: the service answered
  // with nothing at all, and answering 200 with no suggestions would tell the
  // caller the service had nothing to say, when in fact the call failed.
  if (returned.length === 0) {
    console.error(
      `[n8n-api] ${route}: the suggestion service answered with no suggestions for ${platform} (user ${userId})`,
    );
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }

  const suggestions = returned.filter((value) => {
    if (!isBestTimeSuggestion(value)) return false;
    const item = value as { platform: string };
    return String(item.platform).trim().toLowerCase() === platform.toLowerCase();
  });

  // A list the service answered with and that carries nothing usable is a
  // failed read, not an empty result: answering 200 with no suggestions would
  // tell the caller the service had nothing to say, when in fact it answered
  // with something that is not a suggestion.
  if (suggestions.length === 0) {
    console.error(
      `[n8n-api] ${route}: the suggestion service answered with no usable suggestion for ${platform} (user ${userId})`,
    );
    return error(502, "BEST_TIMES_FAILED", "Could not get suggestions right now. Try again.");
  }

  return { suggestions };
}

// The limit is per platform on purpose. One shared limit across the platforms
// asked for would let a busy platform push every row of another platform out
// of the read, and that platform would then be answered with an empty
// history.
const HISTORY_LIMIT_PER_PLATFORM = 500;

// The history of one platform, read on its own. The rows are the successful
// per-platform results, and the owner is enforced by the join to posts, so the
// read cannot reach another account's rows even though the service role is the
// one doing the reading.
async function readPlatformHistory(
  deps: PostActionDeps,
  route: string,
  request: { userId: string; platform: string },
): Promise<string[] | ActionResult> {
  const { data, error: readError } = await deps.supabase
    .from("platform_posts")
    .select("posted_at, posts!inner(user_id)")
    .eq("posts.user_id", request.userId)
    .eq("status", "success")
    .eq("platform", request.platform)
    .not("posted_at", "is", null)
    .order("posted_at", { ascending: false })
    .limit(HISTORY_LIMIT_PER_PLATFORM);

  if (readError) {
    console.error(`[n8n-api] ${route}: reading the posting history failed: ${readError.message}`);
    return error(500, "INTERNAL_ERROR", "Reading the posting history failed. Please try again.");
  }

  const postedAts: string[] = [];
  for (const row of ((data ?? []) as Array<{ posted_at: string | null }>)) {
    if (typeof row.posted_at !== "string") continue;
    postedAts.push(row.posted_at);
  }
  return postedAts;
}

// The platform identifiers Postora stores are lowercase words: "instagram",
// "tiktok". The spelling the caller used is normalized before the platforms
// are deduplicated and read, so "Instagram" and " instagram " are one platform:
// one history, one AI call, one entry in based_on_posts. The platform names
// themselves are not written down here: the platform contract owns them, and a
// second copy of that list goes stale without anybody noticing.
const PLATFORM_IDENTIFIER_RE = /^[a-z]+$/;

// The platforms of one request: normalized, then deduplicated. The order the
// caller asked for is kept, because it is the order the answers come back in.
// A platform that is not a lowercase word is not a platform at all, so the
// request is refused rather than answered with a history that is empty by
// construction and an AI call that is billed for it.
//
// A lowercase word is not a platform either: "facebok" is one. Whether a name
// is a platform the caller can post to is decided by the caller's own
// connected accounts and not by a list of names written down here, so that is
// where the second check lives (see readConnectedPlatforms).
function normalizePlatforms(platforms: string[]): string[] | null {
  const names: string[] = [];
  for (const platform of platforms) {
    const name = platform.trim().toLowerCase();
    if (!PLATFORM_IDENTIFIER_RE.test(name)) return null;
    names.push(name);
  }
  return [...new Set(names)];
}

// The platforms the caller can actually post to: their own active accounts.
// This is not a list of platform names: the platform contract owns those, and
// a second copy of it here would go stale without anybody noticing. It is the
// caller's own accounts, which is the only list that answers the question that
// actually matters: can this caller post to this platform? A name that passes
// the lowercase-word check but names no account ("facebok") would otherwise
// cost a history read and a paid AI call, and answer with a history that is
// empty by construction.
//
// The read is scoped to the owner, because this function runs with the service
// role and RLS is not the boundary: the rows are the caller's own accounts.
async function readConnectedPlatforms(
  deps: PostActionDeps,
  route: string,
  request: { userId: string; platforms: string[] },
): Promise<Set<string> | ActionResult> {
  const { data, error: readError } = await deps.supabase
    .from("social_accounts")
    .select("platform")
    .eq("user_id", request.userId)
    .eq("is_active", true)
    .in("platform", request.platforms);

  if (readError) {
    console.error(`[n8n-api] ${route}: reading the connected accounts failed: ${readError.message}`);
    return error(500, "INTERNAL_ERROR", "Reading the connected accounts failed. Please try again.");
  }

  const connected = new Set<string>();
  for (const row of ((data ?? []) as Array<{ platform?: unknown }>)) {
    if (typeof row.platform === "string") connected.add(row.platform);
  }
  return connected;
}

export async function suggestBestTimes(
  deps: PostActionDeps,
  userId: string,
  body: unknown,
  preferredTimezone: string | null,
): Promise<ActionResult> {
  const route = "best-times";
  const parsed = validateRequestBody(BestTimesSchema, body);
  if (!parsed.success) {
    return await refuse(deps, route, { userId }, invalidBody(parsed));
  }
  // The same platform twice is one platform: one history, one AI call. The
  // platforms are normalized before they are deduplicated, because "Instagram"
  // and " instagram " are the same platform and the rows are stored under the
  // lowercase name. Deduplicating the raw spellings would read the history
  // twice, once for a spelling no row carries, and ask for two AI calls that
  // answer with contradictory counts for one platform.
  const platforms = normalizePlatforms(parsed.data.platforms);
  if (!platforms) {
    return await refuse(
      deps,
      route,
      { userId },
      error(
        400,
        "INVALID_REQUEST",
        "platforms must be platform names such as instagram or tiktok.",
      ),
    );
  }
  // The limit is on the platforms that are read and asked about, so it is
  // checked on the list that is actually used. The schema caps the raw list
  // at the same number, and deduplication can only shorten it. The shape of
  // the request is checked before anything is read, so a request that is
  // refused for its shape costs no database read at all.
  if (platforms.length > BEST_TIMES_MAX_PLATFORMS) {
    return await refuse(
      deps,
      route,
      { userId },
      invalidBody({
        details: [
          {
            field: "platforms",
            message: `at most ${BEST_TIMES_MAX_PLATFORMS} platforms`,
          },
        ],
      }),
    );
  }

  // A platform the caller cannot post to is refused here: before the history
  // is read and before the AI is called. A name that is a lowercase word but
  // names no account of the caller ("facebok") would otherwise cost a history
  // read and a paid AI call, and answer with a history that is empty by
  // construction. The caller's own connected accounts are what makes the
  // difference between a platform and a typo, because they are the only
  // platforms the caller can post to.
  const connected = await readConnectedPlatforms(deps, route, { userId, platforms });
  if (isActionResult(connected)) return connected;
  const missing = platforms.filter((platform) => !connected.has(platform));
  if (missing.length > 0) {
    // The names echoed back are the normalized lowercase words the caller
    // sent, so the refusal carries nothing the caller did not already know.
    return await refuse(
      deps,
      route,
      { userId },
      error(
        400,
        "UNKNOWN_PLATFORM",
        `No connected account for: ${missing.join(", ")}. Use list_accounts to see your platforms.`,
        { platforms: missing },
      ),
    );
  }

  const timeZone = preferredTimezone && isValidTimeZone(preferredTimezone)
    ? preferredTimezone
    : "UTC";

  // The history is per platform: a suggestion for TikTok must not be shaped by
  // a LinkedIn-only post, nor by a TikTok publish that failed. Every platform
  // is read on its own, under its own limit, so a busy platform cannot push
  // another platform's rows out of the read. The reads run in parallel: they
  // are independent, and one platform's history must not wait for another's.
  const histories = await Promise.all(
    platforms.map((platform) => readPlatformHistory(deps, route, { userId, platform })),
  );

  // The first history read that failed is the failure that is reported, in the
  // order the platforms were asked for: the caller asked for these platforms
  // in this order.
  const postedAtsByPlatform = new Map<string, string[]>();
  for (const [index, platform] of platforms.entries()) {
    const history = histories[index];
    if (isActionResult(history)) return history;
    postedAtsByPlatform.set(platform, history);
  }

  // Each histogram is built from that platform's own history, so a platform
  // with no history of its own gets an empty histogram instead of another
  // platform's posts.
  const histograms: Record<string, PostingHistogram> = {};
  for (const platform of platforms) {
    histograms[platform] = computePostingHistogram(
      postedAtsByPlatform.get(platform) ?? [],
      timeZone,
    );
  }

  // The suggestion service takes one history per request, so every platform is
  // asked about on its own. The calls run in parallel: six platforms are six
  // AI calls, and waiting for them one after another would cost the caller six
  // times the latency for the same answer.
  const results = await Promise.all(
    platforms.map((platform) =>
      requestSuggestions(deps, route, {
        platform,
        historicalData: histograms[platform],
        userId,
      }),
    ),
  );

  // The first failure in the order the platforms were asked for is the one that
  // is reported: the caller asked for these platforms in this order.
  const suggestions: unknown[] = [];
  const basedOnPosts: Record<string, number> = {};
  for (const [index, platform] of platforms.entries()) {
    const result = results[index];
    if (isActionResult(result)) return result;
    suggestions.push(...result.suggestions);
    basedOnPosts[platform] = histograms[platform].totalPosts;
  }

  return ok({
    timezone: timeZone,
    based_on_posts: basedOnPosts,
    suggestions,
  });
}

// ── 5. posts/retry ────────────────────────────────────────────────────────────

// The lease on the post. Two retries of the same post, or a retry and a
// delete of the same post, must never both run: two edge invocations share
// no process and no lock, so a check followed by a write is a check and a
// write, not one decision. The claim therefore lives in the posts row and is
// taken by Postgres under a row lock, so the two callers serialize on the row
// itself. It is a lease and not a lock: a caller that dies leaves a claim
// that runs out, so a crashed retry cannot block its post forever.
//
// PostgREST answers PGRST202 when a function is not in the schema cache: the
// migration that creates the RPC has not been applied to this database yet.
// The migrations are applied by the owner separately from the deploys of this
// function, so the two can be apart for a while. A retry has no path of its
// own to fall back to -- the whole point of the retry is that the same
// account is not published twice -- so the answer is a 503 that says the
// database is not ready for it yet.
const CLAIM_RPC = "mcp_claim_post_action";
const RELEASE_RPC = "mcp_release_post_action";

// The deadline for one dispatch to the publishing service. The edge worker
// that runs this function is killed at roughly 60 s, and this clock only
// starts once the claim, the reads and the refusals are done, so the budget
// stays well below that limit: the route has to still be alive to answer its
// own timeout and to log it.
const RETRY_DISPATCH_TIMEOUT_MS = 40_000;

// One row of the per-platform result of a post.
interface PlatformPostResult {
  id: string;
  platform: string | null;
  social_account_id: string | null;
  status: string | null;
  error_message: string | null;
  response_data?: {
    story_job_id?: unknown;
    publish_outcome?: unknown;
    deferred?: { media_type?: unknown; publish_outcome?: unknown } | null;
  } | null;
}

// A failed result that is published again.
interface RetryTarget {
  accountId: string;
  platform: string;
}

// A failed result that is NOT published again, and why.
interface RetrySkip {
  account_id: string | null;
  platform: string | null;
  reason: string;
}

function protectedRetryReason(row: PlatformPostResult): string | undefined {
  if (row.response_data?.publish_outcome === "uncertain") {
    return "Publish outcome is uncertain; reconcile it manually before any retry.";
  }
  if (row.response_data?.publish_outcome === "cancelled") {
    return "Publishing for this account was cancelled.";
  }
  if (row.platform === "threads" && row.response_data?.deferred?.media_type === "IMAGE" &&
      row.response_data.deferred.publish_outcome === "uncertain") {
    return "Threads publish outcome is uncertain; reconcile it manually before any retry.";
  }
  return undefined;
}

// Which failed results are published again.
//
// Only a failed result is a candidate: a result that succeeded went out, and
// a result that is pending is going out now. A failed result of an account
// that already carries a success or a pending result is not published again
// either: the post went out on that account, and publishing it a second time
// is the one thing a retry must never do.
//
// Every candidate that is left alone is reported with its reason, so the
// caller learns what was not touched instead of reading a short list and
// guessing.
function pickRetryTargets(
  rows: PlatformPostResult[],
): { targets: RetryTarget[]; skipped: RetrySkip[] } {
  // The accounts that already carry a live result for this post.
  const published = new Set<string>();
  const protectedAccounts = new Map<string, string>();
  for (const row of rows) {
    if (!row.social_account_id) continue;
    if (row.status === "success" || row.status === "pending") {
      published.add(row.social_account_id);
    }
    if (row.status === "failed") {
      const reason = protectedRetryReason(row);
      if (reason && (!protectedAccounts.has(row.social_account_id) || row.response_data?.publish_outcome !== "cancelled")) {
        protectedAccounts.set(row.social_account_id, reason);
      }
    }
  }

  const targets: RetryTarget[] = [];
  const skipped: RetrySkip[] = [];
  const claimed = new Set<string>();
  for (const row of rows) {
    // Only a failed result is a candidate for a retry.
    if (row.status !== "failed") continue;
    if (row.response_data?.story_job_id) {
      skipped.push({ account_id: row.social_account_id, platform: row.platform,
        reason: "Use story_result_id to retry this managed Story independently." });
      continue;
    }
    const protectedReason = protectedRetryReason(row) ??
      (row.social_account_id ? protectedAccounts.get(row.social_account_id) : undefined);
    if (protectedReason) {
      skipped.push({ account_id: row.social_account_id, platform: row.platform, reason: protectedReason });
      continue;
    }
    const accountId = row.social_account_id;
    if (!accountId) {
      skipped.push({
        account_id: null,
        platform: row.platform,
        reason:
          "The failed result names no social account, so there is nothing to publish to.",
      });
      continue;
    }
    if (published.has(accountId)) {
      skipped.push({
        account_id: accountId,
        platform: row.platform,
        reason:
          "This account already published this post (or is publishing it now), so it is not published again.",
      });
      continue;
    }
    if (!row.platform) {
      // A result without a platform cannot be published to: the publishing
      // service picks the accounts by platform, so it would publish to the
      // other platforms of the post instead.
      skipped.push({
        account_id: accountId,
        platform: null,
        reason:
          "The failed result names no platform, so it cannot be published again.",
      });
      continue;
    }
    // One account is published once, however many failed rows it carries.
    if (claimed.has(accountId)) continue;
    claimed.add(accountId);
    targets.push({ accountId, platform: row.platform });
  }
  return { targets, skipped };
}

// The per-platform results of one post, read through the owner of the post.
// The service role is not the boundary, so the ownership is part of the query
// and not of the caller's trust: the rows of another user's post are not read
// at all.
async function readPlatformPostResults(
  deps: PostActionDeps,
  route: string,
  request: { postId: string; userId: string },
): Promise<PlatformPostResult[] | ActionResult> {
  const { data, error: readError } = await deps.supabase
    .from("platform_posts")
    .select("id, platform, social_account_id, status, error_message, response_data, posts!inner(user_id)")
    .eq("post_id", request.postId)
    .eq("posts.user_id", request.userId);

  if (readError) {
    console.error(
      `[n8n-api] ${route}: reading the results of post ${request.postId} failed: ${readError.message}`,
    );
    return error(500, "INTERNAL_ERROR", "Reading the post results failed. Please try again.");
  }
  return (data ?? []) as PlatformPostResult[];
}

// The claim is given back when the action is over, so the next call is not
// told the post is busy for the rest of the lease.
//
// A release that does not land is logged and changes nothing: the claim is a
// lease, so it runs out on its own, and a failed release costs the caller a
// wait and never a wrong publish.
async function releasePostActionClaim(
  deps: PostActionDeps,
  route: string,
  request: { userId: string; postId: string; claimId: string },
): Promise<void> {
  const { error: releaseError } = await deps.supabase.rpc(RELEASE_RPC, {
    p_user_id: request.userId,
    p_post_id: request.postId,
    p_claim_id: request.claimId,
  });
  if (releaseError) {
    console.error(
      `[n8n-api] ${route}: releasing the claim on post ${request.postId} failed: ${releaseError.message}`,
    );
  }
}

// What the publishing service answered.
type RetryDispatch =
  | { kind: "published" }
  | { kind: "pending" }
  | { kind: "failed"; message: string; details?: Record<string, unknown> }
  | { kind: "lock_refused" }
  | {
    kind: "quota_refused";
    code: string;
    message: string;
    quota: Record<string, unknown> | null;
  };

// A publish the publishing service refused for good.
//
// Only a 4xx is a refusal: the service answered, it did not accept the work,
// and the next call will be refused the same way. The two 4xx that mean "not
// now" are the exception -- a 408 says the service ran out of time and a 429
// says it is busy -- and they are not refusals, because the work may have
// been taken in behind them.
//
// Everything else is not a refusal either: a 5xx can come from a gateway in
// front of the publishing service that lost the answer while the publish was
// still going on.
function isFinalPublishRefusal(status: number): boolean {
  if (status < 400 || status > 499) return false;
  return status !== 408 && status !== 429;
}

// The retry is published by the publishing service, not here: this route
// decides WHICH results are published again and hands exactly those accounts
// over. The service role is used because the publishing service is an
// internal call, and it is the same call the create route makes.
//
// The claim travels with the dispatch. The route decided what to publish from
// a snapshot of the results, and a destination may have become unsafe since;
// the publishing service checks the claim against the durable state of the
// post under its lock, so it publishes only what is still safe.
async function dispatchRetry(
  deps: PostActionDeps,
  route: string,
  request: { postId: string; targets: RetryTarget[]; claimId: string },
): Promise<RetryDispatch> {
  const platforms = [
    ...new Set(request.targets.map((target) => target.platform)),
  ];
  const accountIds = [
    ...new Set(request.targets.map((target) => target.accountId)),
  ];
  const timeoutMs = deps.retryDispatchTimeoutMs ?? RETRY_DISPATCH_TIMEOUT_MS;
  // The deadline is one deadline for the whole call: the headers and the body
  // together. The clock starts before the request goes out, because a body
  // that stalls after the headers arrived would otherwise be read for as long
  // as the service keeps the connection open.
  const startedAt = deps.now().getTime();

  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${deps.supabaseUrl}/functions/v1/process-post`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deps.serviceRoleKey}`,
        },
        body: JSON.stringify({
          post_id: request.postId,
          platforms,
          account_ids: accountIds,
          // The lease this route holds on the post. The publishing service
          // checks it against the row, so a retry that lost its lease, or one
          // whose destinations became unsafe after the read above, publishes
          // nothing.
          action_claim_id: request.claimId,
          // expected_scheduled_at is deliberately not sent: it makes the
          // publishing service compare the row's scheduled_at with the one
          // the caller saw, and a finished post has no scheduled instant to
          // compare. Leaving it out keeps the unconditional transition the
          // service has always had for a retry.
        }),
      },
      timeoutMs,
      deps.fetcher,
    );
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    if (message === "Request timed out") {
      console.error(
        `[n8n-api] ${route}: the publishing service did not answer within ${timeoutMs / 1000}s for post ${request.postId}`,
      );
      return { kind: "pending" };
    }
    console.error(
      `[n8n-api] ${route}: the publishing service could not be reached for post ${request.postId}`,
    );
    return { kind: "pending" };
  }

  if (!response.ok) {
    console.error(
      `[n8n-api] ${route}: the publishing service answered ${response.status} for post ${request.postId}`,
    );
    // The body is read ONCE. It answers two questions: whether the publishing
    // service refused on purpose, and what reason it gave. Reading it twice
    // would answer the second question with nothing.
    const read = await readJsonWithin(response, Math.max(0, timeoutMs - (deps.now().getTime() - startedAt)));
    const body = read.kind === "ok" ? read.value : null;

    // A typed pre-dispatch refusal of the quota contract (Appendix A
    // r4805463545).
    //
    // The publishing service refused the publish BEFORE it touched any
    // provider, and it said which refusal it was. That is a refusal, not an
    // uncertain outcome: the claim is given back and the caller is told the
    // reason, instead of the caller being told "pending" for a publish that
    // will never happen.
    const typedRefusal = readTypedQuotaRefusal(body);
    if (typedRefusal) {
      return {
        kind: "quota_refused",
        code: typedRefusal.code,
        message: typedRefusal.message,
        quota: typedRefusal.quota,
      };
    }
    // This conflict rolls back admission; it is not a hard limit or an uncertain outcome.
    if (response.status === 409 && isPostQuotaLockRefusal(body)) {
      return { kind: "lock_refused" };
    }
    // Everything that is not a refusal keeps the claim. A 5xx, a 408 and a
    // 429 can all come from a gateway that lost the answer while the publish
    // was still going on behind it, so the publish may still be running: the
    // claim is KEPT to the end of its lease and the caller is told the
    // results are pending. A released claim would let a second retry take
    // the post and publish the same accounts a second time.
    if (!isFinalPublishRefusal(response.status)) {
      return { kind: "pending" };
    }
    // The service refused the publish: it did not accept the work, so
    // nothing was published and the claim is given back.
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 404
    ) {
      return {
        kind: "failed",
        message: "The publishing service refused the retry. Try again later.",
      };
    }
    const reason = upstreamReasonOf(body);
    return {
      kind: "failed",
      message: "Retrying the post failed. Try again later.",
      ...(reason ? { details: { reason } } : {}),
    };
  }

  return { kind: "published" };
}

// A credential never reaches the caller. The reason the publishing service
// gave is only shown when it is safe to show it: a body that carries the
// shape of a token or an internal database detail is dropped and the fixed
// wording is used instead.
const BEARER_RE = /bearer\s+[A-Za-z0-9._-]+/i;
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

// The typed refusal of the quota contract, read out of the answer of the
// publishing service.
//
// The publishing service answers a pre-dispatch refusal with the code of the
// refusal and, when the refusal carries one, the quota object. A body that
// names no refusal is not a refusal: the caller keeps its own handling for an
// answer it does not recognise.
const QUOTA_REFUSAL_CODES = new Set([
  "POST_QUOTA_EXCEEDED",
  "TIKTOK_DAILY_CAP_EXCEEDED",
  "SCHEDULED_AT_IN_PAST",
  "POST_RETRY_PENDING",
]);

const POST_QUOTA_LOCK_UNAVAILABLE = "POST_QUOTA_LOCK_UNAVAILABLE";

function isPostQuotaLockRefusal(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const envelope = value as { code?: unknown; retryable?: unknown };
  return envelope.code === POST_QUOTA_LOCK_UNAVAILABLE && envelope.retryable === true;
}

function readTypedQuotaRefusal(
  value: unknown,
): { code: string; message: string; quota: Record<string, unknown> | null } | null {
  if (value === null || typeof value !== "object") return null;
  const envelope = value as { code?: unknown; error?: unknown; message?: unknown; quota?: unknown };
  const code = typeof envelope.code === "string" ? envelope.code : null;
  if (!code || !QUOTA_REFUSAL_CODES.has(code)) return null;
  const message = typeof envelope.error === "string"
    ? envelope.error
    : typeof envelope.message === "string"
    ? envelope.message
    : "The publish was refused.";
  const quota = envelope.quota !== null && typeof envelope.quota === "object"
    ? envelope.quota as Record<string, unknown>
    : null;
  return { code, message, quota };
}

// The reason the publishing service gave, read inside the deadline of the
// dispatch.
//
// The body is read through the shared helper: the timer of the fetch stops
// when the headers arrive, so a body that stalls after them would be waited
// for without a bound. A body that never arrives, or that cannot be read as
// JSON, is no reason at all: the caller is told the fixed wording.
async function readUpstreamReason(
  response: Response,
  deadlineMs: number,
): Promise<string | null> {
  const read = await readJsonWithin(response, deadlineMs);
  if (read.kind !== "ok") return null;
  return upstreamReasonOf(read.value);
}

// The reason out of an already-read body.
//
// The body is read ONCE: a body that was read twice would answer empty the
// second time, and the caller would lose the reason the publishing service
// gave.
function upstreamReasonOf(value: unknown): string | null {
  // The body of a failure is usually an envelope with a message in it: the
  // message is what the caller can act on, and the envelope around it is not.
  let reason: string;
  if (typeof value === "string") {
    reason = value;
  } else if (value === null || value === undefined) {
    // The body said nothing: there is no reason to show.
    return null;
  } else if (typeof value === "object") {
    const envelope = value as { error?: unknown; message?: unknown };
    const candidate = typeof envelope.error === "string"
      ? envelope.error
      : typeof envelope.message === "string"
      ? envelope.message
      : null;
    reason = candidate ?? JSON.stringify(value);
  } else {
    reason = String(value);
  }

  const safe = reason.trim();
  if (safe.length === 0) return null;
  if (containsSensitiveInfo(safe)) return null;
  if (BEARER_RE.test(safe) || JWT_RE.test(safe)) return null;
  return safe.slice(0, 200);
}

// The failed rows the retry replaced are removed, and the rows the publish
// wrote are read back.
//
// The rows are read through the owner join, so the new row of a retried
// account can be told apart from the failed row it replaces: a row that was
// not there before the publish is new.
//
// The delete is scoped to the post and to the ids that were read. Every one of
// those ids belongs to the caller's own post -- the claim proved the post is
// the caller's and the read joined the owner -- so a row of another post can
// never be in the list and the delete cannot reach one.
async function clearReplacedResults(
  deps: PostActionDeps,
  route: string,
  request: {
    postId: string;
    userId: string;
    oldRows: PlatformPostResult[];
    targets: RetryTarget[];
  },
): Promise<PlatformPostResult[] | null> {
  const after = await readPlatformPostResults(deps, route, {
    postId: request.postId,
    userId: request.userId,
  });
  // A failed read is not an empty result: the caller is told that the results
  // are not known, and the rows that were replaced are left in place.
  if (isActionResult(after)) return null;

  const oldIds = new Set(request.oldRows.map((row) => row.id));
  const targetAccounts = new Set(request.targets.map((target) => target.accountId));
  const protectedResultIds = new Set(after.filter((row) => protectedRetryReason(row)).map((row) => row.id));

  // The rows the publish wrote: a new row for one of the retried accounts.
  const newRows = after.filter((row) =>
    row.social_account_id !== null &&
    targetAccounts.has(row.social_account_id) &&
    !oldIds.has(row.id)
  );

  // The failed rows of an account that has a new row are replaced by it: they
  // are the failure the retry just fixed, and leaving them behind would show
  // the post as failed and published at the same time.
  const replacedIds: string[] = [];
  for (const target of request.targets) {
    const republished = newRows.some((row) =>
      row.social_account_id === target.accountId
    );
    if (!republished) continue;
    for (const row of request.oldRows) {
      if (row.social_account_id !== target.accountId) continue;
      if (row.status !== "failed" || protectedRetryReason(row) || protectedResultIds.has(row.id)) continue;
      if (replacedIds.includes(row.id)) continue;
      replacedIds.push(row.id);
    }
  }

  if (replacedIds.length > 0) {
    const { error: deleteError } = await deps.supabase
      .from("platform_posts")
      .delete()
      .eq("post_id", request.postId)
      .in("id", replacedIds);
    if (deleteError) {
      console.error(
        `[n8n-api] ${route}: deleting the replaced results of post ${request.postId} failed: ${deleteError.message}`,
      );
    }
  }

  return newRows;
}

export async function retryFailedPost(
  deps: PostActionDeps,
  userId: string,
  body: unknown,
): Promise<ActionResult> {
  const route = "posts/retry";
  const postId = requirePostId(body);
  if (typeof postId !== "string") {
    return await refuse(deps, route, { userId }, postId);
  }

  if (body && typeof body === "object" && "story_result_id" in body) {
    const rawResultId = (body as { story_result_id: unknown }).story_result_id;
    if (!isValidUuid(rawResultId)) return await refuse(deps, route, { userId, postId },
      error(400, "INVALID_STORY_RESULT", "Provide the Story result UUID from get_post."));
    const resultId = rawResultId.trim();
    const { data, error: retryError } = await deps.supabase.rpc("retry_instagram_story", {
      p_post_id: postId, p_result_id: resultId, p_user_id: userId,
    });
    if (retryError) return await refuse(deps, route, { userId, postId },
      error(503, "STORY_RETRY_UNAVAILABLE", "Story retry is currently unavailable."));
    if (data !== true) return await refuse(deps, route, { userId, postId },
      error(409, "STORY_NOT_RETRYABLE", "Only a definitely failed, owned Story can be retried."));
    return ok({ post_id: postId, story_result_id: resultId, status: "results_pending" }, 202);
  }

  // The claim comes before every read and every write: the post is worked on
  // under a lease, so two retries of the same post cannot both run.
  const { data: claim, error: claimError } = await deps.supabase.rpc(CLAIM_RPC, {
    p_user_id: userId,
    p_post_id: postId,
    p_action: "retry",
  });

  if (claimError) {
    if (isMissingRpc(claimError)) {
      // The function is not in the schema cache: the migration that creates
      // it has not been applied to this database yet. That is an outage and
      // not a refusal -- the caller's request is fine, the database is not
      // ready for it -- so it is not recorded as a refusal.
      console.error(
        `[n8n-api] ${route}: ${CLAIM_RPC} is not in the database yet, so a post cannot be retried`,
      );
      return error(
        503,
        "FEATURE_NOT_READY",
        "Retrying a post needs a database update that has not been applied yet.",
      );
    }
    console.error(
      `[n8n-api] ${route}: claiming post ${postId} failed: ${claimError.message}`,
    );
    return error(500, "INTERNAL_ERROR", "Retrying the post failed. Please try again.");
  }

  const outcome = (claim ?? {}) as {
    outcome?: unknown;
    claim_id?: unknown;
    status?: unknown;
  };
  const claimId = outcome.claim_id;

  if (outcome.outcome === "not_found") {
    return await refuse(deps, route, { userId, postId }, NOT_FOUND);
  }
  if (outcome.outcome === "busy") {
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_BUSY",
        "Another action is running on this post. Try again in a few minutes.",
      ),
    );
  }
  if (outcome.outcome === "bad_status") {
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_NOT_RETRYABLE",
        "Only a post that finished publishing (completed or failed) can be retried.",
        { status: typeof outcome.status === "string" ? outcome.status : null },
      ),
    );
  }
  if (
    outcome.outcome !== "claimed" ||
    typeof claimId !== "string" ||
    claimId.length === 0
  ) {
    // The database answered something this route does not know: a failed read
    // and not a claim, so nothing was claimed and nothing is released.
    console.error(
      `[n8n-api] ${route}: the database answered an unknown claim outcome for post ${postId}`,
    );
    return error(500, "INTERNAL_ERROR", "Retrying the post failed. Please try again.");
  }

  const rows = await readPlatformPostResults(deps, route, { postId, userId });
  if (isActionResult(rows)) {
    // The claim is given back: the next call is not told the post is busy for
    // the rest of the lease over a read that never happened.
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return rows;
  }

  const { targets, skipped } = pickRetryTargets(rows);
  if (targets.length === 0) {
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "NO_FAILED_PLATFORMS",
        "This post has no failed platform result left to retry.",
        skipped.length ? { skipped } : undefined,
      ),
    );
  }

  const retried = targets.map((target) => ({
    account_id: target.accountId,
    platform: target.platform,
  }));

  const dispatch = await dispatchRetry(deps, route, { postId, targets, claimId });
  if (dispatch.kind === "pending") {
    // The publish may still be running: its answer did not come back in time,
    // or it came back as a fault that says nothing about whether the publish
    // was accepted (a 5xx, a 408 or a 429 from a gateway in front of the
    // publishing service). The claim is KEPT on purpose: releasing it would
    // let a second retry take the post and publish the same accounts again
    // while the first publish may still be running. The claim is a lease, so
    // it runs out on its own and the post is free again after it.
    return ok({ post_id: postId, status: "results_pending", retried, ...(skipped.length ? { skipped } : {}) }, 202);
  }
  if (dispatch.kind === "quota_refused") {
    // The publishing service refused the publish before it touched a provider,
    // and it named the refusal. Nothing was published, so the post is free
    // again right away, and the caller is told which limit was reached
    // instead of being told the publish is still running (Appendix A
    // r4805463545).
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(429, dispatch.code, dispatch.message, { quota: dispatch.quota }),
    );
  }
  if (dispatch.kind === "lock_refused") {
    // Preserve the failed results: the retry never reached a provider.
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        POST_QUOTA_LOCK_UNAVAILABLE,
        "This retry was not accepted. Please try again shortly.",
        { retryable: true },
      ),
    );
  }
  if (dispatch.kind === "failed") {
    // Nothing was published, so the post is free again right away.
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    // The refusal leaves a durable row behind, like every other refusal: the
    // publishing service refused the publish for good, and a refusal nobody
    // watched is a refusal nobody can explain later. The row carries the
    // route, the code, the status and the post id, and nothing else.
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(502, "RETRY_FAILED", dispatch.message, dispatch.details),
    );
  }

  // The publish was accepted. The failed rows it replaced are removed, and
  // the rows that came back are the answer.
  const results = await clearReplacedResults(deps, route, {
    postId,
    userId,
    oldRows: rows,
    targets,
  });

  await releasePostActionClaim(deps, route, { userId, postId, claimId });

  return ok({
    post_id: postId,
    retried,
    skipped,
    // The results are left out when the read behind them failed: an empty
    // list would read as "the publish produced nothing", and a failed read is
    // not an empty result.
    ...(results ? { results } : {}),
  });
}

// ── 6. posts/delete ────────────────────────────────────────────────────────────

// The delete of a post is destructive in two places at once: the Postora row
// and the copy on the platform. The order is fixed, and it is the order that
// can be undone:
//
// 1. the platform copy goes first, and the Postora row only when every
//    platform confirmed it. A post that is gone from Postora and still on the
//    platform cannot be unpublished any more, and a post that is still in
//    Postora can be deleted again;
// 2. the media goes last, and a media failure never undoes the delete of the
//    post: the files that could not be removed are reported.
//
// Nothing is deleted locally while a platform refused: the caller gets the
// per-platform results and can retry the whole delete.
const DELETE_CLAIMED_RPC = "mcp_delete_claimed_post";

// One published copy of a post on one platform, and what happened to it.
interface PublishedCopyResult {
  platform: string;
  platform_post_id: string | null;
  outcome: "deleted" | "not_supported" | "failed";
  reason?: string;
  note?: string;
}

// One row of the per-platform results of a post: the copy that went out, or
// the copy that is still going out.
interface PostCopyRow {
  id: string;
  platform: string | null;
  platform_post_id: string | null;
  social_account_id: string | null;
  response_data: unknown;
  status: string | null;
}

// The per-platform results of one post: the copies that went out and the ones
// that are still going out.
//
// The pending rows are read as well, because a publish that is still in flight
// is a publish that may still go public: a delete that ignored it would remove
// the Postora row and the media while the copy goes out behind it. The read is
// owner-joined, so the service role does not widen it.
async function readPostCopies(
  deps: PostActionDeps,
  route: string,
  request: { postId: string; userId: string },
): Promise<PostCopyRow[] | ActionResult> {
  const { data, error: readError } = await deps.supabase
    .from("platform_posts")
    .select("id, platform, platform_post_id, social_account_id, response_data, status, posts!inner(user_id)")
    .eq("post_id", request.postId)
    .eq("posts.user_id", request.userId)
    .in("status", ["success", "pending"]);

  if (readError) {
    console.error(
      `[n8n-api] ${route}: reading the published copies of post ${request.postId} failed: ${readError.message}`,
    );
    return error(500, "INTERNAL_ERROR", "Reading the post results failed. Please try again.");
  }
  return (data ?? []) as PostCopyRow[];
}

// The accounts the published copies went out on. The read carries the owner,
// so a row of another account is never read. The tokens are read because the
// deleters need them, and they are never written down.
async function readPublishedAccounts(
  deps: PostActionDeps,
  route: string,
  request: { accountIds: string[]; userId: string },
): Promise<DeleteAccount[] | ActionResult> {
  if (request.accountIds.length === 0) return [];
  const { data, error: readError } = await deps.supabase
    .from("social_accounts")
    .select(
      "id, user_id, platform, access_token, refresh_token, token_expires_at, auth_provider, connection_id, workspace_id, platform_user_id, account_metadata",
    )
    .in("id", request.accountIds)
    .eq("user_id", request.userId);

  if (readError) {
    console.error(
      `[n8n-api] ${route}: reading the social accounts of the post failed: ${readError.message}`,
    );
    return error(500, "INTERNAL_ERROR", "Reading the post results failed. Please try again.");
  }
  return (data ?? []) as DeleteAccount[];
}

// The delete of one published copy of a post.
//
// The copies of a post are deleted at the same time: one slow platform must
// not spend the budget of the others. The edge worker that runs this function
// is killed at roughly 60 s, and every delete keeps its own deadline, so the
// copies run in parallel and the results come back in the order of the copies.
async function deletePublishedCopy(
  copy: PostCopyRow,
  accountById: Map<string, DeleteAccount>,
  post: PostRow,
  platformDeps: PlatformDeleteDeps,
): Promise<PublishedCopyResult> {
  if (!copy.platform) {
    return {
      platform: "",
      platform_post_id: copy.platform_post_id,
      outcome: "not_supported",
      reason: "The result names no platform, so there is nothing to delete on the platform.",
    };
  }
  const account = copy.social_account_id
    ? accountById.get(copy.social_account_id) ?? null
    : null;
  const outcome = await deletePublishedPost(
    {
      id: copy.id,
      platform: copy.platform,
      platform_post_id: copy.platform_post_id,
      social_account_id: copy.social_account_id,
      response_data: copy.response_data,
      post_metadata: post.metadata ?? null,
    },
    account,
    platformDeps,
  );
  const result: PublishedCopyResult = {
    platform: copy.platform,
    platform_post_id: copy.platform_post_id,
    outcome: outcome.outcome,
  };
  if (outcome.outcome === "deleted") {
    // A delete that already happened says so: the copy is gone either way.
    if (outcome.note) result.note = outcome.note;
  } else {
    result.reason = outcome.reason;
  }
  return result;
}

export async function deletePost(
  deps: PostActionDeps,
  userId: string,
  body: unknown,
): Promise<ActionResult> {
  const route = "posts/delete";
  const postId = requirePostId(body);
  if (typeof postId !== "string") {
    return await refuse(deps, route, { userId }, postId);
  }

  // The claim comes before every read and every write: the post is worked on
  // under a lease, so two deletes of the same post cannot both run, and a
  // delete cannot run while a retry is publishing the post.
  const { data: claim, error: claimError } = await deps.supabase.rpc(CLAIM_RPC, {
    p_user_id: userId,
    p_post_id: postId,
    p_action: "delete",
  });

  if (claimError) {
    if (isMissingRpc(claimError)) {
      // The function is not in the schema cache: the migration that creates
      // it has not been applied to this database yet. That is an outage and
      // not a refusal -- the caller's request is fine, the database is not
      // ready for it -- so it is not recorded as a refusal.
      console.error(
        `[n8n-api] ${route}: ${CLAIM_RPC} is not in the database yet, so a post cannot be deleted`,
      );
      return error(
        503,
        "FEATURE_NOT_READY",
        "Deleting a post needs a database update that has not been applied yet.",
      );
    }
    // The database refused the delete on purpose: a TikTok review post that
    // is being published right now may not be deleted.
    if (isTikTokPublishLock(claimError)) {
      console.warn(
        `[n8n-api] ${route}: post ${postId} is locked by a TikTok publish and cannot be deleted`,
      );
      return await refuse(
        deps,
        route,
        { userId, postId },
        error(409, "POST_LOCKED", tiktokLockMessage(claimError)),
      );
    }
    console.error(
      `[n8n-api] ${route}: claiming post ${postId} failed: ${claimError.message}`,
    );
    return error(500, "INTERNAL_ERROR", "Deleting the post failed. Please try again.");
  }

  const outcome = (claim ?? {}) as {
    outcome?: unknown;
    claim_id?: unknown;
    status?: unknown;
  };
  const claimId = outcome.claim_id;

  if (outcome.outcome === "not_found") {
    return await refuse(deps, route, { userId, postId }, NOT_FOUND);
  }
  if (outcome.outcome === "busy") {
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_BUSY",
        "Another action is running on this post. Try again in a few minutes.",
      ),
    );
  }
  if (outcome.outcome === "bad_status") {
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_NOT_DELETABLE",
        "Only a post that finished publishing (completed or failed) can be deleted here; use cancel_scheduled_post for a scheduled post.",
        { status: typeof outcome.status === "string" ? outcome.status : null },
      ),
    );
  }
  if (
    outcome.outcome !== "claimed" ||
    typeof claimId !== "string" ||
    claimId.length === 0
  ) {
    // The database answered something this route does not know: a failed read
    // and not a claim, so nothing was claimed and nothing is released.
    console.error(
      `[n8n-api] ${route}: the database answered an unknown claim outcome for post ${postId}`,
    );
    return error(500, "INTERNAL_ERROR", "Deleting the post failed. Please try again.");
  }

  // The post's own media is read under the claim: the claim proved the post is
  // the caller's, and the read is scoped to the owner besides.
  //
  // The metadata is read with it because it says what the post went out as: a
  // Facebook post can be a feed post and a story at once, and a LinkedIn post
  // can go to several destinations. platform_posts keeps one id for all of it,
  // so the deleter needs the metadata to know what it cannot delete.
  const post = await readOwnedPost(deps, route, postId, userId, "id, media_file_ids, metadata");
  if (isActionResult(post)) {
    // The claim is given back: the next call is not told the post is busy for
    // the rest of the lease over a read that never happened.
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return post;
  }

  const copies = await readPostCopies(deps, route, { postId, userId });
  if (isActionResult(copies)) {
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return copies;
  }

  // A copy that is still going out is a publish that may still go public. The
  // Postora row and the media may not go while that is true: a post that is
  // gone from Postora and still on the platform cannot be unpublished any
  // more, and the media is needed by the publish that is still running.
  const pending = copies.filter((copy) => copy.status === "pending");
  if (pending.length > 0) {
    const pendingPlatforms = [
      ...new Set(
        pending
          .map((copy) => copy.platform)
          .filter((platform): platform is string =>
            typeof platform === "string" && platform.length > 0
          ),
      ),
    ];
    // The claim is given back: the post is not busy for the rest of the lease
    // over a delete that did not happen.
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_PUBLISHING",
        pendingPlatforms.length > 0
          ? `This post is still being published on ${pendingPlatforms.join(", ")}. Try again once publishing has finished.`
          : "This post is still being published. Try again once publishing has finished.",
        { post_id: postId, pending_platforms: pendingPlatforms },
      ),
    );
  }

  // Only the copies that went out are deleted on their platform.
  const published = copies.filter((copy) => copy.status === "success");

  const accountIds = [
    ...new Set(
      published
        .map((copy) => copy.social_account_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const accounts = await readPublishedAccounts(deps, route, { accountIds, userId });
  if (isActionResult(accounts)) {
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return accounts;
  }
  const accountById = new Map<string, DeleteAccount>();
  for (const account of accounts) accountById.set(account.id, account);

  // The YouTube adapter writes to social_accounts when it has to refresh a
  // token, so it needs the service-role client. It is built here and not in
  // the deps, so a delete that has no YouTube copy never builds one.
  const platformDeps: PlatformDeleteDeps = {
    fetcher: deps.fetcher,
    youtubeDeps: () => ({ admin: deps.supabase }),
  };

  // The copies go out at the same time: one slow platform must not spend the
  // budget of the others. Every delete keeps its own deadline, and the
  // results come back in the order of the copies.
  const results = await Promise.all(
    published.map((copy) => deletePublishedCopy(copy, accountById, post, platformDeps)),
  );

  // One platform refused: nothing is deleted in Postora and the media stays in
  // the library, so the caller can retry the whole delete.
  if (results.some((result) => result.outcome === "failed")) {
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "PLATFORM_DELETE_FAILED",
        "The post could not be deleted on every platform, so nothing was deleted in Postora.",
        { post_id: postId, results },
      ),
    );
  }

  // The Postora row goes now that every platform confirmed its copy.
  const { data: deleted, error: deleteError } = await deps.supabase.rpc(
    DELETE_CLAIMED_RPC,
    {
      p_user_id: userId,
      p_post_id: postId,
      p_claim_id: claimId,
    },
  );

  if (deleteError) {
    // The database refused the delete on purpose: the TikTok review guard
    // refuses a post that is being published right now.
    if (isTikTokPublishLock(deleteError)) {
      console.warn(
        `[n8n-api] ${route}: post ${postId} is locked by a TikTok publish and cannot be deleted`,
      );
      // The claim is given back: the post is not busy for the rest of the lease.
      await releasePostActionClaim(deps, route, { userId, postId, claimId });
      return await refuse(
        deps,
        route,
        { userId, postId },
        error(409, "POST_LOCKED", tiktokLockMessage(deleteError)),
      );
    }
    console.error(
      `[n8n-api] ${route}: deleting post ${postId} failed: ${deleteError.message}`,
    );
    // The claim is KEPT on purpose: it is a lease, so it runs out on its own
    // and the caller can try again in the meantime.
    return error(500, "INTERNAL_ERROR", "Deleting the post failed. Please try again.");
  }
  if (deleted !== true) {
    // The row was not deleted: the claim is not the one on the row any more,
    // so somebody else holds the post.
    // The claim is given back: the post is not busy for the rest of the lease.
    await releasePostActionClaim(deps, route, { userId, postId, claimId });
    return await refuse(
      deps,
      route,
      { userId, postId },
      error(
        409,
        "POST_STATE_CHANGED",
        "The post changed while it was being deleted. Check get_post.",
      ),
    );
  }

  // The media goes last, and only now that the post is gone. A media delete
  // that fails is reported and never undoes the delete of the post.
  const media = await deletePostMedia(deps, {
    userId,
    mediaFileIds: Array.isArray(post.media_file_ids) ? post.media_file_ids : [],
  });

  return ok({
    post_id: postId,
    deleted: true,
    platforms: results,
    media: { removed: media.removedIds.length, failed: media.failedIds },
  });
}

// ── route adapters ─────────────────────────────────────────────────────────────

export const handleCancelScheduledPost = async (
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  readBody: () => Promise<unknown>,
): Promise<Response> => {
  const deps = defaultPostActionDeps(supabase);
  const parsed = await parseBody(readBody);
  if (isActionResult(parsed)) {
    // A body that cannot be read is a refusal, so it leaves a durable row too.
    return toResponse(req, await refuse(deps, "posts/cancel", { userId }, parsed));
  }
  return toResponse(req, await cancelScheduledPost(deps, userId, parsed.body));
};

export const handleReschedulePost = async (
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  readBody: () => Promise<unknown>,
): Promise<Response> => {
  const deps = defaultPostActionDeps(supabase);
  const parsed = await parseBody(readBody);
  if (isActionResult(parsed)) {
    return toResponse(req, await refuse(deps, "posts/reschedule", { userId }, parsed));
  }
  return toResponse(req, await reschedulePost(deps, userId, parsed.body));
};

export const handleRetryFailedPost = async (
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  readBody: () => Promise<unknown>,
): Promise<Response> => {
  const deps = defaultPostActionDeps(supabase);
  const parsed = await parseBody(readBody);
  if (isActionResult(parsed)) {
    // A body that cannot be read is a refusal, so it leaves a durable row too.
    return toResponse(req, await refuse(deps, "posts/retry", { userId }, parsed));
  }
  return toResponse(req, await retryFailedPost(deps, userId, parsed.body));
};

export const handleDeletePost = async (
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  readBody: () => Promise<unknown>,
): Promise<Response> => {
  const deps = defaultPostActionDeps(supabase);
  const parsed = await parseBody(readBody);
  if (isActionResult(parsed)) {
    // A body that cannot be read is a refusal, so it leaves a durable row too.
    return toResponse(req, await refuse(deps, "posts/delete", { userId }, parsed));
  }
  return toResponse(req, await deletePost(deps, userId, parsed.body));
};

export const handleSuggestBestTimes = async (
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  readBody: () => Promise<unknown>,
  preferredTimezone: string | null,
): Promise<Response> => {
  const deps = defaultPostActionDeps(supabase);
  const parsed = await parseBody(readBody);
  if (isActionResult(parsed)) {
    return toResponse(req, await refuse(deps, "best-times", { userId }, parsed));
  }
  return toResponse(
    req,
    await suggestBestTimes(deps, userId, parsed.body, preferredTimezone),
  );
};

export const handleCheckAccountHealth = async (
  req: Request,
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  url: URL,
): Promise<Response> =>
  toResponse(
    req,
    await checkAccountHealth(
      defaultPostActionDeps(supabase),
      userId,
      url.searchParams.get("social_account_id"),
    ),
  );

export const handleCheckAllAccountsHealth = async (
  req: Request,
  supabase: ReadSupabaseClient,
  userId: string,
  url: URL,
): Promise<Response> => {
  const deps = defaultPostActionDeps(supabase);
  const onlyUnhealthyParam = url.searchParams.get("only_unhealthy");
  if (onlyUnhealthyParam !== null && onlyUnhealthyParam !== "true" && onlyUnhealthyParam !== "false") {
    return toResponse(
      req,
      await refuse(
        deps,
        "/api/v1/accounts/health/all",
        { userId },
        error(400, "INVALID_REQUEST", "only_unhealthy must be 'true' or 'false'."),
      ),
    );
  }
  return toResponse(
    req,
    await checkAllAccountsHealth(
      deps,
      userId,
      {
        platform: url.searchParams.get("platform"),
        onlyUnhealthy: onlyUnhealthyParam === "true",
      },
    ),
  );
};
