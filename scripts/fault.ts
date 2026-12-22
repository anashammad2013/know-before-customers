// Breaks or repairs payments on purpose. Usage: npm run fault -- error|slow|none
const { PAYMENTS_API_KEY, PAYMENTS_PORT } = process.env;
const mode = process.argv[2];

const response = await fetch(`http://127.0.0.1:${PAYMENTS_PORT}/__faults`, {
  method: 'PUT',
  headers: { 'content-type': 'application/json', 'x-api-key': PAYMENTS_API_KEY ?? '' },
  body: JSON.stringify({ mode }),
});
if (response.status === 404) throw new Error('Fault injection is off. Set FAULT_INJECTION_ENABLED=true in .env and restart.');
if (!response.ok) throw new Error(`Use one of: error, slow, none (HTTP ${response.status})`);
console.log(`payments fault mode: ${mode}`);

export {}; // Marks this file as a module, which top-level await needs.
