---
title: "December 10, 2026 API, n8n & MCP Update: TikTok Privacy, Platform Options & Webhook Security"
status: ready_for_advance_notice
target_publish_date: 2026-12-10
---

# Advance Release Notice (Target Effective Date: 2026-12-10)

## English

### What's changing on December 10, 2026

We are rolling out a consistency and reliability upgrade across the **Postora Public API**, **n8n integration**, and **MCP server** so that every publishing option offered in your request is genuinely honoured end-to-end:

1. **TikTok Privacy, Interactions & Commercial Disclosures (Fail-Closed):**
   - Passing an explicit `tiktok_privacy` value (`PUBLIC_TO_EVERYONE`, `MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR`, or `SELF_ONLY`), interaction toggles (`tiktok_allow_comments`, `tiktok_allow_duet`, `tiktok_allow_stitch`), or brand disclosures (`tiktok_disclose_content`, `tiktok_your_brand`, `tiktok_branded_content`) now takes effect directly for all callers—no opt-in version flag required.
   - Omitting all explicit TikTok options continues to default safely to `SELF_ONLY`.
   - Every explicit TikTok option (privacy, interaction, or disclosure) is checked against TikTok's live `creator_info` at post creation, and explicit TikTok privacy (including explicit `SELF_ONLY`), interaction, or disclosure settings are re-checked at scheduled dispatch. If `creator_info` is unavailable or disallows a requested option, Postora refuses cleanly (`TIKTOK_CREATOR_INFO_UNAVAILABLE`, `TIKTOK_OPTION_NOT_ALLOWED`, or `TIKTOK_POSTING_BLOCKED`) instead of silently overriding or leaking an unintended visibility level.
2. **Pinterest Strict Board Selection:**
   - Supplying an unknown `pinterest_board_id` now returns HTTP `400` (`PINTEREST_BOARD_NOT_FOUND`) rather than silently pinning to your first board.
   - Omitting `pinterest_board_id` still auto-selects your first board on single-account posts and reports `pinterest_board_id_used` in the response.
3. **Full Instagram, Facebook, LinkedIn, Threads, Bluesky & Reddit Option Support:**
   - Flat option keys for Instagram (`instagram_location_id`, `instagram_alt_text`, `instagram_audio_name`, and more), Facebook (`facebook_location_id`, `facebook_post_type` inference), LinkedIn (`linkedin_article_url`), Threads, Bluesky, and Reddit (`reddit_subreddit`, `reddit_title`, `reddit_nsfw`, `reddit_spoiler`, `reddit_flair`, etc.) are now persisted and honoured by the publisher.
   - Reddit posts require `reddit_subreddit` (returning `REDDIT_SUBREDDIT_REQUIRED` if omitted).
4. **Structured Error Codes & Safer MCP/Webhooks:**
   - Refusals on post creation retain the legacy string `error` field while adding structured `error_code` and, when structured context applies, optional `error_details`.
   - `list_posts` enforces a maximum `limit` of `100` and verifies `account_id` ownership (`404 ACCOUNT_NOT_FOUND`).
   - Webhooks enforce same-origin redirects, redirect limits, and check-then-fetch DNS resolution against private/internal IPs (known limitation: check-then-fetch does not pin the resolved IP onto the outgoing connection); MCP `register_webhook` no longer exposes signing secrets and `test_webhook` uses a synthetic payload with zero account identifiers.

### Action required
- Review any automated workflows that rely on silent TikTok fallbacks or invalid `pinterest_board_id` values before December 10, 2026.

---

## العربية (Arabic)

### ما الجديد في تحديث 10 ديسمبر 2026 (API و n8n و MCP)

نُطلق تحديثاً شاملاً عبر **واجهة برمجة التطبيقات (API)** و **n8n** و **خادم MCP** لضمان تطبيق جميع خيارات النشر التي ترسلها بشكل فعلي وآمن:

1. **إعدادات الخصوصية والتفاعل والإفصاح التجاري في تيك توك (تطبيق صارم Fail-Closed):**
   - جميع القيم المُرسلة صراحةً لخصوصية تيك توك (`tiktok_privacy`) وأذونات التفاعل (`tiktok_allow_comments`، `tiktok_allow_duet`، `tiktok_allow_stitch`) وإفصاح المحتوى التجاري (`tiktok_disclose_content`، `tiktok_your_brand`، `tiktok_branded_content`) أصبحت تُطبَّق مباشرة لجميع المستخدمين دون الحاجة لأي حقل إصدار إضافي.
   - عند عدم إرسال أي خيارات تيك توك صريحة، يظل الوضع الافتراضي الآمن `SELF_ONLY`.
   - يتم التحقق من الإعدادات الصريحة عبر `creator_info` من تيك توك عند إنشاء المنشور **وإعادة التحقق عند وقت الإرسال المجدول**؛ وإذا تعذر الجلب أو لم يكن الخيار مسموحاً يتم الرفض برمز خطأ واضح (`TIKTOK_CREATOR_INFO_UNAVAILABLE` أو `TIKTOK_OPTION_NOT_ALLOWED` أو `TIKTOK_POSTING_BLOCKED`).
2. **التحقق الصارم من لوحة بنترست (Pinterest):**
   - عند تمرير `pinterest_board_id` غير موجود، يرد النظام برمز خطأ `400` (`PINTEREST_BOARD_NOT_FOUND`) بدلاً من النشر تلقائياً على أول لوحة.
   - عند ترك الحقل فارغاً في النشر لحساب واحد، يستمر الاختيار التلقائي لأول لوحة مع إرجاع المعرّف المُستخدم في `pinterest_board_id_used`.
3. **دعم كامل لخيارات Reddit و Instagram و Facebook و LinkedIn و Threads و Bluesky:**
   - تفعيل وتخزين جميع الحقول المدعومة مثل `reddit_subreddit` (مطلوب لمنشورات Reddit)، وبيانات الموقع والصوت والنص البديل لإنستغرام وفيسبوك ورابط المقال لـ LinkedIn وخيارات Threads و Bluesky.
4. **أكواد أخطاء مهيكلة وتحسين أمان الـ Webhooks و MCP:**
   - تحتفظ استجابات الرفض بحقل `error` النصي المعتاد مع إضافة `error_code` وحقل `error_details` الاختياري عند توفر تفاصيل إضافية.
   - تحديد الحد الأقصى لـ `list_posts` إلى `100` والتحقق من ملكية `account_id`.
   - تعزيز حماية الـ Webhooks بفحص إعادة التوجيه لنفس النطاق وحدود إعادة التوجيه وفحص DNS قبل الطلب ضد عناوين IP الخاصة (مع قيد معروف بأن الفحص المسبق للـ DNS لا يربط عنوان IP المُحلَّل بالاتصال الصادر)، وحجب أسرار التوقيع عن استجابات MCP، وإضافة أداة `test_webhook` ببيانات تجريبية آمنة.
