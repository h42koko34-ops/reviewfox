# Supabase schema, migrations وstaging

> الحالة: الـ migration دي اتصلّحت بعد فحص إنتاج **قراءة فقط** في
> 20 ديسمبر 2026، واتطبقت على staging مرتين بنجاح ونجحت اختبارات
> RLS/النقاط. بعدها اكتُشف غياب grants صريحة لـ `service_role` على
> الجداول الجديدة، فاتصلّح محليًا؛ أعد تطبيق الملف المحدث كاملًا على
> staging واختبر صلاحيات `service_role` كما تحت قبل أي قرار إنتاج.

## ملف SQL الوحيد وترتيبه

1. `migrations/20261220000000_reviewfox_security.sql`

الملف مصمم ليعمل في حالتين داخل transaction واحدة:

- **staging فارغ:** ينشئ enums الإنتاج
  (`claim_status`, `company_status`, `lang_code`, `user_role`)، والجداول
  الأربعة الأساسية بأنواع/defaults/FKs/checks/indexes متوافقة مع الإنتاج،
  ثم الجداول والوظائف والسياسات الجديدة.
- **إنتاج قائم:** يضيف الأعمدة والجداول الناقصة، ويستبدل policies وtriggers
  الجداول الأساسية الأربعة بالمجموعة المراجعة. الاستبدال مقصود لأن سياسات
  الإنتاج كانت تسمح لأي عضو شركة، بما فيه الموظف، بقراءة
  `webhook_secret` و`google_refresh_token` وتعديل شركته، ولأن trigger
  المكافأة القديم `reward_employee_on_match` كان سيضاعف النقاط والتحذيرات
  مع `transition_claim_status()`.

نقاط توافق مهمة:

- `profiles.employee_promo_code` هو الاسم الصحيح، مع unique index جزئي
  داخل الشركة على `lower(btrim(employee_promo_code))`، ومثله `desk_number`.
- `profiles.full_name` و`profiles.email` ‏NOT NULL، والإيميل unique،
  و`chk_profile_role_company` يفرض super_admin بلا شركة وغيره بشركة.
- `pre_claims.expected_client_name` و`invoice_number` ‏NOT NULL، مع
  unique على `(company_id, invoice_number)`.
- `actual_reviews.rating` ‏integer من 1 إلى 5، و`ai_confidence` ‏integer
  من 0 إلى 100. الواجهة تعرضه كما هو ولا تضربه في 100.
- `actual_reviews.content_hash` له unique index جزئي داخل الشركة، وtrigger
  يملؤه عند الإدراج لو كان null. لا يعيد حساب hash قديم عند التحديث حتى لا
  يكسر توافق بيانات الإنتاج.
- defaults الإنتاج: `default_lang='en'`، `preferred_lang='en'`، كل
  `enabled_features` ‏false، و`admin_permissions` هي
  `can_add_employees=true`, `can_export_excel=false`,
  `can_approve_needs_review=false`, `can_edit_reward_amount=true`,
  `can_view_ai_reasoning=true`.
- `get_company_leaderboard()` في الإنتاج كانت ترجع `jsonb`؛ الـ migration
  تعمل `DROP FUNCTION` ثم تنشئها table-returning كما يتوقع الكود.
- `get_my_today_claims_count()` وحد المطالبات اليومي يستخدمان timezone
  الشركة، والافتراضي `Africa/Cairo` لو القيمة غائبة/غير صالحة.
- لا يوجد trigger على `auth.users`. أول super_admin يحتاج bootstrap يدوي
  بعد إنشاء auth user، كما هو موضح تحت.

## مصدر الحقيقة للنقاط والتحذيرات

- `transition_claim_status()` هي الطريق الوحيد لتغيير حالة مطالبة.
  trigger guard يرفض أي تحديث status مباشر، وحتى من service role، ما لم
  يكن داخل RPC. الكود لا يحتوي fallback تحديث مباشر؛ لو RPC غير موجودة
  يفشل مغلقًا بدل منح نقاط مزدوجة.
