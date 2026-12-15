/**
 * Cloudflare Pages Function: POST /api/verify-payment
 *
 * Verifies a Dodo Payments payment by retrieving it server-side and checking
 * that its status is "succeeded" and that it belongs to the signed-in caller.
 * When valid, activates full access until 10 March 2027.
 *
 * Runs on Cloudflare's edge — DODO_PAYMENTS_API_KEY never reaches the browser.
 * The browser's `payment_id` is only a lookup key; every fact is re-read from
 * Dodo, so a crafted request cannot grant access.
 *
 * Body: { dodo_payment_id }
 *
 * Environment variables (set in Cloudflare dashboard):
 *   DODO_PAYMENTS_API_KEY
 *   DODO_PAYMENTS_ENVIRONMENT   (test_mode | live_mode)
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 *   PADHLE_SUPABASE_SERVICE_KEY   (optional; makes the grant independent of RLS)
 */
import { grantPaidAccess, PLAN, EXPIRES_AT } from "../_lib/grant.js";
import { rateLimit, clientIp } from "../_lib/rate-limit.js";

const AMOUNT_MINOR = 19900;
const CURRENCY = "INR";

const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });

export async function onRequestPost(context) {
  const { request, env } = context;

  const apiKey = env.DODO_PAYMENTS_API_KEY;
  const environment = env.DODO_PAYMENTS_ENVIRONMENT || "test_mode";
  const supabaseUrl = env.PADHLE_SUPABASE_URL;
  const supabaseAnonKey = env.PADHLE_SUPABASE_ANON_KEY;

  if (!apiKey) {
    return json({ error: "Payments are not configured on this deployment." }, 500);
  }
  if (!supabaseUrl || !supabaseAnonKey) {
    return json({ error: "The deployment is not connected to Supabase." }, 500);
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ error: "Request body must be valid JSON." }, 400);
  }

  // Rate limit: 20 verify-payment requests per minute per IP.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "verify-payment", ip, { max: 20 }))) {
    return json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const paymentId = body?.dodo_payment_id;
  const orderId = body?.dodo_order_id || null;
  if (!paymentId) {
    return json({ error: "dodo_payment_id is required." }, 400);
  }

  // Who is signed in? Ask Supabase, which validates the token.
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return json({ error: "Sign in first, then verify your payment.", authRequired: true }, 401);
  }

  const base = supabaseUrl.replace(/\/$/, "");
  const userRes = await fetch(`${base}/auth/v1/user`, {
    headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${token}` },
  });
  if (userRes.status === 401 || userRes.status === 403) {
    return json({ error: "Your sign-in expired. Sign in again.", authRequired: true }, 401);
  }
  if (!userRes.ok) {
    return json({ error: "Could not read your account. Try again." }, 502);
  }
  const user = await userRes.json().catch(() => ({}));
  const uid = user?.id;
  const email = user?.email;
  if (!uid) {
    return json({ error: "Your account has no user id to grant access to." }, 400);
  }

  // Verify the payment server-side by retrieving it from Dodo.
  // Never trust the frontend's claim of success.
  const baseUrl = environment === "live_mode"
    ? "https://live.dodopayments.com"
    : "https://test.dodopayments.com";

  const payRes = await fetch(`${baseUrl}/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });

  if (!payRes.ok) {
    const errText = await payRes.text().catch(() => "");
    console.error("[padhle] Dodo payment lookup failed", payRes.status, errText.slice(0, 500));
    return json({ error: "Could not verify the payment with Dodo Payments." }, 400);
  }

  const payment = await payRes.json().catch(() => ({}));

  // Confirm the payment actually succeeded.
  if (payment?.status !== "succeeded" && payment?.status !== "captured") {
    return json(
      { error: `Payment status is "${payment?.status || "unknown"}", not succeeded. No access granted.` },
      400,
    );
  }

  // Confirm the amount and currency are the ₹199 full-access purchase.
  const amount = Number(payment?.total_amount ?? payment?.amount ?? 0);
  const currency = String(payment?.currency || CURRENCY);
  if (amount !== AMOUNT_MINOR || currency !== CURRENCY) {
    return json({ error: "That payment is not the ₹199 full-access purchase." }, 400);
  }

  // Confirm the payment belongs to the caller. The checkout session bound the
  // Supabase uid in metadata; older payments fall back to the customer email.
  const metadataUid = payment?.metadata?.uid;
  const payerEmail = String(payment?.customer?.email || "").toLowerCase();
  if (metadataUid) {
    if (metadataUid !== uid) {
      return json({ error: "That payment was made with a different account." }, 403);
    }
  } else if (!payerEmail || !email || payerEmail !== String(email).toLowerCase()) {
    return json({ error: "That payment is not linked to your account." }, 403);
  }

  // Grant entitlement to the signed-in caller.
  const grant = await grantPaidAccess({ env, token, uid, email, paymentId, orderId });

  return json({
    ok: true,
    verified: true,
    paid: Boolean(grant.paid),
    plan: grant.paid ? PLAN : null,
    expiresAt: grant.paid ? EXPIRES_AT : null,
    paymentId,
    ...(grant.authRequired ? { authRequired: true } : {}),
    ...(grant.error ? { error: grant.error } : {}),
  });
}
