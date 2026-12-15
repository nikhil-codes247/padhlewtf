/**
 * Cloudflare Pages Function: POST /api/verify-payment
 *
 * Verifies a Dodo Payments payment by retrieving it server-side and checking
 * that its status is "succeeded". When valid, activates full access for the
 * signed-in caller until 10 March 2027.
 *
 * Runs on Cloudflare's edge — DODO_PAYMENTS_API_KEY never reaches the browser.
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

  const { dodo_payment_id: paymentId, dodo_order_id: orderId } = body;
  if (!paymentId) {
    return json(
      { error: "dodo_payment_id is required." },
      { status: 400 },
    );
  }

  // Verify the payment server-side by retrieving it from Dodo.
  // Never trust the frontend's claim of success.
  const baseUrl = environment === "live_mode" ? "https://live.dodopayments.com" : "https://test.dodopayments.com";
  const payRes = await fetch(`${baseUrl}/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });

  if (!payRes.ok) {
    return json(
      { error: "Could not verify the payment with Dodo Payments." },
      { status: 400 },
    );
  }

  const payment = await payRes.json();

  // Confirm the payment actually succeeded.
  if (payment.status !== "succeeded" && payment.status !== "captured") {
    return json(
      { error: `Payment status is "${payment.status}", not succeeded. No access granted.` },
      { status: 400 },
    );
  }

  // Confirm the amount is correct (₹199 = 19900 minor units for INR).
  const amount = payment.amount || payment.amount_minor || 0;
  const currency = payment.currency || "INR";
  if (amount !== 19900 || currency !== "INR") {
    return json(
      { error: "That payment is not the ₹199 full-access purchase." },
      { status: 400 },
    );
  }

  // Who is signed in? Ask Supabase, which validates the token.
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return json({ error: "Sign in first, then verify your payment." }, 401);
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
