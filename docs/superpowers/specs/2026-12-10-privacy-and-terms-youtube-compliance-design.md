# Privacy & Terms Rewrite + YouTube API Policy Compliance — Design Spec

- **Date:** 2026-12-10
- **Tier:** MEDIUM (no exception)
- **Legal entity:** WALEED PROLIFE LLC (Hawaii, USA) — `200 N Vineyard Blvd, Ste A325 334, Honolulu, HI 96817 USA`
- **Owner:** Waleed
- **Status:** Approved design (2026-12-10), implemented as a local draft on `feat/privacy-terms-youtube-compliance`.
- **Release scope:** Verify that these disclosures match current YouTube API access and automated comment handling. Resubmission to Google is a separate decision. The current backend includes YouTube API and comment automation routes. The owner deferred the choice of enforcement path. This branch changes only Privacy and Terms and their supporting files.

---

## 1. Problem

Postora's `/privacy` and `/terms` pages were hand-written JSX pages that drifted from the Stage 1–5
YouTube capability disclosures, embedded a YouTube subsection inside the **LinkedIn** section
(`src/pages/Privacy.tsx` old line 194), and described YouTube comment handling as being handled by
"auto-reply rules or the AI agent" and read "by a scheduled check" — both of which contradict the
owner-approval boundary Google Trust & Safety enforces.

Google's YouTube API Services Developer Policies were rejected with citations that the current pages
do not answer. This spec defines the replacement: one canonical legal body per document, rendered
identically in the SPA and as a standalone static page.

---

## 2. Architecture

### 2.1 One body, two renderers

```
src/legal/privacyBody.html      ─┐
src/legal/termsBody.html        ─┤  (canonical source, static HTML fragments)
                                  │
        ┌─────────────────────────┴──────────────────────────┐
        │                                                    │
  src/legal/LegalDocumentPage.tsx                  public/privacy.html
  (Vite ?raw import → dangerouslySetInnerHTML)     public/terms.html
        │                                            (same fragment inlined
  src/pages/Privacy.tsx                              between
  src/pages/Terms.tsx                               <!-- LEGAL_BODY_START/END -->)
```

- **Canonical source of truth:** `src/legal/privacyBody.html` / `src/legal/termsBody.html`.
- **SPA:** Vite `?raw` import gives a build-time string constant. No fetch, no runtime HTML request,
  no async render. `dangerouslySetInnerHTML` is safe here because the string is a static,
  repository-controlled asset — zero user input reaches it.
- **Static:** `public/privacy.html` / `public/terms.html` inline the *identical* fragment so the
  pages work without JavaScript (crawlers, app-store review, legal reviewers).
- **Parity is enforced by a test**, not by convention: `YouTubeLegalDisclosures.test.tsx` extracts
  the fragment between the `LEGAL_BODY_START` / `LEGAL_BODY_END` markers from the static file and
  asserts `.trim()` equality with the fragment file after `\r\n` → `\n` normalization.

### 2.2 Why both renderers

| Requirement | SPA page | Static page |
|---|---|---|
| Signed-in shell, "Back to Home", related-policy buttons | yes | n/a |
| Readable without JavaScript | no | yes |
| Single source of truth for legal wording | yes | yes (parity test) |
| Crawlable / linkable canonical URL | yes | yes |

### 2.3 `LegalDocumentPage` contract

```
Props: { html: string; siblingHref: string; siblingLabel: string }
```

- Renders a `"Back to Home"` `<Link to="/">`.
- Renders `<article className="legal-document" dangerouslySetInnerHTML={{ __html: html }} />`.
- Styles are scoped under `.legal-document` in `src/legal/legalDocument.css` and derive most
  colours from the app's theme variables (`hsl(var(--foreground))`, `hsl(var(--muted-foreground))`,
  `hsl(var(--border))`), while body links use dedicated high-contrast WCAG AA colours (`#0b74de` light /
  `#6ea8fe` `.dark`), so the document is readable and accessible in **both** light and dark mode.
- **Landmark:** content renders inside `<main className="container ...">` (`<main class="container">` in
  `public/privacy.html` and `public/terms.html`).
- **Anchor interception:** a delegated click handler on `<article>` intercepts primary-button internal
  `<a href="/...">` links and routes them through `useNavigate()`. Protocol-relative URLs (`//...`),
  new-tab (`target="_blank"`), download links, and static documents whose path ends in `.html` (with optional
  query/hash) are excluded, because those point at standalone documents, not SPA routes.
- **Hash scrolling:** on mount, if `location.hash` is present, the element with that id is scrolled
  into view, so `/privacy#google` deep links land on the right section.
- **Related Policies:** buttons for the sibling document (`/terms` or `/privacy`), `/cookies`, and
  `/google-api-disclosure`.

### 2.4 Layering (ARCHITECTURE.md §4)

`src/pages/Privacy.tsx` and `src/pages/Terms.tsx` are composition roots: they import the body
string and the shared page component, and contain no business rules. `src/legal/` is presentation
only — no Supabase, no provider SDKs, no domain logic.

---

## 3. Section maps

### 3.1 `/privacy` — 17 numbered sections

| # | Anchor | Section |
|---|---|---|
| 1 | `who-this-policy-covers` | Who This Policy Covers |
| 2 | `data-we-collect` | Data We Collect |
| 3 | `why-we-use-your-information` | Why We Use Your Information |
| 4 | `who-we-share-data-with` | Who We Share Data With & Sub-processors |
| 5 | `meta-additional-rules` | Meta Platform Data: Additional Rules |
| 6 | `google` | Google User Data, Limited Use & YouTube Controls |
| 7 | `artificial-intelligence` | Artificial Intelligence (Platform Credits, BYO Providers & Non-Training) |
| 8 | `mcp-rest-api` | MCP Server, REST API & Workflow Connectors |
| 9 | `data-retention` | Data Retention & Deletion |
| 10 | `data-security` | Data Security |
| 11 | `international-transfers` | International Data Transfers |
| 12 | `your-rights` | Your Rights |
| 13 | `cookies-and-links` | Cookies & Third-Party Links |
| 14 | `children` | Children |
| 15 | `security-incidents` | Security Incidents |
| 16 | `changes` | Changes to This Privacy Policy |
| 17 | `contact` | Contact Us |

