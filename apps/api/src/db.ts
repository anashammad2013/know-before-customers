import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';

export type Product = { id: string; name: string; price_cents: number };
export type OrderItem = { product_id: string; quantity: number };
export type OrderStatus = 'pending' | 'paid' | 'declined' | 'payment_unknown';
export type CreatedOrder = { orderId: string; totalCents: number };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK (price_cents > 0)
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'declined', 'payment_unknown')),
    total_cents INTEGER NOT NULL,
    synthetic INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS order_items (
    order_id TEXT NOT NULL REFERENCES orders (id),
    product_id TEXT NOT NULL REFERENCES products (id),
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_cents INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO products (id, name, price_cents) VALUES
    ('p1', 'Mechanical keyboard', 8900),
    ('p2', 'USB-C hub', 3450),
    ('p3', 'Laptop stand', 5125);
`;

const tracer = trace.getTracer('@shop/api/db');

// node:sqlite has no OpenTelemetry instrumentation. Only the operation and table are recorded, never values.
function traced<T>(operation: string, table: string, work: () => T): T {
  const attributes = { 'db.system.name': 'sqlite', 'db.operation.name': operation, 'db.collection.name': table };
  return tracer.startActiveSpan(`${operation} ${table}`, { kind: SpanKind.CLIENT, attributes }, (span) => {
    try {
      return work();
    } catch (error) {
      span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

export type ShopDb = ReturnType<typeof openShopDb>;

export function openShopDb(location: string) {
  const db = new DatabaseSync(location);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);

  const selectProducts = db.prepare('SELECT id, name, price_cents FROM products ORDER BY id');
  const insertOrder = db.prepare(
    "INSERT INTO orders (id, status, total_cents, synthetic, created_at, updated_at) VALUES (?, 'pending', ?, ?, ?, ?)",
  );
  const insertItem = db.prepare(
    'INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)',
  );
  const updateStatus = db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?');
  const selectOrder = db.prepare('SELECT status, total_cents, synthetic FROM orders WHERE id = ?');

  const listProducts = () => traced('SELECT', 'products', () => selectProducts.all() as unknown as Product[]);

  return {
    listProducts,

    /** Prices come from the products table. Returns null when an item refers to an unknown product. */
    createOrder(items: OrderItem[], synthetic: boolean): CreatedOrder | null {
      const prices = new Map(listProducts().map((product) => [product.id, product.price_cents]));
      const lines: Array<OrderItem & { unitPriceCents: number }> = [];
      for (const item of items) {
        const unitPriceCents = prices.get(item.product_id);
        if (unitPriceCents === undefined) return null;
        lines.push({ ...item, unitPriceCents });
      }

      const orderId = `ord_${randomUUID()}`;
      const totalCents = lines.reduce((sum, line) => sum + line.unitPriceCents * line.quantity, 0);
      const now = new Date().toISOString();

      traced('INSERT', 'orders', () => {
        db.exec('BEGIN');
        try {
          insertOrder.run(orderId, totalCents, synthetic ? 1 : 0, now, now);
          for (const line of lines) insertItem.run(orderId, line.product_id, line.quantity, line.unitPriceCents);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
      return { orderId, totalCents };
    },

    setOrderStatus(orderId: string, status: OrderStatus): void {
      traced('UPDATE', 'orders', () => updateStatus.run(status, new Date().toISOString(), orderId));
    },

    getOrder(orderId: string) {
      return selectOrder.get(orderId) as { status: OrderStatus; total_cents: number; synthetic: 0 | 1 } | undefined;
    },

    close: () => db.close(),
  };
}
