// Main Cloudflare Worker entry point for AITextCoach
// All API routes — static files served by Pages

import {
  isProUser, addProUser, removeProUserBySubscriptionId, getTodayUsage, addUsage,
  trackClick, getStats, type Env,
} from "./db";
import { callDeepSeek, loadBudget, checkBudget } from "./deepseek";
import { CORS_HEADERS, jsonResponse, normalizeEmail } from "./http";
import {
  handleOrder, handleCapture, handleRefundRequest, handleRefundApprove,
  handleRefundReasons, onCaptureCompleted, onCaptureRefunded, paypalBase,
} from "./payments";

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

function getToday(): string {
  return new Date().toISOString().slice(0, 10);
}

const FREE_CHARS = 500;
const PRO_CHARS = 5000;
const FREE_STYLES = new Set(["casual", "concise"]);

// ============ ROUTE HANDLERS ============

async function handleConfig(env: Env): Promise<Response> {
  return jsonResponse({
    paypalClientId: env.PAYPAL_CLIENT_ID,
    paypalMode: env.PAYPAL_MODE,
    paypalPlanId: env.PAYPAL_PLAN_ID,
    price: Number(env.PRO_PRICE || "9.90").toFixed(2),
    currency: "USD",
    billing: "one_time",
    refundDays: Number(env.REFUND_DAYS || "14"),
    freeChars: FREE_CHARS,
    proChars: PRO_CHARS,
    freeStyles: Array.from(FREE_STYLES),
  });
}

async function handleStats(env: Env): Promise<Response> {
  const stats = await getStats(env.DB);
  const budget = checkBudget(await loadBudget(env.KV));
  return jsonResponse({
    ...stats,
    budget: {
      spent: Math.round(budget.spent * 100) / 100,
      limit: budget.limit,
      mode: budget.mode,
    },
  });
}

async function handleEnhance(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const text = body.text || "";
  const style = String(body.style || "casual").toLowerCase();
  const email = normalizeEmail(body.email) || null;

  if (!text || text.length < 3) {
    return jsonResponse({ error: "Text too short (min 3 chars)" }, 400);
  }
  if (text.length > PRO_CHARS) {
    return jsonResponse({ error: `Text too long (max ${PRO_CHARS} chars)` }, 400);
  }

  // Use email if provided, otherwise fall back to IP for quota tracking
  const quotaKey = email || `ip:${getClientIp(request)}`;
  const pro = await isProUser(env.DB, email);

  // Styles are gated server-side; the UI lock alone is not a boundary
  if (!pro && !FREE_STYLES.has(style)) {
    return jsonResponse({ error: "style_locked", style, pro: false }, 403);
  }

  const todayUsage = await getTodayUsage(env.DB, quotaKey);

  if (!pro && todayUsage + text.length > FREE_CHARS) {
    return jsonResponse({
      error: "Daily free limit reached",
      upgrade: true,
      used: todayUsage,
      limit: FREE_CHARS,
      pro: false,
    }, 429);
  }
  if (pro && todayUsage + text.length > PRO_CHARS) {
    return jsonResponse({
      error: "Daily Pro limit reached",
      used: todayUsage,
      limit: PRO_CHARS,
      pro: true,
    }, 429);
  }

  const budget = checkBudget(await loadBudget(env.KV));
  const dsResult = await callDeepSeek(text, style, env, budget.mode);

  if ("error" in dsResult) {
    return jsonResponse({ error: dsResult.error }, 503);
  }

  await addUsage(env.DB, quotaKey, text.length);

  return jsonResponse({
    result: dsResult.result,
    style,
    chars_used: todayUsage + text.length,
    limit: pro ? PRO_CHARS : FREE_CHARS,
    pro,
  });
}

