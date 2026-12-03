# MCP agent full control: capability audit

Date: 2026-12-03, revised the same day after review round 1. Tier: HEAVY (owner card, 2026-12-03). Source audit only: no production code was changed, no provider was called, nothing was published and nothing was deployed.

Companion plan: `docs/superpowers/plans/2026-12-03-mcp-agent-full-control.md`. Owner decisions: `docs/decisions/2026-12-03-mcp-full-control.md`.

## 1. Owner goal

Waleed's goal, translated: an external AI agent that connects to Postora's MCP connector must have full control of every Postora capability. It must be able to open YouTube, analyse it and publish; use every tool and every option; and configure everything per platform. The areas are publishing and scheduling, media, analytics and insights, comments (reply, hide, delete), inbox and DMs, AI-agent setup and auto-reply rules, brand profiles, and account health. A "Postora skill" then documents every tool for the agents that connect.

## 2. How to read this audit

**Status words**

| Status | Meaning |
|---|---|
| DONE | An MCP tool exists and reaches a backend that implements the capability for this platform. |
| PARTIAL | A tool exists, but part of the capability is missing, undocumented to the agent, or not reachable in one connection mode or over OAuth. The cell says which. |
| MISSING | Postora implements the capability somewhere (web app, edge function or table), and no MCP tool reaches it. |
| NO BACKEND | Neither MCP nor the rest of the codebase implements it. Building it is product work, not MCP work. |
| NOT POSSIBLE | The code or a repo document states a platform limit. The cell cites it. This audit does not assert platform API limits from memory. |

**Evidence marks**

- A plain `file:line` reference was opened and read by the author of this audit on `origin/main` at `c498bfb2`.
- A reference marked **†** was reported by a delegated code search and was not re-opened by the author. Re-verify it in the phase that touches it.
- **(inferred)** marks a conclusion drawn from the code that no test or live call has proved.

Line numbers drift. Paths under `supabase/functions/` are written without that prefix.

## 3. Summary

1. **32 MCP tools exist today.** Each one is a thin proxy to the API-key partner route family `n8n-api` (`mcp/index.ts:132-160`, `mcp/index.ts:281-905`). The n8n-api router has 33 routes (`n8n-api/index.ts:2674-2746`); `POST /api/v1/webhooks/test` is the only route with no tool.
2. **The security design conflicts with "one connection controls everything".** The server is mounted on three paths, and the path decides the tool set: a connection that can read third-party text (comments, DMs, competitor captions) is never the connection that can publish, delete or spend AI quota (`mcp/connectionMode.ts:14-24`, `:224-227`). This is deliberate protection against prompt injection. The owner decided to keep the split (decision Q1 A). The split protects only when the endpoints are used from separate agent contexts (section 10, S11).
3. **OAuth connectors cannot use comments or DMs at all today.** The four scopes `comments:read`, `comments:write`, `messages:read` and `messages:write` are advertised but cannot be granted (`_shared/mcpScopes.ts:11-16`, `mcp-oauth/index.ts:206-209`). Only API-key connections reach those tools.
4. **Several publishing options the agent is offered do not reach the publisher.** The clearest one: `create_post` advertises `tiktok_privacy` (`mcp/index.ts:358`), n8n-api never reads it (no match for `tiktok_privacy` in `n8n-api/index.ts`), and the publisher defaults to `SELF_ONLY` (`process-post/index.ts:9358`). See section 8. These are source-proven mapping mismatches, not live-verified failures.
5. **YouTube is the largest gap against the owner's example.** Browse, edit, playlists, captions, analytics, benchmark and comment moderation all exist in the web app, and none is reachable through MCP. The three YouTube functions refuse service-role callers on purpose (`youtube-resources/handler.ts:366-379`, `youtube-analytics/index.ts:37-38`, `comment-manager/stage4/handler.ts:953-956`), so they cannot be proxied the way the other tools are. Backing them is an authentication design change, not a wiring task.
6. **AI-agent setup, auto-reply rules, handler switches, brand profiles, media library management and post templates have no MCP tool.** Backends exist for all of them.
7. **Nothing loads a skill on connect.** The server registers tools only. The pinned SDK, `mcp-lite@0.10.0` (`scripts/ci/deno-analytics.lock:8`), supports MCP resources and prompts but has no `instructions` field in its server options or its initialize result (section 9).

## 4. Authentication, scopes, modes and limits

### 4.1 Who the caller is

| Step | Behaviour | Evidence |
|---|---|---|
| Credential | `x-api-key`, or `Authorization: Bearer / Apikey`, or the raw header value. | `mcp/index.ts:121-130` |
| API key | A value starting with `postora-` is treated as the owner's key and holds every scope. | `mcp/index.ts:961-964` |
| OAuth token | Any other value is looked up in `mcp_oauth_tokens` by SHA-256 hash; revoked or expired tokens are refused. The token resolves to the owner's API key plus the token's own scopes. | `mcp/index.ts:87-119`, `:964-972` |
| Owner check | The key is hashed and matched to `profiles.api_key_hash` before a server is built. Unknown key: 401. Lookup failure: 503. | `mcp/index.ts:990-1000`, `mcp/keyOwner.ts:47-74` |
| Downstream | Every tool calls n8n-api with the owner's API key in `x-api-key`. n8n-api authenticates the key again and runs under that user id. | `mcp/index.ts:132-160`, `n8n-api/index.ts:2485-2492` |

OAuth server facts: PKCE S256 is required (`mcp-oauth/index.ts:215-218`); dynamic client registration is open (`:94`, `:127-137`); access tokens live 1 hour and refresh tokens 60 days (`:468-469`); authorization codes live 10 minutes (`:242`).

### 4.2 Scopes

Over OAuth, a tool runs only when the token holds every scope the tool needs. A tool that is in no table is refused (`mcp/toolScopes.ts:191-216`). The scope check runs before the confirmation check and before any argument is read (`mcp/index.ts:224-228`).

| Scope | Tools | Grantable today |
|---|---|---|
| `accounts:read` | `list_accounts`, `check_account_health` | Yes |
| `posts:read` | `list_posts`, `get_post`, `get_post_analytics`, `get_account_analytics`, `list_competitors`, `get_competitor_report`, `analyze_brand`, `suggest_best_times`, `get_media` | Yes |
| `posts:write` | `create_post`*, `trigger_analytics_sync`, `track_competitor`, `untrack_competitor`, `generate_caption`, `generate_hashtags`, `generate_image`*, `cancel_scheduled_post`, `reschedule_post`, `retry_failed_post`, `delete_post` | Yes |
| `media:write` | `upload_media`, plus `create_post`* and `generate_image`* | Yes |
| `webhooks:manage` | `list_webhooks`, `register_webhook`, `delete_webhook`; also `create_post` when it carries a truthy `webhook_url` | Yes |
| `comments:read` | `list_comments` | **No** |
| `comments:write` | `reply_to_comment`, `hide_comment`, `delete_comment` | **No** |
| `messages:read` | `list_messages` | **No** |
| `messages:write` | `reply_to_message` | **No** |

