import { tracedFetch } from './telemetry.ts';

export type Product = { id: string; name: string; price_cents: number };
export type CartItem = { product_id: string; quantity: number };
export type CheckoutResult =
  | { ok: true; orderId: string; totalCents: number }
  | { ok: false; errorCode: string; traceId: string | null };

export async function fetchProducts(): Promise<Product[]> {
  const response = await tracedFetch('GET', '/api/products');
  if (!response.ok) throw new Error(`products returned ${response.status}`);
  return response.json();
}

export async function checkout(items: CartItem[], paymentToken: string): Promise<CheckoutResult> {
  try {
    const response = await tracedFetch('POST', '/api/checkout', { items, payment_token: paymentToken });
    const body = await response.json();
    if (response.status === 201) return { ok: true, orderId: body.order_id, totalCents: body.total_cents };
    return { ok: false, errorCode: body.error_code, traceId: body.trace_id };
  } catch {
    // No answer at all, or an answer that did not come from our API, such as a proxy error page.
    return { ok: false, errorCode: 'unreachable', traceId: null };
  }
}
