// One-time (non-subscription) PayPal checkout + refund flow
// Uses PayPal Orders v2 (intent=CAPTURE) and Payments v2 refunds.

import {
  type Env,
  addProUser,
  revokeProUser,
  recordPurchase,
  getPurchaseByOrderId,
  latestPurchaseByEmail,
  markPurchaseRefunded,
  insertRefundRequest,
  openRefundForOrder,
  getRefundRequest,
  setRefundRequestStatus,
  trackClick,
} from "./db";
import { jsonResponse, normalizeEmail, isEmail } from "./http";

/** Structured refund reasons shown to the customer on /refund */
export const REFUND_REASONS: Record<string, string> = {
  not_better: "The rewritten text was not better than my original",
  used_once: "I only needed it for a single task",
  free_enough: "The free plan turned out to be enough for me",
  not_working: "Something did not work (errors, wrong style, or limits)",
  changed_mind: "I bought by mistake or changed my mind",
};

export function paypalBase(env: Env): string {
  return env.PAYPAL_MODE === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

export async function paypalToken(env: Env): Promise<string> {
  const auth = btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`);
  const res = await fetch(`${paypalBase(env)}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw new Error(`paypal oauth ${res.status}`);
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

function proPrice(env: Env): number {
  return Number(env.PRO_PRICE || "9.90");
}

// ============ HANDLERS ============

export async function handleOrder(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const email = normalizeEmail(body.email);
  if (!isEmail(email)) return jsonResponse({ error: "valid_email_required" }, 400);

  const token = await paypalToken(env);
  const amount = proPrice(env).toFixed(2);

  const res = await fetch(`${paypalBase(env)}/v2/checkout/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          reference_id: "pro-onetime",
          custom_id: email,
          description: "AI Text Coach Pro (one-time)",
          amount: { currency_code: "USD", value: amount },
        },
      ],
      application_context: {
        brand_name: "AI Text Coach",
        user_action: "PAY_NOW",
        shipping_preference: "NO_SHIPPING",
      },
    }),
  });

  const data = (await res.json()) as any;
  if (!res.ok) {
    await trackClick(env.DB, "order_failed");
    return jsonResponse({ error: "order_failed", detail: data }, 502);
  }

  // Funnel visibility: a created order is a real intent signal even if the buyer abandons PayPal.
  await trackClick(env.DB, "order_created");
  return jsonResponse({ id: data.id, amount, currency: "USD" });
}

export async function handleCapture(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const orderId = String(body.orderId || "").trim();
  if (!orderId) return jsonResponse({ error: "orderId required" }, 400);

  // Idempotency: an already-captured order must not be captured twice
  const existing = await getPurchaseByOrderId(env.DB, orderId);
  if (existing && existing.status === "completed") {
    return jsonResponse({ pro: true, email: existing.email, idempotent: true });
  }

  const token = await paypalToken(env);
  const res = await fetch(`${paypalBase(env)}/v2/checkout/orders/${orderId}/capture`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const data = (await res.json()) as any;

  const unit = data?.purchase_units?.[0];
  const capture = unit?.payments?.captures?.[0];
  const status = capture?.status;
  const paid = status === "COMPLETED" || status === "PENDING";
  const value = parseFloat(unit?.amount?.value || "0");
  const email = normalizeEmail(unit?.custom_id) || normalizeEmail(body.email);

  if (!paid) return jsonResponse({ error: "not_completed", detail: data }, 402);
  if (!isEmail(email)) return jsonResponse({ error: "no_email_on_order" }, 422);
  if (Math.abs(value - proPrice(env)) > 0.001) {
    return jsonResponse({ error: "amount_mismatch", value }, 422);
  }

  await recordPurchase(env.DB, {
    email,
    orderId,
    captureId: capture?.id || null,
    amount: value,
    currency: unit?.amount?.currency_code || "USD",
  });
  await addProUser(env.DB, email);

  return jsonResponse({ pro: true, email, amount: value });
}

// ============ REFUNDS ============

async function refundCapture(
  env: Env,
  captureId: string,
  amount: number,
  note: string
): Promise<{ ok: boolean; refundId?: string; detail?: unknown }> {
  const token = await paypalToken(env);
  const res = await fetch(`${paypalBase(env)}/v2/payments/captures/${captureId}/refund`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": `refund-${captureId}`,
    },
    body: JSON.stringify({
      amount: { value: amount.toFixed(2), currency_code: "USD" },
      note_to_payer: note.slice(0, 255),
    }),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) return { ok: false, detail: data };
  return { ok: true, refundId: data.id };
}

function daysSince(ts: string | null): number {
  if (!ts) return 9999;
  const parsed = Date.parse(String(ts).replace(" ", "T") + "Z");
  if (Number.isNaN(parsed)) return 9999;
  return (Date.now() - parsed) / 86400000;
}

export function handleRefundReasons(): Response {
  return jsonResponse({
    reasons: Object.entries(REFUND_REASONS).map(([code, label]) => ({ code, label })),
    window_days: 14,
  });
}

export async function handleRefundRequest(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const email = normalizeEmail(body.email);
  const reason = String(body.reason || "");
  const note = String(body.note || "").slice(0, 500);

  if (!isEmail(email)) return jsonResponse({ error: "valid_email_required" }, 400);
  if (!REFUND_REASONS[reason]) {
    return jsonResponse({ error: "invalid_reason", allowed: Object.keys(REFUND_REASONS) }, 400);
  }

  const purchase = body.orderId
    ? await getPurchaseByOrderId(env.DB, String(body.orderId))
    : await latestPurchaseByEmail(env.DB, email);

  if (!purchase) return jsonResponse({ error: "purchase_not_found" }, 404);
  if (purchase.status === "refunded") return jsonResponse({ status: "already_refunded" });

  const limitDays = Number(env.REFUND_DAYS || "14");
  if (daysSince(purchase.captured_at) > limitDays) {
    const id = await insertRefundRequest(env.DB, { email, orderId: purchase.order_id, reason, note });
    await setRefundRequestStatus(env.DB, id, "rejected");
    return jsonResponse({ status: "outside_window", limit_days: limitDays });
  }

  const dup = await openRefundForOrder(env.DB, purchase.order_id);
  if (dup) return jsonResponse({ status: dup.status, id: dup.id, idempotent: true });

  const id = await insertRefundRequest(env.DB, { email, orderId: purchase.order_id, reason, note });

  if (String(env.AUTO_REFUND) !== "true") {
    return jsonResponse({
      status: "requested",
      id,
      message: "Refund request received. We review within 2 business days.",
    });
  }

  if (!purchase.capture_id) {
    return jsonResponse({
      status: "requested",
      id,
      message: "Refund request received. Manual processing required.",
    });
  }

  const r = await refundCapture(env, purchase.capture_id, purchase.amount, `Refund: ${reason}`);
  if (!r.ok) {
    await setRefundRequestStatus(env.DB, id, "failed");
    return jsonResponse({ status: "failed", detail: r.detail }, 502);
  }

  await setRefundRequestStatus(env.DB, id, "refunded", r.refundId || null);
  await markPurchaseRefunded(env.DB, purchase.order_id);
  await revokeProUser(env.DB, email);

  return jsonResponse({
    status: "refunded",
    id,
    refund_id: r.refundId,
    amount: purchase.amount,
    message: "Refund issued to your PayPal account. It usually appears within 3-5 business days.",
  });
}

/** Manual approval path, used when AUTO_REFUND=false. Requires X-Admin-Token. */
export async function handleRefundApprove(request: Request, env: Env): Promise<Response> {
  const token = request.headers.get("X-Admin-Token") || "";
  if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const id = Number(body.id);
  if (!id) return jsonResponse({ error: "id required" }, 400);

  const req = await getRefundRequest(env.DB, id);
  if (!req) return jsonResponse({ error: "not_found" }, 404);
  if (req.status === "refunded") return jsonResponse({ status: "already_refunded" });
  if (req.status !== "requested") return jsonResponse({ error: "not_pending", status: req.status }, 409);

  const purchase = await getPurchaseByOrderId(env.DB, req.order_id);
  if (!purchase?.capture_id) return jsonResponse({ error: "missing_capture_id" }, 422);

  const r = await refundCapture(env, purchase.capture_id, purchase.amount, `Refund: ${req.reason}`);
  if (!r.ok) {
    await setRefundRequestStatus(env.DB, id, "failed");
    return jsonResponse({ status: "failed", detail: r.detail }, 502);
  }

  await setRefundRequestStatus(env.DB, id, "refunded", r.refundId || null);
  await markPurchaseRefunded(env.DB, req.order_id);
  await revokeProUser(env.DB, req.email);
  return jsonResponse({ status: "refunded", refund_id: r.refundId });
}

// ============ WEBHOOK EVENT HANDLERS ============

/** PAYMENT.CAPTURE.COMPLETED — activates Pro even if the buyer closed the tab */
export async function onCaptureCompleted(env: Env, resource: any): Promise<void> {
  const orderId = resource?.supplementary_data?.related_ids?.order_id || resource?.id;
  const email = normalizeEmail(resource?.custom_id || resource?.supplementary_data?.custom_id);
  const amount = parseFloat(resource?.amount?.value || "0");
  if (!orderId || !isEmail(email)) return;

  await recordPurchase(env.DB, {
    email,
    orderId: String(orderId),
    captureId: resource?.id || null,
    amount,
    currency: resource?.amount?.currency_code || "USD",
  });
  await addProUser(env.DB, email);
}

/** PAYMENT.CAPTURE.REFUNDED — revokes Pro */
export async function onCaptureRefunded(env: Env, resource: any): Promise<void> {
  const orderId = resource?.supplementary_data?.related_ids?.order_id || resource?.id;
  if (!orderId) return;
  const purchase = await getPurchaseByOrderId(env.DB, String(orderId));
  if (!purchase) return;
  await markPurchaseRefunded(env.DB, String(orderId));
  await revokeProUser(env.DB, purchase.email);
}
