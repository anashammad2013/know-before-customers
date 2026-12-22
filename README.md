# اعرف العطل قبل الزبون

متجر صغير حوله منظومة observability. الخطة والقرارات وحالة المراحل في [docs/PLAN.md](docs/PLAN.md).

## المتطلبات

- Windows x64
- Node 24 أو أحدث
- نحو 3GB على القرص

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

- `setup` ينشئ `.env` بمفاتيح عشوائية.
- `tools` ينزّل Collector وTempo وGrafana إلى `.tools/` ويتحقق من SHA-256.
- `dev` يشغّل كل شيء. المتجر على http://127.0.0.1:5173 وGrafana على http://127.0.0.1:3300/explore

لتشغيل كل قسم في terminal مستقل استخدم `npm run dev:obs` و`npm run dev:app`. الـ logs في `.data/logs/`.

## تعطيل الدفع عمداً

ضع `FAULT_INJECTION_ENABLED=true` في `.env` وأعد التشغيل، ثم:

```powershell
npm run fault -- slow
```

القيم المتاحة: `error` و`slow` و`none`. اشترِ من المتجر، وانسخ رقم المتابعة، والصقه في Explore في Grafana. الـ trace الجديد يظهر بالرقم بعد نحو 5 ثوانٍ، وفي البحث بعد نحو 30.

## الفحوصات

```powershell
npm run typecheck
```

```powershell
npm test
```