\* needs both scopes. Source: `mcp/toolScopes.ts:69-110`, `:153-171`; not-grantable set `_shared/mcpScopes.ts:11-16`; stripped at `/authorize` in `mcp-oauth/index.ts:206-209`. The default scope string is the five grantable scopes (`mcp-oauth/index.ts:184`, `:200`).

The scope model is coarse. `posts:read` covers analytics and competitor data; `posts:write` covers publishing, deleting, AI spend and competitor tracking. There is no scope for agent configuration, automation rules, YouTube management or WhatsApp.

Scopes are stored as `text[]` on `mcp_oauth_tokens` with no CHECK constraint (`supabase/migrations/20260601224925_ca73c2f6-aa24-4ba5-8603-3dbb5d29865b.sql:72`), so adding a scope needs code and a consent-screen change, not a migration (inferred from the column definition; no constraint was found by grep).

### 4.3 Connection modes

| Endpoint | Mode | Tool kinds offered | Evidence |
|---|---|---|---|
| `/functions/v1/mcp` | `full` | `read`, `interaction`, `write`, `ai` | `mcp/connectionMode.ts:224-227` |
| `/functions/v1/mcp/read` | `read` | `read`, `untrusted_read` | same |
| `/functions/v1/mcp/inbox` | `inbox` | exactly `list_comments`, `reply_to_comment`, `hide_comment` | `mcp/connectionMode.ts:240-244` |

Consequences an agent must know:

- `list_comments`, `list_messages`, `get_competitor_report` and `analyze_brand` are `untrusted_read` (`mcp/connectionMode.ts:125-132`, `:146-153`). They are **absent from `/mcp`**.
- On `/mcp` an agent can reply to a comment or a DM but cannot read one. On `/mcp/read` it can read them but cannot answer.
- `/mcp/inbox` has no `list_accounts`, so the caller must already know `social_account_id` (`mcp/connectionMode.ts:237-239`).
- A tool that is not classified in `TOOL_POLICIES` cannot be registered: `toolAllowed` throws (`mcp/connectionMode.ts:277-299`).
- Every tool carries `readOnlyHint`, `destructiveHint` and `openWorldHint` annotations (`mcp/index.ts:263-266`).

### 4.4 Rate limits

Limits are enforced in n8n-api per (user, endpoint), resolved in the order user override, plan tier, global setting, in-code fallback (`n8n-api/rateLimitConfig.ts:1-12`). The MCP edge has no limiter of its own. A limiter outage fails closed with 503 `RATE_LIMIT_UNAVAILABLE`; a breach returns 429 `RATE_LIMIT_EXCEEDED` with `retry_after` (`n8n-api/index.ts:2511-2535`).

Fallback budgets, all per hour (`n8n-api/rateLimitConfig.ts:49-98`):

| Route | Budget | Route | Budget |
|---|---|---|---|
| `POST /post` | 60 | `POST /posts/retry` | 10 |
| `POST /upload-media` | 120 | `POST /posts/delete` | 20 |
| `GET /posts`, `GET /post/:id` | 300 | `POST /posts/cancel` | 60 |
| `GET /accounts`, `/accounts/health` | 300 | `POST /posts/reschedule` | 120 |
| webhooks (all) | 60 | `POST /best-times` | 5 |
| `POST /messages/reply` | 600 | `GET /comments`, `GET /messages` | 300 |
| `POST /comments/reply` | 1200 | `POST /comments/hide` | 600 |
| `POST /comments/delete` | 300 | `GET /analytics*` | 120 |
| `POST /ai/caption`, `/ai/hashtags` | 30 | `POST /ai/image` | 10 |
| `POST /analytics/sync`, `/analytics/brand`, `/competitors/untrack` | 20 | any other path | 100 |

A new route can ship on the fallback map alone: the map is the limit until a `rate_limit_settings` row exists (`n8n-api/rateLimitConfig.ts:60-62`). New tools therefore need no migration for their limits.

### 4.5 Refusal audit trail

Scope refusals, missing `confirm`, schema rejections and some forwarded 4xx answers are written to `system_logs`, throttled, and only for an authenticated owner (`mcp/confirmGate.ts:163-171`, `:233`, `:413`, `:504`, `:538`, `:586`; `mcp/index.ts:215-236`, `:275-278`).

## 5. Existing MCP tools and their input schemas

All tools are in `mcp/index.ts`. "Modes" lists the endpoints that offer the tool: F = `/mcp`, R = `/mcp/read`, I = `/mcp/inbox`. Fields are optional unless marked **required**.

### 5.1 Accounts, posts, media

| Tool (line) | Modes | Backend route | Input schema |
|---|---|---|---|
| `list_accounts` (281) | F R | `GET /api/v1/accounts` | `platform`: string |
| `check_account_health` (877) | F R | `GET /api/v1/accounts/health` | `social_account_id`: string **required** |
| `list_posts` (296) | F R | `GET /api/v1/posts` | `status`: enum `pending` `processing` `completed` `failed` `scheduled`; `limit`: number; `offset`: number |
| `get_post` (311) | F R | `GET /api/v1/post/:id` | `post_id`: string **required** |
| `create_post` (327) | F | `POST /api/v1/post` | See 5.2 |
| `cancel_scheduled_post` (800) | F | `POST /api/v1/posts/cancel` | `post_id` **required**; `confirm`: must be `true` |
| `reschedule_post` (817) | F | `POST /api/v1/posts/reschedule` | `post_id` **required**; `scheduled_at`: ISO 8601 with offset **required** |
| `retry_failed_post` (832) | F | `POST /api/v1/posts/retry` | `post_id` **required**; `story_result_id`: uuid; `confirm`: must be `true` |
| `delete_post` (855) | F | `POST /api/v1/posts/delete` | `post_id` **required**; `confirm`: must be `true` |
| `upload_media` (379) | F | `POST /api/v1/upload-media` | `media_url`, `media_base64`, `filename`, `mime_type`: strings. One of the first two is needed. Base64 is limited to 10 MB; URL uploads to the admin limit, at most 95 MB (tool description, `:381-385`). |
| `get_media` (778) | F R | `GET /api/v1/media/:id` | `media_id`: string **required** |
| `suggest_best_times` (893) | F | `POST /api/v1/best-times` | `platforms`: array or text **required**, up to 6 |

`confirm` is declared as `z.unknown().optional()` and checked in the handler so a refusal can be logged (`mcp/confirmGate.ts:62`, `:538`).

### 5.2 `create_post` schema (`mcp/index.ts:334-365`)

