/**
 * aitextcoach 一次性付费 Worker · 离线回归测试
 * 运行：node tests/worker.test.mjs
 * 特点：无网络、无真实凭据、无花费。D1 用 node:sqlite 真跑 SQL。
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const worker = (await import(join(__dirname, '..', 'worker-paypal-one-time.js'))).default;

/* ------------------------------ D1 shim ------------------------------ */
function makeD1(sqlPath) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(sqlPath, 'utf8'));
  const wrap = (sql, args) => {
    const stmt = () => db.prepare(sql);
    return {
      first: async () => stmt().get(...args),
      all: async () => stmt().all(...args),
      run: async () => {
        const res = stmt().run(...args);
        return { success: true, meta: { last_row_id: Number(res.lastInsertRowid), changes: res.changes } };
      },
    };
  };
  return {
    prepare(sql) {
      return {
        ...wrap(sql, []),
        bind(...args) {
          return wrap(sql, args);
        },
      };
    },
  };
}

/* ----------------------------- fetch mock ---------------------------- */
let calls = { capture: 0, enhance: 0, order: 0, refund: 0 };
let refundFails = false;
function mockFetch({ captureAmount = '9.90', captureStatus = 'COMPLETED', orderEmail = 'buyer@example.com', refundFailure = false } = {}) {
  refundFails = refundFailure;
  return async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'T' }), { status: 200 });
    }
    if (u.endsWith('/v2/checkout/orders') && init.method === 'POST') {
      calls.order++;
      return new Response(JSON.stringify({ id: 'ORDER-1' }), { status: 200 });
    }
    if (u.includes('/v2/payments/captures/') && u.endsWith('/refund')) {
      calls.refund++;
      if (refundFails) return new Response(JSON.stringify({ name: 'INSUFFICIENT_FUNDS' }), { status: 422 });
      return new Response(JSON.stringify({ id: 'REF-1', status: 'COMPLETED' }), { status: 200 });
    }
    if (/\/v2\/checkout\/orders\/[^/]+\/capture$/.test(u)) {
      calls.capture++;
      return new Response(JSON.stringify({
        id: 'ORDER-1',
        purchase_units: [{
          custom_id: orderEmail,
          amount: { value: captureAmount, currency_code: 'USD' },
          payments: { captures: [{ id: 'CAP-1', status: captureStatus }] },
        }],
      }), { status: 200 });
    }
    if (u.includes('verify-webhook-signature')) {
      return new Response(JSON.stringify({ verification_status: 'SUCCESS' }), { status: 200 });
    }
    if (u.includes('api.deepseek.com')) {
      calls.enhance++;
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Rewritten text.' } }],
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

const env = () => ({
  DB: makeD1(join(__dirname, '..', 'schema.sql')),
  DS_API_KEY: 'fake',
  PAYPAL_CLIENT_ID: 'fake',
  PAYPAL_SECRET: 'fake',
  PAYPAL_MODE: 'sandbox',
  PAYPAL_WEBHOOK_ID: 'fake',
  STATS_TOKEN: 'statstoken',
  PRO_PRICE: '9.90',
  AUTO_REFUND: 'true',
  REFUND_DAYS: '14',
});

const req = (path, { method = 'GET', body, headers = {} } = {}) =>
  new Request('https://api.aitextcoach.com' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' → ' + e.message); fail++; }
}
const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };

console.log('\n[aitextcoach one-time payment worker]');

await t('config 暴露一次性付费', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/config'), e);
  const d = await r.json();
  eq(r.status, 200, 'status');
  eq(d.billing, 'one_time', 'billing');
  eq(d.price, '9.90', 'price');
});

await t('order 需要合法邮箱', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/order', { method: 'POST', body: { email: 'bad' } }), e);
  eq(r.status, 400, 'status');
});

await t('order 返回 PayPal order id', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/order', { method: 'POST', body: { email: 'Buyer@Example.com' } }), e);
  const d = await r.json();
  eq(r.status, 200, 'status');
  eq(d.id, 'ORDER-1', 'id');
});

await t('capture 落库并激活 Pro', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  calls.capture = 0;
  const r = await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const d = await r.json();
  eq(r.status, 200, 'status');
  eq(d.pro, true, 'pro');
  eq(d.email, 'buyer@example.com', 'email 归一化');
  eq(await worker.fetch(req('/api/check-pro?email=BUYER@example.com'), e).then((x) => x.json()).then((x) => x.pro), true, 'check-pro');
});