- `point_grants` و`fraud_warning_grants` سجلان idempotent بمفتاح فريد لكل
  claim. القبول يمنح نقطة مرة واحدة، ورفض matched يحذف grant وينقّص مرة
  واحدة، وfraud_flagged يضيف تحذيرًا مرة واحدة.
- عند التطبيق على الإنتاج، الـ migration تعمل backfill للـ grants للمطالبات
  الحالية `matched` و`fraud_flagged` **من غير تغيير العدادات**، لأن trigger
  القديم سبق ومنحها. تحذيرات تاريخية لمطالبات خرجت من fraud_flagged قبل
  وجود audit log لا يمكن استنتاجها وتحتاج قرار تسوية يدوي لو لزم.
- حذف claim عندها point grant ينقّص نقطة الموظف مرة واحدة. لا تحذف
  `point_grants` أو `fraud_warning_grants` أو `audit_logs` بعد بدء استخدامها
  إلا بقرار تسوية موثق.

## RLS والصلاحيات وStorage

- كل policies الجديدة `TO authenticated`؛ `anon` بلا صلاحيات جداول.
- authenticated له SELECT فقط وعلى أعمدة آمنة. لا يقرأ أي سر شركة:
  `google_refresh_token`, `whatsapp_access_token`,
  `whatsapp_phone_number_id`, `webhook_secret`, `webhook_secret_hash`,
  `google_location_name`.
- الموظف يرى profile نفسه ومطالباته وgrants الخاصة به، ولا يرى profiles
  زملائه أو actual_reviews. مدير الشركة يرى شركته. super_admin يرى الكل.
- الكتابات من التطبيق عبر server actions/service role بعد تحقق الهوية
  والدور والشركة. triggers حماية الحقول تمنع authenticated من تغيير حقول
  حساسة حتى لو مُنحت صلاحيات أوسع لاحقًا.
- `service_role` له grants صريحة بأقل صلاحية على الجداول التسعة، لأن
  جداول staging المنشأة بواسطة `postgres` لا ترث بالضرورة صلاحيات كافية:
  CRUD على `companies`/`profiles`/`pre_claims`، وselect/insert/update على
  `actual_reviews`، وselect/insert على `audit_logs`، وselect فقط على
  `company_locations` و`point_grants` و`fraud_warning_grants` و
  `rate_limits` لأن كتاباتها تتم داخل RPCs/triggers ‏SECURITY DEFINER.
  أي sequence مملوكة لعمود في الجداول التسعة تحصل على
  usage/select/update لـ `service_role` فقط. لا كتابة لـ anon/authenticated.
- `transition_claim_status()` تقفل علم `reviewfox.claim_transition`
  فورًا بعد تحديث الحالة، فلا يبقى مفتوحًا لبقية نفس الـ transaction.
- bucket ‏`avatars` عام للقراءة لأن الكود يستخدم `getPublicUrl`، لكن
  insert/update/delete للمالك فقط تحت مسار `<auth.uid()>/...`، بحد
  3 MiB وأنواع `image/png`, `image/jpeg`, `image/webp` فقط.

## قبل تطبيق الإنتاج: preflight إلزامي

1. خذ backup/snapshot قابل للاستعادة، وجرّب staging كاملًا أولًا.
2. افحص تكرارات قد تمنع unique indexes، وأصلح البيانات لا القيود:

```sql
select company_id, lower(btrim(employee_promo_code)) as code, count(*)
from public.profiles
where employee_promo_code is not null and btrim(employee_promo_code) <> ''
group by 1,2 having count(*) > 1;

select company_id, lower(btrim(desk_number)) as desk, count(*)
from public.profiles
where desk_number is not null and btrim(desk_number) <> ''
group by 1,2 having count(*) > 1;

select company_id, google_review_id, count(*)
from public.actual_reviews
where google_review_id is not null
group by 1,2 having count(*) > 1;
```

