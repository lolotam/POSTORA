---
title: "December 10, 2026 API, n8n & MCP Update: TikTok Privacy, Platform Options & Webhook Security"
status: ready_for_advance_notice
target_publish_date: 2026-12-10
---

# Advance Release Notice (Target Effective Date: 2026-12-10)

## English

From 10 December, the TikTok privacy you send through the API, n8n or an AI agent will actually apply. If your automation sends Public and TikTok allows it for your account, your videos will be public; if TikTok does not allow the requested level, the post is refused instead. Review your settings before then.

### What's changing on December 10, 2026

We are rolling out a consistency and reliability upgrade across the **Postora Public API**, **n8n integration**, and **MCP server** so that every publishing option offered in your request is genuinely honoured end-to-end:

1. **TikTok Privacy, Interactions & Commercial Disclosures (Fail-Closed):**
   - Passing an explicit `tiktok_privacy` value (`PUBLIC_TO_EVERYONE`, `MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR`, or `SELF_ONLY`), interaction toggles (`tiktok_allow_comments`, `tiktok_allow_duet`, `tiktok_allow_stitch`), or brand disclosures (`tiktok_disclose_content`, `tiktok_your_brand`, `tiktok_branded_content`) now takes effect directly for all callers—no opt-in version flag required.
   - Omitting all explicit TikTok options continues to default safely to `SELF_ONLY`.
   - Every explicit TikTok option (privacy, interaction, or disclosure) is checked against TikTok's live `creator_info` at post creation, and explicit TikTok privacy (including explicit `SELF_ONLY`), interaction, or disclosure settings are re-checked at scheduled dispatch. If `creator_info` is unavailable or disallows a requested option, Postora refuses cleanly (`TIKTOK_CREATOR_INFO_UNAVAILABLE`, `TIKTOK_OPTION_NOT_ALLOWED`, or `TIKTOK_POSTING_BLOCKED`) instead of silently overriding or leaking an unintended visibility level.
   - TikTok draft mode (`MEDIA_UPLOAD` via `tiktok_post_mode`) is not supported and is refused at creation (`INVALID_TIKTOK_OPTION`) as well as failing closed at dispatch.
2. **Pinterest Strict Board Selection:**
   - Supplying an unknown `pinterest_board_id` now returns HTTP `400` (`PINTEREST_BOARD_NOT_FOUND`) rather than silently pinning to your first board.
   - Omitting `pinterest_board_id` still auto-selects your first board on single-account posts and reports `pinterest_board_id_used` in the response.
3. **Instagram, Facebook, LinkedIn, Reddit & YouTube Option Support:**
   - Flat option keys for Instagram (`instagram_location_id`, `instagram_alt_text`, `instagram_audio_name`, and more), Facebook (`facebook_location_id`, `facebook_post_type` inference), LinkedIn (`linkedin_article_url`), Reddit (`reddit_subreddit`, `reddit_title`, `reddit_post_type`, `reddit_link_url`, `reddit_nsfw`, `reddit_spoiler`, `reddit_flair`, etc.), and YouTube (`youtube_playlist_id`, now validated and honoured end-to-end) take effect as documented.
   - Facebook Reels and Stories require attached media (`FACEBOOK_REELS_MEDIA_REQUIRED`, `FACEBOOK_STORY_MEDIA_REQUIRED`), and only one Facebook surface (`feed`, `story`, or `reel`) is allowed per request (`FACEBOOK_MULTI_SURFACE_UNSUPPORTED`).
   - Reddit posts require `reddit_subreddit` (`REDDIT_SUBREDDIT_REQUIRED`); `link` posts require a valid `http`/`https` `reddit_link_url` (`INVALID_REDDIT_OPTION`), and `image` posts require attached media (`INVALID_REDDIT_OPTION`).
4. **Structured Error Codes & Safer MCP/Webhooks:**
   - Refusals on post creation retain the legacy string `error` field while adding structured `error_code` and, when structured context applies, optional `error_details`.
   - `list_posts` enforces a maximum `limit` of `100` and verifies `account_id` ownership (`404 ACCOUNT_NOT_FOUND`).
   - Webhooks enforce same-origin redirects, redirect limits, and check-then-fetch DNS resolution against private/internal IPs (known limitation: check-then-fetch does not pin the resolved IP onto the outgoing connection); MCP `register_webhook` no longer exposes signing secrets and `test_webhook` uses a synthetic payload with zero account identifiers.

### Action required
- Review any automated workflows that rely on silent TikTok fallbacks, TikTok draft mode (`MEDIA_UPLOAD`), multi-surface Facebook posts, Facebook Reels/Stories without media, Reddit link posts without a `reddit_link_url`, Reddit image posts without media, or invalid `pinterest_board_id` values before December 10, 2026.

---

## العربية (Arabic)

