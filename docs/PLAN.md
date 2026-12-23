# اعرف العطل قبل الزبون: خطة المشروع

**الحالة:** المراحل من 1 إلى 4 مكتملة. المرحلة 5 بانتظار الموافقة على البدء.
**آخر تحديث:** 2026-12-22

| المرحلة | الحالة |
|---|---|
| 1. Trace واحد من المتصفح إلى Grafana | مكتملة |
| 2. Logs وmetrics مترابطة مع الـ trace | مكتملة |
| 3. SLO وprobe | مكتملة |
| 4. التنبيهات والـ runbooks | مكتملة |
| 5. Tail sampling وضبط التكلفة | لم تبدأ |
| 6. CI وREADME وتجربة من الصفر | لم تبدأ |

هذه الجلسة: المراحل من 1 إلى 4.

---

## 1. المتطلبات

### ما نبنيه
متجر صغير فيه مساران للمستخدم، وحوله منظومة observability تجيب بالترتيب عن ثلاثة أسئلة:

1. هل يتأثر المستخدم الآن؟ يجيب عنه الـ SLO والتنبيه.
2. أين المشكلة؟ يجيب عنه الـ trace.
3. لماذا حدثت؟ تجيب عنه الـ logs المرتبطة بالـ trace نفسه.

### داخل النطاق
- تتبع الطلب من المتصفح حتى قاعدة البيانات وخدمة الدفع عبر OpenTelemetry.
- SLO لمساري `checkout` و`browse_catalog`.
- أربعة تنبيهات على الأثر، ولكل منها runbook.

### خارج النطاق
القسم 9 فيه اقتراحات لا تُنفَّذ قبل موافقتك.

### قيود البيئة
- Windows 11 بلا Docker ولا WSL، وNode 24.
- الذاكرة 8GB، والحر منها وقت الفحص 1.6GB.
- Port 3000 مشغول ببرنامج آخر، لذلك تعمل Grafana على 3300.

---

## 2. المعمارية

```mermaid
flowchart LR
  subgraph Browser["المتصفح (غير موثوق)"]
    WEB["web: React + OTel"]
  end

  subgraph App["التطبيق"]
    API["api: Fastify"]
    PAY["payments: Fastify"]
    DB[("SQLite")]
    PROBE["probe: checkout كل دقيقة"]
  end

  subgraph Pipeline["OTel Collector"]
    COL["استقبال، حجب، sampling"]
  end

  subgraph Storage["التخزين"]
    PROM["Prometheus: metrics"]
    TEMPO["Tempo: traces"]
    LOKI["Loki: logs"]
  end

  WEB -->|"HTTP + traceparent"| API
  API -->|"HTTP + traceparent"| PAY
  API --> DB
  PROBE -->|"HTTP"| API

  WEB -.->|"OTLP traces"| COL
  API -.->|"OTLP traces, metrics"| COL
  PAY -.->|"OTLP traces, metrics"| COL
  PROBE -.->|"OTLP traces, metrics"| COL
  API -.->|"ملفات JSON logs"| COL
  PAY -.->|"ملفات JSON logs"| COL
  PROBE -.->|"ملفات JSON logs"| COL

  COL --> PROM
  COL --> TEMPO
  COL --> LOKI

  PROM -->|"rules"| AM["Alertmanager"]
  PROM --> GRAF["Grafana"]
  TEMPO --> GRAF
  LOKI --> GRAF
```

الخطوط المتصلة هي مسار طلب المستخدم وعرض البيانات، والمتقطعة هي telemetry. إذا تعطل الـ Collector يستمر المتجر في العمل، لأن الإرسال غير متزامن ولا ينتظره أي طلب.

### رحلة طلب checkout

```mermaid
sequenceDiagram
  participant W as web
  participant A as api
  participant D as SQLite
  participant P as payments
  W->>A: POST /api/checkout + traceparent
  A->>A: schema validation
  A->>D: قراءة الأسعار وإنشاء order بحالة pending
  A->>P: POST /charges + traceparent (timeout 3s)
  alt نجح أو رُفضت البطاقة
    P-->>A: approved أو declined
    A->>D: تحديث حالة الـ order
    A-->>W: 201 أو 402
  else خطأ أو timeout
    A->>D: الحالة payment_unknown
    A-->>W: 502 أو 504 + trace_id
  end
```

### هيكل المجلدات

```
apps/web          الواجهة
apps/api          الخدمة العامة
apps/payments     خدمة دفع وهمية يمكن تعطيلها عمداً
apps/probe        checkout تجريبي كل دقيقة
packages/telemetry  إعداد OTel والـ logger، تستخدمه الخدمات الثلاث
observability/    إعدادات Collector وTempo وLoki وPrometheus وAlertmanager وGrafana
scripts/          تنزيل الأدوات وتشغيل المنظومة
docs/runbooks/    ملف لكل تنبيه
```

