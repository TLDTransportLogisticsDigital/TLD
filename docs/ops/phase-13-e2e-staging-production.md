# فاز ۱۳ — آزمون سرتاسری و محیط‌های staging/production

## آنچه در این فاز بسته می‌شود

- آزمون E2E (یک پوشش end-to-end از جریان اصلی پلتفرم)
- محیط staging (انتشار خودکار روی PR، بدون SMS واقعی)
- محیط production (انتشار روی main، با SMS واقعی)

## ۱. اجرای محلی E2E

```powershell
# کپی مقادیر از a-tld.local.env
source ../a-tld.local.env   # Linux/Mac
# ویندوز: لود دستی متغیرها در PowerShell

# فعال‌سازی
$TLD_E2E = '1'
$INTEGRATIONS_MODE = 'sandbox'

npm run test:e2e
```

یا مستقیم:

```powershell
$env:TLD_E2E='1'
$env:SUPABASE_URL='<project-url>'
$env:SUPABASE_ANON_KEY='<anon-key>'
$env:SUPABASE_SERVICE_ROLE_KEY='<service-role-key>'
npm run test:e2e
```

**پیش‌نیازها:**
- دیتابیس Supabase خالی باشد (E2E قبل از اجرا بررسی می‌کند)
- `INTEGRATIONS_MODE=sandbox` → OTP بدون SMS واقعی استفاده می‌شود
- ۲–۵ دقیقه اجرا

### نتیجهٔ اجرا روی پروژهٔ `tumdilfrsrhpywzfidoi` (۲۶ دسامبر ۲۰۲۶)

