export type PaymentsConfig = { url: string; apiKey: string; timeoutMs: number };
export type Charge = { order_id: string; amount_cents: number; payment_token: string };
export type ChargeResult = 'approved' | 'declined' | 'unavailable' | 'timeout';

export async function chargeCard(config: PaymentsConfig, charge: Charge): Promise<ChargeResult> {
  try {
    const response = await fetch(new URL('/charges', config.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.apiKey },
      body: JSON.stringify(charge),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return 'unavailable';
    }
    const { status } = (await response.json()) as { status?: unknown };
    return status === 'approved' || status === 'declined' ? status : 'unavailable';
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unavailable';
  }
}