---

## 3. عقد الـ API

| Endpoint | الاستجابات |
|---|---|
| `GET /api/products` | `200` قائمة المنتجات |
| `POST /api/checkout` | `201` تم الدفع، `400` طلب غير صالح، `402` رُفضت البطاقة، `502` عطل في الدفع، `504` انتهت مهلة الدفع |
| `POST /charges` (داخلي) | `200` مع `approved` أو `declined` |
| أي endpoint | `404` مسار غير موجود، `500` خطأ غير متوقع بلا تفاصيل داخلية |
| `PUT /__faults` (داخلي) | تفعيل عطل متعمد: `none` أو `error` أو `slow` |

جسم طلب checkout:

```json
{ "items": [{ "product_id": "p1", "quantity": 2 }], "payment_token": "tok_ok" }
```

شكل موحّد لكل الأخطاء:

```json
{ "error_code": "payment_timeout", "message": "...", "trace_id": "..." }
```

- **السعر لا يأتي من المتصفح أبداً.** ‏`api` يقرؤه من قاعدة البيانات، لأن أي قيمة من المتصفح يمكن تغييرها.
- **`trace_id` يظهر للمستخدم** كرقم مرجعي، فتتحول الشكوى مباشرة إلى trace. هو معرّف عشوائي لا يكشف بيانات.

---

## 4. الصلاحيات وحدود الثقة

النسخة الأولى بلا حسابات مستخدمين، فلا نجمع أسماء ولا إيميلات. الحدود التي نحميها:

| الحد | الخطر | الحماية |
|---|---|---|
| المتصفح إلى `api` | بيانات غير صالحة أو أسعار مزورة | schema validation، والسعر من السيرفر |
| المتصفح إلى الـ Collector | أي شخص يستطيع إرسال telemetry مزيف | receiver منفصل للمتصفح يقبل traces فقط بحجم محدود، ولا يدخل في حساب الـ SLI |
| `traceparent` من المتصفح | قد يطلب عدم تسجيل الطلب فيخفي خطأ | `api` يتجاهل sampled flag القادم من الخارج (القرار 8) |
| `api` إلى `payments` | استدعاء الدفع مباشرة | يستمع على `127.0.0.1` فقط، مع `PAYMENTS_API_KEY` |
| `PUT /__faults` | تعطيل النظام من الخارج | مغلق افتراضياً ويعيد `404`، ويحتاج متغير بيئة ومفتاحاً |
| `probe` إلى `api` | مستخدم ينتحل صفة الـ probe ليخرج من الإحصاءات | `PROBE_KEY`. بمفتاح خاطئ يُعامَل الطلب كطلب مستخدم عادي ويُحسب |

كل المفاتيح في `.env` خارج git، مع `.env.example` بلا قيم حقيقية. وكل أدوات المراقبة تستمع على `127.0.0.1` فقط.

---

## 5. الـ data model

### قاعدة البيانات

```mermaid
erDiagram
  products ||--o{ order_items : "in"
  orders ||--|{ order_items : "has"
  products {
    text id PK
    text name
    int price_cents
  }
  orders {
    text id PK
    text status
    int total_cents
    int synthetic
    text created_at
    text updated_at
  }
  order_items {
    text order_id FK
    text product_id FK
    int quantity
    int unit_price_cents
  }
```

- `status`: واحدة من `pending` و`paid` و`declined` و`payment_unknown`.
- `payment_unknown` حالة صريحة لأن الـ timeout لا يعني أن الدفع فشل، بل يعني أننا لا نعرف.
- `synthetic` يميز طلبات الـ probe عن طلبات المستخدمين.

### الـ telemetry

**Metric الأساسي:** ‏histogram باسم `journey.duration` بالثواني، يُسجَّل في `api`.

| Label | القيم |
|---|---|
| `journey` | `checkout`، `browse_catalog` |
| `outcome` | `success`، `declined`، `rejected`، `failed` |
| `synthetic` | `true`، `false` |

الـ buckets: ‏0.05 و0.1 و0.25 و0.5 و1 و2.5 و5 و10. وجود حد عند 0.5 وعند 1 ضروري، لأن Prometheus لا يحسب بدقة إلا عند حدود الـ buckets. الحد الأقصى 176 time series لكل instance، وهو رقم ثابت لا يكبر مع عدد المستخدمين.