The schema is `.passthrough()`, so undeclared fields are forwarded. List fields accept an array, JSON-array text or comma-separated text (`:325`).

| Field | Type | Notes |
|---|---|---|
| `platforms` | list **required** | Description names 7 platforms; threads, bluesky and reddit are omitted from it (`:336`). |
| `caption` | string | |
| `account_ids` | list | Postora account ids. |
| `media_file_ids`, `media_urls` | list | 2 to 10 items make a carousel. |
| `media_base64` | string[] | |
| `scheduled_at` | string | ISO 8601; omit to publish now. |
| `timezone` | string | |
| `first_comment` | string | |
| `instagram_media_type` | enum `feed` `stories` | |
| `instagram_share_to_story`, `instagram_share_to_feed` | boolean | |
| `instagram_collaborators` | list | Only the first username is invited. |
| `facebook_post_type` | enum `feed` `story` `reel` | |
| `youtube_title` | string | |
| `youtube_privacy` | enum `public` `unlisted` `private` | Defaults to `private`. |
| `youtube_tags` | list | |
| `youtube_video_type` | enum `video` `short` | |
| `youtube_category` | string | Defaults to `22`. |
| `youtube_allow_embedding` | boolean | Defaults to true. |
| `youtube_made_for_kids`, `youtube_contains_synthetic_media` | boolean | An explicit value is required or the upload is refused. |
| `youtube_has_paid_product_placement` | boolean | |
| `tiktok_privacy` | enum `PUBLIC_TO_EVERYONE` `MUTUAL_FOLLOW_FRIENDS` `FOLLOWER_OF_CREATOR` `SELF_ONLY` | **Not read by the backend; see section 8.** |
| `tiktok_allow_comments`, `tiktok_allow_duet`, `tiktok_allow_stitch` | boolean | **See section 8.** |
| `pinterest_board_id`, `pinterest_title`, `pinterest_link` | string | |

### 5.3 Analytics and competitors

| Tool (line) | Modes | Backend route | Input schema |
|---|---|---|---|
| `get_post_analytics` (474) | F R | `GET /api/v1/analytics` | `social_account_id` **required**; `period_days`: 1, 7, 14, 30, 90, 365 or `"all"`; `analyticsContractVersion`: literal 1; `cursor`: string 1-16384 |
| `get_account_analytics` (500) | F R | `GET /api/v1/analytics/account` | strict: `social_account_id` uuid **required**; `period_days` as above; `media_type`: enum `all` `image` `video` `reel` `carousel`; `cursor` (`_shared/analyticsToolSchemas.ts:9-12`) |
| `trigger_analytics_sync` (512) | F | `POST /api/v1/analytics/sync` | strict: `social_account_id` uuid **required** (`:13`) |
| `list_competitors` (524) | F R | `GET /api/v1/analytics/competitors` | strict: `state`: enum `active` `removed`; `limit` 1-50; `cursor` (`:14`) |
| `track_competitor` (536) | F | `POST /api/v1/analytics/competitors` | strict: `username` **required** (Instagram handle, 1-30 chars); `label` up to 120 (`:18-22`) |
| `untrack_competitor` (548) | F | `POST /api/v1/analytics/competitors/untrack` | strict: `watchlist_id` uuid **required** (`:23`) |
| `get_competitor_report` (559) | R | `GET /api/v1/analytics/competitors/report` | strict: `watchlist_id` uuid **required**; `period_days`: 7 or 30; `limit`; `cursor` (`:24-26`) |
| `analyze_brand` (571) | R | `POST /api/v1/analytics/brand` | strict: `platform`: enum `facebook` `instagram` **required**; `handle` 1-500 **required**; `media_type`; `period`: enum `30d` `3m` `6m` `1y` `all`; `sort`: enum `engagement` `likes` `comments` `views` `newest` `oldest` `shares` `saves`; `min_engagement` ≥ 0; `offset` 0-125 (`:27-34`) |

### 5.4 Comments and messages

| Tool (line) | Modes | Backend route | Input schema |
|---|---|---|---|
| `list_comments` (438) | R I | `GET /api/v1/comments` | `social_account_id` **required**; `post_id`; `limit` 1-50 |
| `reply_to_comment` (636) | F I | `POST /api/v1/comments/reply` | `social_account_id`, `comment_id`, `message` (min 1) **required**; `platform`: enum `facebook` `instagram` `threads` |
| `hide_comment` (665) | F I | `POST /api/v1/comments/hide` | `social_account_id`, `comment_id` **required**; `hide`: boolean, default true; `confirm`: must be `true` |
| `delete_comment` (695) | F | `POST /api/v1/comments/delete` | `social_account_id`, `comment_id` **required**; `confirm`: must be `true` |
| `list_messages` (457) | R | `GET /api/v1/messages` | `social_account_id` **required**; `conversation_id` |
| `reply_to_message` (724) | F | `POST /api/v1/messages/reply` | `social_account_id`, `message` (min 1) **required**; `recipient_id` or `recipient_phone` (one is required, checked in the handler); `message_type`: enum `text` `media`; `media_url`; `media_type`; `conversation_id`; `platform`: enum `whatsapp` `instagram` `facebook` |

Results of the two list tools are wrapped with a notice telling the model to treat the content as untrusted data (`mcp/index.ts:202-213`).

### 5.5 Webhooks and AI generation

| Tool (line) | Modes | Backend route | Input schema |
|---|---|---|---|
| `list_webhooks` (401) | F R | `GET /api/v1/webhooks` | none |
| `register_webhook` (412) | F | `POST /api/v1/webhooks` | `url` **required**; `events`: string[]. **The route requires `webhook_url`, not `url`** (section 8, D10). Allowed events: `post.completed`, `post.failed`, `post.published`, `message.received`, `message.whatsapp`, `message.instagram`, `message.facebook`, `comment.received`, `comment.facebook`, `comment.instagram`, `comment.threads`, `comment.youtube`, `threads.mention.created`, `threads.mention.replied`, `*` (`n8n-api/index.ts:77-83`). The tool schema does not list them. |
| `delete_webhook` (426) | F | `DELETE /api/v1/webhooks/:id` | `webhook_id` **required**. No `confirm`. |
| `generate_caption` (584) | F | `POST /api/v1/ai/caption` | `context`, `platform` **required**; `tone`; `language` |
| `generate_hashtags` (602) | F | `POST /api/v1/ai/hashtags` | `caption`, `platform` **required** |
| `generate_image` (617) | F | `POST /api/v1/ai/image` | `prompt` **required**; `aspect_ratio`; `quality` |

## 6. Capability matrix: platform × area

The eleven platforms are the values of the `social_accounts.platform` CHECK constraint: facebook, instagram, tiktok, twitter, linkedin, youtube, pinterest, threads, bluesky, whatsapp, reddit (`supabase/migrations/20260410171349_875dbd3e-aa61-4117-a01f-e9fbff93d41c.sql:3-4`).

