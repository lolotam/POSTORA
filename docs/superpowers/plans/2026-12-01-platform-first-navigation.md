# Platform-first navigation: implementation plan

Spec: `docs/superpowers/specs/2026-12-01-platform-first-navigation-design.md`. Waleed answered the open questions in spec §11 (all (a)) and set the tier to Medium on 2026-12-01.

Steps 4 to 7 ship in one PR: the shell needs the platform routes, Other channels and the brand selector to exist when it mounts. Each PR's tests cover only the behaviour that PR ships. Step 1 tests the tree as the old sidebar uses it. Steps 4 to 7 add router tests for the routes they ship and for every in-shell redirect that already exists on `main` and that step 8 does not change (for example `/brand-intelligence`, `/inbox`, `/messaging/whatsapp/webhooks`), asserting today's landing URL and the entry the shell marks at that point. Public redirects such as `/doc` are out of scope. Step 8 adds or updates the tests for every redirect it creates or retargets (`/automation`, `/automation-hub`, `/automation/messaging`, `/automation/comments`, `/messaging/facebook`, `/messaging/instagram`). Step 9 updates the WhatsApp tests to the inner entries it adds to the panel. The shared layout wraps only the routes in spec §6 and their aliases, not every protected route.

| # | Step | Touches | Done when |
|---|---|---|---|
| 1 | Navigation as data: one typed tree (workspace, section, entry, with label key, route, icon and show-condition from the existing flags, using today's visibility rules; the new §3 rules, such as the agent-entry target, arrive with the shell in steps 4 to 7) | new `src/components/layout/navTree.ts`, `DashboardLayout.tsx`, tests | Conditions read the effective flags from `useFeatureFlags`, never a blanket admin override. The current sidebar renders from the tree in the same PR, so the module has a production consumer (`ARCHITECTURE.md:68`) and the sidebar looks unchanged. A test asserts each entry of the tree appears exactly once. Every condition reuses an existing flag or rule. |
| 2 | Labels: workspace and section keys in Arabic and English, and one name for "Connected accounts" everywhere | `src/i18n/locales/ar/nav.json`, inline English fallbacks | No hard-coded label in the nav. Problem 6 is gone. |
| 3 | Distinct icons per entry: platform icons for the rail, no icon used twice in one panel | `navTree.ts` | Problem 5 is gone. |
| 4 | Shell: rail, panel, Ctrl+K finder and phone bottom bar, using logical properties only | new `src/components/layout/RailShell.tsx`, `src/components/ui/*` | Renders in RTL and LTR at 390, 820 and 1440px with no sideways scroll. |
| 5 | Mount the layout once: one layout route around the authenticated pages, instead of each page mounting `DashboardLayout` | `src/components/AnimatedRoutes.tsx`, `DashboardLayout.tsx` | Panel state survives navigation (problem 7). A test checks the current item on every route, including child routes and aliases (problem 4). Pages that opt out of padding or the footer, or size to the viewport (the WhatsApp sub-app), keep that behaviour; at 390×844 the WhatsApp composer stays fully visible above the bottom bar, and Canvas gets a full-bleed outlet inside the shell (spec §5). |
| 6 | Platform overview pages: `/platforms/:platform` built from existing hooks (accounts, health, counts) | new `src/pages/platforms/*`, routes | Accounts and counts are scoped to the current brand (spec §3, "Account scope"); the step names the existing selector, or adds one and reports it. Each page links only to the shared pages its platform supports. The capability matrix in spec §3 decides which, and the target page's flag must also be on. A test checks that no platform page links to a page that would fall back to another platform. No new query or table. |
| 7 | Other channels page under Setup | `src/pages/platforms/OtherChannels.tsx` | Lists the Pinterest, LinkedIn, X, Bluesky and Reddit accounts with connect and create actions. |
| 8 | Redirects for merged duplicates, with the flag conditions in spec §6: `/automation`, `/automation-hub`, `/automation/messaging` and `/automation/comments` → the first enabled agent platform, `/messaging/facebook` and `/messaging/instagram` → `/messaging?platform=` only when their flag is on | `AnimatedRoutes.tsx` | Old URLs land on the right page, and the right rail item is current. Redirects wait for the flags to load before choosing. Tests cover each redirect with its flag on, off and still loading; flag-off results match today's, except `/automation/messaging` and `/automation/comments`, which deliberately send the user to `/automation` (the hub) when no agent platform is enabled rather than redirecting via the bare agent route to `/dashboard`. |
| 9 | WhatsApp: fold its inner menu into the WhatsApp panel (per the answer to open question 3) and fix `side="left"` and `border-r` | `src/components/whatsapp/WhatsAppLayout.tsx`, `waNav.ts` | One navigation for WhatsApp, and it mirrors in Arabic. |
| 10 | Avatar menu reduced to account items (profile, theme, language, sign out) plus Contact us and, for admins, Admin dashboard and System logs | `DashboardLayout.tsx` | Every other page it used to hold is now in the rail or panel (problem 2). Contact and the admin shortcuts are still one click from the avatar. |
| 11 | Remove the old sidebar code, plus the unused `components/ui/sidebar.tsx` if nothing imports it | `DashboardLayout.tsx` | No dead navigation code remains. |

## Rules for every step

- Tokens, colours, fonts, radius and button styles stay unchanged. Existing URLs keep working.
- Strings go through i18n. Arabic is Egyptian colloquial, as in the existing bundles.
- Flags keep their keys and rules. A section whose pages are all hidden is not rendered.
- Tests use Testing Library and check what the user sees (`ARCHITECTURE.md:994`).

## Overlap with work in flight

Check open PRs that touch `src/components/layout/`, `src/components/whatsapp/` and `AnimatedRoutes.tsx` before step 4, and land this work after them.

## Risks

| Risk | Mitigation |
|---|---|
| A customer with few flags sees near-empty platform sections | The overview page is never flag-gated. Hide a section that has no visible pages (acceptance 5). |
| Shared pages are reached from many sections, so "current item" is ambiguous | One home per page (spec §6). Platform sections link with `?platform=` and switch the rail to All. |
| Many platforms on a phone | Show connected platforms only, with the rest under More (open questions 1 and 2). |
| Mounting the layout once changes page transitions in `AnimatedRoutes` | Check transitions visually in the steps 4 to 7 PR. |
| Customers relearn the app | Keep old URLs working. Announce the change in What's new. |
