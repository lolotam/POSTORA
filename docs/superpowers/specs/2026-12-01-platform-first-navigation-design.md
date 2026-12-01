# Platform-first navigation

Status: design approved by Waleed on 2026-12-01 (option C). No code has changed. Tier: Light (documents only). Implementation tier: Medium (Waleed, 2026-12-01).

Prototypes (private, same 43 pages in each):
- Option A, sidebar plus tabs: https://claude.ai/artifact/G6fHHgpKYE7P7QUCA8phbg
- Option B, task modules plus a Channels hub: https://claude.ai/artifact/7jWvdYPRUGjX9S8Da2UuSv
- Option C, chosen: https://claude.ai/artifact/UXJyQD9SXxkkT7u4yQETA7

## 1. Problem

The evidence was read from `origin/main` on 2026-12-01. `DL` means `src/components/layout/DashboardLayout.tsx`.

1. The sidebar has up to 28 links in 4 groups (DL:177-260). That is the admin view. A customer with the optional navigation flags off (most flags default to false, `src/hooks/useFeatureFlags.tsx:102-176`) sees about ten destination links, plus the group toggles.
2. Nine customer pages are reachable only from the avatar menu (DL:165-174): Templates, Media Library, Post Analytics, MCP & API, Health, AI Credits, Contact and Settings.
3. There are two separate "Analytics" entries. "Post Analytics" in the avatar menu opens `/analytics`; the sidebar Analytics group opens `/analytics/*`.
4. Inbox, Comments and Human Agent sit under "Automation", although their routes are outside `/automation`, so the grouping does not match the URLs. Highlighting works on those exact paths (DL:281), but nested routes that equal no entry, such as `/analytics/instagram/performance`, open no group and highlight no entry.
5. Icons are reused: `Video` ×4, `BarChart3` ×4, `Users` ×3, `Sparkles` ×3, `CalendarDays` ×2.
6. One entry has three different names: "Users" in English, «الحسابات» in Arabic, and the page title "Connected Accounts".
7. Group open/closed state resets on every navigation. Each page mounts its own `DashboardLayout`, and that state is local (DL:149).
8. WhatsApp is a sub-app with its own 15-item menu (`src/components/whatsapp/waNav.ts:53-69`). It is reachable only from the inbox's "open" link. It does not mirror in Arabic (`WhatsAppLayout.tsx:88` uses `side="left"`, `:135` uses `border-r`). `/whatsapp-shop` is a separate page from the WhatsApp catalog.
9. Some pages are linked from no menu: `/messaging/facebook`, `/messaging/instagram`, `/upload-limits`, `/messaging/thread` (reached only through cross-links) and `/whats-new` (reached only from the bell).
10. One platform's features are scattered. Facebook alone lives in nine places: analytics, inbox, comments, agent, human agent, ads, ad analytics, leads, and the post settings in `/post`.

## 2. Fixed by the owner

- Track: rearrange only. No colour, font, radius or button style changes. Tokens stay as in `src/index.css` and `tailwind.config.ts`.
- Devices: desktop, tablet and phone.
- Languages: Arabic (RTL) and English.
- Depth: every customer page. Admin (`/admin/*`), docs, public, legal and billing-callback pages are out of scope.
- Waleed's idea, adopted: one section per platform that holds that platform's features and settings.

## 3. Target grouping

A rail of workspaces. Each workspace has a panel that lists its pages under section headings.

| Rail workspace | Section | Pages |
|---|---|---|
| All platforms («الكل») | Today | Dashboard |
| | Publish | Create post, Calendar, Scheduled, History, Smart scheduling* |
| | Library | Media library, Templates, Canvas* |
| | Engage | Unified inbox, Comments*, Human agent*, Audience* |
| | Automation | AI agent setup, Comment workflow* |
| | Reports | Analytics overview |
| Facebook | Overview | **Facebook page (new)** |
| | Insights | Facebook analytics* |
| | Ads & leads | Ad campaigns*, Ad analytics*, Lead forms* |
| Instagram | Overview | **Instagram page (new)** |
| | Insights | Instagram analytics* |
| Threads | Overview | **Threads page (new)** |
| | Engage | Threads mentions |
| | Insights | Threads analytics* |
| TikTok | Overview | **TikTok page (new)** |
| | Insights | TikTok analytics* |
| YouTube | Overview | **YouTube page (new)** |
| | Channel | YouTube channel* |
| | Insights | YouTube analytics*, YouTube benchmark* |
| WhatsApp | Overview | **WhatsApp page (new)** |
| | Workspace | WhatsApp Business (sub-app), WhatsApp shop* |
| Setup («الإعداد») | Accounts | Connected accounts, Connection health, **Other channels (new)** |
| | Account | Settings, AI credits, What's new |
| | Developers | MCP & API, Upload limits |