await t('重复 capture 幂等（不二次调 PayPal）', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  calls.capture = 0;
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const r2 = await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const d2 = await r2.json();
  eq(calls.capture, 1, 'PayPal capture 调用次数');
  eq(d2.idempotent, true, 'idempotent');
});

await t('金额不符拒绝激活', async () => {
  globalThis.fetch = mockFetch({ captureAmount: '0.01' });
  const e = env();
  const r = await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-X' } }), e);
  eq(r.status, 422, 'status');
  const pro = await worker.fetch(req('/api/check-pro?email=buyer@example.com'), e).then((x) => x.json());
  eq(pro.pro, false, '未激活');
});

await t('未完成订单拒绝激活', async () => {
  globalThis.fetch = mockFetch({ captureStatus: 'DECLINED' });
  const e = env();
  const r = await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-Y' } }), e);
  eq(r.status, 402, 'status');
});

await t('免费用户锁 Pro 风格', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/enhance', { method: 'POST', body: { email: 'f@e.com', style: 'academic', text: 'hi there' } }), e);
  eq(r.status, 403, 'status');
  eq((await r.json()).error, 'style_locked', 'error');
});

await t('免费用户超 500 字符拒绝', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/enhance', { method: 'POST', body: { email: 'f@e.com', style: 'casual', text: 'x'.repeat(501) } }), e);
  eq(r.status, 403, 'status');
  eq((await r.json()).error, 'char_limit', 'error');
});

await t('免费用户每日 1 次，第 2 次 429', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const body = { email: 'day@e.com', style: 'casual', text: 'hello' };
  const r1 = await worker.fetch(req('/api/enhance', { method: 'POST', body }), e);
  eq(r1.status, 200, 'first');
  const r2 = await worker.fetch(req('/api/enhance', { method: 'POST', body }), e);
  eq(r2.status, 429, 'second');
});

await t('Pro 用户可用全部风格与 5000 字符', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const r = await worker.fetch(req('/api/enhance', {
    method: 'POST',
    body: { email: 'buyer@example.com', style: 'business', text: 'y'.repeat(4000) },
  }), e);
  eq(r.status, 200, 'status');
  eq((await r.json()).result, 'Rewritten text.', 'result');
});

await t('上游 DeepSeek 失败透传 503', async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('api.deepseek.com')) return new Response('{"error":"insufficient"}', { status: 402 });
    if (u.endsWith('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'T' }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const e = env();
  const r = await worker.fetch(req('/api/enhance', { method: 'POST', body: { email: 'u@e.com', style: 'casual', text: 'hi' } }), e);
  eq(r.status, 503, 'status');
});

await t('stats 无 token 401 / 有 token 200', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  eq((await worker.fetch(req('/api/stats'), e)).status, 401, '401');
  const ok = await worker.fetch(req('/api/stats', { headers: { Authorization: 'Bearer statstoken' } }), e);
  eq(ok.status, 200, '200');
});

await t('webhook 坏签名 401', async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'T' }), { status: 200 });
    if (u.includes('verify-webhook-signature')) return new Response(JSON.stringify({ verification_status: 'FAILURE' }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const e = env();
  const r = await worker.fetch(req('/api/webhook/paypal', { method: 'POST', body: { event_type: 'X' } }), e);
  eq(r.status, 401, 'status');
});

await t('webhook 有效事件可激活 Pro', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/webhook/paypal', {
    method: 'POST',
    body: {
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: {
        id: 'CAP-9', custom_id: 'web@example.com',
        amount: { value: '9.90', currency_code: 'USD' },
        supplementary_data: { related_ids: { order_id: 'ORDER-9' } },
      },
    },
  }), e);
  eq(r.status, 200, 'status');
  const pro = await worker.fetch(req('/api/check-pro?email=web@example.com'), e).then((x) => x.json());
  eq(pro.pro, true, 'pro');
});