Areas that do not vary by platform (media library, brand profiles, account health, webhooks, AI generation) are in section 7. Each platform table still carries a health row so the matrix is complete.

Shared facts used by many cells:

- **Publish path.** `create_post` → `POST /api/v1/post` → `process-post`. The publish switch handles bluesky, facebook, instagram, linkedin, pinterest, reddit, threads, tiktok, twitter and youtube; anything else throws `Unsupported platform` (`process-post/index.ts:3516`; the list of cases, `:3297-3517`, is †).
- **Post management.** Cancel, reschedule and retry act on the Postora post and are platform-neutral. Delete also removes the platform copy where a deleter exists: facebook, threads, youtube, pinterest, linkedin (`n8n-api/platformPostDelete.ts:833-839` †). Other platforms report `not_supported` and the copy stays live (`:850-859` †).
- **Comment writes.** n8n-api accepts only facebook, instagram and threads accounts (`n8n-api/index.ts:2278-2279`).
- **Comment reads.** facebook, instagram and youtube (`n8n-api/serviceProxy.ts:392-397` †).
- **DM reads.** facebook and instagram (`n8n-api/serviceProxy.ts:436-446` †). **DM sends.** whatsapp, instagram, facebook (`mcp/index.ts:736`, `n8n-api/index.ts:2218` †).
- **AI agent platforms.** whatsapp, facebook, instagram, threads, youtube (`messaging-api/index.ts:406` †). Configuration is written through `messaging-api` actions that accept a user JWT only: the service role may call just `list_conversations` and `get_messages` (`messaging-api/index.ts:100-103`, `:227`).