**Metric الـ probe:** ‏gauge باسم `probe.success`، قيمته 1 إذا نجح آخر شراء تجريبي و0 إذا فشل. يُرسَل كل 10 ثوانٍ حتى بين عمليات الشراء، فاختفاؤه يعني أن الـ probe نفسه توقف.

**من غادر قبل الرد:** إذا انتظر أكثر من حد المسار (ثانية أو نصف ثانية) يُسجَّل `failed` مع `error_code=user_gave_up`. وإذا غادر قبل ذلك فلا يُسجَّل، لأننا لا نعرف هل كنا سننجح.

**حقول الـ logs المسموحة:** ‏`time`، `level`، `service`، `event`، `trace_id`، `span_id`، `order_id`، `journey`، `outcome`، `synthetic`، `error_code`، `error_type`، `error_stack`، `duration_ms`، `http_status`، `route`. الـ `error_stack` فيه أسماء الملفات والأسطر فقط، بلا نص رسالة الخطأ، لأن الرسالة قد تقتبس ما كتبه المستخدم.

**حقول الـ spans:** ‏allowlist أيضاً، في الـ Collector، لأن المكتبات تضيف حقولاً من نفسها وقد تزيدها أي ترقية.

**مدة الاحتفاظ:** ‏metrics ‏35 يوماً لأن الـ SLO يحتاج 30، وlogs ‏7 أيام، وtraces ‏3 أيام.

---

## 6. الـ SLI والـ SLO

> SLI = الطلبات الجيدة ÷ الطلبات الصالحة

| المسار | الطلب الجيد | الهدف خلال 30 يوماً | الـ error budget |
|---|---|---|---|
| `checkout` | نتيجته `success` أو `declined` خلال ثانية | 99.5% | 0.5% من الطلبات، ما يعادل 3.6 ساعات توقف كامل |
| `browse_catalog` | نتيجته `success` خلال نصف ثانية | 99.5% | مثله |

- `rejected` (خطأ `400`) خارج الحساب، لأنه خطأ في الطلب لا في النظام.
- `declined` يُحسب جيداً، لأن النظام أدى عمله. **الثغرة:** إذا رفضت خدمة الدفع كل البطاقات بسبب عطل فيها فلن يراها هذا الـ SLI. نعرض نسبة الرفض في الـ dashboard دون تنبيه.
- طلبات الـ probe خارج الحساب، ولها تنبيه خاص بها.
- القواعد في `observability/prometheus/slo.rules.yaml`، وكل حساب فيها له مثال محسوب يدوياً في الملف المجاور له.
- **ما لا يراه الـ SLO:** إذا توقف `api` كلياً فلا أحد يسجل الطلبات المرفوضة، فيبقى الـ budget كما هو. في التجربة رُفض 88 طلباً ولم يُحسب منها شيء. هذه وظيفة الـ probe، والبديل في القسم 9.
- إضافة `browse_catalog` جاءت لأن نطاقك يقول "أهم مسارات المستخدم". الحد نصف ثانية اقتراح مني قابل للتغيير.

---

## 7. التنبيهات

| التنبيه | الشرط | النوع |
|---|---|---|
| `JourneyFastBurn` | burn rate فوق 14.4 خلال 1h و5m، أو فوق 6 خلال 6h و30m | page |
| `JourneySlowBurn` | burn rate فوق 1 خلال 3d و6h | ticket |
| `CheckoutUnavailable` | فشل كل شراء تجريبي منذ 3 دقائق | page |
| `TelemetryMissing` | لم تصل بيانات من الـ probe منذ 5 دقائق | page |

- **Burn rate** هو سرعة استهلاك الـ error budget. القيمة 1 تستهلكه بالضبط في 30 يوماً، و14.4 تستهلك 2% منه في ساعة. مع هدف 99.5% يعني ذلك نسبة أخطاء فوق 7.2%.
- **لماذا نافذتان لكل شرط؟** الطويلة تتجاهل القفزات العابرة، والقصيرة تطفئ التنبيه بسرعة بعد الإصلاح.
- **حد أدنى للأحداث:** لا يعمل تنبيه الـ burn إلا مع 5 طلبات سيئة على الأقل، وإلا أيقظك فشل طلب واحد في ليلة هادئة.
- **عطل واحد، تنبيه واحد:** إذا عمل `JourneyFastBurn` يكتم Alertmanager تنبيه `JourneySlowBurn` للمسار نفسه.
- **لا تنبيه على CPU أو الذاكرة.** هذه أسباب محتملة، ومكانها الـ dashboard والـ runbook.

كل runbook يجيب عن: ما الأثر على المستخدم؟ كيف أتأكد خلال دقيقتين؟ ما الأسباب المرجحة وكيف أميز بينها؟ كيف أخفف الضرر الآن؟ متى أصعّد؟

