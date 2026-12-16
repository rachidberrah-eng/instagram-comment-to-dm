# Berrah DM — أتمتة «تعليق ← رسالة خاصة» على إنستغرام (بديل ManyChat)

خدمة متعددة المستخدمين (SaaS): كل زبون ينشئ حسابًا، يربط حساب إنستغرام الاحترافي بضغطة زر،
ثم ينشئ أتمتات. عندما يعلّق متابع بكلمة مفتاحية:

1. يرد حسابه علنًا تحت التعليق (اختياري، ردود عشوائية).
2. تصل المتابع رسالة خاصة فيها زر «أرسل لي الرابط».
3. عند الضغط يتحقق النظام من المتابعة عبر Instagram API (`is_user_follow_business`):
   - يتابع ← يُرسل الرابط بزر.
   - لا يتابع ← رسالة «تابعنا ثم اضغط» مع زر «تابعت ✅» يعيد التحقق.
4. يمكن أيضًا تشغيل الأتمتة عندما تُرسل الكلمة في الخاص.

لوحة التحكم: الأتمتات وإحصائياتها، جهات الاتصال، سجل النشاط، استهلاك الخطة، ولوحة إدارة لتغيير خطط الزبائن.

## البنية

| الجزء | المكان |
|---|---|
| الواجهة (صفحة تعريفية، تسجيل، لوحة تحكم، الخصوصية، حذف البيانات) | `public/` على Netlify |
| قاعدة البيانات + تسجيل الدخول + RLS | Supabase — `supabase/migrations/001_init.sql` |
| استقبال أحداث إنستغرام (موقّعة بـ X-Hub-Signature-256) | Edge Function `ig-webhook` |
| ربط حساب إنستغرام (Instagram Login) | Edge Function `ig-oauth` |
| جلب المنشورات / فصل الحساب | Edge Function `ig-api` |
| طلبات الحذف وإلغاء التفويض من Meta | Edge Function `ig-data-deletion` |

رموز الوصول محفوظة في جدول `dm_tokens` بلا أي صلاحية للمتصفح؛ لا تقرؤها إلا الدوال.

## الإعداد

### 1) Supabase
1. نفّذ `supabase/migrations/001_init.sql`.
2. انشر الدوال الأربع؛ `ig-webhook` و`ig-oauth` و`ig-data-deletion` بدون التحقق من JWT (`verify_jwt = false`)،
   و`ig-api` معه.
3. في **Edge Functions → Secrets** أضف:
   - `IG_APP_ID` و`IG_APP_SECRET`: معرف تطبيق Instagram وسرّه (من Meta for Developers → Instagram → API setup with Instagram login).
   - `IG_VERIFY_TOKEN`: أي نص عشوائي تختاره.
   - `APP_URL`: رابط الموقع (الافتراضي: https://rachidberrah-eng.github.io/instagram-comment-to-dm).
4. **Authentication → URL Configuration**: Site URL = رابط الموقع، وأضف `…/app.html` إلى Redirect URLs.
5. اجعل نفسك مديرًا: `update dm_profiles set is_admin = true where email = 'بريدك';`

### 2) الواجهة
املأ `public/config.js` (رابط Supabase والمفتاح العام publishable، وبريد التواصل) ثم انشر مجلد `public` على Netlify.

### 3) تطبيق Meta
1. developers.facebook.com → تطبيق من نوع **Business** → أضف منتج **Instagram** → **API setup with Instagram login**.
2. **Webhooks**: Callback URL = `https://<project>.supabase.co/functions/v1/ig-webhook`، Verify token = `IG_VERIFY_TOKEN`،
   واشترك في `comments` و`messages` و`messaging_postbacks`.
3. **Business login settings**: OAuth redirect URI = `https://<project>.supabase.co/functions/v1/ig-oauth`.
4. **Deauthorize callback** = `…/ig-data-deletion?type=deauth`، و**Data deletion request** = `…/ig-data-deletion`.
5. Privacy policy URL = `https://<site>/privacy.html`، Terms = `…/terms.html`.

### 4) قبل البيع: مراجعة Meta (App Review)
في وضع التطوير تعمل الخدمة فقط مع الحسابات المضافة كـ **Instagram Testers** في أدوار التطبيق.
لكي يستعملها أي زبون:
- **Business Verification** للنشاط التجاري.
- طلب **Advanced Access** لـ `instagram_business_basic` و`instagram_business_manage_messages` و`instagram_business_manage_comments`،
  مع فيديو يشرح كل صلاحية داخل اللوحة.
- تحويل التطبيق إلى **Live**.

## الخطط
في الجدول `dm_plans`: مجاني (100 جهة اتصال شهريًا، 3 أتمتات)، احترافي، أعمال. الأسعار بالدينار قابلة للتعديل.
يفعّل المدير خطة الزبون من تبويب «الإدارة» بعد تأكيد الدفع (مع تاريخ الانتهاء؛ بعده يعود الحساب للمجاني تلقائيًا).

## حدود إنستغرام المهمة
- رسالة خاصة واحدة لكل تعليق، خلال 7 أيام من التعليق.
- بعد ضغط المتابع على زر تُفتح نافذة 24 ساعة للمراسلة.
- لا تُرسل الرسائل للتعليقات القديمة التي كُتبت قبل تفعيل الأتمتة إن تجاوزت المهلة.