3. راجع أي policies/triggers مخصصة غير معروفة على الجداول الأربعة؛
   الـ migration ستحذفها وتستبدلها بالمجموعة الموثقة هنا.
4. قيود جديدة كثيرة أُضيفت `NOT VALID` حتى لا تفشل على بيانات قديمة، لكنها
   تفرض على الكتابات الجديدة. بعد تنظيف البيانات، تحقق منها يدويًا بـ
   `ALTER TABLE ... VALIDATE CONSTRAINT ...` لكل قيد.
5. لا تنشر كود التطبيق قبل migration الإنتاج؛ انتقالات المطالبات ستفشل
   مغلقة لو RPC غير موجودة، وهذا مقصود لمنع الازدواج.

## خطة staging الدقيقة

### 1) تجهيز المشروع والبيئة

1. استخدم مشروع `ReviewFox-Staging` المنفصل، في نفس منطقة الإنتاج
   `eu-west-1` إن أمكن. لا تستخدم مفاتيح أو بيانات إنتاج.
2. في بيئة التطبيق التجريبية فقط، اضبط متغيرات `.env.example` بقيم staging:
   Supabase URL/anon/service role الخاصة بـ staging، ومفاتيح تشفير/OAuth/
   cron/Gemini تجريبية أو منفصلة. لا تضع أي قيمة حقيقية في Git أو الشات.
3. افتح SQL Editor في staging، والصق ملف
   `migrations/20261220000000_reviewfox_security.sql` كاملًا، وشغّله مرة
   واحدة. راجع أي خطأ ولا تتجاوزه بحذف أجزاء من الملف.
4. شغّل الملف مرة ثانية على staging للتحقق من idempotency؛ يجب أن ينجح
   من غير مضاعفة grants أو كسر policies/triggers. ملحوظة: إعادة التشغيل
   تستبدل policies/triggers بالمجموعة نفسها.
5. تحقق أن الجداول التسعة موجودة:
   `companies`, `profiles`, `pre_claims`, `actual_reviews`,
   `company_locations`, `point_grants`, `fraud_warning_grants`,
   `audit_logs`, `rate_limits`.
   وتحقق أن bucket ‏`avatars` موجود بحد الحجم والأنواع أعلاه.

### إعادة تطبيق تحديث صلاحيات service_role واختباره

لو staging كان مطبقًا عليه إصدار قبل grants ‏`service_role`، أعد تشغيل
ملف migration المحدث **كاملًا** في SQL Editor الخاص بـ staging فقط؛
الملف idempotent ولا يغير بيانات. بعدها تحقق من مصفوفة الصلاحيات:

```sql
select t.table_name,
       has_table_privilege('service_role', 'public.' || t.table_name, 'SELECT') as can_select,
       has_table_privilege('service_role', 'public.' || t.table_name, 'INSERT') as can_insert,
       has_table_privilege('service_role', 'public.' || t.table_name, 'UPDATE') as can_update,
       has_table_privilege('service_role', 'public.' || t.table_name, 'DELETE') as can_delete,
       has_table_privilege('authenticated', 'public.' || t.table_name, 'INSERT') as auth_can_insert,
       has_table_privilege('anon', 'public.' || t.table_name, 'SELECT') as anon_can_select
from (values
  ('companies'), ('profiles'), ('pre_claims'), ('actual_reviews'),
  ('company_locations'), ('point_grants'), ('fraud_warning_grants'),
  ('audit_logs'), ('rate_limits')
) as t(table_name)
order by t.table_name;
```

المتوقع: select للجداول التسعة؛ insert/update/delete فقط كما في قسم
الصلاحيات أعلاه؛ و`auth_can_insert` و`anon_can_select` كلاهما false.

ثم اختبر عمليات مشروعة كـ `service_role` داخل transaction تنتهي
بـ rollback، فلا تبقى بيانات اختبار:

