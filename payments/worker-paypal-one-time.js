/**
 * aitextcoach · Cloudflare Worker（一次性付费版）
 * 运行时：Workers（ES module），无第三方依赖
 *
 * 绑定（wrangler.toml / 控制台）
 *   DB                     → D1 数据库（见 schema.sql）
 *   DS_API_KEY             → secret，DeepSeek API Key
 *   PAYPAL_CLIENT_ID       → secret
 *   PAYPAL_SECRET          → secret
 *   PAYPAL_MODE            → "sandbox" | "live"（var）
 *   PAYPAL_WEBHOOK_ID      → secret，用于 webhook 签名校验
 *   STATS_TOKEN            → secret，保护 /api/stats
 *   PRO_PRICE              → var，默认 "9.90"
 *
 * 路由
 *   GET  /api/config                 前端配置
 *   POST /api/order                  建 PayPal 一次性订单
 *   POST /api/capture                捕获订单 → 落库 → 激活 Pro
 *   GET  /api/check-pro?email=       查 Pro 状态
 *   POST /api/webhook/paypal         webhook 兜底激活
 *   POST /api/enhance                改写（带配额）
 *   GET  /api/stats                  受控统计
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });

const ppBase = (env) =>
  env.PAYPAL_MODE === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';

async function paypalToken(env) {
  const auth = btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_SECRET}`);
  const res = await fetch(`${ppBase(env)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`paypal oauth ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

const normEmail = (e) => (e || '').trim().toLowerCase();
const isEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

async function isPro(env, email) {
  if (!email) return false;
  const row = await env.DB.prepare(
    'SELECT 1 FROM purchases WHERE email = ? AND status = ? LIMIT 1'
  ).bind(email, 'completed').first();
  return !!row;
}

async function bumpUsage(env, email, chars) {
  const day = utcDay();
  await env.DB.prepare(
    `INSERT INTO usage (email, day, cnt, chars) VALUES (?, ?, 1, ?)
     ON CONFLICT(email, day) DO UPDATE SET cnt = cnt + 1, chars = chars + excluded.chars`
  ).bind(email, day, chars).run();
  const row = await env.DB.prepare('SELECT cnt FROM usage WHERE email = ? AND day = ?')
    .bind(email, day).first();
  return row ? row.cnt : 1;
}

async function usageToday(env, email) {
  const row = await env.DB.prepare('SELECT cnt, chars FROM usage WHERE email = ? AND day = ?')
    .bind(email, utcDay()).first();
  return row || { cnt: 0, chars: 0 };
}

const STYLES = {
  casual: 'Relaxed and conversational, for social and personal writing.',
  concise: 'Direct and tight, cut every unnecessary word.',
  academic: 'Formal academic register, for essays and papers.',
  business: 'Clear professional tone, for emails and reports.',
  creative: 'Vivid and expressive, for blogs and stories.',
};
const FREE_STYLES = new Set(['casual', 'concise']);
const FREE_CHARS = 500;
const PRO_CHARS = 5000;
const FREE_DAILY = 1;
const PRO_DAILY = 20;

/* 退款理由（前端 /refund 页面按此顺序渲染，code 为存储值） */
const REFUND_REASONS = {
  not_better: 'The rewritten text was not better than my original',
  used_once: 'I only needed it for a single task',
  free_enough: 'The free plan turned out to be enough for me',
  not_working: 'Something did not work (errors, wrong style, or limits)',
  changed_mind: 'I bought by mistake or changed my mind',
};

/* ------------------------------- routes ------------------------------- */