**حد معروف:** إذا تعطل الجهاز كله أو Prometheus نفسه فلن يصل أي تنبيه. الحل خدمة خارجية، وهي في القسم 9.

---

## 8. القرارات وأسبابها

### قرارات اعتمدتها أنت

| # | القرار | البديل | السبب | متى نعيد النظر |
|---|---|---|---|---|
| 1 | متجر صغير نبنيه هنا | مشروع قائم عندك | نعطّله عمداً ونثبت أن التنبيه يعمل | عند نقل الطريقة إلى مشروع حقيقي |
| 2 | Windows binaries داخل `.tools/` | WSL2 وDocker | بلا admin، وأخف على 8GB | عند توفر Docker |
| 3 | SLI من السيرفر مع probe | SLI من المتصفح | مستقر، والـ probe يغطي توقف السيرفر | إذا ظهرت أعطال لا يراها إلا المتصفح |
| 4 | Tail sampling في الـ Collector | Head sampling | يحتفظ بكل خطأ وكل طلب بطيء | عند تعدد الـ Collectors، لأن كل spans الـ trace يجب أن تصل إلى instance واحد |
| 5 | Allowlist للـ logs مع denylist في الـ Collector | Denylist فقط | الخطأ فيه معلومة ناقصة لا تسريب | لا ينطبق |

### قرارات ظهرت أثناء التحقق، واعتُمدت مع الخطة

**6. كيف ننتقل من metric إلى trace؟**
- أ. Exemplars: الوسيلة المعتادة، لكن دعمها في OTel JS SDK ما زال في pull requests مفتوحة.
- ب. رابط في Grafana يفتح بحث TraceQL عن الطلبات الفاشلة في المسار والوقت نفسيهما.
- **التوصية: ب.** بديل ثالث هو `spanmetrics` connector، لكنه alpha ويضيف مصدراً ثانياً للأرقام.
- **قياس من المرحلة 1:** الـ trace الجديد يظهر في البحث بعد نحو 30 ثانية، ويُجلب بالـ ID بعد نحو 5. هذا مقبول، لأن التنبيه نفسه يحتاج دقائق.

**7. كيف تصل الـ logs إلى الـ Collector؟**
- أ. OTel Logs SDK من التطبيق مباشرة: مسار واحد لكل شيء، ولا ملفات نديرها.
- ب. pino يكتب JSON، والـ Collector يقرأ الملفات.
- **التوصية: ب.** إذا تعطل الـ Collector تبقى الـ logs على القرص، وهو النمط الشائع في Kubernetes أيضاً.
- **تصحيح:** ذكرتُ عند الموافقة أن الخيار أ ما زال Development في JavaScript. هذا قديم: الـ logs أصبحت stable في SDK 3.0 (أكتوبر 2026)، وصفحة opentelemetry.io لم تُحدَّث. الـ OTLP exporter وحده ما زال بإصدار 0.x. بقيت التوصية ب، لكن سببها الآن بقاء الـ logs عند تعطل الـ Collector فقط.
- **اعتُمد الخيار ب**، وأثبتته تجربة المرحلة 2.

**8. هل يحترم `api` قرار الـ sampling القادم من المتصفح؟**
- أ. `ParentBased`: وهو الافتراضي. لكن أي client يرسل sampled=0 يخفي أخطاءه عنا.
- ب. `AlwaysOn` في كل الخدمات، والقرار للـ Collector وحده.
- **التوصية: ب.** قرار التكلفة يبقى في مكان واحد تحت سيطرتنا.

**9. من أين يأتي رقم الـ SLI؟**
- أ. Metrics جاهزة من HTTP instrumentation: بلا كود، لكنها ترى status code فقط ولا تميز معنى النتيجة.
- ب. Metric خاص بنا باسم `journey.duration`.
- **التوصية: ب.** سطور قليلة، وتعريف "الجيد" يصبح ظاهراً في الكود وقابلاً للاختبار.

### اختيارات تقنية

