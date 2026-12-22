/**
 * Behavioural tests for the merged Worker (src/index.ts → dist/index.js)
 * Run: npm test
 * No network, no credentials, no cost. D1 is emulated with node:sqlite.
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const worker = (await import(join(__dirname, '..', 'dist', 'index.js'))).default;

/* ------------------------------ D1 shim ------------------------------ */
function makeD1() {
  const db = new DatabaseSync(':memory:');
  for (const f of ['0001_initial.sql', '0002_payments.sql']) {
    db.exec(readFileSync(join(__dirname, '..', 'migrations', f), 'utf8'));
  }
  const wrap = (sql, args) => {
    const s = () => db.prepare(sql);
    return {
      first: async () => s().get(...args) ?? null,
      all: async () => ({ results: s().all(...args) }),
      run: async () => {
        const r = s().run(...args);
        return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
      },
    };
  };
  return {
    prepare(sql) {
      return { ...wrap(sql, []), bind: (...a) => wrap(sql, a) };
    },
  };
}

const makeKV = () => {
  const store = new Map();
  return {
    get: async (k) => (store.has(k) ? store.get(k) : null),
    put: async (k, v) => void store.set(k, v),
  };
};

/* ----------------------------- fetch mock ---------------------------- */
const calls = { order: 0, capture: 0, refund: 0, enhance: 0 };
let opts = {};

function mockFetch() {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'T' }), { status: 200 });
    if (u.endsWith('/v2/checkout/orders') && init.method === 'POST') {
      calls.order++;
      if (opts.orderFails) return new Response(JSON.stringify({ name: 'INVALID_REQUEST' }), { status: 400 });
      return new Response(JSON.stringify({ id: 'ORDER-1' }), { status: 200 });
    }
    if (u.includes('/v2/payments/captures/') && u.endsWith('/refund')) {
      calls.refund++;
      if (opts.refundFails) return new Response(JSON.stringify({ name: 'INSUFFICIENT_FUNDS' }), { status: 422 });
      return new Response(JSON.stringify({ id: 'REF-1', status: 'COMPLETED' }), { status: 200 });
    }
    if (/\/v2\/checkout\/orders\/[^/]+\/capture$/.test(u)) {
      calls.capture++;
      return new Response(JSON.stringify({
        purchase_units: [{
          custom_id: opts.orderEmail ?? 'buyer@example.com',
          amount: { value: opts.captureAmount ?? '9.90', currency_code: 'USD' },
          payments: { captures: [{ id: 'CAP-1', status: opts.captureStatus ?? 'COMPLETED' }] },
        }],
      }), { status: 200 });
    }
    if (u.includes('verify-webhook-signature')) {
      const ok = opts.webhookValid !== false;
      return new Response(JSON.stringify({ verification_status: ok ? 'SUCCESS' : 'FAILURE' }), { status: 200 });
    }
    if (u.includes('api.deepseek.com')) {
      calls.enhance++;
      if (opts.deepseekFails) return new Response('{"error":"insufficient balance"}', { status: 402 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Rewritten text.' } }] }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

function env(overrides = {}) {
  return {
    DB: makeD1(),
    KV: makeKV(),
    DS_API_KEY: 'fake',
    PAYPAL_CLIENT_ID: 'fake',
    PAYPAL_CLIENT_SECRET: 'fake',
    PAYPAL_WEBHOOK_ID: 'fake',
    PAYPAL_MODE: 'sandbox',
    PAYPAL_PLAN_ID: 'fake',
    PRO_PRICE: '9.90',
    REFUND_DAYS: '14',
    AUTO_REFUND: 'true',
    ADMIN_TOKEN: 'admintoken',
    ...overrides,
  };
}

const req = (path, { method = 'GET', body, headers = {} } = {}) =>
  new Request('https://api.aitextcoach.com' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const ctx = { waitUntil() {}, passThroughOnException() {} };
const call = (e, path, init) => worker.fetch(req(path, init), e, ctx);

let pass = 0, fail = 0;
async function t(name, fn) {
  opts = {};
  globalThis.fetch = mockFetch();
  try { await fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' → ' + e.message); fail++; }
}
const eq = (a, b, m) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

console.log('\n[aitextcoach merged worker]');

await t('config: one-time billing + price + free styles', async () => {
  const e = env();
  const d = await (await call(e, '/api/config')).json();
  eq(d.billing, 'one_time', 'billing');
  eq(d.price, '9.90', 'price');
  eq(d.freeStyles, ['casual', 'concise'], 'freeStyles');
  eq(d.refundDays, 14, 'refundDays');
});

await t('order: rejects invalid email', async () => {
  const e = env();
  eq((await call(e, '/api/order', { method: 'POST', body: { email: 'nope' } })).status, 400, 'status');
});

await t('order: returns PayPal order id', async () => {
  const e = env();
  const r = await call(e, '/api/order', { method: 'POST', body: { email: 'Buyer@Example.com' } });
  eq((await r.json()).id, 'ORDER-1', 'id');
});

await t('capture: activates Pro + records purchase', async () => {
  const e = env();
  const r = await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  const d = await r.json();
  eq(r.status, 200, 'status');
  eq(d.pro, true, 'pro');
  eq(d.email, 'buyer@example.com', 'email');
  const row = await e.DB.prepare('SELECT status, capture_id FROM purchases WHERE order_id = ?').bind('ORDER-1').first();
  eq(row.status, 'completed', 'purchase row');
  eq(row.capture_id, 'CAP-1', 'capture id stored');
  const pro = await (await call(e, '/api/check-pro?email=buyer@example.com')).json();
  eq(pro.is_pro, true, 'is_pro');
  eq(pro.limit, 5000, 'pro limit');
});

await t('capture: idempotent, no second PayPal call', async () => {
  const e = env();
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  calls.capture = 0;
  const d = await (await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } })).json();
  eq(calls.capture, 0, 'paypal capture calls');
  eq(d.idempotent, true, 'idempotent');
});