async function handleOrder(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = normEmail(body.email);
  if (!isEmail(email)) return json({ error: 'Valid email required' }, 400);
  if (await isPro(env, email)) return json({ alreadyPro: true });

  const amount = env.PRO_PRICE || '9.90';
  const token = await paypalToken(env);
  const res = await fetch(`${ppBase(env)}/v2/checkout/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [
        {
          reference_id: 'pro-onetime',
          custom_id: email,
          description: 'AI Text Coach Pro (one-time)',
          amount: { currency_code: 'USD', value: amount },
        },
      ],
      application_context: {
        brand_name: 'AI Text Coach',
        user_action: 'PAY_NOW',
        shipping_preference: 'NO_SHIPPING',
      },
    }),
  });
  const data = await res.json();
  if (!res.ok) return json({ error: 'order_failed', detail: data }, 502);
  return json({ id: data.id, amount, currency: 'USD' });
}

async function handleCapture(request, env) {
  const body = await request.json().catch(() => ({}));
  const orderId = (body.orderId || '').trim();
  const emailFromClient = normEmail(body.email);
  if (!orderId) return json({ error: 'orderId required' }, 400);

  // 幂等：同一订单只激活一次
  const existing = await env.DB.prepare(
    'SELECT email, status FROM purchases WHERE order_id = ?'
  ).bind(orderId).first();
  if (existing && existing.status === 'completed') {
    return json({ pro: true, email: existing.email, idempotent: true });
  }

  const token = await paypalToken(env);
  const res = await fetch(`${ppBase(env)}/v2/checkout/orders/${orderId}/capture`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const data = await res.json();

  const unit = data?.purchase_units?.[0];
  const capture = unit?.payments?.captures?.[0];
  const paid = capture?.status === 'COMPLETED' || capture?.status === 'PENDING';
  const value = parseFloat(unit?.amount?.value || '0');
  const expected = parseFloat(env.PRO_PRICE || '9.90');
  const email = normEmail(unit?.custom_id) || emailFromClient;

  if (!paid) return json({ error: 'not_completed', detail: data }, 402);
  if (!isEmail(email)) return json({ error: 'no_email_on_order' }, 422);
  if (Math.abs(value - expected) > 0.001) return json({ error: 'amount_mismatch', value }, 422);

  await env.DB.prepare(
    `INSERT INTO purchases (email, order_id, capture_id, amount, currency, status, captured_at)
     VALUES (?, ?, ?, ?, ?, 'completed', datetime('now'))
     ON CONFLICT(order_id) DO UPDATE SET status='completed', capture_id=excluded.capture_id`
  ).bind(email, orderId, capture?.id || null, value, 'USD').run();

  return json({ pro: true, email, amount: value });
}

async function verifyWebhook(request, env, rawBody) {
  const token = await paypalToken(env);
  const res = await fetch(`${ppBase(env)}/v1/notifications/verify-webhook-signature`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      auth_algo: request.headers.get('paypal-auth-algo'),
      cert_url: request.headers.get('paypal-cert-url'),
      transmission_id: request.headers.get('paypal-transmission-id'),
      transmission_sig: request.headers.get('paypal-transmission-sig'),
      transmission_time: request.headers.get('paypal-transmission-time'),
      webhook_id: env.PAYPAL_WEBHOOK_ID,
      webhook_event: JSON.parse(rawBody),
    }),
  });
  if (!res.ok) return false;
  const data = await res.json();
  return data.verification_status === 'SUCCESS';
}

async function handleWebhook(request, env) {
  const raw = await request.text();
  let event;
  try { event = JSON.parse(raw); } catch { return json({ error: 'bad_json' }, 400); }

  if (!(await verifyWebhook(request, env, raw))) return json({ error: 'bad_signature' }, 401);

  if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
    const cap = event.resource || {};
    const orderId = cap.supplementary_data?.related_ids?.order_id || cap.id;
    const amount = parseFloat(cap.amount?.value || '0');
    const email = normEmail(cap.custom_id || cap.supplementary_data?.custom_id);
    if (isEmail(email)) {
      await env.DB.prepare(
        `INSERT INTO purchases (email, order_id, capture_id, amount, currency, status, captured_at)
         VALUES (?, ?, ?, ?, ?, 'completed', datetime('now'))
         ON CONFLICT(order_id) DO UPDATE SET status='completed', capture_id=excluded.capture_id`
      ).bind(email, orderId, cap.id || null, amount, cap.amount?.currency_code || 'USD').run();
    }
  }

  if (event.event_type === 'PAYMENT.CAPTURE.REFUNDED') {
    const cap = event.resource || {};
    const orderId = cap.supplementary_data?.related_ids?.order_id || cap.id;
    await env.DB.prepare(
      `UPDATE purchases SET status='refunded' WHERE order_id = ?`
    ).bind(orderId).run();
  }

  return json({ ok: true });
}

/* ---------------------------- 退款 / refund ---------------------------- */

async function paypalRefund(env, captureId, amount, note) {
  const token = await paypalToken(env);
  const res = await fetch(`${ppBase(env)}/v2/payments/captures/${captureId}/refund`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': `refund-${captureId}`,
    },
    body: JSON.stringify({
      amount: { value: Number(amount).toFixed(2), currency_code: 'USD' },
      note_to_payer: (note || 'Refund processed').slice(0, 255),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, status: res.status, data };
  return { ok: true, refundId: data.id, status: data.status };
}

function daysSince(ts) {
  if (!ts) return 9999;
  const t = Date.parse(String(ts).replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return 9999;
  return (Date.now() - t) / 86400000;
}

async function latestPurchase(env, email, orderId) {
  if (orderId) {
    return await env.DB.prepare(
      'SELECT * FROM purchases WHERE order_id = ?'
    ).bind(orderId).first();
  }
  return await env.DB.prepare(
    "SELECT * FROM purchases WHERE email = ? AND status IN ('completed','refunded') ORDER BY id DESC LIMIT 1"
  ).bind(email).first();
}

async function handleRefundRequest(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = normEmail(body.email);
  const reason = String(body.reason || '');
  const note = String(body.note || '').slice(0, 500);

  if (!isEmail(email)) return json({ error: 'valid_email_required' }, 400);
  if (!REFUND_REASONS[reason]) {
    return json({ error: 'invalid_reason', allowed: Object.keys(REFUND_REASONS) }, 400);
  }

  const purchase = await latestPurchase(env, email, body.orderId);
  if (!purchase) return json({ error: 'purchase_not_found' }, 404);
  if (purchase.status === 'refunded') return json({ status: 'already_refunded' });

  const limitDays = Number(env.REFUND_DAYS || 14);
  const age = daysSince(purchase.captured_at);
  if (age > limitDays) {
    await env.DB.prepare(
      `INSERT INTO refund_requests (email, order_id, reason, note, status, decided_at)
       VALUES (?, ?, ?, ?, 'rejected', datetime('now'))`
    ).bind(email, purchase.order_id, reason, note).run();
    return json({ status: 'outside_window', limit_days: limitDays });
  }

  // 幂等：同一订单已提交过未处理申请，直接返回
  const dup = await env.DB.prepare(
    "SELECT id, status FROM refund_requests WHERE order_id = ? AND status IN ('requested','refunded') LIMIT 1"
  ).bind(purchase.order_id).first();
  if (dup) return json({ status: dup.status, id: dup.id, idempotent: true });

  const ins = await env.DB.prepare(
    `INSERT INTO refund_requests (email, order_id, reason, note, status)
     VALUES (?, ?, ?, ?, 'requested')`
  ).bind(email, purchase.order_id, reason, note).run();
  const reqId = ins?.meta?.last_row_id ?? null;

  if (String(env.AUTO_REFUND) !== 'true') {
    return json({ status: 'requested', id: reqId, message: 'Refund request received. We review within 2 business days.' });
  }

  if (!purchase.capture_id) {
    return json({ status: 'requested', id: reqId, message: 'Refund request received. Manual processing required.' });
  }

  const r = await paypalRefund(env, purchase.capture_id, purchase.amount, `Refund ${reason}`);
  if (!r.ok) {
    await env.DB.prepare("UPDATE refund_requests SET status='failed' WHERE id = ?").bind(reqId).run();
    return json({ status: 'failed', detail: r.data }, 502);
  }

  await env.DB.prepare("UPDATE refund_requests SET status='refunded', refund_id=?, decided_at=datetime('now') WHERE id = ?")
    .bind(r.refundId, reqId).run();
  await env.DB.prepare("UPDATE purchases SET status='refunded' WHERE order_id = ?")
    .bind(purchase.order_id).run();

  return json({
    status: 'refunded',
    id: reqId,
    refund_id: r.refundId,
    amount: purchase.amount,
    message: 'Refund issued to your PayPal account. It usually appears within 3-5 business days.',
  });
}

async function handleRefundApprove(request, env) {
  const token = request.headers.get('Authorization') || '';
  if (!env.STATS_TOKEN || token !== `Bearer ${env.STATS_TOKEN}`) {
    return json({ error: 'unauthorized' }, 401);
  }
  const body = await request.json().catch(() => ({}));
  const id = Number(body.id);
  if (!id) return json({ error: 'id required' }, 400);

  const req = await env.DB.prepare('SELECT * FROM refund_requests WHERE id = ?').bind(id).first();
  if (!req) return json({ error: 'not_found' }, 404);
  if (req.status === 'refunded') return json({ status: 'already_refunded' });
  if (req.status !== 'requested') return json({ error: 'not_pending', status: req.status }, 409);

  const purchase = await env.DB.prepare('SELECT * FROM purchases WHERE order_id = ?')
    .bind(req.order_id).first();
  if (!purchase?.capture_id) return json({ error: 'missing_capture_id' }, 422);

  const r = await paypalRefund(env, purchase.capture_id, purchase.amount, `Refund ${req.reason}`);
  if (!r.ok) {
    await env.DB.prepare("UPDATE refund_requests SET status='failed' WHERE id = ?").bind(id).run();
    return json({ status: 'failed', detail: r.data }, 502);
  }
  await env.DB.prepare("UPDATE refund_requests SET status='refunded', refund_id=?, decided_at=datetime('now') WHERE id = ?")
    .bind(r.refundId, id).run();
  await env.DB.prepare("UPDATE purchases SET status='refunded' WHERE order_id = ?").bind(req.order_id).run();
  return json({ status: 'refunded', refund_id: r.refundId });
}

async function handleEnhance(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = normEmail(body.email) || 'anon';
  const style = String(body.style || 'casual');
  const text = String(body.text || '');

  if (!text.trim()) return json({ error: 'text required' }, 400);

  const pro = await isPro(env, email);
  const maxChars = pro ? PRO_CHARS : FREE_CHARS;
  if (text.length > maxChars) {
    return json({ error: 'char_limit', limit: maxChars, pro }, 403);
  }
  if (!pro && !FREE_STYLES.has(style)) {
    return json({ error: 'style_locked', pro: false }, 403);
  }
  if (!STYLES[style]) return json({ error: 'unknown_style' }, 400);

  const used = await usageToday(env, email);
  const daily = pro ? PRO_DAILY : FREE_DAILY;
  if (used.cnt >= daily) {
    return json({ error: 'daily_limit', limit: daily, pro }, 429);
  }

  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.DS_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek-flash',
      messages: [
        {
          role: 'system',
          content:
            'You are a writing editor. Rewrite the user text so it reads naturally and avoids ' +
            'mechanical AI patterns (uniform sentence length, filler transitions, triads, ' +
            'over-hedging, em-dash overuse). Preserve meaning, facts and approximate length. ' +
            `Target style: ${STYLES[style]} Return only the rewritten text.`,
        },
        { role: 'user', content: text },
      ],
      temperature: 0.9,
      max_tokens: 1500,
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    return json({ error: 'upstream_error', status: res.status, detail: detail.slice(0, 300) }, 503);
  }

  const data = await res.json();
  const output = data?.choices?.[0]?.message?.content?.trim() || '';
  await bumpUsage(env, email, text.length);

  return json({ result: output, pro, remaining: Math.max(0, daily - used.cnt - 1) });
}

async function handleStats(request, env) {
  const token = request.headers.get('Authorization') || '';
  if (!env.STATS_TOKEN || token !== `Bearer ${env.STATS_TOKEN}`) {
    return json({ error: 'unauthorized' }, 401);
  }
  const total = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(chars),0) AS chars FROM usage').first();
  const sales = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS revenue FROM purchases WHERE status='completed'"
  ).first();
  return json({ usage: total, sales });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    try {
      if (path === '/api/config' && request.method === 'GET') {
        return json({
          paypalClientId: env.PAYPAL_CLIENT_ID,
          paypalMode: env.PAYPAL_MODE || 'sandbox',
          price: env.PRO_PRICE || '9.90',
          currency: 'USD',
          billing: 'one_time',
        });
      }
      if (path === '/api/order' && request.method === 'POST') return await handleOrder(request, env);
      if (path === '/api/capture' && request.method === 'POST') return await handleCapture(request, env);
      if (path === '/api/refund-request' && request.method === 'POST') return await handleRefundRequest(request, env);
      if (path === '/api/refund-reasons' && request.method === 'GET') {
        return json({ reasons: Object.entries(REFUND_REASONS).map(([code, label]) => ({ code, label })) });
      }
      if (path === '/api/refund/approve' && request.method === 'POST') return await handleRefundApprove(request, env);
      if (path === '/api/webhook/paypal' && request.method === 'POST') return await handleWebhook(request, env);
      if (path === '/api/enhance' && request.method === 'POST') return await handleEnhance(request, env);
      if (path === '/api/stats' && request.method === 'GET') return await handleStats(request, env);
      if (path === '/api/check-pro' && request.method === 'GET') {
        const email = normEmail(url.searchParams.get('email'));
        const pro = await isPro(env, email);
        const used = email ? await usageToday(env, email) : { cnt: 0 };
        return json({ pro, used: used.cnt, daily: pro ? PRO_DAILY : FREE_DAILY });
      }
      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: 'server_error', detail: String(err).slice(0, 200) }, 500);
    }
  },
};