```sql
begin;
set local role service_role;

insert into public.companies (id, name)
values ('00000000-0000-4000-8000-000000000001', 'Service Role Grant Test');

insert into public.audit_logs (company_id, action, entity_type, entity_id)
values (
  '00000000-0000-4000-8000-000000000001',
  'staging.service_role_grant_test',
  'company',
  '00000000-0000-4000-8000-000000000001'
);

update public.companies
set name = 'Service Role Grant Test Updated'
where id = '00000000-0000-4000-8000-000000000001';

select id, name from public.companies
where id = '00000000-0000-4000-8000-000000000001';

rollback;
```

وأخيرًا، في transaction منفصلة، اختبر أن تحديث status مباشرة كـ
`service_role` يفشل من guard لا من غياب صلاحية الجدول. استبدل UUID
بمطالبة pending تجريبية موجودة على staging:

```sql
begin;
set local role service_role;
update public.pre_claims
set status = 'needs_review'
where id = '<EXISTING_PENDING_STAGING_CLAIM_UUID>';
rollback;
```

المتوقع خطأ `Claim status may only change via transition_claim_status()`
برمز `42501`، وليس `permission denied for table pre_claims`. الخطأ ينهي
الـ transaction؛ لا تعتبر rollback بعدها خطوة إلزامية لو المحرر أغلقها.

### 2) إنشاء auth users وbootstrap super_admin

أنشئ من Supabase Auth في staging ثلاثة مستخدمين تجريبيين بإيميلات تملكها
أو إيميلات اختبار واضحة، واحفظ كلمات السر خارج Git:

- super admin تجريبي
- company admin تجريبي
- employee تجريبي

لا يوجد trigger ينشئ profile تلقائيًا. بعد إنشاء super admin في Auth، انسخ
UUID الخاص به من Dashboard وشغّل في SQL Editor مع استبدال القيم التجريبية:

```sql
insert into public.profiles (id, company_id, role, full_name, email, preferred_lang)
values (
  '<SUPER_ADMIN_AUTH_USER_UUID>',
  null,
  'super_admin',
  'Staging Super Admin',
  '<SUPER_ADMIN_EMAIL>',
  'en'
)
on conflict (id) do update set
  company_id = null,
  role = 'super_admin',
  full_name = excluded.full_name,
  email = excluded.email;
```

بعدها سجّل دخول كـ super_admin في التطبيق التجريبي وأنشئ شركة staging من
الواجهة، ثم أنشئ company admin وemployee من الواجهة حتى تختبر التدفق
الحقيقي. لو أنشأت auth users يدويًا مسبقًا، لا تعيد استخدام نفس الإيميلات
في إنشاء الواجهة؛ إما احذف التجريبيين أو أنشئ profiles يدويًا بشركة واحدة
مع الالتزام بـ `chk_profile_role_company`.

بيانات تجريبية مقترحة:

- شركة: `ReviewFox Staging Company`، timezone ‏`Africa/Cairo`، مكافأة
  `25`، حد موظفين `5`، حد مطالبات يومي `2`.
- فعّل ميزات الاختبار واحدة واحدة، وابدأ بـ promo/OCR/QR/WhatsApp مقفولة.
- employee له `employee_promo_code='STAGE-EMP-1'` و`desk_number='D1'`
  من إعدادات الإدارة، وتأكد أن الموظف لا يستطيع تعديلهما.
- مطالبات: pending واحدة، needs_review واحدة، وmatched عبر RPC فقط.
  لا تُدخل claim بحالة غير pending مباشرة؛ guard سيرفضها.

### 3) اختبارات قبول staging

**RLS والأسرار**

- anon: لا SELECT على أي جدول public.
- employee: يقرأ شركته بالأعمدة الآمنة فقط؛ محاولة select لأي عمود سر
  تفشل. لا يقرأ profiles زملائه ولا actual_reviews ولا audit_logs.
- employee: لا insert/update/delete مباشر على companies/profiles/claims.
- company_admin: يرى شركته فقط، ولا يرى شركة ثانية تجريبية إن أنشأتها.
- super_admin: يرى الكل، لكن أعمدة الأسرار ما زالت غير ممنوحة لـ
  authenticated؛ إدارة الأسرار عبر server actions فقط.