await t('capture: amount mismatch rejected', async () => {
  opts = { captureAmount: '0.01' };
  const e = env();
  eq((await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-X' } })).status, 422, 'status');
});

await t('capture: declined payment rejected', async () => {
  opts = { captureStatus: 'DECLINED' };
  const e = env();
  eq((await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-Y' } })).status, 402, 'status');
});

await t('enhance: free user locked out of Pro style', async () => {
  const e = env();
  const r = await call(e, '/api/enhance', { method: 'POST', body: { email: 'f@e.com', style: 'academic', text: 'hello world' } });
  eq(r.status, 403, 'status');
  eq((await r.json()).error, 'style_locked', 'error');
});

await t('enhance: free user blocked past 500 chars/day', async () => {
  const e = env();
  const first = await call(e, '/api/enhance', { method: 'POST', body: { email: 'q@e.com', style: 'casual', text: 'x'.repeat(400) } });
  eq(first.status, 200, 'first 400 chars');
  const second = await call(e, '/api/enhance', { method: 'POST', body: { email: 'q@e.com', style: 'casual', text: 'y'.repeat(200) } });
  eq(second.status, 429, 'second 200 chars');
});

await t('enhance: Pro user gets Pro style and limit', async () => {
  const e = env();
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  const r = await call(e, '/api/enhance', { method: 'POST', body: { email: 'buyer@example.com', style: 'academic', text: 'z'.repeat(4000) } });
  const d = await r.json();
  eq(r.status, 200, 'status');
  eq(d.pro, true, 'pro');
  eq(d.limit, 5000, 'limit');
});

await t('enhance: upstream DeepSeek failure → 503', async () => {
  opts = { deepseekFails: true };
  const e = env();
  eq((await call(e, '/api/enhance', { method: 'POST', body: { email: 'u@e.com', style: 'casual', text: 'hello there' } })).status, 503, 'status');
});

await t('refund-reasons: five options', async () => {
  const e = env();
  const d = await (await call(e, '/api/refund-reasons')).json();
  eq(d.reasons.map((r) => r.code), ['not_better', 'used_once', 'free_enough', 'not_working', 'changed_mind'], 'codes');
});

await t('refund: invalid reason 400 / unknown purchase 404', async () => {
  const e = env();
  eq((await call(e, '/api/refund-request', { method: 'POST', body: { email: 'a@b.com', reason: 'because' } })).status, 400, 'bad reason');
  eq((await call(e, '/api/refund-request', { method: 'POST', body: { email: 'none@b.com', reason: 'used_once' } })).status, 404, 'no purchase');
});

await t('refund: auto refund revokes Pro', async () => {
  const e = env();
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  const r = await call(e, '/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'not_better', note: 'tone was off' } });
  const d = await r.json();
  eq(d.status, 'refunded', 'status');
  eq(d.refund_id, 'REF-1', 'refund id');
  const pro = await (await call(e, '/api/check-pro?email=buyer@example.com')).json();
  eq(pro.is_pro, false, 'pro revoked');
});

await t('refund: duplicate request refunds once', async () => {
  const e = env();
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  calls.refund = 0;
  await call(e, '/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'used_once' } });
  const d = await (await call(e, '/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'used_once' } })).json();
  eq(calls.refund, 1, 'refund calls');
  eq(d.status, 'already_refunded', 'status');
});

await t('refund: AUTO_REFUND=false only records', async () => {
  const e = env({ AUTO_REFUND: 'false' });
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  calls.refund = 0;
  const d = await (await call(e, '/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'free_enough' } })).json();
  eq(d.status, 'requested', 'status');
  eq(calls.refund, 0, 'no refund call');
  const pro = await (await call(e, '/api/check-pro?email=buyer@example.com')).json();
  eq(pro.is_pro, true, 'pro kept');
});

await t('refund: outside 14-day window rejected', async () => {
  const e = env();
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  await e.DB.prepare("UPDATE purchases SET captured_at = datetime('now','-30 day') WHERE order_id = ?").bind('ORDER-1').run();
  calls.refund = 0;
  const d = await (await call(e, '/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'changed_mind' } })).json();
  eq(d.status, 'outside_window', 'status');
  eq(d.limit_days, 14, 'limit');
  eq(calls.refund, 0, 'no refund call');
});

await t('refund: PayPal failure → 502, Pro kept', async () => {
  opts = { refundFails: true };
  const e = env();
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  const r = await call(e, '/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'not_working' } });
  eq(r.status, 502, 'status');
  const pro = await (await call(e, '/api/check-pro?email=buyer@example.com')).json();
  eq(pro.is_pro, true, 'pro kept');
});

await t('refund/approve: token required, then works', async () => {
  const e = env({ AUTO_REFUND: 'false' });
  await call(e, '/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } });
  const created = await (await call(e, '/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'used_once' } })).json();
  eq((await call(e, '/api/refund/approve', { method: 'POST', body: { id: created.id } })).status, 401, 'no token');
  const r = await call(e, '/api/refund/approve', { method: 'POST', body: { id: created.id }, headers: { 'X-Admin-Token': 'admintoken' } });
  eq(r.status, 200, 'with token');
  const pro = await (await call(e, '/api/check-pro?email=buyer@example.com')).json();
  eq(pro.is_pro, false, 'pro revoked');
});

await t('webhook: bad signature 401', async () => {
  opts = { webhookValid: false };
  const e = env();
  eq((await call(e, '/api/paypal-webhook', { method: 'POST', body: { event_type: 'X' } })).status, 401, 'status');
});

await t('webhook: capture completed activates Pro', async () => {
  const e = env();
  const r = await call(e, '/api/paypal-webhook', {
    method: 'POST',
    body: {
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: {
        id: 'CAP-9', custom_id: 'web@example.com',
        amount: { value: '9.90', currency_code: 'USD' },
        supplementary_data: { related_ids: { order_id: 'ORDER-9' } },
      },
    },
  });
  eq(r.status, 200, 'status');
  const pro = await (await call(e, '/api/check-pro?email=web@example.com')).json();
  eq(pro.is_pro, true, 'pro');
});

await t('webhook: refund event revokes Pro', async () => {
  const e = env();
  await call(e, '/api/paypal-webhook', {
    method: 'POST',
    body: { event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: 'CAP-9', custom_id: 'web@example.com', amount: { value: '9.90' }, supplementary_data: { related_ids: { order_id: 'ORDER-9' } } } },
  });
  await call(e, '/api/paypal-webhook', {
    method: 'POST',
    body: { event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'CAP-9', supplementary_data: { related_ids: { order_id: 'ORDER-9' } } } },
  });
  const pro = await (await call(e, '/api/check-pro?email=web@example.com')).json();
  eq(pro.is_pro, false, 'revoked');
});

await t('funnel: order_created is logged to click_stats', async () => {
  const e = env();
  const r = await call(e, '/api/order', { method: 'POST', body: { email: 'buyer@example.com' } });
  eq(r.status, 200, 'order ok');
  const row = await e.DB.prepare("SELECT count FROM click_stats WHERE button_type = 'order_created'").first();
  eq(row?.count, 1, 'order_created count');
  const stats = await (await call(e, '/api/stats')).json();
  eq(stats.today.order_created, 1, 'visible through /api/stats');
});

await t('funnel: failed order logs order_failed, not order_created', async () => {
  opts = { orderFails: true };
  const e = env();
  const r = await call(e, '/api/order', { method: 'POST', body: { email: 'buyer@example.com' } });
  eq(r.status, 502, 'status');
  const failed = await e.DB.prepare("SELECT count FROM click_stats WHERE button_type = 'order_failed'").first();
  const created = await e.DB.prepare("SELECT count FROM click_stats WHERE button_type = 'order_created'").first();
  eq(failed?.count, 1, 'order_failed');
  eq(created ?? null, null, 'no order_created');
});

await t('funnel: repeated orders increment the counter', async () => {
  const e = env();
  await call(e, '/api/order', { method: 'POST', body: { email: 'buyer@example.com' } });
  await call(e, '/api/order', { method: 'POST', body: { email: 'buyer@example.com' } });
  const row = await e.DB.prepare("SELECT count FROM click_stats WHERE button_type = 'order_created'").first();
  eq(row?.count, 2, 'two orders');
});

await t('funnel: PayPal button has onClick tracking', async () => {
  const html = readFileSync(join(__dirname, '..', 'public', 'index.html'), 'utf8');
  if (!/onClick:\s*function\(\)\s*\{[\s\S]*?trackClick\('paypal_click'\)/.test(html)) {
    throw new Error('onClick paypal_click tracking missing from public/index.html');
  }
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
