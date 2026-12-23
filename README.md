<div dir="rtl">

# اعرف العطل قبل الزبون

متجر صغير حوله منظومة observability: ‏metrics وlogs وtraces مترابطة، وSLO للتصفح والشراء، وأربعة تنبيهات لكل منها runbook. الخطة والقرارات وحالة المراحل في [docs/PLAN.md](docs/PLAN.md).

## المتطلبات

- ‏Windows x64
- Node 24 أو أحدث
- نحو 3GB على القرص، وتنزيل نحو 850MB
- نحو 1.5GB من الذاكرة أثناء التشغيل

## التشغيل

```powershell
npm ci
```

```powershell
npm run setup
```

```powershell
npm run tools
```

```powershell
npm run dev
```

- ‏`setup` ينشئ `.env` بمفاتيح عشوائية. أعد تشغيله بعد كل تحديث للمشروع: يضيف المتغيرات الجديدة فقط ولا يغيّر الموجود.
- `tools` ينزّل Collector وTempo وLoki وPrometheus وAlertmanager وGrafana إلى `.tools/` ويتحقق من SHA-256.
- `dev` يشغّل كل شيء. المتجر على http://127.0.0.1:5173 والـ dashboard على http://127.0.0.1:3300/d/shop

لإيقاف كل شيء اضغط Ctrl+C. لتشغيل كل قسم في terminal مستقل استخدم `npm run dev:obs` و`npm run dev:app`. الـ logs في `.data/logs/`.

## أول trace

1. ضع `FAULT_INJECTION_ENABLED=true` في `.env`، ثم أوقف `npm run dev` وشغّله من جديد.
2. عطّل الدفع من terminal آخر:

   ```powershell
   npm run fault -- error
   ```

3. اشترِ أي شيء من المتجر. سيفشل الدفع ويظهر رقم متابعة، فانسخه.
4. انتظر نحو 16 ثانية، ثم افتح http://127.0.0.1:3300/explore واختر Tempo ثم TraceQL، والصق الرقم وشغّل البحث. سترى الطلب من المتصفح إلى `api` ثم `payments`، والخدمة التي فشل عندها.
5. أصلح الدفع:

   ```powershell
   npm run fault -- none
   ```

نبدأ بطلب فاشل لأن الشراء الناجح يُحفظ له trace مرة من كل 10 فقط. السبب في [لا أجد الـ trace](#لا-أجد-الـ-trace).

## قراءة الـ dashboard

- **الصف الأول** يجيب عن السؤال الأهم: هل خدمنا المستخدمين كما وعدنا؟ الوعد أن تنجح 99.5% من الطلبات في الوقت المحدد خلال 30 يوماً.
- **المتبقي من الـ budget:** كم بقي من الـ 0.5% المسموح بفشلها. تحت الصفر يعني أننا أخلفنا الوعد.
- **الشراء التجريبي:** ‏probe يشتري كل دقيقة، فيكشف التوقف حتى لو لم يكن هناك زبائن.

## إذا ظهر تنبيه

التنبيهات في الصف العلوي من الـ dashboard، وتفاصيلها في http://127.0.0.1:9093. لا تُرسَل إلى أي مكان آخر بعد.

| التنبيه | المعنى | متى تتحرك |
|---|---|---|
| [JourneyFastBurn](docs/runbooks/JourneyFastBurn.md) | جزء كبير من الطلبات يفشل أو يتأخر الآن | فوراً |
| [CheckoutUnavailable](docs/runbooks/CheckoutUnavailable.md) | لا أحد يستطيع الشراء، حتى لو بدا الـ SLO سليماً | فوراً |
| [TelemetryMissing](docs/runbooks/TelemetryMissing.md) | لا نرى شيئاً، فلا نعرف هل يعمل المتجر | فوراً |
| [JourneySlowBurn](docs/runbooks/JourneySlowBurn.md) | مشكلة صغيرة مستمرة منذ أيام | في وقت العمل |

افتح الـ runbook واتبعه من الأعلى. إذا قادك إلى سبب ليس فيه، فأضفه بعد الإصلاح.

## من الـ dashboard إلى سبب العطل

عطّل الدفع كما في [أول trace](#أول-trace)، بـ `error` أو `slow`، واشترِ من المتجر. ثم:

1. اضغط على نقطة من خط `failed`، ثم "افتح طلبات هذه النتيجة".
2. افتح أي trace لترى أين توقف الطلب.
3. اضغط "Related logs" لترى logs الطلب نفسه من الخدمتين.

ويمكنك البدء من لوحة "الأعطال الأخيرة". الـ trace الجديد يظهر بالرقم بعد نحو 16 ثانية، وفي البحث بعد نحو 30.

## لا أجد الـ trace

الـ Collector لا يحتفظ بكل trace:

| الطلب | ما نحتفظ به |
|---|---|
| فشل في أي خدمة | كل الـ traces |
| أبطأ من حده في الـ SLO: ثانية لـ `checkout`، ونصف ثانية لـ `browse_catalog` | كل الـ traces |
| أي طلب آخر، ومنه البطاقة المرفوضة | 10% |

إذا لم تجد trace فالـ logs موجودة دائماً. في Explore اختر Loki والصق رقم المتابعة مكان `TRACE_ID`:

```
{service_name=~"api|payments|probe"} | trace_id="TRACE_ID"
```

القواعد في `tail_sampling` داخل `observability/collector/config.yaml`. إذا زدت أي timeout في الخدمات فزد `decision_wait` معه، وإلا وصل الخطأ بعد اتخاذ القرار وضاع.

## إضافة حقل إلى الـ logs

الـ logger يكتب الحقول المسموحة فقط. أضف الحقل في `packages/telemetry/src/logger.ts` وفي `retain` داخل `observability/collector/config.yaml`. وأي attribute جديد على span يُضاف إلى `redaction/spans` في الملف نفسه.

## الفحوصات

```powershell
npm run check
```

ينفذ typecheck ثم build ثم الـ tests، ومنها فحص إعدادات Collector وTempo وLoki وPrometheus وAlertmanager. شغّله قبل كل push، فالـ CI في `.github/workflows/ci.yml` ينفذ الأمر نفسه.

</div>