**النقاط والحالات**

- pending -> matched مرتين: نقطة واحدة وgrant واحد فقط.
- matched -> rejected مرتين: خصم واحد فقط، والثانية invalid/idempotent
  بلا خصم إضافي.
- pending -> fraud_flagged: تحذير واحد وwarning grant واحد.
- تحديث `pre_claims.status` مباشرة بـ SQL كمستخدم عادي أو service role
  خارج RPC يفشل بسبب guard.
- إدخال claim بحالة matched مباشرة يفشل.
- حذف matched claim تجريبية ينقّص نقطة واحدة.
- company_admin بلا `can_approve_needs_review` لا يوافق على
  needs_review/fraud_flagged؛ وبعد تفعيلها يوافق مرة واحدة.

**الحدود والعدادات**

- إضافة موظفين حتى `max_employees` ثم واحد إضافي يفشل، و
  `current_employees_count` يطابق العدد الفعلي بعد إضافة/حذف/تغيير دور.
- إنشاء مطالبات حتى الحد اليومي ثم واحدة إضافية تفشل برسالة daily limit،
  مع ضبط timezone الشركة على `Africa/Cairo`.
- تكرار invoice داخل الشركة يفشل، وتكرار promo/desk داخل الشركة يفشل،
  ونفس الكود في شركة أخرى مسموح.
- إدخال review من غير `content_hash` يملؤه، وتكرار نفس المحتوى داخل
  الشركة يفشل بالـ unique index، و`ai_confidence=101` أو `rating=6` يفشل.

**الرواتب وStorage وleaderboard**

- `get_company_leaderboard()` كموظف ترجع موظفي شركته فقط كصفوف، لا jsonb
  ولا إيميلات/هواتف.
- تقرير الرواتب لشهر staging يحسب matched claims بقيمة snapshot، ولا
  يحسب rejected بعد matched.
- رفع avatar PNG/JPEG/WebP أقل من 3 MiB تحت مسار المستخدم ينجح، ورفع SVG
  أو ملف أكبر أو مسار مستخدم آخر يفشل. حذف avatar مالكها ينجح، وحذف
  avatar مستخدم آخر يفشل. رابط القراءة العام يعمل.

## ترحيل الأسرار بعد staging وقبل إعلان النشر

1. **Webhook:** لكل شركة عندها `webhook_secret` نصي، احسب
   `webhook_secret_hash = sha256(secret)` بصيغة hex واكتبه، ثم ولّد سرًا
   جديدًا لكل شركة عبر الواجهة لأن القديم وصل لمتصفحات. بعد التأكد أن
   الكود لا يقرأ العمود النصي، احذفه في migration لاحقة منفصلة:
   `alter table public.companies drop column webhook_secret;`
2. **Google/WhatsApp:** قيم `google_refresh_token` و
   `whatsapp_access_token` يجب أن تصبح `enc:v1:...` بمفتاح
   `SECRET_ENCRYPTION_KEY` خارج قاعدة البيانات. القديم النصي يُقرأ مؤقتًا
   للتوافق، لكن يجب تشفيره أو إعادة الربط وتدوير التوكنات.
3. دوّر أي سر آخر ظهر في الواجهة، وحدّث متغيرات البيئة من `.env.example`
   من غير وضع قيم في Git.

## rollback

لا يوجد rollback تلقائي آمن بعد ترحيل الأسرار أو بدء grants. قبل الإنتاج خذ
snapshot. الرجوع الجزئي الممكن هو استعادة policies/triggers السابقة من
backup موثق وحذف RPCs الجديدة، لكن ذلك يعيد مخاطر تسريب الأسرار وازدواج
النقاط؛ لا تفعل ذلك إلا كإجراء طارئ موثق. الجداول والأعمدة الإضافية يمكن
تركها دون ضرر عادة.

## Employee claim idempotency (2026-12-21)

