import { useEffect, useState } from 'react';
import { checkout, fetchProducts, type CheckoutResult, type Product } from './api.ts';

const ERROR_TEXT: Record<string, string> = {
  payment_declined: 'رُفضت البطاقة. جرّب بطاقة أخرى.',
  payment_unavailable: 'خدمة الدفع لا تعمل الآن. حاول بعد قليل.',
  payment_timeout: 'تأخر رد خدمة الدفع. لا تدفع مرة أخرى قبل أن تتأكد من حالة طلبك.',
  unreachable: 'تعذّر الوصول إلى المتجر. تحقق من اتصالك ثم حاول مرة أخرى.',
};

// Isolated so the surrounding Arabic text does not move the currency sign to the wrong side.
function Price({ cents }: { cents: number }) {
  return <bdi dir="ltr">{(cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}</bdi>;
}

export function App() {
  const [products, setProducts] = useState<Product[] | 'loading' | 'failed'>('loading');
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [card, setCard] = useState('tok_ok');
  const [isPaying, setIsPaying] = useState(false);
  const [result, setResult] = useState<CheckoutResult | null>(null);

  useEffect(() => {
    fetchProducts().then(setProducts, () => setProducts('failed'));
  }, []);

  if (products === 'loading') return <main>جارٍ تحميل المنتجات…</main>;
  if (products === 'failed') return <main role="alert">تعذّر تحميل المنتجات. حدّث الصفحة للمحاولة مرة أخرى.</main>;

  const items = products
    .map(({ id }) => ({ product_id: id, quantity: quantities[id] ?? 0 }))
    .filter(({ quantity }) => quantity > 0);
  const total = products.reduce((sum, { id, price_cents }) => sum + price_cents * (quantities[id] ?? 0), 0);

  async function pay() {
    setIsPaying(true);
    setResult(null);
    setResult(await checkout(items, card));
    setIsPaying(false);
  }

  return (
    <main>
      <h1>المتجر</h1>
      <ul>
        {products.map((product) => (
          <li key={product.id}>
            <bdi>{product.name}</bdi>
            <span className="price">
              <Price cents={product.price_cents} />
            </span>
            <select
              aria-label={`كمية ${product.name}`}
              value={quantities[product.id] ?? 0}
              onChange={(event) => setQuantities({ ...quantities, [product.id]: Number(event.target.value) })}
            >
              {Array.from({ length: 11 }, (_, quantity) => (
                <option key={quantity}>{quantity}</option>
              ))}
            </select>
          </li>
        ))}
      </ul>
      <label>
        البطاقة التجريبية
        <select value={card} onChange={(event) => setCard(event.target.value)}>
          <option value="tok_ok">بطاقة مقبولة</option>
          <option value="tok_declined">بطاقة مرفوضة</option>
        </select>
      </label>
      <button type="button" disabled={isPaying || items.length === 0} onClick={pay}>
        {isPaying ? 'جارٍ الدفع…' : <>ادفع <Price cents={total} /></>}
      </button>
      {result && (
        <p role="status" className={result.ok ? 'success' : 'failure'}>
          {result.ok ? (
            <>
              تم الدفع: <Price cents={result.totalCents} />
              <code>{result.orderId}</code>
            </>
          ) : (
            <>
              {ERROR_TEXT[result.errorCode] ?? 'حدث خطأ. حاول مرة أخرى.'}
              {result.traceId && <code>رقم المتابعة: {result.traceId}</code>}
            </>
          )}
        </p>
      )}
    </main>
  );
}