اعتباراً من 10 ديسمبر، سيتم تطبيق إعداد الخصوصية الذي ترسله لتيك توك عبر واجهة البرمجة (API) أو n8n أو وكلاء الذكاء الاصطناعي بشكل فعلي. إذا كانت أتمتتك ترسل خيار «عام» (Public) وكان تيك توك يسمح به لحسابك، فستُنشر فيديوهاتك للعامة؛ وإذا لم يسمح تيك توك بالمستوى المطلوب فسيُرفض المنشور بدلاً من نشره. يُرجى مراجعة إعداداتك قبل ذلك الموعد.

### ما الجديد في تحديث 10 ديسمبر 2026 (API و n8n و MCP)

نُطلق تحديثاً شاملاً عبر **واجهة برمجة التطبيقات (API)** و **n8n** و **خادم MCP** لضمان تطبيق جميع خيارات النشر التي ترسلها بشكل فعلي وآمن:

1. **إعدادات الخصوصية والتفاعل والإفصاح التجاري في تيك توك (تطبيق صارم Fail-Closed):**
   - جميع القيم المُرسلة صراحةً لخصوصية تيك توك (`tiktok_privacy`) وأذونات التفاعل (`tiktok_allow_comments`، `tiktok_allow_duet`، `tiktok_allow_stitch`) وإفصاح المحتوى التجاري (`tiktok_disclose_content`، `tiktok_your_brand`، `tiktok_branded_content`) أصبحت تُطبَّق مباشرة لجميع المستخدمين دون الحاجة لأي حقل إصدار إضافي.
   - عند عدم إرسال أي خيارات تيك توك صريحة، يظل الوضع الافتراضي الآمن `SELF_ONLY`.
   - يتم التحقق من الإعدادات الصريحة عبر `creator_info` من تيك توك عند إنشاء المنشور **وإعادة التحقق عند وقت الإرسال المجدول**؛ وإذا تعذر الجلب أو لم يكن الخيار مسموحاً يتم الرفض برمز خطأ واضح (`TIKTOK_CREATOR_INFO_UNAVAILABLE` أو `TIKTOK_OPTION_NOT_ALLOWED` أو `TIKTOK_POSTING_BLOCKED`).
   - وضع المسودة في تيك توك (`MEDIA_UPLOAD` عبر `tiktok_post_mode`) غير مدعوم ويُرفض عند الإنشاء (`INVALID_TIKTOK_OPTION`) كما يفشل بشكل صارم عند التنفيذ.
2. **التحقق الصارم من لوحة بنترست (Pinterest):**
   - عند تمرير `pinterest_board_id` غير موجود، يرد النظام برمز خطأ `400` (`PINTEREST_BOARD_NOT_FOUND`) بدلاً من النشر تلقائياً على أول لوحة.
   - عند ترك الحقل فارغاً في النشر لحساب واحد، يستمر الاختيار التلقائي لأول لوحة مع إرجاع المعرّف المُستخدم في `pinterest_board_id_used`.
3. **دعم خيارات Instagram و Facebook و LinkedIn و Reddit و YouTube:**
   - تفعيل وتطبيق جميع الحقول المدعومة مثل بيانات الموقع والصوت والنص البديل لإنستغرام وفيسبوك ورابط المقال لـ LinkedIn، بالإضافة إلى تطبيق حقل `youtube_playlist_id` فعلياً من الإنشاء حتى النشر.
   - تتطلب منشورات Facebook Reels و Stories إرفاق وسائط (`FACEBOOK_REELS_MEDIA_REQUIRED` و `FACEBOOK_STORY_MEDIA_REQUIRED`)، ولا يُسمح بأكثر من صيغة فيسبوك واحدة في الطلب الواحد (`FACEBOOK_MULTI_SURFACE_UNSUPPORTED`).
   - تتطلب منشورات Reddit تحديد `reddit_subreddit` (`REDDIT_SUBREDDIT_REQUIRED`)؛ كما تتطلب منشورات الروابط (`link`) تمرير رابط `reddit_link_url` صالحاً (`INVALID_REDDIT_OPTION`)، وتتطلب منشورات الصور (`image`) إرفاق وسائط (`INVALID_REDDIT_OPTION`).
4. **أكواد أخطاء مهيكلة وتحسين أمان الـ Webhooks و MCP:**
   - تحتفظ استجابات الرفض بحقل `error` النصي المعتاد مع إضافة `error_code` وحقل `error_details` الاختياري عند توفر تفاصيل إضافية.
   - تحديد الحد الأقصى لـ `list_posts` إلى `100` والتحقق من ملكية `account_id`.
   - تعزيز حماية الـ Webhooks بفحص إعادة التوجيه لنفس النطاق وحدود إعادة التوجيه وفحص DNS قبل الطلب ضد عناوين IP الخاصة (مع قيد معروف بأن الفحص المسبق للـ DNS لا يربط عنوان IP المُحلَّل بالاتصال الصادر)، وحجب أسرار التوقيع عن استجابات MCP، وإضافة أداة `test_webhook` ببيانات تجريبية آمنة.