- ۱۲ از ۱۲ تست سبز (`npm run test:e2e`, exit 0).
- پاک‌سازی درست کار می‌کند: بعد از اجرا همهٔ جدول‌ها دوباره ۰ ردیف هستند.
- **نکتهٔ شبکهٔ محلی:** Node روی این ویندوز فقط با `NODE_USE_ENV_PROXY=1` از پروکسی سیستم به Supabase می‌رسد؛ در CI مقدار لازم نیست.
- کشف همین اجرا یک باگ واقعی بود: `tld_vehicle_freight_ineligibility_reason` (#13) برای خودروی واجد شرایط هم `vehicle_not_found` برمی‌گرداند و `GET /api/loads/matching` را همیشه ۴۲۲ می‌کرد؛ با Migration #40 رفع شد.

## ۲. CI/CD — GitHub Actions

فایل `.github/workflows/e2e.yml` موجود است:

| Trigger | زمان |
|---------|------|
| push به `main` | بلافاصله پس از monorepo-validate |
| PR به `main` | قبل از merge |
| `workflow_dispatch` | دستی از تب Actions |

**متغیرهای لازم در GitHub repo Settings → Secrets:**

| Secret | توضیح |
|--------|--------|
| `E2E_SUPABASE_URL` | پروژه Supabase برای staging یا مستقل |
| `E2E_SUPABASE_ANON_KEY` | anon key آن پروژه |
| `E2E_SUPABASE_SERVICE_ROLE_KEY` | service_role key آن پروژه |

> ⚠️ **هرگز secrets پروژه production را اینجا نگذارید.** یک پروژه Supabase جداگانه (staging) برای E2E CI توصیه می‌شود.

> **وضعیت (۲۹ دسامبر ۲۰۲۶):** پروژهٔ staging جداگانه در اکانت مستقل ساخته شد: `tld-staging` با ref `cjhfyphwzvwlgnebutsa` (سازمان `TLDLogistics_mvp`، منطقه `eu-central-1`). هر ۴۰ Migration و `seed.sql` روی آن اعمال شده است. Secrets سه‌گانهٔ بالا به همین پروژه اشاره می‌کنند و E2E روی CI (`e2e-platform`، اجرای دستی `workflow_dispatch`) سبز است. ریپوی کد به `TLDTransportLogisticsDigital/TLD` منتقل شده و workflowها روی آن اجرا می‌شوند.

## ۳. محیط staging

| سرویس | آدرس staging | توضیح |
|--------|-------------|--------|
| API | `tld-api-staging.vercel.app` | Vercel preview deployment |
| Admin | preview URL از PR | لینک در PR comment |
| Database | پروژه Supabase staging | همان migrations production |

**تنظیم در Vercel:**

```powershell
# نصب Vercel CLI
npm i -g vercel

# پیکربندی محیط staging
cd apps/api
vercel env add SUPABASE_URL          # staging project URL
vercel env add SUPABASE_ANON_KEY
vercel env add SUPABASE_SERVICE_ROLE_KEY
vercel env add SMS_PROVIDER_TOKEN
vercel env add SEND_SMS_HOOK_SECRET
vercel env add INTEGRATIONS_MODE    # sandbox
vercel env add OUTBOX_WORKER_ENABLED # false (worker جدا)
```

**وضعیت envهای preview روی `tld-api` (۲۹ دسامبر ۲۰۲۶):** `SUPABASE_URL`، `SUPABASE_ANON_KEY`، `SUPABASE_SERVICE_ROLE_KEY` (sensitive) و `INTEGRATIONS_MODE=sandbox` و `OUTBOX_WORKER_ENABLED=false` به‌صورت `preview` تنظیم شده‌اند و به پروژهٔ staging (`cjhfyphwzvwlgnebutsa`) اشاره می‌کنند. `SMS_PROVIDER_TOKEN` و `SEND_SMS_HOOK_SECRET` برای staging عمداً تنظیم نشده‌اند تا SMS واقعی فرستاده نشود (hook بدون آن 503 برمی‌گرداند).

**پروموشن migration به staging:**
```powershell
npx supabase db push --project-ref <STAGING_PROJECT_REF> --no-verify-yaml
```
اگر CLI در دسترس نبود، هر ۴۰ فایل `supabase/migrations/*.sql` به ترتیب نام‌فایل و سپس `supabase/seed/seed.sql` را از طریق اتصال Postgres (pooler پورت 6543) اجرا کنید.

## ۴. محیط production

| سرویس | آدرس | توضیح |
|--------|------|--------|
| API | `tld-api.vercel.app` | Vercel production |
| Admin | `admin-nu-cyan-14.vercel.app` |
| Database | پروژه Supabase production | ۴۰ Migration (#1–#40) |

**تنظیم در Vercel:**
```powershell
vercel env add SUPABASE_URL          --production
vercel env add SUPABASE_ANON_KEY    --production
vercel env add SUPABASE_SERVICE_ROLE_KEY --production
vercel env add SMS_PROVIDER_TOKEN   --production   # s.api.ir token
vercel env add SEND_SMS_HOOK_SECRET  --production
vercel env add INTEGRATIONS_MODE     --production  # production
vercel env add OUTBOX_WORKER_ENABLED --production  # false
```

**پروموشن migration به production:**
فقط دستی پس از تست در staging:
```powershell
npx supabase db push --project-ref <PRODUCTION_PROJECT_REF> --verified
```

## ۵. Outbox Worker (همیشه‌روشن)

Worker صف Outbox باید در یک سرویس جدا از Vercel اجرا شود (Vercel serverless است):

```powershell
# گزینه ۱: Render (روش توصیه‌شده)
# push به repo → Render Blueprint → سرویس `tld-outbox` آماده می‌شود

# گزینه ۲: Docker محلی
docker build -f Dockerfile.outbox -t tld-outbox .
docker run -d --restart unless-stopped --name tld-outbox \
  --env-file ../a-tld.local.env \
  -e OUTBOX_WORKER_ENABLED=true \
  tld-outbox
```

## ۶. نقشه راه بسته‌شدن فاز ۱۳

- [x] GitHub Secrets برای E2E CI تنظیم شود (نام‌ها: E2E_SUPABASE_URL، E2E_SUPABASE_ANON_KEY، E2E_SUPABASE_SERVICE_ROLE_KEY)
- [x] پروژه Supabase staging ساخته شود: `tld-staging` / `cjhfyphwzvwlgnebutsa` (۲۹ دسامبر ۲۰۲۶، ۴۰ Migration + seed)
- [x] E2E روی CI سبز شود (run 52074786867 روی a3540a5؛ و روی ریپوی جدید `TLDTransportLogisticsDigital/TLD`: run 52466426841 با `workflow_dispatch` پس از تنظیم secrets)
- [x] Vercel staging env vars تنظیم شود (preview روی `tld-api`: Supabase سه‌گانه + `INTEGRATIONS_MODE=sandbox` + `OUTBOX_WORKER_ENABLED=false`)
- [x] Worker Outbox روی staging اجرا شد: worker با envهای staging (`cjhfyphwzvwlgnebutsa`) به‌صورت محلی روی این ماشین در حال اجراست و هر ۵ ثانیه tick می‌زند. یک باگ real هم در همین مسیر پیدا و رفع شد: تایمر worker با `unref()` شده بود و پروسه چند میلی‌ثانیه بعد از start با کد ۱۳ («unsettled top-level await») می‌مرد؛ رفع شد و تست رگرسیون دارد. برای میزبانی همیشه‌روشن ابری (Render blueprint `render.yaml` یا Docker `Dockerfile.outbox`) هنوز حساب Render/Docker daemon در دسترس نیست.
- [ ] PR به main → production deploy → تأیید نهایی
- [ ] اتصال ریپوی `TLDTransportLogisticsDigital/TLD` به Vercel (برای preview deploy خودکار روی PR): نصب‌های GitHub روی Vercel فقط حساب قدیمی `arkinrohani66` را می‌بینند و حساب `TLDTransportLogisticsDigital` هنوز به Vercel وصل نیست؛ باید از داشبورد Vercel (Account Settings → Git → Connect GitHub) حساب جدید اضافه شود.
- [x] رفع خطای build پروژه‌های Vercel در clone تازه: `apps/api` و `apps/admin` در Vercel با Root Directory خودِ اپ build می‌شوند و `@tld/contracts` در clone تازه `dist/` نداشت (TS2307). اسکریپت build هر دو اپ حالا اول `npm run build --workspace @tld/contracts` را اجرا می‌کند (کامیت‌های 29af414 و b57082f).
- [x] رفع کرش تصادفی CI در تست‌های PGlite/WASM: گاهی تست DB با `Check failed: jit_page_->allocations_.erase(addr) == 1` (کرش V8 در GC کد wasm) می‌افتاد و `monorepo-validate` را قرمز می‌کرد. اسکریپت `test:db` حالا با `node --no-wasm-code-gc --import tsx --test ...` اجرا می‌شود (کامیت f8a647f) و `node --test` این فلگ را به پروسه‌های فرزند هم منتقل می‌کند.