\* Shown only when its existing flag is on. The flag rules do not change.

Entries without a star still carry today's visibility rules, which the new tree must keep:
- Unified inbox shows only when at least one of `msgWhatsapp`, `msgFacebook`, `msgInstagram` or `msgThreads` is on (DL:217).
- WhatsApp Business needs `msgWhatsapp`; `WhatsAppLayout.tsx:52` sends anyone else to `/dashboard`. Threads mentions needs `msgThreads`.
- The tree reads the effective flags from `useFeatureFlags`; it never adds its own admin override. Admins get most flags, but the hook keeps some dark for admins too until they are switched on, among them `commentWorkflow`, `youtubeComments`, `analyticsYoutube` and `youtubeBenchmark` (`useFeatureFlags.tsx`, `VISIBILITY_FLAG_KEYS`).
- AI credits shows to non-admins only (DL:166).
- AI agent setup links to `/automation/agents?platform=` the first enabled agent platform, in the order Facebook (`msgFacebook`), Instagram (`msgInstagram`), WhatsApp (`msgWhatsapp`), Threads (`msgThreads`), YouTube (`youtubeComments`). With none enabled the entry is hidden. The bare route defaults to WhatsApp (`UnifiedAgentSetupPage.tsx:67`), so the entry never links to it.
- Docs and Pricing, which the current sidebar links to, move to Setup › Account. Docs stays an external link to `https://postora.cloud/docs` that opens in a new tab (DL:258). Pricing stays an internal link to `/pricing`. Both pages keep their public layout: they do not mount the shell and have no current entry.
- A platform overview page has no flag of its own. Its workspace is hidden when, after these rules, it would show nothing but the overview and the platform is not connected (see "Account scope" below).

### Account scope

The rail and the platform pages use the accounts of the currently selected brand (social profile), not every account the user owns. `useSocialAccounts` (`src/hooks/useSocialAccounts.tsx:49`) returns active accounts across all of the user's profiles, so its result must be filtered by `social_profile_id` before it decides which platforms appear or what an overview page counts. Step 6 of the plan names the selector that already holds the current brand; if none exists, adding it is part of that step and is reported before the step is merged.

Every page sits two levels deep: workspace, then page. In-page tabs, where they already exist, stay the third level.

### The platform page

Each platform section opens on a new overview page. It holds:
- the platform's stats;
- links into the shared pages with that platform pre-selected, but only to pages that support the platform (see the matrix below);
- the connection and settings panel, with reconnect, token state, the automation handler and per-platform defaults.

The page reads data the app already loads. It adds no new data source.

A platform page links only to the shared pages that already support that platform. Each link is also behind that page's existing flag. Some pages fall back to another platform when given one they don't support: `UnifiedInboxesPage` falls back to WhatsApp, `UnifiedAgentSetupPage` falls back to WhatsApp, and `CommentManagerPage` falls back to Facebook. A link that isn't in the matrix below would therefore open the wrong platform.

| Platform | Inbox `/messaging?platform=` | Comments `/comments?platform=` | Agent `/automation/agents?platform=` | Analytics |
|---|---|---|---|---|
| Facebook | yes | yes | yes | `/analytics/facebook` |
| Instagram | yes | yes | yes | `/analytics/instagram` |
| Threads | no; link `/messaging/thread` | no; link `/messaging/thread` | yes | `/analytics/threads` |
| TikTok | no | no | no | `/analytics/tiktok` |
| YouTube | no | yes (`youtubeComments` flag) | yes, comments surface only | `/analytics/youtube` |
| WhatsApp | yes | no | yes | no; WhatsApp reports are inside the sub-app |

Pages that don't support a platform are left off that platform's page. They are not shown disabled.

Each "yes" is also behind the target's own flag: the Facebook inbox link needs `msgFacebook`, the Instagram one `msgInstagram`, the WhatsApp one `msgWhatsapp`, and so on. The analytics column links to the dedicated route; `/analytics` takes no platform query, so no link adds one.

## 4. The chosen option

A narrow rail on the inline-start side with one icon per platform. A panel beside it lists the current workspace's pages. A Ctrl+K page finder reaches every page.

