> **⚠️ Self-hosted migration notice (2026-06):** This project now runs on a **self-hosted Supabase** at `https://api.postora.cloud`. Any reference below to `efruibswazzuuupgyzmf`, `efruibswazzuuupgyzmf.supabase.co`, or `supabase.postora.cloud` is **historical only** and does not reflect runtime configuration. Runtime URLs come from `VITE_SUPABASE_URL` / `SUPABASE_URL`.

# Postora - AI Coding Assistant Context

This document provides comprehensive context for AI coding assistants (Claude, GPT, Gemini) to understand and work with the Postora codebase.

---

## 📐 Required reading before you touch code

**Before editing anything under `src/**` or `supabase/functions/**` you MUST read `ARCHITECTURE.md`.** It defines layering, dependency direction, Edge Function shape, and the security rules new code has to follow. It is not auto-loaded — open it deliberately.

There are four agent documents. **`ARCHITECTURE.md` §0 owns the map of which document owns what** — read it there rather than looking for a copy here.

**A fact belongs in exactly one of these files.** If you need to state something that already lives in another, link to it instead of copying it — these documents have already drifted from each other once.

On conflict between `ARCHITECTURE.md` and the Task Execution Workflow below, **the workflow wins**.

### Delegating to another agent (Codex / Grok / OpenCode / Antigravity)

Nothing auto-loads `ARCHITECTURE.md` for a delegated implementer. **Every delegation brief must name `ARCHITECTURE.md` as required reading**, alongside the specific rule sections that apply to the task.

No tooling checks this. The architecture hook only prints a reminder on `Edit`/`Write` inside this session and never blocks anything, so a brief that omits the rules produces work that nothing catches until human review.

---

## Task Execution Workflow (MANDATORY)

Follow these steps for every task, in order:

### Before starting any task
1. **Recall prior history**: search the `mem0` MCP for previous fixes/debugging of the same or similar issue (`search_memories` with `user_id="HP"`, `app_id="lolotam-postora"`, plus the feature/bug keywords). Old solutions and gotchas are stored there — use them before re-deriving.
2. **Brainstorm first**: run the `brainstorming` skill before any creative/implementation work to pin down intent, requirements, and design.
3. **Confirm root cause with evidence** before writing any fix. No speculative patches — reproduce, inspect DB state / logs / code paths, and state the proven cause first.

### While working
4. Backend note: the Supabase stack (Postgres + edge functions) is **self-hosted on the same Contabo server** (`86.48.2.205`). The SSH MCP for this project is **`ssh-contabo-mcp`** (host access) and **`dokploy-contaboo-mcp`** (Dokploy deployments). Never use the musalam/Abdelaziz/curemed MCPs for Postora.

