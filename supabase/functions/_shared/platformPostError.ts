/**
 * Closed-list classification and sanitization for `platform_posts.error_message`
 * (Audit D12 / Plan §2 Rule 2 / Phase 1 item 10).
 *
 * Raw `platform_posts.error_message` can contain text returned by external
 * social platforms, so `/mcp` (a connection that can publish and delete) must
 * never receive the raw string. Instead, `/mcp` maps it to a closed `error_code`
 * and a static Postora-authored message. Raw provider text is exposed only on
 * `/mcp/read` inside the untrusted-data wrapper.
 */

export const PLATFORM_POST_ERROR_CODES = [
  "TIKTOK_CREATOR_INFO_UNAVAILABLE",
  "TIKTOK_OPTION_NOT_ALLOWED",
  "TIKTOK_POSTING_BLOCKED",
  "PINTEREST_BOARD_NOT_FOUND",
  "AUTH_EXPIRED",
  "PERMISSION_DENIED",
  "RATE_LIMITED",
  "MEDIA_REJECTED",
  "INVALID_CONTENT",
  "UPSTREAM_UNAVAILABLE",
  "PLATFORM_REJECTED",
] as const;

export type PlatformPostErrorCode = (typeof PLATFORM_POST_ERROR_CODES)[number];

const ALLOWED_PLATFORM_POST_ERROR_CODES: ReadonlySet<string> = new Set(PLATFORM_POST_ERROR_CODES);

const CLOSED_MESSAGES: Record<PlatformPostErrorCode, string> = {
  TIKTOK_CREATOR_INFO_UNAVAILABLE:
    "TikTok creator info could not be verified before publishing. Retry publishing.",
  TIKTOK_OPTION_NOT_ALLOWED:
    "The requested TikTok privacy level or interaction setting is not allowed for this account.",
  TIKTOK_POSTING_BLOCKED:
    "TikTok is temporarily blocking new posts from this account.",
  PINTEREST_BOARD_NOT_FOUND:
    "The selected Pinterest board was not found on this account.",
  AUTH_EXPIRED:
    "The social account session expired or needs to be reconnected.",
  PERMISSION_DENIED:
    "The connected social account lacks the required permission to publish.",
  RATE_LIMITED:
    "The social platform rate-limited this request. Wait and try again later.",
  MEDIA_REJECTED:
    "The social platform rejected the attached media format, dimensions, or duration.",
  INVALID_CONTENT:
    "The social platform rejected the post caption, title, or platform parameters.",
  UPSTREAM_UNAVAILABLE:
    "The social platform was temporarily unavailable or timed out.",
  PLATFORM_REJECTED:
    "Publishing to the social platform failed.",
};

const CODE_MATCHERS: readonly { code: PlatformPostErrorCode; patterns: readonly RegExp[] }[] = [
  {
    code: "TIKTOK_CREATOR_INFO_UNAVAILABLE",
    patterns: [/\bTIKTOK_CREATOR_INFO_UNAVAILABLE\b/, /CREATOR_INFO_UNAVAILABLE/],
  },
  {
    code: "TIKTOK_OPTION_NOT_ALLOWED",
    patterns: [
      /\bTIKTOK_OPTION_NOT_ALLOWED\b/,
      /selected privacy level .* is not available/i,
      /PRIVACY_NOT_OFFERED/,
      /COMMENT_NOT_ALLOWED/,
      /DUET_NOT_ALLOWED/,
      /STITCH_NOT_ALLOWED/,
    ],
  },
  {
    code: "TIKTOK_POSTING_BLOCKED",
    patterns: [/\bTIKTOK_POSTING_BLOCKED\b/, /spam_risk_too_many_posts/i, /posting limit/i],
  },
  {
    code: "PINTEREST_BOARD_NOT_FOUND",
    patterns: [/\bPINTEREST_BOARD_NOT_FOUND\b/, /pinterest board .* not found/i],
  },
  {
    code: "AUTH_EXPIRED",
    patterns: [
      /access_token_invalid/i,
      /session expired/i,
      /token.*expired/i,
      /reconnect/i,
      /unauthorized/i,
      /\b401\b/,
    ],
  },
  {
    code: "PERMISSION_DENIED",
    patterns: [/scope_not_authorized/i, /permission denied/i, /lacks.*permission/i, /\b403\b/],
  },
  {
    code: "RATE_LIMITED",
    patterns: [/rate.?limit/i, /too many requests/i, /\b429\b/],
  },
  {
    code: "MEDIA_REJECTED",
    patterns: [
      /picture_size_check_failed/i,
      /video dimensions/i,
      /video posts only/i,
      /requires media/i,
      /requires at least one image or video/i,
      /media.*fail/i,
      /duration/i,
    ],
  },
  {
    code: "INVALID_CONTENT",
    patterns: [
      /requires a subreddit/i,
      /requires a title/i,
      /caption.*long/i,
      /invalid parameter/i,
    ],
  },
  {
    code: "UPSTREAM_UNAVAILABLE",
    patterns: [/timed? ?out/i, /unreachable/i, /\b502\b/, /\b503\b/, /\b504\b/, /network/i],
  },
];