Why C: Waleed's customers think per platform. Each platform's settings and tools end up in one place, which fixes problems 8 and 10 directly.

Known cost, recorded so the reasoning is not lost:
- None of the 10 competitors surveyed uses platform-first top-level navigation.
- Cross-posting, the unified inbox and the agent serve several platforms, so they live in "All platforms". A platform section links to them pre-filtered and does not duplicate them.

Rejected:
- **A** (cleaned-up sidebar): cheapest, but leaves the platform features scattered.
- **B** (task modules plus a Channels hub): matches the market, but Waleed preferred platform sections as the primary structure.

## 5. Sizes

These are taken from the app, not new values.

| Part | Desktop ≥1024px | Tablet 600–1023px | Phone <600px |
|---|---|---|---|
| Rail | 84px, always visible | 84px | replaced by a bottom bar, 64px |
| Panel | 272px, can be hidden | floating over the content, opened from the rail | a drawer from the inline-start side, about 300px |
| Top bar | 56px (`h-14`, DL:411) | 56px | 56px |
| Buttons / inputs | 40px (`h-10`, `button.tsx:24`, `input.tsx:11`) | same | same |
| Nav items | at least 44px tall | same | same |
| Page width | `max-w-7xl` (80rem) and the current padding (DL:520) | same | same |
| Radius | `--radius` 0.5rem | same | same |

The pixel values above assume a 16px root; the app's root is 14px, so the implementation keeps today's Tailwind classes (`h-14`, `h-10`) rather than the pixel numbers. Shell heights are exposed as CSS variables, and pages with viewport calculations (WhatsApp reserves 3.5rem below `md` and 4rem above it, `WhatsAppLayout.tsx:68`) derive their height from those variables, checked at all three widths.

The phone bottom bar takes 64px plus the safe-area inset from the usable height. Pages that size themselves to the viewport must subtract it. Today that is the WhatsApp sub-app: it opts out of the page padding and the footer and sets its height with a viewport calculation, so its composer must stay fully visible above the bar at 390×844. Canvas (`src/pages/CanvasPage.tsx:5`) does not mount `DashboardLayout` today and fills the whole screen (`h-screen w-screen`). The shared layout therefore gives Canvas a full-bleed outlet sized to the space the shell leaves, so the rail and panel stay available there; its controls are checked at phone and desktop sizes.

Only the routes in §6 and their aliases mount the shell. Other protected routes (OAuth and billing callbacks, TikTok review pages) keep today's layout, whatever their auth status.

## 6. Route map

No existing URL changes. New routes are marked **new**. Merged duplicates redirect.

| Page | Current route | New place |
|---|---|---|
| Dashboard | `/dashboard` | All › Today |
| Create post | `/post` | All › Publish |
| Calendar | `/calendar` | All › Publish |
| Scheduled | `/scheduled` | All › Publish |
| History | `/history` | All › Publish |
| Smart scheduling | `/smart-scheduling` | All › Publish |
| Media library | `/media` | All › Library |
| Templates | `/templates` | All › Library |
| Canvas | `/canvas` | All › Library |
| Unified inbox | `/messaging` | All › Engage |
| Comments | `/comments` | All › Engage |
| Human agent | `/human-agent` | All › Engage |
| Audience | `/automation/audience` | All › Engage |
| AI agent setup | `/automation/agents` | All › Automation |
| Comment workflow | `/automation/comment-workflow` | All › Automation |
| Automation hub | `/automation` | merged: redirects to the same target as the AI agent setup entry (§3). With no agent platform enabled, `/automation` keeps today's behaviour. |
| Analytics overview | `/analytics` | All › Reports |
| Facebook page | **new** `/platforms/facebook` | Facebook › Overview |
| Facebook analytics | `/analytics/facebook` | Facebook › Insights |
| Messenger inbox | `/messaging/facebook` | merged: redirects to `/messaging?platform=facebook` only when `msgFacebook` is on; otherwise it goes to `/dashboard`, as today |
| Ad campaigns | `/ad-manager` | Facebook › Ads & leads |
| Ad analytics | `/ad-analytics` | Facebook › Ads & leads |
| Lead forms | `/leads-crm` | Facebook › Ads & leads |
| Instagram page | **new** `/platforms/instagram` | Instagram › Overview |
| Instagram analytics | `/analytics/instagram` | Instagram › Insights |
| Instagram DMs | `/messaging/instagram` | merged: redirects to `/messaging?platform=instagram` only when `msgInstagram` is on; otherwise it goes to `/dashboard`, as today |
| Threads page | **new** `/platforms/threads` | Threads › Overview |
| Threads mentions | `/messaging/thread` | Threads › Engage |
| Threads analytics | `/analytics/threads` | Threads › Insights |
| TikTok page | **new** `/platforms/tiktok` | TikTok › Overview |
| TikTok analytics | `/analytics/tiktok` | TikTok › Insights |
| YouTube page | **new** `/platforms/youtube` | YouTube › Overview |
| YouTube channel | `/youtube` | YouTube › Channel |
| YouTube analytics | `/analytics/youtube` | YouTube › Insights |
| YouTube benchmark | `/youtube/benchmark` | YouTube › Insights |
| WhatsApp page | **new** `/platforms/whatsapp` | WhatsApp › Overview |
| WhatsApp Business | `/messaging/whatsapp/*` | WhatsApp › Workspace (one entry per inner page if open question 3 is answered (a)) |
| WhatsApp shop | `/whatsapp-shop` | WhatsApp › Workspace |
| Connected accounts | `/profiles` | Setup › Accounts |
| Connection health | `/connection-health` | Setup › Accounts |
| Other channels | **new** `/platforms/other` | Setup › Accounts |
| Settings | `/settings` | Setup › Account |
| AI credits | `/credits` | Setup › Account |
| What's new | `/whats-new` | Setup › Account |
| MCP & API | `/api-keys` | Setup › Developers |
| Upload limits | `/upload-limits` | Setup › Developers |