| الاختيار | السبب |
|---|---|
| TypeScript يشغّله Node 24 مباشرة | لا build للخدمات، ونكتفي بـ `tsc --noEmit` للفحص |
| npm workspaces | npm موجود، ولا حاجة لأداة إضافية |
| `node:sqlite` المدمج | بلا تثبيت. حالته Release candidate في Node 24، وهو كافٍ هنا وليس توصية لـ production |
| TypeScript 6.0.3 لا 7 | `tsc` 7 يتعطل على Windows إذا تجاوز طول مسار ملفاته 248 حرفاً، كما حدث هنا |
| OTel JS SDK 3.x | يتطلبه `@fastify/otel`، و`sdk-trace-web` القديم أصبح deprecated |
| Span يدوي في الواجهة بدل `instrumentation-fetch` | الحزمة في طريقها إلى الإلغاء، وكل الطلبات تمر من دالة واحدة |
| تعطيل resource detectors الافتراضية | تستطيع نشر اسم مستخدم النظام وسطر الأوامر |
| `otelcol-contrib` | نسخة `otelcol` الأساسية لا تحتوي tail sampling |
| ‏`created-timestamp-zero-ingestion` في Prometheus | بدونه يبدأ كل series جديد من أول قيمة تصله، فلا يرى `increase()` أول دفعة أعطال. الـ flag تجريبي، فنعيد فحصه عند كل ترقية |

---

## 9. اقتراحات خارج النطاق

لن أنفذ أياً منها قبل موافقتك:

1. **قناة تنبيه حقيقية** مثل Slack أو الإيميل. في النسخة الأولى يظهر التنبيه في واجهة Alertmanager فقط. هذا أهم اقتراح، لأن التنبيه الذي لا يصل إلى أحد لا يحقق هدف المشروع.
2. **Dead man's switch خارجي** ينبهك إذا سكتت منظومة المراقبة كلها.
3. **Idempotency key** في checkout لمنع الدفع مرتين عند إعادة المحاولة.
4. **نسخة Docker Compose** من المنظومة.
5. **Web Vitals** من المتصفح.
6. **نقل الطريقة** إلى مشروع قائم عندك.
7. **قياس الـ SLI من أمام `api`**، أي من load balancer أو reverse proxy، ليُحسب التوقف الكامل من الـ budget. هذا هو المعتاد في production، لكنه يضيف خدمة جديدة هنا.

---

## 10. المراحل

كل مرحلة تنتهي بفحوصات خضراء، ودليل معروض، وcommit، وتحديث لهذا الملف.

### المرحلة 1: Trace واحد من المتصفح إلى Grafana
- `git init`، والـ workspaces، و`web` و`api` و`payments`.
- سكربت ينزّل الأدوات بإصدارات ثابتة ويتحقق من SHA-256.
- Collector وTempo وGrafana.

**معيار النجاح:**
- الضغط على زر الشراء ينتج trace واحداً في Grafana فيه spans من `web` و`api` وSQLite و`payments`.
- Tests لنتائج checkout الخمس: `201` و`400` و`402` و`502` و`504`.
- إيقاف الـ Collector لا يوقف الشراء.
- قياس ذاكرة كل أداة. إذا بقي أقل من 500MB حرة نتوقف ونراجع القرار 2.

**النتيجة (2026-12-22):**

| المعيار | الدليل |
|---|---|
| Trace واحد متصل | 9 spans من `web` و`api` و`payments` وSQLite، لحالات `201` و`502` و`504` من المتصفح |
| Tests | 17 من 17. منها test يشغّل الخدمتين فعلياً ويتحقق أن كل span يعود إلى span المتصفح حتى مع sampled=0 |
| إيقاف الـ Collector | 40 من 40 طلباً ناجحاً، والـ median ‏34ms مقابل 33ms قبل الإيقاف |
| الذاكرة | المنظومة 888MB مع المتجر، وبقي 1158MB حرة |

**ما كشفته المرحلة:**
- الـ query string يُخزَّن كاملاً في `url.query`، وعنوان IP في `client.address`. يُعالجان في المرحلة 2.
- مثال حي على `payment_unknown`: توقف `api` عن الانتظار بعد 3 ثوانٍ، وأكمل `payments` العملية بعد 5 وأعاد `200`.
- متغيرات `.env` يجب ألا تصل إلى أدوات المراقبة. حين وصلت، صار Tempo يتتبع نفسه في حلقة.

**لم يُختبر:** التشغيل على جهاز آخر أو في مجلد جديد (المرحلة 6)، والواجهة على شاشة هاتف، وأي ضغط حقيقي.

### المرحلة 2: Logs وmetrics مترابطة مع الـ trace
- Logger بـ allowlist، وdenylist في الـ Collector.
- Prometheus وLoki، و`journey.duration`، وdashboard واحد.

**معيار النجاح:**
- الانتقال في Grafana من metric إلى trace، ومن trace إلى logs، ومن log إلى trace.
- Test يرسل قيماً حساسة مزيفة ويثبت أنها لا تظهر في Loki ولا في Tempo، ومنها قيمة داخل query string.
- حذف `url.query` و`client.address` من الـ traces.

**النتيجة (2026-12-22):**

