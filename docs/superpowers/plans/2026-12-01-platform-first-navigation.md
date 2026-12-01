# Platform-first navigation: implementation plan

Spec: `docs/superpowers/specs/2026-12-01-platform-first-navigation-design.md`. Settle the open questions in spec §11 before step 1, and ask for a tier card before implementation starts. The work touches routing and layout but no data, auth or migrations, so Medium is expected.

| # | Step | Touches | Done when |
|---|---|---|---|
| 1 | Navigation as data: one typed tree (workspace, section, entry, with label key, route, icon and show-condition from the existing flags) | new `src/components/layout/navTree.ts`, test | The test asserts every in-scope route appears exactly once. Every condition reuses an existing flag. |
| 2 | Labels: workspace and section keys in Arabic and English, and one name for "Connected accounts" everywhere | `src/i18n/locales/ar/nav.json`, inline English fallbacks | No hard-coded label in the nav. Problem 6 is gone. |
| 3 | Distinct icons per entry: platform icons for the rail, no icon used twice in one panel | `navTree.ts` | Problem 5 is gone. |
| 4 | Shell: rail, panel, Ctrl+K finder and phone bottom bar, using logical properties only | new `src/components/layout/RailShell.tsx`, `src/components/ui/*` | Renders in RTL and LTR at 390, 820 and 1440px with no sideways scroll. |
| 5 | Mount the layout once: one layout route around the authenticated pages, instead of each page mounting `DashboardLayout` | `src/components/AnimatedRoutes.tsx`, `DashboardLayout.tsx` | Panel state survives navigation (problem 7). A test checks the current item on every route, including child routes (problem 4). |
| 6 | Platform overview pages: `/platforms/:platform` built from existing hooks (accounts, health, counts) | new `src/pages/platforms/*`, routes | Each page links only to the shared pages its platform supports. The capability matrix in spec §3 decides which, and the target page's flag must also be on. A test checks that no platform page links to a page that would fall back to another platform. No new query or table. |
| 7 | Other channels page under Setup | `src/pages/platforms/OtherChannels.tsx` | Lists the Pinterest, LinkedIn, X, Bluesky and Reddit accounts with connect and create actions. |
| 8 | Redirects for merged duplicates: `/automation` → `/automation/agents`, `/messaging/facebook` and `/messaging/instagram` → `/messaging?platform=` | `AnimatedRoutes.tsx` | Old URLs land on the right page, and the right rail item is current. |
| 9 | WhatsApp: fold its inner menu into the WhatsApp panel (per the answer to open question 3) and fix `side="left"` and `border-r` | `src/components/whatsapp/WhatsAppLayout.tsx`, `waNav.ts` | One navigation for WhatsApp, and it mirrors in Arabic. |
| 10 | Avatar menu reduced to account items only: profile, theme, language, sign out | `DashboardLayout.tsx` | Every page it used to hold is now in the rail or panel (problem 2). |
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
| Mounting the layout once changes page transitions in `AnimatedRoutes` | Do step 5 on its own PR, with a visual check of transitions. |
| Customers relearn the app | Keep old URLs working. Announce the change in What's new. |