Pages outside this map are reached the way they are today and do not mount the shell: admin, docs, pricing, legal, billing callbacks, and the TikTok review pages. `/brand-intelligence/post/:id` is inside the shell, as a child of Instagram analytics (table below).

Aliases and child routes have no entry of their own. They mark their parent's entry as current:

| Route | Current entry |
|---|---|
| `/profile` | Settings |
| `/whats-new/:id` | What's new |
| `/analytics/instagram/*` | Instagram analytics |
| `/brand-intelligence/post/:id` | Instagram analytics. The page needs a post in router state; a cold URL without it redirects to Instagram analytics. The router test therefore opens it twice: once with state, asserting the detail page itself renders inside the shell, and once cold, asserting the redirect. |
| `/messaging/whatsapp/*` | WhatsApp Business, or its inner entry under 3(a), except the redirecting children below |
| `/messaging/whatsapp/auto-replies`, `/messaging/whatsapp/automation`, `/messaging/whatsapp/ai-agent` | Land on `/automation/agents?platform=whatsapp&surface=dms`, marking AI agent setup. `ai-agent/:tab` lands on the same URL plus `&tab=<tab>` when the tab is valid. |
| `/messaging/whatsapp/webhooks` | Lands on `/messaging/whatsapp/setup?tab=webhooks`. Before step 9 it marks WhatsApp Business; from step 9 it marks the WhatsApp Setup entry. |
| `/messaging?platform=threads` | Lands on `/messaging/thread`. Marks Threads mentions when `msgThreads` is on; with it off, §9.2's rule applies (All workspace, no current entry). |
| Legacy `/messaging/whatsapp?tab=<slug>` | Lands on the route `waNav.ts` resolves for that slug (for example `?tab=webhooks` → `/messaging/whatsapp/setup?tab=webhooks`) and marks its entry. The unified inbox reads `platform`, not `tab`, so it has no `?tab=` redirect to test. |
| `/messaging/facebook`, `/messaging/instagram` | Unified inbox (after the redirect) |
| `/automation`, `/automation-hub`, `/automation/messaging`, `/automation/comments` | AI agent setup (after the redirect). All four use the first-enabled-platform rule in §3. With no agent platform enabled they keep today's hub page, which shows the All workspace with no entry current. |
| `/inbox`, `/inboxes` | Unified inbox |
| `/messaging/threads` | Threads mentions |
| `/messaging/comments` | Comments |
| `/threads` | Threads analytics |
| `/leads` | Lead forms |
| `/brand-intelligence` | Instagram analytics |

The `/messaging/whatsapp/*` rows apply only when `msgWhatsapp` is on. With it off, `WhatsAppLayout` sends the user to `/dashboard`. While flags are loading, the child redirects (`ai-agent`, `webhooks` and the rest) must not navigate before the layout's gate settles; the router test covers on, off and loading for them. Because `msgWhatsapp` is itself an agent platform flag, the agent redirects never run with every agent platform off: in that case the WhatsApp gate has already sent the user to `/dashboard`.