| المعيار | الدليل |
|---|---|
| الروابط الثلاثة | جُرّبت في Grafana: metric ثم trace، وtrace ثم logs الخدمتين، وlog ثم trace |
| القيم الحساسة | Test يشغّل الـ Collector الحقيقي بإعداداته ويزرع القيم في الـ query والـ headers والـ body وtelemetry المتصفح وملف الـ log. وعلى المنظومة الحية: لا أثر لها في 620 سطراً في Loki و394 trace في Tempo |
| تطابق الأرقام | 246 عملية checkout: ما رآه العميل يساوي الـ metric والـ logs والـ traces في كل نتيجة |
| إيقاف الـ Collector | 30 من 30 شراء ناجح، ووصلت الـ 60 سطراً بعد عودته بلا فقد ولا تكرار |
| Tests | 42 من 42 في نحو 11 ثانية |
| الذاكرة | المنظومة 1069MB مع المتجر، وبقي 759MB حرة |

**ما كشفته المرحلة:**
- حذف `url.query` وحده لا يكفي: `@fastify/otel` يضع الـ query string داخل `url.path` أيضاً. لذلك صارت حقول الـ spans بـ allowlist.
- الـ dashboard عرض نسبة رفض 67.5% بينما الصحيح 58.4%، لأن أول دفعة من كل series لم تُحسب. كان هذا سيُسكت تنبيهات المرحلة 4 عن أول أعطال بعد إعادة التشغيل.
- قاعدة حجب أرقام البطاقات كانت تخفي رقم طلب سليماً من كل 2326 تقريباً، فصارت أدق.
- Windows لا يشغّل برنامجاً يتجاوز طول مساره نحو 260 حرفاً، فاختصرنا مسار Prometheus.

**حدود معروفة:**
- ما يطبعه Node عند انهيار الخدمة يبقى في الملف المحلي ولا يصل إلى Loki، لأنه قد يقتبس بيانات المستخدم. انهيار الخدمة نفسه يكشفه الـ probe في المرحلتين 3 و4.
- ملفات الـ logs المحلية لا تُدوَّر، فتكبر مع الوقت.
- الـ p95 فوق حد المسار تقريبي: عرض الـ dashboard ‏4.3 ثوانٍ لطلبات استغرقت 3. لا يؤثر هذا على الـ SLI، لأنه يُحسب عند حدود الـ buckets.

**لم يُختبر:** تنزيل Prometheus وLoki من جديد بعد تعديل السكربت (اختُبر فك الضغط وحده على أرشيف مماثل)، وحذف البيانات القديمة بعد انتهاء مدة الاحتفاظ، وأي ضغط حقيقي.

### المرحلة 3: SLO وprobe
- Recording rules للـ SLI والـ error budget، و`probe`.

**معيار النجاح:**
- `promtool test rules` ينجح على بيانات محسوبة يدوياً.
- الـ dashboard يعرض الـ SLI والمتبقي من الـ budget لكل مسار.

**النتيجة (2026-12-22):**

| المعيار | الدليل |
|---|---|
| `promtool test rules` | نجحت 5 حالات محسوبة يدوياً. وأفسدنا القواعد عمداً بسبع طرق، فكُشفت كلها |
| الأسماء والـ labels الحقيقية | Test يمرر طلبات من `api` الحقيقي إلى Prometheus حقيقي ويصل إلى الـ SLI المتوقع، 80%. ويفشل إذا حُذف flag نقطة الصفر |
| الـ SLI على المنظومة الحية | 79.6% مقابل 79.7% رآها العميل، و315.4 طلباً مقابل 315 |
| عطل في `payments` | كشفه الـ probe بعد 24 ثانية، وظهر الإصلاح بعد 18 |
| توقف `api` كلياً | كشفه الـ probe بعد 45 ثانية، ولم يره الـ SLO |
| فصل الـ probe | لم تدخل طلباته في الـ SLI ولا في أرقام المستخدمين، وعطله يقود إلى سببه في `payments` عبر الـ trace نفسه |
| كلفة حساب 30 يوماً | نحو 80ms على 10 أيام من البيانات، أي نحو ربع ثانية لـ 30 يوماً، مرة كل دقيقة |
| Tests | 49 من 49 في نحو 15 ثانية |
| الذاكرة | المنظومة 1140MB مع المتجر، وبقي 866MB حرة |

**ما كشفته المرحلة:**
- Prometheus يكتب حد الثانية الواحدة `le="1"` إذا وصل عبر OTLP، و`le="1.0"` إذا وصل عبر scrape. الخطأ هنا يجعل الـ SLI صفراً بلا أي رسالة، فلا تنسخ القواعد إلى مشروع يستخدم scrape دون تعديلها.
- إذا فشل كل شيء منذ أول طلب فلا يوجد series للنجاح، وتختفي النتيجة بدل أن تصبح صفراً. القواعد تعالج هذه الحالة صراحةً.