### 6.1 Facebook

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` (`mcp/index.ts:327`) | `POST /api/v1/post` → `process-post` | DONE |
| Platform options | `facebook_post_type` (`:348`) | n8n-api also reads `facebook_page_id`, `facebook_media_type`, `facebook_reel_description`, `facebook_location`, `facebook_first_comment`, `facebook_link`, `facebook_share_to_story` (`n8n-api/index.ts:1142-1155` †) | PARTIAL: seven options are forwarded only through passthrough and are not in the schema. `facebook_location` is written but the publisher reads `facebook_location_id` (`process-post/index.ts:5097`) (inferred mismatch). |
| Post management | cancel, reschedule, retry, delete (`:800-855`) | `n8n-api/postActions.ts` | DONE; platform copy is deleted |
| Analytics | `get_post_analytics` (`:474`), `get_account_analytics` (`:500`), `trigger_analytics_sync` (`:512`) | `meta-owned-analytics-report`, `meta-owned-analytics-sync` (`serviceProxy.ts:471-489`, `:768-773` †) | DONE with `analyticsContractVersion: 1`; `media_type` must be `all` |
| Competitor / brand | `analyze_brand` (`:571`) | `brand-scrape` | PARTIAL: `/mcp/read` only. No durable Facebook competitor tracking exists: tracking is constrained to Instagram (`docs/journeys/2026-11-01-competitors-mcp-publishing-audit.md`, "Proven gaps" row 1) → NO BACKEND for tracking |
| Comments read | `list_comments` (`:438`) | `comment-manager` `get_page_comments` | PARTIAL: `/mcp/read` and `/mcp/inbox` only; API key only |
| Comments reply / hide / delete | `reply_to_comment` (`:636`), `hide_comment` (`:665`), `delete_comment` (`:695`) | `_shared/commentActions.ts` | PARTIAL: API key only (scopes not grantable) |
| Inbox / DMs | `list_messages` (`:457`), `reply_to_message` (`:724`) | `messaging-api` | PARTIAL: read and send are on different endpoints; API key only. `send_media`, `delete_message` and the human-agent tag exist in `messaging-api` (`:888-1087` †) with no tool → MISSING |
| AI agent setup | none | `messaging-api` `ai_get_config` / `ai_upsert_config` (`:514-515`) | MISSING |
| Auto-reply rules | none | table `messenger_auto_replies`; comment workflow table `comment_workflow_rules` († both) | MISSING |
| Handler switch | none | `messaging-api` `set_automation_handlers` (`:431-432`) | MISSING |
| Lead forms | none | `leads-api` (`:63-147` †) | MISSING |
| Account health | `check_account_health` (`:877`) | `GET /api/v1/accounts/health` | DONE |

### 6.2 Instagram

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | DONE |
| Platform options | `instagram_media_type`, `instagram_share_to_story`, `instagram_share_to_feed`, `instagram_collaborators` (`:344-347`) | n8n-api also reads `instagram_post_type`, `instagram_user_tags`, `instagram_location_id`, `instagram_title`, `instagram_alt_text`, `instagram_first_comment`, `instagram_audio_name` (`n8n-api/index.ts:1110-1124`) | PARTIAL: seven options undeclared. Location, alt text and audio name are written nested (`:1118-1122`) while the publisher reads flat keys (`process-post/index.ts:5897-5899`) (inferred mismatch, already recorded in `docs/journeys/2026-11-01-competitors-mcp-publishing-audit.md`) |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | PARTIAL: the platform copy is not deleted (`not_supported`, see shared facts). Story retry needs `story_result_id`. |
| Analytics | `get_post_analytics`, `get_account_analytics`, `trigger_analytics_sync` | `instagram-insights-report`, `instagram-insights-sync` († ) | DONE |
| Competitors | `list_competitors`, `track_competitor`, `untrack_competitor` on `/mcp`; `get_competitor_report`, `analyze_brand` on `/mcp/read` (`:524-571`) | owner RPCs, `brand-scrape` | PARTIAL: tracking and reading the report need two different connections |
| Comments read | `list_comments` | `comment-manager` `get_ig_comments` | PARTIAL: read/inbox endpoints; API key only |
| Comments reply / hide / delete | three tools | `commentActions.ts` | PARTIAL: API key only |
| Inbox / DMs | `list_messages`, `reply_to_message` | `messaging-api` | PARTIAL: as Facebook |
| AI agent setup | none | `messaging-api` | MISSING |
| Auto-reply rules | none | `messenger_auto_replies`, `comment_workflow_rules` | MISSING |
| Handler switch | none | `set_automation_handlers` | MISSING |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.3 Threads

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | PARTIAL: works, but `threads` is not named in the `platforms` description (`:336`) |
| Platform options | none | n8n-api reads no Threads options; `metadata` is rebuilt from scratch († `n8n-api/index.ts:954`) | MISSING for quote, repost and reply-audience control, which exist as `threads-quote`, `threads-repost`, `threads-manage-reply` († ) |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | DONE; platform copy is deleted |
| Analytics | `get_post_analytics`, `get_account_analytics`, `trigger_analytics_sync` | `threads-insights`, `meta-owned-analytics-*` | DONE |
| Comments read | none | `list_comments` refuses Threads (`serviceProxy.ts:392-397`, `:422` †). `threads-replies` has the reads († ) | MISSING |
| Comments reply / hide | `reply_to_comment`, `hide_comment` | `commentActions.ts` | PARTIAL: API key only; the agent cannot list the comments it would answer |
| Comments delete | `delete_comment` refuses | n8n-api returns `UNSUPPORTED_PLATFORM` "use hide instead" (`n8n-api/index.ts:2324-2326`) | NOT POSSIBLE through this API by decision in code. The underlying platform limit is not stated in the repo. |
| Mentions, keyword search, discovery | none | `threads-mentions`, `threads-keyword-search`, `threads-discovery` († ) | MISSING |
| Inbox / DMs | none | none found | NO BACKEND |
| AI agent setup | none | `messaging-api` (threads is an agent platform) | MISSING |
| Auto-reply rules | none | `comment_workflow_rules` allows threads († ). `messenger_auto_replies` allows only facebook and instagram (`supabase/migrations/20260703000001_create_messenger_auto_replies.sql:4`), so keyword rules cannot be stored for Threads (inferred) | MISSING |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.4 TikTok

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | PARTIAL: see next row |
| Platform options | `tiktok_privacy`, `tiktok_allow_comments`, `tiktok_allow_duet`, `tiktok_allow_stitch` (`:358-361`) | n8n-api writes a nested `metadata.tiktok` (`n8n-api/index.ts:1098-1107`) and never reads `tiktok_privacy`. The publisher reads flat `metadata.tiktok_privacy_level`, default `SELF_ONLY` (`process-post/index.ts:9287`, `:9358`). No code flattens the nested object (grep for `allowComments` and `postMode` in `process-post`, `enqueue-post-publish` and `_shared` returns nothing) | PARTIAL: **the options do not reach the publisher** (inferred from source; not live-verified). Section 8, defect D1. |
| Creator info / allowed privacy values | none | `tiktok-oauth` `creator_info` († `:532-605`) | MISSING |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | PARTIAL: platform copy is not deleted; review-bound posts refuse reschedule with `CONSENT_BOUND_POST` († ) |
| Publish status | `get_post` | `tiktok-check-status` († ) | PARTIAL: only what `get_post` returns |
| Analytics | `get_post_analytics` | `tiktok-analytics` | DONE (legacy response shape) |
| Comments | none | none found | NO BACKEND |
| Inbox / DMs | none | none found | NO BACKEND |
| AI agent / auto-reply | none | TikTok is not an agent platform | NO BACKEND |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.5 YouTube

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | DONE for native accounts. Composio-connected accounts are refused with `youtube_composio_dispatch_unavailable` († `n8n-api/index.ts:1059-1094`). |
| Platform options | nine `youtube_*` fields (`:349-357`) | n8n-api also reads `youtube_description`, `youtube_public_stats_viewable`, `youtube_notify_subscribers`, `youtube_default_language`, `youtube_default_audio_language`, `youtube_license`, `youtube_allowed_countries`, `youtube_blocked_countries`, `youtube_first_comment`, `youtube_thumbnail`, `youtube_recording_date` († `:979-1095`) | PARTIAL: eleven options undeclared |
| Browse channel and videos | none | `youtube-resources` operations `capabilities`, `channel`, `categories`, `videos`, `video`, `playlists` († `handler.ts:139-238`) | MISSING. User JWT only: a service-role bearer is refused (`youtube-resources/handler.ts:366-379`). |
| Edit a published video | none | `youtube-resources` `edit_snapshot`, `update_video`, `set_thumbnail`, `captions`, `upload_caption`, `create_playlist` († ) | MISSING, same auth limit |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | DONE; platform copy is deleted for native accounts |
| Analytics | none. `get_post_analytics` refuses YouTube (`serviceProxy.ts:490` †) | `youtube-analytics` operations `status`, `summary`, `daily`, `top_videos`, `traffic_sources`, `geography`, `devices`, `retention` († `contracts.ts:5-16`) | MISSING. Service-role bearer refused (`youtube-analytics/index.ts:37-38`). Needs the owner's analytics consent first (`consent_required` † `contracts.ts:97-98`). |
| Channel benchmark | none | `youtube-channel-benchmark` († ) | MISSING |
| Comments read | `list_comments` | `comment-manager` `get_youtube_comments` | PARTIAL: read/inbox endpoints; API key only |
| Comments reply / hide / delete | none: n8n-api refuses YouTube with `INVALID_PLATFORM` (`n8n-api/index.ts:2278-2279`) | `_shared/commentActions.ts:141-146`, `:223-228`, `:264` implement YouTube. The stage-4 moderation actions in `comment-manager` refuse the service role (`stage4/handler.ts:953-956`). | MISSING |
| Inbox / DMs | none | none found | NO BACKEND |
| AI agent setup | none | `messaging-api` (youtube is an agent platform) | MISSING |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.6 Pinterest

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | DONE |
| Platform options | `pinterest_board_id`, `pinterest_title`, `pinterest_link` (`:362-364`) | n8n-api also reads `pinterest_alt_text` († ) | PARTIAL: when the board id is missing or not one of the user's boards, the first board is used silently († `n8n-api/index.ts:1205-1230`) |
| List boards | none | `pinterest-boards` († ); boards are also fetched inside create post | MISSING: the agent has no way to learn a valid `pinterest_board_id` |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | DONE; platform copy is deleted |
| Analytics | none; `get_post_analytics` refuses | none found | NO BACKEND |
| Comments, inbox, AI agent | none | none found | NO BACKEND |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.7 WhatsApp

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | none | WhatsApp is not in the publish switch (shared facts) | NO BACKEND as a post target |
| Send a message | `reply_to_message` (`:724`) | `POST /api/v1/messages/reply`, with the opt-out gate (`n8n-api/optOutGate.ts` †) | PARTIAL: API key only; text and media only |
| Read conversations | none: `list_messages` supports facebook and instagram only | `messaging-api` `whatsapp_list_conversations`, `whatsapp_get_messages` († `:1242-2117`) | MISSING |
| Templates, interactive, product messages, mark read, flags | none | `messaging-api` `whatsapp_*` actions († ) | MISSING |
| Broadcasts and scheduled sends | none | `whatsapp-broadcast`, `whatsapp-scheduled-sender` († ) | MISSING |
| Business profile | none | `whatsapp-profile` († ) | MISSING |
| AI agent setup | none | `messaging-api` | MISSING |
| Auto-reply rules | none | table `whatsapp_auto_replies` († ) | MISSING |
| Pairing, logout, workspace members | none | `whatsapp-evolution-bridge`, `whatsapp-workspace` († ) | MISSING, and recommended to stay owner-only (section 10) |
| Comments, analytics | none | not applicable to this platform in the codebase | NO BACKEND |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.8 LinkedIn

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | DONE |
| Platform options | none declared | n8n-api reads `linkedin_page_id`, `linkedin_article_url`, `linkedin_destinations` (`n8n-api/index.ts:1249-1254`; destinations †) | PARTIAL: undeclared. `articleUrl` is written nested while the publisher's type names `linkedin_article_link` (`process-post/index.ts:490`) (inferred mismatch) |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | DONE; delete is partly `not_supported` with several destinations († ) |
| Analytics, comments, inbox, AI agent | none | only `linkedin-oauth` and publishing exist († ) | NO BACKEND |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.9 X (twitter)

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | DONE |
| Platform options | none declared | n8n-api reads 18 `twitter_*` fields: reply, quote, reply settings, poll, thread mode, long tweet, community and others († `n8n-api/index.ts:1257-1276`) | PARTIAL: all undeclared |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | PARTIAL: platform copy is not deleted |
| Analytics, comments, inbox, AI agent | none | only `twitter-oauth` and publishing exist († ) | NO BACKEND |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.10 Bluesky

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | `process-post` | PARTIAL: works, but `bluesky` is not named in the `platforms` description |
| Platform options | none | n8n-api reads none | NO BACKEND through the API |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | PARTIAL: platform copy is not deleted |
| Analytics, comments, inbox, AI agent | none | only `bluesky-oauth` and publishing exist († ) | NO BACKEND |
| Account health | `check_account_health` | n8n-api | DONE |

### 6.11 Reddit

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Publish and schedule | `create_post` | The publisher needs `metadata.reddit_subreddit` (`process-post/index.ts:8385`). n8n-api contains no `reddit` field at all (grep count 0 in `n8n-api/index.ts`). | PARTIAL: a Reddit publish through MCP cannot carry a subreddit, so it fails (inferred; not live-verified). Section 8, defect D2. |
| Post management | cancel, reschedule, retry, delete | `postActions.ts` | PARTIAL: platform copy is not deleted |
| Analytics, comments, inbox, AI agent | none | only `reddit-oauth` and publishing exist († ) | NO BACKEND |
| Account health | `check_account_health` | n8n-api | DONE |

## 7. Platform-independent areas

| Area | MCP tool today | Backend | Status |
|---|---|---|---|
| Account list | `list_accounts` (`:281`) | `GET /api/v1/accounts`; returns `social_profile_id` and `profile_name` († `n8n-api/index.ts:1682-1698`) | DONE |
| Account health | `check_account_health` (`:877`) | `GET /api/v1/accounts/health` | DONE for one account. No "all accounts" call. |
| Connect / reconnect an account | none | OAuth functions, browser consent | Owner-only by nature (section 10) |
| Media upload | `upload_media` (`:379`) | `POST /api/v1/upload-media` | DONE |
| Media get | `get_media` (`:778`) | `GET /api/v1/media/:id` | DONE |
| Media list, rename, delete, folders | none | Frontend writes `media_files` and `media_folders` under RLS; `cloudinary-delete`, `cloudinary-rename` († ). n8n-api has no list or delete route (router `:2674-2746`). | MISSING |
| Large uploads over 95 MB | none | `media-direct-upload` is browser-direct and JWT only († ) | MISSING; (inferred) not suitable for MCP, which carries JSON |
| Brand profiles (account groups) | read only, through `list_accounts` fields | "Brand profile" in this codebase is a `social_profiles` row that groups accounts; create, rename and delete are direct table writes from `src/hooks/useSocialProfiles.tsx` († ). No edge function. | MISSING for create, rename, delete, and moving an account between profiles |
| Brand discovery | `analyze_brand` (`:571`) | `brand-scrape` | DONE on `/mcp/read` for Facebook and Instagram |
| Post templates | none | table `post_templates`, direct writes from `src/pages/Templates.tsx` († ) | MISSING |
| Calendar | `list_posts` with `status: scheduled`, `reschedule_post` | n8n-api | PARTIAL: `GET /api/v1/posts` accepts `platform`, `account_id`, `date_from`, `date_to` (`n8n-api/index.ts:1718-1721`) and the tool declares none of them. `limit` has no upper bound (`:1714`). |
| Webhooks | `list_webhooks`, `register_webhook`, `delete_webhook` | n8n-api | PARTIAL: `register_webhook` sends the wrong field name (section 8, D10); `POST /api/v1/webhooks/test` (`:2692`) has no tool, and its answer carries the destination's response body (`n8n-api/index.ts:1994-2003`), which is third-party text; the allowed event names are not in the schema |
| AI text and image | `generate_caption`, `generate_hashtags`, `generate_image` | `generate-caption`, `generate-hashtags`, `generate-image` | DONE |
| AI video, speech, upscale, background removal, transcription | none | `generate-video`, `generate-speech`, `upscale-image`, `remove-background`, `transcribe-media` exist as functions (directory listing; operations not audited) | MISSING |
| Best times | `suggest_best_times` (`:893`) | `POST /api/v1/best-times` | DONE; 5 requests per hour |
| AI agent knowledge base | none | `ai-knowledge-ingest` operations († ) | MISSING |
| AI agent tools and conversation modes | none | `messaging-api` `ai_upsert_tool`, `ai_set_conversation_mode` and others († `:710-870`) | MISSING |
| AI provider keys | none | `user-ai-providers` († ) | Recommended owner-only (section 10) |
| Billing, plan, password, 2FA, API key rotation | none | separate functions | Owner-only (section 10) |

### 7.1 The partner API already implements much of the missing surface

`partner-api` is a second machine API. It authenticates with a workspace-scoped `x-postora-key` (`partner-api/index.ts:191`), has its own scopes, metering and idempotency, and is documented in `docs/api/openapi.yaml` (which documents only `partner-api` paths; n8n-api has no OpenAPI document †). Its routes cover agent configuration, auto-replies, automation handlers, agent tools, conversations, comments including YouTube, and WhatsApp numbers and templates (`partner-api/v1/router.ts:118-200`). The domain operations live in shared modules such as `_shared/agentConfigOps.ts` and `_shared/commentOps.ts` († ).

This matters for the plan: new MCP tools should call the same shared operations partner-api calls, not re-implement them and not weaken the JWT-only checks on `messaging-api`. MCP cannot simply forward to partner-api, because the two use different key and tenancy models (user key versus workspace key). The shared operations take a context with a workspace id and an explicit account set (`_shared/agentConfigOps.ts:15-20`); n8n-api authenticates only a user id. A route that reuses them needs an adapter that derives both on the server from the authenticated owner.

By owner decision (2026-12-03), the owner-approval rule of the plan does not extend to partner-api's writers; they are reviewed separately later.

partner-api also has a durable idempotency store for sends (`_shared/partnerApiIdempotency.ts`, table `partner_api_idempotency`). It is keyed by a partner key row (`supabase/migrations/20260813120000_partner_api_foundation.sql:59-60`), so n8n-api callers cannot use it as it is. n8n-api has no idempotency store of its own for sends (none found by grep).

## 8. Existing contract defects found by this audit

These are source-proven mismatches between what a tool advertises, what n8n-api stores and what the publisher reads. None was reproduced against a live platform. Each needs a create-post → stored metadata → publisher test before a fix is accepted, as `docs/journeys/2026-11-01-competitors-mcp-publishing-audit.md` already requires for the Instagram case.

| # | Defect | Evidence | Effect on an agent |
|---|---|---|---|
| D1 | TikTok options are dropped. `tiktok_privacy` is advertised and never read; the other TikTok fields are stored under a nested `metadata.tiktok` the publisher does not read. | `mcp/index.ts:358-361`; `n8n-api/index.ts:1098-1107`; `process-post/index.ts:9287`, `:9358` | A post the agent asked to be public is published `SELF_ONLY` (inferred). |
| D2 | Reddit cannot carry a subreddit. | `process-post/index.ts:8385`; no `reddit` in `n8n-api/index.ts` | A Reddit publish through MCP fails (inferred). |
| D3 | Instagram location, alt text and audio name are stored nested and read flat. | `n8n-api/index.ts:1118-1122`; `process-post/index.ts:5897-5899` | Options are ignored silently (inferred). |
| D4 | LinkedIn article URL and Facebook location use different key names on the two sides. | `n8n-api/index.ts:1249-1254`; `process-post/index.ts:490`, `:5097` | Options are ignored silently (inferred). |
| D5 | Pinterest falls back to the first board when the id is missing or wrong. | † `n8n-api/index.ts:1205-1230` | The agent publishes to a board it did not choose and is not told. |
| D6 | `delete_post` deletes the Postora row and media while a `not_supported` platform copy stays live. | † `n8n-api/postActions.ts:2525-2537`, `platformPostDelete.ts:850-859` | Disclosed in the tool description (`mcp/index.ts:857-861`); the skill must repeat it. |
| D7 | Error envelopes differ. `apiError` returns `{success:false, error:{code, message}}`; create post returns a flat `{error, code}` and many of its 400s carry no code. | † `n8n-api/index.ts:2331`, `:659-946` | An agent cannot branch on a stable code for create-post failures. |
| D8 | `PlatformMetadata` is defined three times. | `ARCHITECTURE.md` section 22, "Known live violation" | The root cause of D1, D3 and D4. A fix must follow `ARCHITECTURE.md` section 42. |
| D9 | The web documentation page lists tools by hand. | `src/pages/docs/McpServer.tsx` ("Available tools" section, `:215`) | A second place that can drift from the server. |
| D10 | `register_webhook` sends `url`; the route reads `webhook_url` and answers 400 without it. The tool forwards its arguments unchanged. | `mcp/index.ts:414-421`; `n8n-api/index.ts:1796-1800` | Registering a webhook through MCP fails (inferred from source; not live-verified). |
| D11 | The webhook registration answer includes the signing secret, and the tool forwards the route's answer as it is. Hidden today only because D10 makes registration fail. | `n8n-api/index.ts:1853`, `:1878`; `mcp/index.ts:421-422` | Once D10 is fixed, the secret would enter the agent's context. |
| D12 | `list_posts` and `get_post` return `platform_posts.error_message` on `/mcp`. The column can hold text written by a platform. | `n8n-api/index.ts:1743`, `:2057` | Provider text reaches a connection that can publish and delete, despite the endpoint split (inferred; the writers of the column were not traced). |
| D13 | Webhook registration checks event names and not who may receive inbox content: a `webhooks:manage` grant can subscribe to message and comment events. | `n8n-api/index.ts:77-83`, `:1796-1818` | An OAuth connector without an inbox scope could export inbox data once registration works (inferred). |
| D14 | The OAuth code exchange and refresh rotation check and then update in separate statements. | `mcp-oauth/index.ts:381-387`, `:419-422`, `:436-455` | Two concurrent exchanges can both receive tokens (inferred from source). |
| D15 | Webhook delivery follows redirects and sends the same body and headers on every hop, including to another origin. | `_shared/webhookSecurity.ts:118-147` | Event data can leave the destination the owner configured. |
| D16 | The webhook test payload carries the authenticated owner's real id. | `n8n-api/index.ts:1968-1981` | A real identifier is sent to any destination a caller supplies. |
| D17 | The consent handler updates an authorization by id alone, and a denial does not close it. Refresh rotation does not authenticate confidential clients. | `mcp-oauth/index.ts:320-335`, `:430-449` | A second approval can replace the code; a leaked refresh token works without the client secret (inferred from source). |

## 9. What the SDK supports for a skill

- Import: `npm:mcp-lite@^0.10.0` (`mcp/index.ts:13`); CI locks `0.10.0` (`scripts/ci/deno-analytics.lock:8`).
- The 0.10.0 package handles `resources/list`, `resources/read`, `resources/templates/list`, `resources/subscribe`, `prompts/list` and `prompts/get` (strings present in the published `dist/index.js`; `server.resource(...)` and `server.prompt(...)` are documented in the package README).
- `McpServerOptions` has `name`, `version`, `schemaAdapter` and `logger` (package `src/core.ts:113-138`). The word `instructions` does not occur anywhere in the package source or type declarations. **The initialize result therefore cannot carry an instructions string with this SDK version** unless the response is rewritten after the transport returns it, or the SDK is upgraded or replaced.
- The server calls only `server.tool` and `server.onError` today (`mcp/index.ts:263-278`). It registers no resource and no prompt.
- Whether a given host (Claude, ChatGPT, Cursor and others) loads resources or prompts automatically on connect was not verified and varies by host (inferred). The plan does not rely on automatic loading.

## 10. Security risks

| # | Risk | Current control | Gap |
|---|---|---|---|
| S1 | **Indirect prompt injection.** Text written by outsiders reaches the model and is read as an instruction. | Path-based tool sets: third-party text is never offered with write or AI tools (`mcp/connectionMode.ts:1-24`). An untrusted-data notice wraps the two list tools (`mcp/index.ts:206-213`). | Adding YouTube comments, Threads replies, WhatsApp inbox reads or knowledge-base reads to `/mcp` would break the control. Every new tool must be classified by kind. `get_competitor_report` and `analyze_brand` return through `analyticsAgentToolResult` (`mcp/index.ts:567`, `:579`), which carries its own untrusted-data notice (`_shared/analyticsAgentResult.ts:4`, `:91`). |
| S2 | **`confirm: true` is not a boundary.** It only shows the model said yes; a steered model says yes too. | Stated in code (`mcp/connectionMode.ts:22-25`). Destructive tools are also rate-limited low. | No out-of-band human approval exists. `delete_webhook` and `reschedule_post` carry `destructiveHint: true` (`mcp/connectionMode.ts:182-193`) and take no `confirm`. |
| S3 | **Tenant isolation rests on one key.** Every tool runs as the owner through the owner's API key; an OAuth token is exchanged for that key server-side. | Owner resolved before any tool runs (`mcp/index.ts:984-1000`); n8n-api checks account ownership per route (for example `n8n-api/index.ts:2274-2276`). | New backends that take `user_id` in a body must only be reached by a caller already authenticated as the service role (`ARCHITECTURE.md` section 14). `GET /api/v1/posts` reads `platform_posts` by `account_id` without a user filter before the owner-scoped main query (`n8n-api/index.ts:1725-1729`); the main query bounds the result († ), but the pattern should not be copied. |
| S4 | **API keys bypass scopes.** A `postora-` key holds every scope. | By design (`mcp/toolScopes.ts:3-5`). | "Full control" through an API key means a leaked key can change agent personas, automation rules and WhatsApp sends once those tools exist. Scoped keys do not exist for the user key. |
| S5 | **Scopes are too coarse for configuration tools.** | Unclassified tools are refused over OAuth (`mcp/toolScopes.ts:201`). | New scopes are needed (for example `automation:read`, `automation:write`, `youtube:manage`), plus a consent screen that can show them. The four inbox scopes are still not grantable. |
| S6 | **Messages reach real people.** WhatsApp sends carry legal and account-ban risk. | Opt-out gate on WhatsApp (`optOutGate.ts` †); partner-api suspends template sends by policy (`partner-api/index.ts:207-215`). | Broadcast and template tools would multiply the reach of one bad call. |
| S7 | **Persona and rule changes persist.** A changed AI-agent persona or auto-reply rule keeps acting after the session ends. | None through MCP today (no tool). | Needs a read-back, a change log and a way to revert. |
| S8 | **Paid quota.** AI generation, best times and YouTube API units cost money or quota. | Per-route budgets (section 4.4); `youtube-resources` and the benchmark have their own per-user limits († ). | New YouTube tools must keep those limits when the auth path changes. |
| S9 | **Consent that only the owner may give.** YouTube analytics requires recorded owner consent; TikTok publishing has a legal consent checkbox in the web app. | `youtube-analytics` `consent_accept` († ); `CONSENT_BOUND_POST` on reschedule († ). | An agent must never give consent on the owner's behalf. |
| S11 | **Separate connectors do not isolate a shared agent context.** If one agent context holds both the read connector and the write connector, third-party text read through one can steer calls on the other. | The server enforces each endpoint's tool list. | Postora cannot see how a host combines connectors. The skill must say so and recommend separate agent contexts with a restricted handoff. |
| S12 | **An OAuth grant is not bound to the endpoint it was approved for.** The endpoint comes from each request's URL; the token lookup returns only the owner key and scopes. | Per-endpoint metadata for discovery (`_shared/mcpEndpoints.ts`). | A token approved for `/mcp/read` is accepted on `/mcp` and can use any write scope it holds (`mcp/index.ts:87-119`, `:939`, `:964-972`). |
| S13 | **A stored scope can become active later.** `/authorize` removes only the blocked names and stores the rest; the token copies the stored string. | Unknown scopes match no tool today. | A grant or pending authorization that already names a future scope would gain the capability when the tool ships, without fresh consent (`mcp-oauth/index.ts:206-209`, `:426`). |
| S14 | **A gate only in the MCP adapter can be bypassed.** n8n-api authenticates the raw owner key by itself. | `confirm` is checked in the MCP handler only (`mcp/index.ts:677-678`). | A caller with the key reaches a destructive route directly. Gates must be enforced by the route. |
| S10 | **Secrets in tool results.** | `stripCredentialUrls` on analytics results (`mcp/index.ts:11`, `:508`); health redacts the refresh error († ). | Each new tool needs the same review; webhook secrets and provider keys must never be returned. |

### Recommended owner-only exclusions

These should not become MCP tools, each for a stated reason:

| Capability | Reason |
|---|---|
| Connecting or reconnecting a social account | Needs the platform's browser consent screen. |
| YouTube analytics `consent_accept` / `consent_withdraw`; TikTok legal consent | Consent must come from the person. |
| WhatsApp QR pairing, `logout_instance`, session delete | Pairing needs a phone in hand; logout disconnects a live customer channel. |
| Saving or deleting AI provider API keys | Secret handling. |
| Billing, plan changes, coupons, Stripe | Money. |
| Password, 2FA, backup codes, API key rotation, OAuth token management | Account takeover surface. |
| WhatsApp workspace members and invitations | Access control over other people. |
| Admin functions | Not a customer capability. |

## 11. What "full control" requires, in one list

1. Keep the connection split (decided, Q1 A) and classify every new tool by kind.
2. Fix the defects in section 8 so the options already offered work, without changing what legacy callers publish.
3. Declare every option the backend really accepts, per platform, with enums and defaults.
4. Add the read tools that have a backend: Pinterest boards, TikTok creator info, post filters, media list, brand profiles, templates, agent configuration, auto-reply rules, handler switches, WhatsApp conversations, Threads replies, YouTube browse, YouTube analytics, YouTube benchmark.
5. Add the write tools: agent configuration, rules, handlers, brand profiles, templates, media rename, YouTube video edit, playlists, captions, YouTube comment reply and moderation, Threads quote and repost, WhatsApp templates and richer sends.
6. Build the action gate first (preview tokens, mandatory owner approval for a short list, send idempotency), enforced by the API route, then add the destructive tools behind it (decided, Q2 B and C).
7. Make the inbox scopes grantable and add the new scopes, with a consent screen, grants bound to their endpoint, and no scope activating without fresh consent.
8. Ship the Postora skill, generated from the tool tables so it cannot drift.

The phased plan is in `docs/superpowers/plans/2026-12-03-mcp-agent-full-control.md`.

## 12. Limits of this audit

- No live call was made. Every "does not reach the publisher" statement is a source reading.
- References marked † were not re-opened by the author.
- `messaging-api`, `comment-manager`, the `threads-*`, `whatsapp-*` and AI functions were inventoried for operations and authentication, not reviewed line by line.
- `ai-agent-reply`, `_shared/commentAutomation.ts` and `youtube-poll-comments` are runtime engines driven by webhooks and cron; this audit treats them as the consumers of the configuration an MCP tool would write, not as tool backends.
- Platform API limits were not researched. `NOT POSSIBLE` appears once, for a decision written in Postora's own code.
- The standalone n8n community node was not inspected.