Every redirect in `AnimatedRoutes.tsx` marks the entry of the route it lands on. Flag-dependent redirects wait until the flags have loaded (`useFeatureFlags` returns defaults with messaging off while pending) and only then choose; until then they render the loading state.

The avatar menu keeps account items (profile, theme, language, sign out) plus three items that have no rail home: Contact us, and for admins Admin dashboard and System logs (DL:172-173, DL:481-485).

## 7. Page layout rules

These follow the templates the app already uses:
- **Dashboard:** Dashboard, the analytics pages, Connection health and the new platform pages.
- **List:** History, Scheduled, Templates, Media, Accounts, Audience, Leads, Ads.
- **Wizard:** Create post.
- **Detail with tabs:** Settings, Agent setup, Inbox, Comments.

The WhatsApp sub-app keeps its routes. Its 15-item inner menu becomes the WhatsApp workspace panel, grouped under section headings (open question 3).

## 8. Languages and RTL

- The rail and panel sit at the inline start, so they are on the right in Arabic.
- Use logical properties only. This fixes the `side="left"` and `border-r` in `WhatsAppLayout.tsx`.
- Platform names stay in Latin script in both languages, as they do today.
- Section headings are new i18n keys in `src/i18n/locales/ar/nav.json`.

## 9. Acceptance criteria

1. Every in-scope route above that is visible to the user (after §3's rules) is reachable from the rail and panel in at most three clicks from any page.
2. On every in-scope route the user can see, exactly one rail workspace and one panel entry are marked current, including the aliases and child routes in the table under §6.
   - A route the user can open but not see in the navigation (a nav-only-gated page such as `/canvas` or `/analytics/*` with its flag off) shows the "All" workspace with no entry marked current. It does not redirect; that gating is out of scope (§10).
   - A platform URL for a platform the current brand has not connected (for example a bookmarked `/platforms/tiktok` after a disconnect) still opens its overview page, which offers to connect. The rail shows that platform's icon while the page is open.
3. No page scrolls sideways at 390px, 820px or 1440px, in Arabic or English.
4. Every navigation target is at least 44px.
5. A user without a flag never sees a section that holds only hidden pages, and never sees an empty workspace.
6. No colour, font, radius or button style differs from `origin/main`.
7. Two tests. One asserts that every navigation entry in the tree appears exactly once, and that every in-scope route in `AnimatedRoutes.tsx` is an entry, a redirect or an alias. The other drives the real router over concrete URLs, not only route patterns: every in-scope route, redirect and alias (child routes, the legacy redirects and the `?tab=` bookmarks in §6 included). For each flag state it asserts the expected landing URL and the expected current entry, which is none in the cases §9.2 and §6 allow (a flag-off nav-only URL, the automation hub with no agent platform).
8. Old URLs still open, or redirect as listed in §6.

## 10. What does not change

- Data model, migrations, edge functions, API and permissions: none change.
- Feature flags: same keys and the same rules. Nav-only gating (`/canvas`, `/analytics/*`) is a separate issue and is not part of this work.
- Admin layout: unchanged.

## 11. Decisions (answered by Waleed on 2026-12-01)

Waleed chose (a), the recommended answer, for all five questions. The spec and plan text describing those answers now holds as written. The (b) options stay below as the record of what was rejected.

1. **Which platforms appear in the rail?**
   - **Chosen (a):** Platforms the current brand has connected, plus any platform with a visible page beyond its overview (for example YouTube benchmark with `youtubeBenchmark` on), plus Setup. *Recommended:* the rail stays short and no enabled tool is lost. On the phone bar the same set is used; what does not fit goes under More.
   - (b) Always all six.
2. **Phone bottom bar.**
   - **Chosen (a):** All, then up to three connected platforms, then More.
   - (b) A sideways-scrolling bar, as in the prototype.
3. **WhatsApp's inner menu.**
   - **Chosen (a):** Fold the 15 items into the WhatsApp panel under 4 headings: Chats, Contacts, Messaging, Setup. *Recommended.*
   - (b) Keep the sub-app's own sidebar inside the section.
4. **Shared pages from a platform section.**
   - **Chosen (a):** Link to the shared page pre-filtered, and switch the rail to "All". *Recommended:* one place per page.
   - (b) Show the shared page inside the platform section with the filter fixed. This duplicates the navigation state.
5. **Pinterest, LinkedIn, X, Bluesky and Reddit.**
   - **Chosen (a):** One "Other channels" page under Setup. *Recommended:* they have no pages of their own today.
   - (b) A rail icon each.