**حدود معروفة:**
- الـ probe ينشئ order حقيقياً كل دقيقة مع `synthetic=1`. أي تقرير مبيعات يجب أن يستبعده، ومع مزود دفع حقيقي نحتاج إلى بطاقة اختبار.
- القواعد تُحسب كل دقيقة، فقد يتأخر رقم الـ dashboard دقيقة.
- إنهاء خدمة على Windows لا يعطيها فرصة لإرسال ما تبقى، فقد تضيع آخر 10 ثوانٍ من الـ metrics.
- البيانات المحلية مليئة بأعطال تجاربنا، فالـ budget الظاهر سالب جداً.

**لم يُختبر:** سلوك القواعد على 30 يوماً من بيانات حقيقية، وعمل الـ probe لأيام متواصلة.

### المرحلة 4: التنبيهات والـ runbooks
- أربع قواعد، وAlertmanager، وأربعة runbooks.

**معيار النجاح:**
- لكل تنبيه test يثبت أنه يعمل عند العطل، وtest يثبت أنه يسكت عند قفزة عابرة.
- تجربة فعلية: نعطّل `payments` ونسجل كم مضى حتى ظهر التنبيه، ثم نصل إلى السبب باتباع الـ runbook فقط.
- إيقاف `api` كلياً يطلق `CheckoutUnavailable`.

**النتيجة (2026-12-22):**

| المعيار | الدليل |
|---|---|
| كل تنبيه يعمل عند العطل ويسكت عند القفزة العابرة | 12 حالة في `promtool`، لكل تنبيه حالتان على الأقل. وأفسدنا القواعد بـ 12 طريقة. فاتت واحدة أول مرة، فأضفنا لها حالة، ثم كُشفت كلها |
| من الطلب الحقيقي إلى Alertmanager | Test يمرر طلبات من `api` الحقيقي، فيصل `JourneyFastBurn` ويُكتم `JourneySlowBurn` |
| تعطيل `payments` | ظهر `JourneyFastBurn` بعد 62 ثانية، وقاد الـ runbook إلى `injected_fault` في `payments` |
| توقف `api` كلياً | ظهر `CheckoutUnavailable` بعد 4 دقائق ونصف، واختفى بعد دقيقة من إعادة التشغيل. رُفض أثناء التوقف 535 طلب شراء لم يرها الـ SLO |
| توقف الـ Collector | ظهر `TelemetryMissing` بعد 5 دقائق. لم يفشل أي شراء، وحُسبت طلبات تلك المدة بعد العودة: 1159.5 مقابل 1160 في قاعدة البيانات |
| أوامر الـ runbooks واستعلاماتها | نُفّذت على المنظومة نفسها |
| Tests | 53 من 53 في نحو 20 ثانية |
| الذاكرة | المنظومة 1282MB مع المتجر وإضافات Grafana، وبقي 999MB حرة |

**ما كشفته المرحلة:**
- Grafana تشغّل process لكل نوع من 15 نوع data source، ونحن نستخدم 3. أرقام الذاكرة في المراحل السابقة لم تحسبها. عطّلنا الباقي، فنزلت ذاكرتها المحجوزة من 826MB إلى 166MB.
- الإيقاف القسري يترك هذه الـ processes تعمل. تجمّع منها 90 من جلسات التطوير، وأخذت نحو 480MB. ‏Ctrl+C يوقف كل شيء، فاستخدمه دائماً، وبعد أي إيقاف قسري ابحث عن processes يبدأ اسمها بـ `gpx_`.
- كان أحد اختبارات `JourneySlowBurn` ينجح حتى مع حد خاطئ. كشف ذلك إفساد القواعد عمداً، لا الاختبارات نفسها.

**حدود معروفة:**
- **سرعة `JourneyFastBurn` تعتمد على حجم الطلبات قبل العطل.** ظهر هنا بعد دقيقة لأن المنظومة بدأت قبله بأقل من دقيقتين. مع ساعات من الطلبات المنتظمة يحتاج العطل الكامل نحو 5 دقائق.
- **بعد تشغيل جديد أو مع طلبات قليلة** قد يوقظك عطل قصير، لأن النافذة الطويلة لا تحتوي ما يكفي من الطلبات لتخفيفه. الحد الأدنى، 5 طلبات سيئة، يقلل ذلك ولا يمنعه.
- قد يبقى `JourneyFastBurn` نحو نصف ساعة بعد الإصلاح، بسبب نافذة الـ 30 دقيقة. اختفى هنا بعد 31 دقيقة. الحكم على الإصلاح من لوحة "الطلبات الجيدة الآن".
- صفحة التنبيهات محلية فقط، ولن يصلك شيء إذا لم تكن تنظر إليها. هذا هو الاقتراح 1 في القسم 9.