بعد migration الأمان، طبّق على staging أولًا:
`migrations/20261221000000_employee_claim_idempotency.sql`.
تضيف `pre_claims.client_submission_id` وunique index جزئيًا على
`(company_id, employee_id, client_submission_id)`. إعادة إرسال نفس
المسودة تعيد claim الموجود بدل إنشاء نسخة ثانية. لا تطبقها على
Production إلا في نافذة نشر معتمدة بعد نجاح staging وDraft PR.

## قائمة مراجعة المدير الذكية

`migrations/20261221010000_manager_review_queue.sql` تضيف مرشح AI الضعيف
`candidate_claim_id` منفصلًا عن `matched_claim_id` المؤكد، وحالة معالجة
للتقييمات المشبوهة بلا مطالبة، وسبب قرار وزمن قرار داخل
`transition_claim_status()` و`audit_logs`، وRPCs خادمية فقط لقائمة
P0–P3 والفلاتر والعدادات والقياس. طُبقت على staging وأُعيد تشغيلها
لإثبات idempotency واختُبرت بـ30 حالة موسومة.

**خطوة Production لاحقًا فقط وبموافقة منفصلة:** نسخة احتياطية أخيرة،
تطبيق هذا الملف مرة واحدة على Production، التحقق من الأعمدة والفهارس
وRPCs والعدادات، ثم دمج Draft PR ونشر التطبيق ومراقبة الأخطاء. لا تنشر
كود القائمة قبل migration لأن Server Actions تستدعي RPCs الجديدة.

## لوحة صاحب الشركة والعائد (2026-12-21)

طبّق بالترتيب بعد migrations السابقة:

4. `migrations/20261221020000_owner_roi_dashboard.sql`

- تضيف `currency_code` و`google_last_sync_at/status/error` للشركة،
  و`location_id` للموظف والمطالبة والتقييم الفعلي، وصلاحية
  `can_view_financials` (مفعلة افتراضيًا حفاظًا على وصول المالك الحالي).
- القديم يبقى `location_id = null` ويظهر «غير منسوب»؛ لا backfill تخميني.
  مطالبة جديدة تلتقط فرع الموظف وقت الإنشاء، وتقييم Google يلتقط فرع
  موقعه، والمطابق يرث فرع المطالبة لو لم يوجد فرع مزامنة صريح.
- `owner_roi_dashboard` و`owner_roi_platform` للـ `service_role` فقط.
  التقييم المؤكد بتاريخ التقييم ويتطلب مطالبة مطابقة مرتبطة؛ المكافآت
  من `point_grants` بسعر وقت المنح؛ payroll وExcel من نفس صفوف RPC.
- قبل نشر الكود على Production: نسخة احتياطية أخيرة، تطبيق migration
  مرة واحدة، التحقق من الأعمدة والدوال والصلاحيات والأعداد، ثم الدمج
  والنشر والمراقبة. لا يُنشر كود اللوحة قبل migration.

## ردود AI على التقييمات (2026-12-21)

طبّق بالترتيب بعد migrations السابقة:

8. `migrations/20261221060000_ai_review_replies.sql`

- تضيف رد المالك الحالي وحالته من Google على `actual_reviews`، وإعدادات
  وحدود ردود لكل شركة، وجدولي `review_reply_drafts` و
  `review_reply_events` للمسودات والاعتماد وسجل التدقيق (service-role
  فقط، بلا policies للموظفين أو الشركات الأخرى).
- المسار الوحيد: مسودة عند طلب المدير، تعديل واعتماد صريح، ثم نسخ
  يدوي إلى Google. لا نشر فعلي على Google في هذه المرحلة (بند 11
  بوابة منفصلة لاحقًا بعد ربط فرع موثّق وموافقة صريحة).
- قبل نشر الكود على Production: نسخة احتياطية أخيرة، تطبيق migration
  مرة واحدة، التحقق من الجداول والدوال والصلاحيات والأعداد، ثم الدمج
  والنشر والمراقبة. لا يُنشر كود الردود قبل migration.
