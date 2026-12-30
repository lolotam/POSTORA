# TikTok review: local browser evidence (#245)

2026-12-30, baseline `590fffdf`, Phase 6. The real `TikTokReviewWorkspace`, styles and translations ran in an isolated browser tab with synthetic drafts and an in-memory gateway. The preview used a still image, not a video. No connected account, media picker, real submission or provider access. CSP blocked network connections. Screenshots are 2× CSS dimensions and show the same synthetic draft.

| Viewport (CSS px) | Evidence | Observed |
| --- | --- | --- |
| 1280 × 800, English LTR | [Queue](queue-en.png), [selected draft](detail-en.png) | Document width 1280 in both states. Tab focused the connect link; Shift+Tab from the selected draft moved to New post. Both matched `:focus-visible`. |
| 390 × 844, Arabic RTL | [Queue](queue-ar.png), [selected draft](detail-ar.png), [settings](settings-ar.png) | Document width 390 in all three states. Tab moved focus inside the settings dialog with `:focus-visible`; Escape closed it and returned focus to the settings button. |

## Repeated create

With the first fake create promise held pending, a browser double-click on New post in the desktop detail view invoked the gateway twice before the button became disabled. The baseline component suite passed 22/22 but did not cover this interaction. This measures client calls, not inserted database rows.

After adding the synchronous workspace guard, the same double-click at 1280 × 800 produced `window.createCount === 1`, a disabled button and zero fetches. The new regression failed before the fix (two calls instead of one). The corrected `TikTokReviewScreen.test.tsx` suite passed 23/23, including a separate intentional click after the first create settled.

## Limits

This is scoped local evidence, not full Task 7 or live certification. No reference-product comparison, full state matrix, provider portal or SELF_ONLY upload. The create request carries `accountId` but no durable request key; the RPC inserts a new draft. A client guard cannot deduplicate a retry after an acknowledgement is lost. Persistent replay protection and a lookup index require separately approved database work. The webhook handler still awaits event application before HTTP 200; no change to retry semantics here.
