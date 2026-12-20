# Supabase schema & migrations

> **تحذير:** الـ schema الحي الحالي غير معروف وقت كتابة هذه الـ migrations
> (لم تكن هناك صلاحية قراءة لمشروع Supabase). الملفات هنا إضافية وidempotent
> قدر الإمكان، لكنها **تحتاج مراجعة جدولًا جدولًا مقابل الـ schema الحقيقي**
> وتجربة على نسخة staging قبل التطبيق على الإنتاج. لا تطبّقها مباشرة على الحي.

## الترتيب

1. `migrations/20261220000000_reviewfox_security.sql` — الجداول الأساسية إن
   غابت، أعمدة جديدة (`google_connected_email/at`، `timezone` افتراضي
   `Africa/Cairo`، `webhook_secret_hash`، `client_consent`،
   `matched_at/decided_by/decided_at/reward_amount_snapshot`)، جداول
   `company_locations` و`point_grants` و`audit_logs` و`rate_limits`
   (تُستخدم أيضًا كعدّاد OCR يومي بمفاتيح مثل `ocr:<profile_id>:<date>`،
   فلا حاجة لجدول `ocr_usage` منفصل)، قيود قيم وتفرّد، RLS وسياسات محافظة،
   وRPCs: `transition_claim_status` و`check_rate_limit` و`get_company_leaderboard`.

## قبل التطبيق

- خذ نسخة احتياطية / جرّب على staging بنفس البيانات تقريبًا.
- تحقق من أنواع الأعمدة الحالية (خصوصًا `reward_per_review` و`rating` و`quick_tags`)
  ومن أي policies قائمة قد تتعارض أو تكون أوسع من السياسات هنا — الـ migration
  لا يحذف policies بأسماء غير معروفة، فاحذف يدويًا أي policy قديمة تسمح
  لـ `anon` أو تتجاوز عزل الشركات.
- تحقق أن البيانات الحالية لا تنتهك القيود الجديدة (قيم سالبة، rating خارج
  1–5، تكرار promo/desk داخل الشركة، تكرار `google_review_id` أو رقم فاتورة
  داخل الشركة). أصلح البيانات أولًا؛ فشل إنشاء unique index يعني وجود تكرار حقيقي.
- راجع bucket الـ `avatars`: حد حجم، `allowed_mime_types`
  (`image/png`, `image/jpeg`, `image/webp`)، وسياسات storage تسمح بالكتابة
  فقط تحت بادئة `<auth.uid()>/`. الـ migration لا يغيّر storage لجهل الإعداد الحالي.

## ترحيل الأسرار (بعد التطبيق، قبل إعلان الانتهاء)

1. **Webhook secret:** لكل شركة عندها `webhook_secret` نصي، احسب
   `webhook_secret_hash = sha256(secret)` (hex) واكتبه، ثم ولّد سرًا جديدًا
   لكل شركة عبر الواجهة (يُعرض مرة واحدة) لأن الأسرار القديمة وصلت لمتصفحات.
   بعد التأكد أن الكود لا يقرأ العمود النصي، احذفه في migration لاحقة:
   `alter table public.companies drop column webhook_secret;`
2. **Google / WhatsApp tokens:** الأعمدة `google_refresh_token` و
   `whatsapp_access_token` تبقى بنفس الاسم لكن قيمها يجب أن تصبح
   `enc:v1:...` (تشفير AES-256-GCM بمفتاح `SECRET_ENCRYPTION_KEY` خارج قاعدة
   البيانات، انظر `lib/security/crypto.ts`). القيم النصية القديمة تُقرأ مؤقتًا
   للتوافق، لكن يجب تشفيرها أو إعادة ربط الحسابات وتدوير التوكنات لأنها
   سبق أن وصلت لمتصفحات.
3. دوّر أي سر آخر سبق ظهوره في الواجهة، وحدّث متغيرات البيئة (انظر `.env.example`).

## التحقق بعد التطبيق

- كمستخدم `anon`: لا قراءة لأي جدول.
- كموظف: يرى شركته فقط، ولا يستطيع قراءة أعمدة الأسرار في `companies`
  (ممنوعة بـ column privileges حتى لصف شركته).
- `get_company_leaderboard()` ترجع موظفي شركة المتصل فقط.
- قبول مطالبة مرتين لا يمنح نقطتين (`point_grants` فريد لكل claim)، ورفض
  مطالبة matched يخصم النقطة مرة واحدة، والانتقالات غير المسموحة تُرفض.
- `check_rate_limit` يسمح حتى الحد ثم يرفض داخل نفس النافذة.

## الرجوع (rollback)

لا يوجد rollback تلقائي آمن بعد ترحيل الأسرار. قبل التطبيق على الإنتاج خذ
snapshot. الرجوع الجزئي الممكن: حذف الـ RPCs والسياسات الجديدة وإعادة
السياسات السابقة من نسختها الاحتياطية؛ الأعمدة والجداول الإضافية يمكن
تركها دون ضرر. لا تحذف `point_grants`/`audit_logs` بعد بدء استخدامها إلا
بقرار تسوية نقاط موثّق.