### 3.2 `/terms` — 17 numbered sections

| # | Anchor | Section |
|---|---|---|
| 1 | `who-we-are` | Who We Are & Acceptance of Terms |
| 2 | `the-service` | The Service |
| 3 | `accounts` | Eligibility, Accounts & Security |
| 4 | `customer-data` | Customer & Audience Data Responsibility |
| 5 | `acceptable-use` | Acceptable Use & Prohibited Conduct |
| 6 | `connected-platforms` | Connected Platforms & Creator Control |
| 7 | `ai-and-connectors` | AI & Developer Connectors |
| 8 | `billing` | Fees, Billing & Renewal |
| 9 | `termination` | Cancellation, Termination & Your Data |
| 10 | `intellectual-property` | Intellectual Property & Your Content |
| 11 | `confidentiality` | Confidentiality |
| 12 | `availability` | Service Availability & Disclaimers |
| 13 | `liability` | Limitation of Liability |
| 14 | `indemnification` | Indemnification |
| 15 | `changes` | Changes to Terms |
| 16 | `governing-law` | Governing Law & Disputes |
| 17 | `contact` | Contact Information |

---

## 4. Google policy alignment

The disclosures distinguish the policies' requirements from current product behavior. Google OAuth verification remains a separate release decision.

| Citation | Requirement | Where it is addressed |
|---|---|---|
| **III.A.1** | Users must agree to the YouTube Terms of Service | Privacy §6 and Terms §6.6 link the YouTube Terms of Service. |
| **III.A.2.a–i** | Disclose API access, use, sharing, retention and revocation | Privacy §2.5, §3.1, §4, §6 and §9, plus Terms §6.5–6.9. |
| **III.A.2.h** | Provide a revocation path | Privacy §6.2 and Terms §6.9 link Google's permissions screens and describe in-app disconnection separately. |
| **III.C.3, III.E.3.d, III.I.2** | Require specific, express consent and final control for applicable YouTube actions | Privacy §6.1 and Terms §6.7 state the requirement and disclose that eligible enabled comment automation can send replies without a separate dashboard prompt for each reply. |
| **III.G.1, III.I.15** | Restrict resale, redistribution and external access | Privacy §6.1 and §8 and Terms §6.8 and §7 describe these limits and disclose current access through supported clients. |

### 4.1 YouTube comments and AI drafts

Privacy §2.5 separates YouTube data from LinkedIn data in §2.7. Postora reads comments and replies when users open comment tools and may check for comments on a schedule for eligible channels with automation enabled.

*Suggest AI reply* creates a draft in the composer for the user to review and send. Separately enabled automation can post replies for supported YouTube accounts, as described in Privacy §6.1 and §7 and Terms §6.7.

---

## 5. Preserved disclosures (regression surface)

The Stage 1–5 capability disclosures are pinned by `YouTubeLegalDisclosures.test.tsx` and must not
regress. They are preserved **verbatim**:

- Upload / thumbnail (`thumbnails.set`), conditional `If-Match` metadata edits, `playlists.insert`,
  `playlistItems.insert`, `captions.list` / `captions.insert`, upload-time `.srt` / `.vtt` and
  audio-derived subtitles sent `after the video upload completes` under `youtube.force-ssl`.
- `Analytics Purpose Clause, Version 2, dated November 26, 2026` — `viewer country, device type,
  traffic sources, and audience retention`, read on demand, never stored.
- `Public Channel Benchmark` — up to three channels the user names, `Cache-Control: no-store`,
  `without combining the figures of different channels into one score`.
- `EMBEDDED_PLAYER_DISCLOSURE` — the youtube-nocookie.com player sentence, verbatim.
- Disconnect path: `Profiles → Connected Accounts → Disconnect`,
  `Postora clears its stored OAuth credentials immediately`,
  `revokes the Google grant when no other active connection of yours shares it`.

---

## 6. Entity isolation

This document, and every artifact it produces, names **only** Postora's real legal entity and
providers: WALEED PROLIFE LLC (Hawaii, USA), `postora.cloud`, `api.postora.cloud`,
`privacy@postora.cloud`, `legal@postora.cloud`, `support@postora.cloud`, and the Governing Law of
the State of Hawaii, USA. BuzzBit X, Cardcom, Render, Shopify, BuzzCall, Israeli law and every
other entity from the structural reference are excluded.

Sub-processor table (Privacy §4): Contabo GmbH (self-hosted Supabase — database & edge
infrastructure, Germany), Cloudinary (media storage & optimization, US/Global), Stripe
(subscription billing, US/Global), Resend (transactional email, US), Sentry (error monitoring,
US/EU), Cloudflare (DNS/CDN/network security, Global).

---

## 7. Verification plan

1. `npm run typecheck`
2. `npx vitest run src/pages/__tests__/YouTubeLegalDisclosures.test.tsx src/components/layout/__tests__/AnimatedRoutes.nav.test.tsx`
3. `npm run build`
4. `git diff --name-only origin/main..HEAD -- supabase/migrations` must be empty (0 migrations).
5. `git diff --check` must report 0 errors.

Guards: `clean-code-guard` on the production `.tsx`/`.ts` files, `test-guard` on the test file,
`docs-guard` on this spec.