export function classifyPlatformPostError(
  errorMessage: unknown,
): { error_code: PlatformPostErrorCode; error_message: string } | null {
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) {
    return null;
  }
  for (const matcher of CODE_MATCHERS) {
    if (matcher.patterns.some((pattern) => pattern.test(errorMessage))) {
      return {
        error_code: matcher.code,
        error_message: CLOSED_MESSAGES[matcher.code],
      };
    }
  }
  return {
    error_code: "PLATFORM_REJECTED",
    error_message: CLOSED_MESSAGES.PLATFORM_REJECTED,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapPlatformRow(row: unknown, redactMessage: boolean): unknown {
  if (!isRecord(row)) return row;
  const classified = classifyPlatformPostError(row.error_message);
  if (!classified) {
    const rawCode = row.error_code;
    const safeExistingCode = typeof rawCode === "string" && ALLOWED_PLATFORM_POST_ERROR_CODES.has(rawCode)
      ? rawCode
      : null;
    return {
      ...row,
      error_code: redactMessage ? safeExistingCode : (rawCode ?? null),
      ...(redactMessage && row.error_message != null
        ? { error_message: CLOSED_MESSAGES.PLATFORM_REJECTED }
        : {}),
    };
  }
  return {
    ...row,
    error_code: classified.error_code,
    ...(redactMessage ? { error_message: classified.error_message } : {}),
  };
}

function stripWebhookSecret(record: unknown): unknown {
  if (!isRecord(record) || !("webhook_secret" in record)) return record;
  const { webhook_secret: _removed, ...rest } = record;
  return rest;
}

/**
 * Adds `error_code` to platform post entries, and on `/mcp` replaces any raw
 * provider `error_message` with the closed Postora-written message.
 */
export function transformPostReadForMcp(
  tool: "list_posts" | "get_post" | "create_post",
  payload: unknown,
  redactProviderText: boolean,
): unknown {
  if (!isRecord(payload)) return payload;

  if (tool === "list_posts" && Array.isArray(payload.posts)) {
    return {
      ...payload,
      posts: payload.posts.map((post) => {
        if (!isRecord(post)) return post;
        const sanitizedPost = isRecord(post.metadata)
          ? { ...post, metadata: stripWebhookSecret(post.metadata) }
          : post;
        if (!Array.isArray(sanitizedPost.platform_posts)) return sanitizedPost;
        return {
          ...sanitizedPost,
          platform_posts: sanitizedPost.platform_posts.map((pp) => mapPlatformRow(pp, redactProviderText)),
        };
      }),
    };
  }

  if (tool === "get_post" && isRecord(payload.post)) {
    const sanitizedPost = isRecord(payload.post.metadata)
      ? { ...payload.post, metadata: stripWebhookSecret(payload.post.metadata) }
      : payload.post;
    return {
      ...payload,
      post: {
        ...sanitizedPost,
        ...(Array.isArray(sanitizedPost.platform_results)
          ? {
            platform_results: sanitizedPost.platform_results.map((pr) =>
              mapPlatformRow(pr, redactProviderText)
            ),
          }
          : {}),
      },
    };
  }

  if (tool === "create_post") {
    const sanitizedPost = isRecord(payload.post) && isRecord(payload.post.metadata)
      ? { ...payload.post, metadata: stripWebhookSecret(payload.post.metadata) }
      : payload.post;
    return {
      ...payload,
      ...(payload.post !== undefined ? { post: sanitizedPost } : {}),
      ...(payload.metadata_applied !== undefined
        ? { metadata_applied: stripWebhookSecret(payload.metadata_applied) }
        : {}),
      ...(Array.isArray(payload.platform_results)
        ? { platform_results: payload.platform_results.map((pr) => mapPlatformRow(pr, redactProviderText)) }
        : {}),
    };
  }

  return payload;
}