/** Legacy subscription activation (kept for old clients; new flow uses /api/capture) */
async function handleActivatePro(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const subscriptionId = body.subscriptionId || "";
  const email = normalizeEmail(body.email);

  if (!email || !subscriptionId) {
    return jsonResponse({ error: "Missing email or subscriptionId" }, 400);
  }

  try {
    const authResp = await fetch(`${paypalBase(env)}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });

    if (!authResp.ok) {
      return jsonResponse({ error: "PayPal authentication failed" }, 500);
    }

    const authData = await authResp.json() as any;
    const accessToken = authData.access_token;

    const subResp = await fetch(`${paypalBase(env)}/v1/billing/subscriptions/${subscriptionId}`, {
      headers: { "Authorization": `Bearer ${accessToken}` },
    });

    if (!subResp.ok) {
      return jsonResponse({ error: "Invalid subscription" }, 400);
    }

    const subData = await subResp.json() as any;
    if (subData.status !== "ACTIVE") {
      return jsonResponse({ error: "Subscription not active" }, 400);
    }

    await addProUser(env.DB, email, subscriptionId);
    return jsonResponse({ success: true, email });
  } catch (e: any) {
    return jsonResponse({ error: `PayPal verification failed: ${e.message}` }, 500);
  }
}

async function handleTrackClick(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const button = body.button || "";
  if (!button) {
    return jsonResponse({ error: "Missing button" }, 400);
  }

  await trackClick(env.DB, button);
  return jsonResponse({ success: true });
}

async function handlePaypalWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.text();

  const transmissionId = request.headers.get("PAYPAL-TRANSMISSION-ID") || "";
  const transmissionTime = request.headers.get("PAYPAL-TRANSMISSION-TIME") || "";
  const certUrl = request.headers.get("PAYPAL-CERT-URL") || "";
  const authAlgo = request.headers.get("PAYPAL-AUTH-ALGO") || "";
  const transmissionSig = request.headers.get("PAYPAL-TRANSMISSION-SIG") || "";

  try {
    const authResp = await fetch(`${paypalBase(env)}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });

    if (!authResp.ok) return jsonResponse({ error: "PayPal auth failed" }, 500);
    const { access_token } = await authResp.json() as any;

    const verifyResp = await fetch(`${paypalBase(env)}/v1/notifications/verify-webhook-signature`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        transmission_id: transmissionId,
        transmission_time: transmissionTime,
        cert_url: certUrl,
        auth_algo: authAlgo,
        transmission_sig: transmissionSig,
        webhook_id: env.PAYPAL_WEBHOOK_ID,
        webhook_event: JSON.parse(body),
      }),
    });

    if (!verifyResp.ok) return jsonResponse({ error: "Webhook verification failed" }, 400);
    const verifyData = await verifyResp.json() as any;
    if (verifyData.verification_status !== "SUCCESS") {
      return jsonResponse({ error: "Invalid webhook signature" }, 401);
    }

    const event = JSON.parse(body);
    const eventType: string = event.event_type || "";
    const resource = event.resource || {};

    // Legacy subscription events
    const subscriptionId: string = resource?.id || resource?.billing_agreement_id || "";
    if (
      (eventType === "BILLING.SUBSCRIPTION.CANCELLED" || eventType === "BILLING.SUBSCRIPTION.PAYMENT.FAILED") &&
      subscriptionId
    ) {
      await removeProUserBySubscriptionId(env.DB, subscriptionId);
    }

    // One-time payment events
    if (eventType === "PAYMENT.CAPTURE.COMPLETED") {
      await onCaptureCompleted(env, resource);
    }
    if (eventType === "PAYMENT.CAPTURE.REFUNDED") {
      await onCaptureRefunded(env, resource);
    }

    return jsonResponse({ received: true });
  } catch (e: any) {
    return jsonResponse({ error: `Webhook error: ${e.message}` }, 500);
  }
}

async function handleCheckPro(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const email = normalizeEmail(url.searchParams.get("email"));
  if (!email) {
    return jsonResponse({ is_pro: false, pro: false, used: 0, limit: FREE_CHARS });
  }
  const pro = await isProUser(env.DB, email);
  const used = await getTodayUsage(env.DB, email);
  return jsonResponse({
    is_pro: pro,
    pro,
    email,
    used,
    limit: pro ? PRO_CHARS : FREE_CHARS,
  });
}

// ============ MAIN EXPORT ============

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (url.pathname === "/api/config" && method === "GET") {
        return await handleConfig(env);
      }
      if (url.pathname === "/api/stats" && method === "GET") {
        return await handleStats(env);
      }
      if (url.pathname === "/api/enhance" && method === "POST") {
        return await handleEnhance(request, env);
      }
      if (url.pathname === "/api/activate-pro" && method === "POST") {
        return await handleActivatePro(request, env);
      }
      if (url.pathname === "/api/track-click" && method === "POST") {
        return await handleTrackClick(request, env);
      }
      if (url.pathname === "/api/paypal-webhook" && method === "POST") {
        return await handlePaypalWebhook(request, env);
      }
      if (url.pathname === "/api/check-pro" && method === "GET") {
        return await handleCheckPro(request, env);
      }

      // ---- one-time checkout + refunds ----
      if (url.pathname === "/api/order" && method === "POST") {
        return await handleOrder(request, env);
      }
      if (url.pathname === "/api/capture" && method === "POST") {
        return await handleCapture(request, env);
      }
      if (url.pathname === "/api/refund-request" && method === "POST") {
        return await handleRefundRequest(request, env);
      }
      if (url.pathname === "/api/refund-reasons" && method === "GET") {
        return handleRefundReasons();
      }
      if (url.pathname === "/api/refund/approve" && method === "POST") {
        return await handleRefundApprove(request, env);
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (e: any) {
      console.error("Worker error:", e);
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  },
};
