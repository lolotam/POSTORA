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
      /FACEBOOK_REELS_MEDIA_REQUIRED/,
      /FACEBOOK_STORY_MEDIA_REQUIRED/,
      /facebook (?:reels?|stor(?:y|ies)) requires?/i,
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
      /INVALID_REDDIT_OPTION/,
      /requires a valid .*reddit_link_url/i,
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

export const PLATFORM_POST_WARNING_CODES = [
  "FIRST_COMMENT_FAILED",
  "COLLABORATOR_INVITE_FAILED",
  "STORY_SHARE_FAILED",
  "LOCATION_NOT_APPLIED",
  "DISABLE_COMMENTS_FAILED",
  "REEL_COVER_REJECTED",
  "LINK_PREVIEW_IGNORED",
  "FEED_VIDEO_PUBLISHED_AS_REEL",
  "POST_RECORDING_UNCERTAIN",
  "FOLLOWUP_DEFERRED_SKIPPED",
  "PLATFORM_WARNING",
] as const;

export type PlatformPostWarningCode = (typeof PLATFORM_POST_WARNING_CODES)[number];

const CLOSED_WARNING_MESSAGES: Record<PlatformPostWarningCode, string> = {
  FIRST_COMMENT_FAILED:
    "The post published, but posting the first comment failed.",
  COLLABORATOR_INVITE_FAILED:
    "The post published, but the collaborator invitation could not be applied.",
  STORY_SHARE_FAILED:
    "The main post published, but also sharing to Story failed.",
  LOCATION_NOT_APPLIED:
    "The post published, but the requested location tag was not applied.",
  DISABLE_COMMENTS_FAILED:
    "The post published, but disabling comments failed.",
  REEL_COVER_REJECTED:
    "The Reel published, but the custom cover image was rejected.",
  LINK_PREVIEW_IGNORED:
    "The post published, but the requested link preview could not be applied.",
  FEED_VIDEO_PUBLISHED_AS_REEL:
    "The feed video was published as an Instagram Reel per Meta API requirements.",
  POST_RECORDING_UNCERTAIN:
    "The post published upstream, but confirmation or post-publish recording was incomplete.",
  FOLLOWUP_DEFERRED_SKIPPED:
    "The post published, but one or more post-publish follow-up actions were skipped.",
  PLATFORM_WARNING:
    "The post published with a non-fatal platform warning.",
};

const CLOSED_NON_PUBLISHED_WARNING_MESSAGES: Record<PlatformPostWarningCode, string> = {
  FIRST_COMMENT_FAILED:
    "Posting the first comment reported a warning.",
  COLLABORATOR_INVITE_FAILED:
    "Applying the collaborator invitation reported a warning.",
  STORY_SHARE_FAILED:
    "Sharing to Story reported a warning.",
  LOCATION_NOT_APPLIED:
    "Applying the requested location tag reported a warning.",
  DISABLE_COMMENTS_FAILED:
    "Disabling comments reported a warning.",
  REEL_COVER_REJECTED:
    "The custom Reel cover image was rejected.",
  LINK_PREVIEW_IGNORED:
    "Applying the requested link preview reported a warning.",
  FEED_VIDEO_PUBLISHED_AS_REEL:
    "Instagram feed-video posting requires Reel handling.",
  POST_RECORDING_UNCERTAIN:
    "Post confirmation or follow-up recording was incomplete.",
  FOLLOWUP_DEFERRED_SKIPPED:
    "One or more post-publish follow-up actions were skipped.",
  PLATFORM_WARNING:
    "The platform reported a warning.",
};

function closedWarningMessage(code: PlatformPostWarningCode, isPublished: boolean): string {
  return isPublished ? CLOSED_WARNING_MESSAGES[code] : CLOSED_NON_PUBLISHED_WARNING_MESSAGES[code];
}