**لم يُختبر:** كل أسطر جداول الأسباب في الـ runbooks (جرّبنا ثلاثة أعطال: خطأ في الدفع، وتوقف `api`، وتوقف الـ Collector)، و`JourneySlowBurn` على أيام من البيانات الحقيقية (اختُبر على بيانات مصطنعة فقط)، وعمل Alertmanager لأيام متواصلة.

### المرحلة 5: Tail sampling وضبط التكلفة
- الاحتفاظ بكل خطأ وكل طلب أبطأ من ثانية و10% من الباقي.

**معيار النجاح:**
- بعد دفعة طلبات معروفة العدد: كل الأخطاء موجودة في Tempo، والناجح قريب من 10%.
- الـ SLI مطابق للعدد الفعلي، أي لم يتأثر بالـ sampling.

### المرحلة 6: CI وREADME وتجربة من الصفر
- GitHub Actions: typecheck، وtests، وفحص إعدادات Collector وPrometheus وAlertmanager.

**معيار النجاح:**
- أمر محلي واحد ينفذ فحوصات الـ CI نفسها وينجح.
- تنفيذ خطوات README في مجلد جديد فارغ حتى يظهر أول trace.
- تشغيل الـ CI على GitHub يحتاج push، ولن أفعله دون إذنك.

---

## 11. التنزيلات المطلوبة

كلها من صفحات الإصدارات الرسمية، وتوضع في `.tools/` داخل المشروع وخارج git.

| المرحلة | الأداة | الإصدار | المصدر | الحجم |
|---|---|---|---|---|
| 1 | OTel Collector contrib | 0.167.0 | GitHub: open-telemetry | 100MB |
| 1 | Tempo | 3.1.2 | GitHub: grafana | 71MB |
| 1 | Grafana | 13.4.1 | dl.grafana.com | 478MB |
| 2 | Prometheus | 3.17.0 | GitHub: prometheus | 114MB |
| 2 | Loki | 3.7.11 | GitHub: grafana | 47MB |
| 4 | Alertmanager | 0.35.1 | GitHub: prometheus | 42MB |

المجموع 852MB، منها 649MB للمرحلة 1. ويضاف إليها حزم npm المذكورة في القسم 8.

---

## 12. المخاطر

| الخطر | كيف نتعامل معه |
|---|---|
| الذاكرة لا تكفي | بقي 999MB بعد المرحلة 4، والحد 500MB. الرقم يتغير مع البرامج المفتوحة |
| دخول Grafana المجهول بدور Editor أُعلن إلغاؤه | يعمل في 13.4.1 المثبتة. عند الترقية ننتقل إلى حساب بكلمة مرور مولّدة |
| سرعة التنزيل تتفاوت بشدة بين الاتصالات | السكربت ينزّل أجزاء متوازية ويعيد طلب البطيء منها |
| OTel للمتصفح ما زال experimental | نستخدمه للـ traces فقط، ولا يعتمد عليه الـ SLI ولا التنبيهات |
| SDK 3.x حديث، وأمثلة كثيرة على الإنترنت لإصدارات أقدم | نعتمد على README الحزم نفسها، ونثبّت الإصدارات في lockfile |
| Loki أقل استخداماً على Windows | عمل في المرحلة 2 بلا مشاكل |

---

## 13. المصادر

- [Google SRE Workbook: Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/)
- [Prometheus: اختبار القواعد](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/)
- [Alertmanager: الإعدادات](https://prometheus.io/docs/alerting/latest/configuration/)
- [OpenTelemetry JS: حالة الـ signals](https://opentelemetry.io/docs/languages/js/)
- [OpenTelemetry: Sampling](https://opentelemetry.io/docs/concepts/sampling/)
- [OTel JS: دليل الانتقال إلى SDK 3.x](https://github.com/open-telemetry/opentelemetry-js/blob/main/doc/3.x/migration-guide.md)
- [OTel JS: issue دعم exemplars](https://github.com/open-telemetry/opentelemetry-js/issues/5147)
- [@fastify/otel](https://github.com/fastify/otel)
- [Tail sampling processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/processor/tailsamplingprocessor)
- [Redaction processor](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/processor/redactionprocessor)
- [Prometheus كـ OTLP backend](https://prometheus.io/docs/guides/opentelemetry/)
- [Tempo: deployment modes](https://grafana.com/docs/tempo/latest/set-up-for-tracing/setup-tempo/plan/deployment-modes/)