### n8n community node workflow
- **Single location**: the Postora n8n community node lives in exactly one local directory, `F:\N8N\Postora-n8n-community-node` (the real, GitHub-connected repo). The vendored copy that used to sit at `F:\Postora_new\Postora-n8n-community-node` was deleted on 2026-08-22 — do not recreate it, do not sync node changes into this repo, and ignore any older instruction to "apply changes twice". There is likewise no `F:\Postora_new\n8n-community-node` path.
- **Publishing source**: push and release from `F:\N8N\Postora-n8n-community-node`, which maps to `https://github.com/lolotam/postora-n8n-community-node.git` and publishes the npm package `n8n-nodes-postora`.
- **Backend side only**: a node change that also needs an API change (`supabase/functions/**`) is committed here on the current feature branch as scoped files; the node's own source, tests, `package.json`, `README.md` and `dist/` are committed in the node repo, never in this one.
- **Release process**: for a production n8n node change, bump the standalone package version in `F:\N8N\Postora-n8n-community-node` (`package.json`), run `npx tsc --noEmit` + `npm test` + `npm run build`, commit, push to `main`, create a GitHub release tag (`gh release create vX.Y.Z ...` — the repo's `publish.yml` workflow triggers on release `created`, not on tag push alone), and verify `npm view n8n-nodes-postora version` after the publish workflow completes.
- **Deployment model**: GitHub releases in `https://github.com/lolotam/postora-n8n-community-node.git` trigger the npm publishing workflow (`.github/workflows/publish.yml`); users or hosted n8n instances receive the node by installing/updating the published npm package. Current version: `1.8.0` (as of 2026-08-23). Community nodes never auto-update in n8n — a user still on an older version will not see newly added nodes or events until they update the package in Settings → Community Nodes.
- **Node capabilities** (Media File ID support landed in v1.3.0 and is current): Post → Create supports Media Source = None/URL/Binary Data/Media File ID (the last posts an already-uploaded file by UUID via `media_file_ids`, no re-upload); Media → Upload supports the same three sources plus SSRF-hardened URL downloading (`safeFetchAndStage`/`fetchFollowingSafeRedirects` — every redirect hop is validated before being followed; see that repo's README "Known limit" note on DNS rebinding). Backend: `supabase/functions/n8n-api/index.ts` has `handleGetMediaById` (`GET /api/v1/media/:id`, ownership-scoped, non-enumerable 404) backing the Media File ID source. A jest suite (`__tests__/Postora.node.test.ts`) covers this — always run it before releasing.
- **Comment automation** (added v1.3.0; **Postora Comment Trigger removed in v1.6.0** — its Platform + Account selectors now live on **Postora Trigger** v3, stored on the webhook subscription and matched in `_shared/n8nMessagingDispatch.ts`). A **Comment** resource on the main node does Reply/Hide (all three platforms) and Delete (Facebook/Instagram only) against `POST /api/v1/comments/{reply,hide,delete}`. Delivery is gated per account by `account_metadata.comment_automation_handler` (`off` by default), set from the web app's Automation card on each messaging page; comments authored by the connected account itself are never dispatched, which is what stops an auto-reply loop. Threads needs no Meta dashboard step — see the unified-trigger entry below.
- **Unified trigger** (introduced v1.6.0, current behaviour as of v1.8.0, 2026-08-23): `PostoraTrigger` is the only trigger node. Version 4 (default) has Event Category → Message/Comment Platforms → Account (the Account list follows the platforms the selection implies; no separate Platform field since 1.8.0, and the legacy threads.mention.* events are no longer offered); v3 has a flat Events list + filters; v1/v2 keep their saved shape. The hidden v3 `events` list stays first in `properties` because n8n builds the triggers side panel from the first property named "Events" regardless of `@version`. Threads comments reach it via Postora's own polling (`threads-poll-replies`, cron every 2 min) through `_shared/threadsCommentIngest.ts` — Meta's Threads webhooks have no `mentions` field and `replies` never delivered.
- **Internal comment automation** (added 2026-08-22, PR #17): setting `comment_automation_handler` to `internal` runs auto-reply rules then the Postora AI agent over public comments. Backend lives in `_shared/commentAutomation.ts` (pipeline), `_shared/autoReplyRules.ts` (pure away/keyword matcher, shared with the DM path) and `_shared/commentConversation.ts` (per-(post, commenter) conversation keys). `ai-agent-reply` takes an optional `comment_id` — service-role callers only — and delivers through `_shared/commentActions.ts`, which is also how Threads gets an agent at all.

### CI critical path and measurement (Waleed, 2026-11-18)

Inspect the actual workflow and measured critical path before changing CI. Start independent builds and browser checks as soon as their real prerequisites finish. Split slow independent suites into isolated shards and keep every required outcome in the merge gate. The gate must fail if a required shard fails, is cancelled, or is skipped.

Where a workflow builds multiple Docker targets, reuse the shared stage and check runner memory before starting with at most two parallel builds. Moving a staging image build to main takes separate approval after documenting the pre-merge coverage that would be lost. Keep release, deployment, security, and freeze controls in place. Use a dedicated reviewed CI PR, separate from product work, and record why each inapplicable technique was left out.

Save links for five comparable successful first-attempt code PR runs before rollout and aim for five afterward. Record wall time to the required gate, aggregate runner minutes, failures, retries, and observed resource pressure. Compare main, reruns, different runners, and differing cache conditions separately. Assign a responsible owner and due date in the project tracker. Recheck two weeks after rollout and give Waleed one report with sample sizes, medians, absolute and percentage changes, and cost and reliability tradeoffs. If volume is low, report the available sample and limits. Frozen projects can record the rule and defer execution until resumed. See [Postora's CI baseline and follow-up procedure](docs/runbooks/ci-critical-path.md).

### After the task, before committing
5. **Guard pass (always)**: run `clean-code-guard` on changed production code and `test-guard` on changed/added tests.
6. **Commit locally, always**: commit scoped to the task's files only (`git commit -- <files>`). Never commit `b64.txt`, logs, backups, `.env*`, or any secret files.

### Deployment
7. If any edge function under `supabase/functions/*` changed, **redeploy it via `ssh-contabo-mcp`**: copy the changed files into the functions volume `/etc/dokploy/compose/postorasupabase-supabase-j8axyh/files/volumes/functions/`, verify SHA256 hashes, then `docker compose up -d --no-deps functions` from the stack dir (see `docs/runbooks/deploy-edge-function.md`). Frontend deploys automatically when `main` is pushed (Dokploy).
   - ⚠️ **Do NOT use `npx supabase functions deploy`** — that targets Supabase Cloud and fails against this self-hosted stack.
   - ⚠️ Deploy by reading `git show <ref>:<path>` from a fetched ref, never from `/root/postora-runtime`'s working tree. That checkout is usually dirty and behind `main`; **do not `git reset --hard` to tidy it** — the runbook explains how to prove nothing there is server-only first.

### Wrap-up (always)
8. **Save to memory**: store a task summary in the `mem0` MCP (`add_memory`): the issue, root cause, how it was solved, and files changed — so future sessions can retrieve the fix history.
9. **Final report**: end every task with a full summary report to the user: what the issue was, what was done, files changed, test/validation results, and any deploy/follow-up actions required.

## Delivery tiers (Light / Medium / Heavy Implementation Pipeline)

Owner rule from Waleed, 2026-11-19 (reference: PosPay PP-195, `lolotam/PayPos.systems#1085`). The decision record with his words is `docs/decisions/2026-11-19-delivery-tiers.md`. It applies to every task in this project, side tasks and follow-up issues included. Existing project gates and rules stay in force unless a tier below explicitly replaces them. Production, server, secrets and HOLD decisions stay Waleed's.

1. **Tier card before every new task.** Ask Waleed with an `AskUserQuestion` card, in Arabic, with 3 options and the recommended one first, marked «(المقترح)»: the tier, the recommendation, a one-line reason, and an exception option (for example an extra review or step on top). Do not start before the answer. Put the tier and the exception in the delegation brief and in the PR body. Fix rounds inside a running task need no new card.
2. **LIGHT**: docs, specs, plans, ADRs, roadmap or status files, i18n, small CSS/UI changes up to about 150 lines. Never money, permissions/auth, database/migrations, API, or a new dependency. The manager or the fixed implementer (item 5) does it. The PR merges as soon as CI is green, without waiting for review bots. No separate staging deploy; it ships with the next deploy.
3. **MEDIUM**: at most 3 review rounds. Local review (`/code-review`) plus the project's review bots (CodeRabbit, MergePilot; skip a bot stuck for more than an hour and say so in the merge report). CI green on the exact head commit. After round 3, P2/P3 findings become issues and P0/P1 findings block the merge. Staging deploys go in daily batches.
4. **HEAVY**: migrations, money, permissions/auth, security, long background jobs. Antigravity Carbon (`gemini-4-carbon`, medium effort) writes the implementation plan, then Codex Astra 6.2 (medium effort) debates it for one round before implementation starts. Full review and CI under the same round cap. A PR that contains a migration, money or permissions/auth merges only after Waleed's card approval, once all other gates pass. Other Heavy work: the manager merges after all gates. Deploy to staging alone right after the merge; take a database snapshot first when there is a migration, and keep the receipt.
5. **Fixed implementer, no fallback (Waleed, 2026-12-19).** Every implementer in Light, Medium and Heavy is OpenCode GLM 5.3 Flash — exact T3 target providerInstanceId `opencode`, model `zai-coding-plan/glm-5.3-flash`. There is no automatic fallback and no alternate provider or model: if the target is unavailable, report the blocker and stop. This replaces the earlier ordered fallback (Kimi, MiniMax, GLM, Claude Sonnet) and the "cheapest implementer" wording in Light; the `vercel/zai/...` GLM ids stay banned (Vercel rejects them on the free tier). Manager, planning, debate, review, CI and approval responsibilities are unchanged.

**Skills per tier (who runs what), Waleed 2026-11-20.** The implementer runs its own guard skills, which is cheaper and faster; the manager runs `/code-review` once, at the end, on the whole PR, with a model different from the one that wrote the code. `/code-review` is built into Claude Code, so an implementer on another CLI (OpenCode and the like) cannot run it, while the guard skills are available to it.
- **Light:** no skills.
- **Medium:** the implementer finishes the work and its tests, then runs `clean-code-guard` and `test-guard`; the manager runs `/code-review` once on the whole PR; then PR and CI.
- **Heavy:** the same, and the implementer also runs `waleed-security-reviewer` (three guard skills in total); the manager runs `/code-review` once on the whole PR; then PR and CI.
- The manager runs no skill after each stage, only the single final `/code-review`.
6. **Plan summary after every merge**, in three parts: «ما تم» (main tasks done, with PR numbers), «الباقي» (each remaining main task with its sub-tasks underneath and their status), «التوصية». Side tasks are folded into the plan under their main task, and any roadmap or status file is kept in sync. Every report ends with these headings exactly: «المطلوب منك»، «الخطوة الجاية اللي أنصح بيها»، «ملاحظة» (write «مفيش» when there is nothing).
7. **Opening sessions.** Every session the manager opens for work (implementer, reviewer, debater) is opened with `delegate_task`, because `delegate_task` notifies the manager automatically when the work finishes. If another tool is ever unavoidable, the brief must say "message me when done" with the manager thread's link. Never poll a running session (`task_status`, `sleep`, watchers): its completion wakes the manager. Waleed, 2026-11-20.

## Project Overview

**Postora** is a social media management platform that allows users to:
- Connect and manage multiple social media accounts (Facebook, Instagram, TikTok, YouTube, Pinterest)
- Create and schedule posts across platforms with platform-specific settings
- Use AI to generate captions, hashtags, and images
- Secure accounts with 2FA and backup codes
- Manage user profiles and subscriptions
- Access an admin dashboard for platform management
- Stay updated with "What's New" blog posts and notifications

**Live URL**: https://postora.cloud

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| **Frontend** | React 18 + TypeScript + Vite |
| **Styling** | Tailwind CSS + shadcn/ui |
| **Backend** | Supabase (PostgreSQL + Edge Functions) |
| **Auth** | Supabase Auth (Email, Google, Facebook OAuth) |
| **Storage** | Supabase Storage |
| **Automation** | n8n webhooks for posting |

---

## Project Structure

```
postora/
├── src/
│   ├── components/       # Reusable UI components
│   ├── hooks/            # Custom React hooks
│   ├── pages/            # Page components
│   │   └── admin/        # Admin dashboard pages
│   ├── integrations/     # Supabase client setup
│   └── lib/              # Utility functions
├── supabase/
│   ├── functions/        # Edge Functions (Deno)
│   └── migrations/       # Database migrations
└── public/               # Static assets
```

---

## Database Schema

### Core Tables

#### `profiles`
User profile data, created automatically on signup.
```sql
- id: UUID (PK, references auth.users)
- email: TEXT (unique)
- full_name: TEXT
- avatar_url: TEXT
- api_key: UUID (unique, auto-generated)
- created_at, updated_at: TIMESTAMPTZ
```

#### `social_accounts`
Connected social media accounts.
```sql
- id: UUID (PK)
- user_id: UUID (FK → auth.users)
- platform: TEXT ('facebook', 'instagram', 'tiktok', 'twitter', 'linkedin')
- platform_user_id: TEXT (external platform ID)
- platform_username: TEXT
- access_token: TEXT
- refresh_token: TEXT
- token_expires_at: TIMESTAMPTZ
- account_metadata: JSONB
- avatar_url: TEXT
- is_active: BOOLEAN
- social_profile_id: UUID (FK → social_profiles)
- connected_at, updated_at: TIMESTAMPTZ
```

#### `social_profiles`
Grouping profiles for managing multiple account sets.
```sql
- id: UUID (PK)
- user_id: UUID (FK → auth.users)
- name: TEXT
- share_token: TEXT
- is_public: BOOLEAN
- created_at, updated_at: TIMESTAMPTZ
```

#### `posts`
User posts for scheduling/publishing.
```sql
- id: UUID (PK)
- user_id: UUID (FK)
- caption: TEXT
- platforms: TEXT[]
- media_file_ids: UUID[]
- status: TEXT ('pending', 'processing', 'completed', 'failed')
- scheduled_at: TIMESTAMPTZ
- posted_at: TIMESTAMPTZ
- metadata: JSONB
- created_at: TIMESTAMPTZ
```

#### `platform_posts`
Results per platform for each post.
```sql
- id: UUID (PK)
- post_id: UUID (FK → posts)
- social_account_id: UUID (FK → social_accounts)
- platform: TEXT
- platform_post_id: TEXT
- platform_post_url: TEXT
- status: TEXT ('pending', 'success', 'failed')
- error_message: TEXT
- response_data: JSONB
- posted_at, created_at: TIMESTAMPTZ
```

#### `media_files`
Uploaded media files.
```sql
- id: UUID (PK)
- user_id: UUID (FK)
- file_path: TEXT
- file_type: TEXT ('image', 'video')
- file_size: INTEGER
- mime_type: TEXT
- storage_bucket: TEXT
- metadata: JSONB
- created_at: TIMESTAMPTZ
```

### Admin/Subscription Tables

#### `user_roles`
User role assignments.
```sql
- id: UUID (PK)
- user_id: UUID (FK → auth.users)
- role: app_role ENUM ('user', 'admin', 'subscriber')
- created_at, updated_at: TIMESTAMPTZ
```

#### `subscription_plans`
Available subscription plans (managed by admin).
```sql
- id: UUID (PK)
- name: TEXT
- slug: TEXT (unique)
- price_monthly: DECIMAL
- price_yearly: DECIMAL
- features: JSONB (array of feature strings)
- profile_limit: INTEGER (-1 = unlimited)
- is_popular: BOOLEAN
- is_active: BOOLEAN
- sort_order: INTEGER
- created_at, updated_at: TIMESTAMPTZ
```

#### `user_subscriptions`
User subscription records.
```sql
- id: UUID (PK)
- user_id: UUID (FK)
- plan_id: UUID (FK → subscription_plans)
- status: TEXT ('active', 'cancelled', 'expired', 'past_due')
- current_period_start: TIMESTAMPTZ
- current_period_end: TIMESTAMPTZ
- cancel_at_period_end: BOOLEAN
- stripe_subscription_id: TEXT
- stripe_customer_id: TEXT
- coupon_id: UUID (FK → coupons)
- created_at, updated_at: TIMESTAMPTZ
```

#### `coupons`
Discount coupons for subscriptions.
```sql
- id: UUID (PK)
- code: TEXT (unique)
- discount_percent: INTEGER
- discount_amount: DECIMAL
- valid_from, valid_until: TIMESTAMPTZ
- max_uses: INTEGER
- current_uses: INTEGER
- is_active: BOOLEAN
- created_at: TIMESTAMPTZ
```

#### `support_messages`
User support tickets.
```sql
- id: UUID (PK)
- user_id: UUID (FK)
- subject: TEXT
- message: TEXT
- status: TEXT ('open', 'in_progress', 'resolved', 'closed')
- admin_reply: TEXT
- replied_at: TIMESTAMPTZ
- replied_by: UUID (FK)
- created_at, updated_at: TIMESTAMPTZ
```

#### `app_settings`
Global application settings.
```sql
- id: UUID (PK)
- key: TEXT (unique)
- value: JSONB
- description: TEXT
- updated_by: UUID (FK)
- created_at, updated_at: TIMESTAMPTZ
```

#### `api_logs`
API request logging.
```sql
- id: UUID (PK)
- user_id: UUID (FK)
- endpoint: TEXT
- method: TEXT
- status_code: INTEGER
- ip_address: INET
- user_agent: TEXT
- request_data: JSONB
- response_data: JSONB
- created_at: TIMESTAMPTZ
```

#### `backup_codes`
2FA backup recovery codes (hashed).
```sql
- id: UUID (PK)
- user_id: UUID (FK → auth.users)
- code_hash: TEXT (SHA-256 hashed, original never stored)
- used_at: TIMESTAMPTZ (null if unused)
- created_at: TIMESTAMPTZ
```

#### `admin_notifications`
System-wide notifications from admins.
```sql
- id: UUID (PK)
- title: TEXT
- message: TEXT
- created_by: UUID (FK → auth.users)
- created_at: TIMESTAMPTZ
```

#### `user_notification_reads`
Tracks which admin notifications users have read.
```sql
- id: UUID (PK)
- user_id: UUID (FK → auth.users)
- notification_id: UUID (FK → admin_notifications)
- read_at: TIMESTAMPTZ
```

#### `blog_posts`
"What's New" feature updates and announcements.
```sql
- id: UUID (PK)
- title: TEXT
- content: TEXT
- excerpt: TEXT
- cover_image_url: TEXT
- status: TEXT ('draft', 'published')
- author_id: UUID (FK → auth.users)
- created_at, updated_at: TIMESTAMPTZ
```

#### `user_blog_post_reads`
Tracks which blog posts users have read.
```sql
- id: UUID (PK)
- user_id: UUID (FK → auth.users)
- blog_post_id: UUID (FK → blog_posts)
- read_at: TIMESTAMPTZ
```

---

## Edge Functions

All edge functions are in `supabase/functions/` and deployed to Supabase.

| Function | Purpose |
|----------|---------|
| `facebook-oauth` | Handle Facebook/Instagram OAuth flow and page selection |
| `tiktok-oauth` | TikTok OAuth authorization and token exchange |
| `youtube-oauth` | YouTube OAuth with channel selection |
| `pinterest-oauth` | Pinterest OAuth flow |
| `pinterest-boards` | Fetch user's Pinterest boards |
| `process-post` | Process and publish posts to platforms |
| `process-scheduled-posts` | Cron job for scheduled posts |
| `n8n-api` | API endpoint for n8n automation |
| `generate-caption` | AI caption generation |
| `generate-hashtags` | AI hashtag suggestions |
| `generate-image` | AI image generation |
| `suggest-best-times` | Suggest optimal posting times |
| `refresh-tokens` | Refresh expired OAuth tokens |
| `check-connection-health` | Verify social account connections |
| `tiktok-webhook` | TikTok webhook handler |
| `youtube-poll-comments` | Cron (every 5 min): reads new YouTube comments per channel and hands them to workflows / the agent |
| `media-direct-upload` | Signs browser-direct uploads over 10 MB up to the admin-selected image/video limits (Admin → Settings → Media upload limits) and records them; see `docs/runbooks/large-media-uploads.md` |
| `reconcile-deferred-publishes` | Cron (every minute): finishes Instagram/Threads videos Meta was still processing when `process-post` stopped waiting, and settles posts stuck in `processing`; see `docs/runbooks/large-media-uploads.md` |
| `sweep-ai-image-staging` | Cron (every 30 min): deletes AI image staging copies (`postora/<user>/ai-tmp/` in Openinary) whose follow-up token expired; spec `docs/superpowers/specs/2026-10-30-ai-image-tools-without-cloudinary-design.md` |
| `youtube-resources` | Owner-bound YouTube capability contract and native read-only browse (`capabilities`, `channel`, `videos`, `video` operations); spec `docs/specs/2026-11-20-youtube-stage2-resource-browse.md` |
| `youtube-analytics` | On-demand, owner-accepted YouTube channel and video analytics; no analytics values stored; spec `docs/specs/2026-11-24-youtube-stage5-analytics.md` |
| `youtube-channel-benchmark` | On-demand public YouTube channel benchmark (1-3 handles/IDs, no-store) |

---

## Key Hooks

| Hook | Location | Purpose |
|------|----------|---------|
| `useAuth` | `src/hooks/useAuth.tsx` | Authentication state and methods |
| `useUserRole` | `src/hooks/useUserRole.tsx` | Get user role (admin/subscriber/user) |
| `useSocialProfiles` | `src/hooks/useSocialProfiles.tsx` | CRUD for social profiles |
| `useSocialAccounts` | `src/hooks/useSocialAccounts.tsx` | Connected social accounts |
| `usePosts` | `src/hooks/usePosts.tsx` | Post management |
| `useSubscriptionPlans` | `src/hooks/useSubscriptionPlans.tsx` | Fetch subscription plans |
| `useAdminNotifications` | `src/hooks/useNotifications.tsx` | Fetch admin notifications with read status |
| `useBlogPosts` | `src/hooks/useNotifications.tsx` | Fetch blog posts with read tracking |
| `useMarkBlogPostRead` | `src/hooks/useNotifications.tsx` | Mark blog post as read |

---

## Pages

### Public Pages
- `/` - Landing page
- `/auth` - Login/Signup
- `/pricing` - Subscription plans
- `/privacy` - Privacy policy
- `/terms` - Terms of service

### Dashboard Pages (Authenticated)
- `/dashboard` - Main dashboard
- `/post` - Create new post
- `/calendar` - Post scheduling calendar
- `/history` - Post history
- `/profiles` - Manage social profiles & accounts
- `/media` - Media library
- `/templates` - Post templates
- `/analytics` - Analytics dashboard
- `/settings` - User settings
- `/api-keys` - API key management
- `/connection-health` - Connection status

### Admin Pages (Admin role only)
- `/admin` - Admin dashboard overview
- `/admin/users` - User management
- `/admin/subscriptions` - Subscription management
- `/admin/plans` - Plans builder
- `/admin/coupons` - Coupon management
- `/admin/messages` - Support messages (with user profile info)
- `/admin/notifications` - Admin notifications manager
- `/admin/blog` - Blog posts manager (What's New)
- `/admin/settings` - App settings

---

## Recent Features

### TikTok UX Compliance (CreatePost.tsx)
TikTok tab includes all required UX elements for API audit:
- **Creator info display** - Shows connected TikTok username
- **Privacy level dropdown** - No default value (user must select)
- **Interaction toggles** - Comments, Duet, Stitch (all default off, Duet/Stitch disabled for photos)
- **Commercial content disclosure** - "Your brand" and "Branded content" toggles
- **Legal consent checkbox** - Required before posting
- **Processing notice** - Informs users about post processing time

### Two-Factor Authentication (Settings.tsx)
- **QR code generation** - 512px optimized for camera scanning
- **Download QR button** - 1024px PNG for easy scanning on other devices
- **Factor management** - View all TOTP factors with verified/unverified status badges
- **Refresh button** - Reload factor list
- **Backup codes** - 10 one-time codes, SHA-256 hashed in database
- **Copy/download codes** - One-time display with save options

### Notification System
- **Admin notifications** - Inbox tab with read/unread status
- **Blog posts** - "What's New" tab with unread indicators
- **Combined badge** - Bell icon shows total unread count
- **Read tracking** - Persistent tracking via database tables

---

## Database Functions

```sql
-- Check if user has a specific role
has_role(user_id UUID, role app_role) → BOOLEAN

-- Get user's primary role
get_user_role(user_id UUID) → app_role

-- Auto-update updated_at timestamp
update_updated_at_column() → TRIGGER

-- Create profile on user signup
handle_new_user() → TRIGGER

-- Create default role on user signup
handle_new_user_role() → TRIGGER
```

---

## Environment Variables

### Frontend (`.env`)
```
VITE_SUPABASE_URL=https://api.postora.cloud
VITE_SUPABASE_PUBLISHABLE_KEY=[anon-key]
VITE_SUPABASE_PROJECT_ID=efruibswazzuuupgyzmf
```

### Edge Functions (Supabase Secrets)
```
SUPABASE_URL
SUPABASE_SERVICE_ROLE_KEY
FACEBOOK_APP_ID
FACEBOOK_APP_SECRET
TIKTOK_CLIENT_KEY
TIKTOK_CLIENT_SECRET
YOUTUBE_CLIENT_ID
YOUTUBE_CLIENT_SECRET
PINTEREST_APP_ID
PINTEREST_APP_SECRET
OPENAI_API_KEY
```

---

## Supabase Project (Self-hosted)

- **API URL**: `https://api.postora.cloud` (Kong Gateway routing auth/rest/storage/functions)
- **Studio Dashboard**: Accessible via `https://api.postora.cloud` (or direct Studio container setup)
- **Dokploy Stack**: `postorasupabase-supabase-j8axyh` on VPS Contabo `86.48.2.205`
- **Internal / Project ID**: `efruibswazzuuupgyzmf` (historical ref used in CLI/container paths)

---

## Common Tasks

### Deploy Edge Function

Self-hosted — do **not** use `npx supabase functions deploy` (that targets Supabase Cloud and fails here). Follow the procedure in **Task Execution Workflow → step 7** above, or see `docs/runbooks/deploy-edge-function.md` for exact paths and SHA256 verification.

### Run Locally
```bash
npm install
npm run dev
```

### Check Logs
Use Supabase MCP tools or view the self-hosted dashboard.

---

## MCP Routing Guide (use the RIGHT tool for each task)

Postora is hosted on the **Contabo** server and backed by a self-hosted Supabase stack. Use these MCPs and ONLY these MCPs for Postora work.

### 1. Database / Backend — `supabase_postora_mcp`
- **Use for:** querying/reading tables, inspecting `social_accounts`, edge function logs, migrations, project config.
- **Self-hosted database reference:** Connects to Postgres on the Contabo server `86.48.2.205`.
- **When fixing token/auth/health bugs:** read `social_accounts.needs_reauth`, `failure_count`, `last_refresh_error`, `token_expires_at` here to confirm state before AND after a reconnect.

### 2. Hosting / Deployment — `dokploy-contaboo-mcp`
- **Use for:** deploying the Postora frontend, checking application status, viewing deployment logs, domains, env vars.
- **Postora project in Dokploy:** `postora` (app name `postors.cloud`).
- **NOT** dokploy-Musalam-2 / dokploy-Abdelaziz / dokploy-CUREMEDKW — those are other apps on other servers.

### 3. Server / SSH — `ssh-contabo-mcp`
- **Use for:** shell access to the Contabo host (86.48.2.205), inspecting
  containers, disk, processes, nginx, grep env files / secrets on the box.
- **⚠️ Do NOT use `ssh-musalam-1-mcp` or `ssh-musalam-2-mcp` for Postora** —
  those are different servers. Contabo is the correct one.

### 4. Frontend UI verification — Playwright MCP (`puppeteer`/`playwright`)
- **Use for:** after a deploy, open the live dashboard/profiles page and verify
  red banners / badges actually disappear (e.g. confirm a reconnect cleared the
  `needs_reauth` UI).

### 5. Frontend E2E (optional) — `puppeteer` MCP
- Browser automation for screenshots and DOM checks when Playwright snapshot
  isn't enough.

### Decision matrix

| Task | Use this MCP |
|------|--------------|
| Read/query Postora DB tables | `supabase_postora_mcp` |
| Deploy Postora frontend | `dokploy-contaboo-mcp` |
| Check Postora container/host | `ssh-contabo-mcp` |
| Verify UI after deploy | Playwright MCP |
| Supabase edge function logs | `supabase_postora_mcp` |
| Postora edge-function deploy | Supabase CLI (needs a deploy-capable access token) |

### Known gotcha
The `SUPABASE_ACCESS_TOKEN` currently in `mcp.json` for `supabase_postora_mcp`
is **read-only / MCP-scoped** — it CANNOT run `supabase functions deploy`
(returns HTTP 401). To deploy edge functions, generate a new access token in
Supabase Dashboard → Account → Access Tokens and use it in the CLI.

---

## Admin User

The following email is configured as admin with full access:
- `dr.vet.waleedtam@gmail.com`

Admins bypass all subscription limits and see no upgrade prompts.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- Dirty `graphify-out/` files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