const WARNING_CODE_MATCHERS: readonly { code: PlatformPostWarningCode; patterns: readonly RegExp[] }[] = [
  {
    code: "FIRST_COMMENT_FAILED",
    patterns: [/first comment failed/i, /first_comment/i],
  },
  {
    code: "COLLABORATOR_INVITE_FAILED",
    patterns: [/collaborator.*(?:reject|fail|skip)/i, /collaborat.*invite/i],
  },
  {
    code: "STORY_SHARE_FAILED",
    patterns: [/also share to story failed/i, /story failed/i, /instagram story.*(?:fail|skip)/i],
  },
  {
    code: "LOCATION_NOT_APPLIED",
    patterns: [/location.*(?:skip|reject|fail|not attach|not show|ignored)/i, /place.*(?:drop|reject|not attach)/i, /retried without location/i],
  },
  {
    code: "DISABLE_COMMENTS_FAILED",
    patterns: [/disable comments? failed/i],
  },
  {
    code: "REEL_COVER_REJECTED",
    patterns: [/reel cover.*refus/i, /cover image.*reject/i],
  },
  {
    code: "LINK_PREVIEW_IGNORED",
    patterns: [/link.*(?:ignored|dropped|fallback)/i],
  },
  {
    code: "FEED_VIDEO_PUBLISHED_AS_REEL",
    patterns: [/feed-video posts are published as Reels/i],
  },
  {
    code: "POST_RECORDING_UNCERTAIN",
    patterns: [/could not be recorded/i, /could not be identified/i, /direct link could not be read/i],
  },
  {
    code: "FOLLOWUP_DEFERRED_SKIPPED",
    patterns: [/follow-?up.*skipped/i, /deferred.*skipped/i],
  },
];

export function classifyPlatformPostWarning(
  warning: unknown,
  isPublished = true,
): { warning_code: PlatformPostWarningCode; warning_message: string } | null {
  try {
    if (typeof warning !== "string" || warning.trim().length === 0) {
      return null;
    }
    for (const matcher of WARNING_CODE_MATCHERS) {
      if (matcher.patterns.some((pattern) => pattern.test(warning))) {
        return {
          warning_code: matcher.code,
          warning_message: closedWarningMessage(matcher.code, isPublished),
        };
      }
    }
    return {
      warning_code: "PLATFORM_WARNING",
      warning_message: closedWarningMessage("PLATFORM_WARNING", isPublished),
    };
  } catch {
    return {
      warning_code: "PLATFORM_WARNING",
      warning_message: closedWarningMessage("PLATFORM_WARNING", isPublished),
    };
  }
}

function classifyWarningEntry(
  entry: unknown,
  isPublished: boolean,
): { warning_code: PlatformPostWarningCode; warning_message: string } | null {
  try {
    if (entry === null || entry === undefined) return null;
    if (typeof entry === "string") {
      return classifyPlatformPostWarning(entry, isPublished);
    }
    return {
      warning_code: "PLATFORM_WARNING",
      warning_message: closedWarningMessage("PLATFORM_WARNING", isPublished),
    };
  } catch {
    return {
      warning_code: "PLATFORM_WARNING",
      warning_message: closedWarningMessage("PLATFORM_WARNING", isPublished),
    };
  }
}

export function classifyPlatformPostWarningCodes(rawWarnings: unknown): PlatformPostWarningCode[] {
  if (!Array.isArray(rawWarnings)) return [];
  const codes: PlatformPostWarningCode[] = [];
  for (const entry of rawWarnings) {
    const classified = classifyWarningEntry(entry, false);
    if (classified) {
      codes.push(classified.warning_code);
    }
  }
  return codes;
}

function sanitizeWarningsForMcp(
  rawWarnings: unknown,
  redactMessage: boolean,
  isPublished: boolean,
): { warnings: unknown[]; warning_codes: PlatformPostWarningCode[] } | null {
  if (!Array.isArray(rawWarnings)) return null;
  const sanitizedWarnings: unknown[] = [];
  const warningCodes: PlatformPostWarningCode[] = [];
  for (const entry of rawWarnings) {
    const classified = classifyWarningEntry(entry, isPublished);
    if (!classified) continue;
    warningCodes.push(classified.warning_code);
    sanitizedWarnings.push(redactMessage ? classified.warning_message : entry);
  }
  return {
    warnings: sanitizedWarnings,
    warning_codes: warningCodes,
  };
}

function mapPlatformRow(row: unknown, redactMessage: boolean): unknown {
  if (!isRecord(row)) return row;
  const isPublished = row.status === "success";
  const classified = classifyPlatformPostError(row.error_message);
  const mappedWarnings = sanitizeWarningsForMcp(row.warnings, redactMessage, isPublished);
  const warningFields = mappedWarnings
    ? { warnings: mappedWarnings.warnings, warning_codes: mappedWarnings.warning_codes }
    : {};
  if (!classified) {
    const rawCode = row.error_code;
    const safeExistingCode = typeof rawCode === "string" && ALLOWED_PLATFORM_POST_ERROR_CODES.has(rawCode)
      ? rawCode
      : null;
    return {
      ...row,
      ...warningFields,
      error_code: redactMessage ? safeExistingCode : (rawCode ?? null),
      ...(redactMessage && row.error_message != null
        ? { error_message: CLOSED_MESSAGES.PLATFORM_REJECTED }
        : {}),
    };
  }
  return {
    ...row,
    ...warningFields,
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