await t('退款事件使 Pro 失效', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  await worker.fetch(req('/api/webhook/paypal', {
    method: 'POST',
    body: { event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'CAP-9', supplementary_data: { related_ids: { order_id: 'ORDER-9' } } } },
  }), e);
  const pro = await worker.fetch(req('/api/check-pro?email=web@example.com'), e).then((x) => x.json());
  eq(pro.pro, false, '已失效');
});

await t('退款理由接口返回 5 个选项', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const d = await worker.fetch(req('/api/refund-reasons'), e).then((x) => x.json());
  eq(d.reasons.length, 5, '数量');
  eq(d.reasons.map((r) => r.code), ['not_better', 'used_once', 'free_enough', 'not_working', 'changed_mind'], 'code 顺序');
});

await t('非法退款理由 400', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'a@b.com', reason: 'because' } }), e);
  eq(r.status, 400, 'status');
});

await t('无购买记录 404', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  const r = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'none@b.com', reason: 'used_once' } }), e);
  eq(r.status, 404, 'status');
});

await t('退款：14 天内自动退款并撤销 Pro', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  calls.refund = 0;
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const r = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'not_better', note: 'tone was off' } }), e);
  const d = await r.json();
  eq(r.status, 200, 'status');
  eq(d.status, 'refunded', 'refunded');
  eq(d.refund_id, 'REF-1', 'refund id');
  eq(calls.refund, 1, 'PayPal refund 调用次数');
  const pro = await worker.fetch(req('/api/check-pro?email=buyer@example.com'), e).then((x) => x.json());
  eq(pro.pro, false, 'Pro 已撤销');
});

await t('退款幂等：重复申请不重复退款', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  calls.refund = 0;
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'used_once' } }), e);
  const d2 = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'used_once' } }), e).then((x) => x.json());
  eq(calls.refund, 1, '只退一次');
  eq(d2.status, 'already_refunded', '状态');
});

await t('AUTO_REFUND=false 时只登记不退款', async () => {
  globalThis.fetch = mockFetch();
  const e = { ...env(), AUTO_REFUND: 'false' };
  calls.refund = 0;
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const d = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'free_enough' } }), e).then((x) => x.json());
  eq(d.status, 'requested', 'requested');
  eq(calls.refund, 0, '未调用退款');
  const pro = await worker.fetch(req('/api/check-pro?email=buyer@example.com'), e).then((x) => x.json());
  eq(pro.pro, true, 'Pro 仍在');
});

await t('超过 14 天窗口拒绝自动退款', async () => {
  globalThis.fetch = mockFetch();
  const e = env();
  calls.refund = 0;
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  await e.DB.prepare("UPDATE purchases SET captured_at = datetime('now','-30 day') WHERE order_id = ?").bind('ORDER-1').run();
  const d = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'changed_mind' } }), e).then((x) => x.json());
  eq(d.status, 'outside_window', 'status');
  eq(d.limit_days, 14, 'limit');
  eq(calls.refund, 0, '未调用退款');
});

await t('PayPal 退款失败 → 502 且 Pro 未撤销', async () => {
  globalThis.fetch = mockFetch({ refundFailure: true });
  const e = env();
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const r = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'not_working' } }), e);
  eq(r.status, 502, 'status');
  const pro = await worker.fetch(req('/api/check-pro?email=buyer@example.com'), e).then((x) => x.json());
  eq(pro.pro, true, 'Pro 仍在');
});

await t('人工审批退款需 token', async () => {
  globalThis.fetch = mockFetch();
  const e = { ...env(), AUTO_REFUND: 'false' };
  await worker.fetch(req('/api/capture', { method: 'POST', body: { orderId: 'ORDER-1' } }), e);
  const created = await worker.fetch(req('/api/refund-request', { method: 'POST', body: { email: 'buyer@example.com', reason: 'used_once' } }), e).then((x) => x.json());
  eq((await worker.fetch(req('/api/refund/approve', { method: 'POST', body: { id: created.id } }), e)).status, 401, '无 token 401');
  const ok = await worker.fetch(req('/api/refund/approve', {
    method: 'POST', body: { id: created.id }, headers: { Authorization: 'Bearer statstoken' },
  }), e);
  eq(ok.status, 200, '有 token 200');
  const pro = await worker.fetch(req('/api/check-pro?email=buyer@example.com'), e).then((x) => x.json());
  eq(pro.pro, false, 'Pro 已撤销');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
