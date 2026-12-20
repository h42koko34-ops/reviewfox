# ReviewFox

منصة متعددة الشركات لتتبّع تقييمات Google ومطابقتها بالموظفين: الموظف يسجّل
مطالبة (pre-claim) قبل/عند خدمة العميل، والنظام يزامن التقييمات من Google
Business ويطابقها (بمساعدة AI مع مراجعة بشرية للحالات الحدّية)، والنقاط
والمكافآت تُحسب من المطالبات المطابقة فقط.

## التشغيل محليًا

```bash
npm ci
cp .env.example .env.local   # املأ القيم — لا ترفع ملفًا حقيقيًا أبدًا
npm run dev
```

الفحوصات: `npm run lint` و`npm run typecheck` و`npm test` و`npm run build`.
CI (`.github/workflows/ci.yml`) يشغّلها كلها بقيم وهمية آمنة.

## البنية

- Next.js 16 (App Router) + React 19 + Tailwind. ملف `proxy.ts` هو بديل
  `middleware.ts` المهجور في Next 16 ويحدّث جلسة Supabase.
- Supabase (Postgres + Auth + Storage). الـ schema والـ RLS والـ RPCs في
  `supabase/migrations/` — **اقرأ `supabase/README.md` قبل أي تطبيق على
  قاعدة حية**؛ الـ schema الحالي لم يكن متاحًا وقت كتابة الـ migration.
- PWA عبر `@ducanh2912/next-pwa`، وهو غير متوافق مع Turbopack: الـ service
  worker لا يُولَّد إلا في بناء webpack صريح
  (`NEXT_PWA_WEBPACK=1 npx next build --webpack`). الصفحات المسجّلة وAPI
  دائمًا `NetworkOnly` ولا تُكاش.
- Capacitor غلاف موقع/PWA فقط؛ لا توجد مشاريع android/ios أصلية في الريبو.

## الأمان (ملخص)

- الهوية تُتحقق سيرفريًا (`getUser`) قبل أي استخدام لعميل service-role،
  وكل استعلام مقيد بشركة المستخدم.
- أسرار الشركات لا تصل للمتصفح: أعمدة صريحة آمنة فقط، توكنات Google/WhatsApp
  مشفرة `enc:v1` بمفتاح خارج قاعدة البيانات (`SECRET_ENCRYPTION_KEY`)،
  وسر الـ webhook محفوظ كـ hash ويُعرض مرة واحدة عند توليده/تجديده.
- انتقالات حالات المطالبة والنقاط ذرّية في قاعدة البيانات
  (`transition_claim_status` + `point_grants`) فلا منح مزدوج.
- حدود معدل موزعة (`check_rate_limit`)، وتوقيع HMAC للـ webhook، وstate
  موقّع قصير العمر لربط Google OAuth.
- رؤوس أمان HTTP في `next.config.ts` (CSP حاليًا Report-Only حتى تدقيق
  السكربتات المضمّنة).

## النشر

أي منصة تدعم Next.js SSR (مثل Vercel). اضبط متغيرات `.env.example` في بيئة
النشر، وطبّق migrations بعد مراجعتها على staging، ودوّر الأسرار القديمة
التي سبق ظهورها في الواجهة (انظر `supabase/README.md`). مهمة مزامنة Google
تعمل كـ cron محمي بـ `CRON_SECRET`.
