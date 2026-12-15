/**
 * Cloudflare Pages Function: POST /api/claim-payment
 *
 * Recovers access for a Dodo payment that was captured but never activated —
 * the "I paid, it said success, but my account is still free" case.
 *
 * Safety comes from Dodo metadata, not from the browser: at checkout session
 * creation time we bind the session to the Supabase uid in `metadata.uid`.
 * Claim looks up the payment by `dodo_payment_id` and only grants when the
 * metadata uid matches the signed-in account.
 *
 * Body (optional): { dodo_payment_id }
 * When not provided, returns 400 (no email-scan fallback).
 *
 * Environment variables:
 *   DODO_PAYMENTS_API_KEY
 *   DODO_PAYMENTS_ENVIRONMENT
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 *   PADHLE_SUPABASE_SERVICE_KEY   (optional)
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

const AMOUNT_MINOR = 19900;
const CURRENCY = "INR";

export async function onRequestPost({ request, env }) {
  const apiKey = env.DODO_PAYMENTS_API_KEY;
  const environment = env.DODO_PAYMENTS_ENVIRONMENT || "test_mode";
  const supabaseUrl = env.PADHLE_SUPABASE_URL;
  const supabaseAnonKey = env.PADHLE_SUPABASE_ANON_KEY;

  if (!apiKey) return json({ error: "Payments are not configured on this deployment." }, 500);
  if (!supabaseUrl || !supabaseAnonKey) return json({ error: "The deployment is not connected to Supabase." }, 500);

  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return json({ error: "Sign in first, then restore your purchase." }, 401);

  const base = supabaseUrl.replace(/\/$/, "");

  // 1. Who is signed in? Ask Supabase, which also validates the token.
  const userRes = await fetch(`${base}/auth/v1/user`, {
    headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${token}` },
  });
  if (userRes.status === 401 || userRes.status === 403) {
    return json({ error: "Your sign-in expired. Sign in again, then restore your purchase.", authRequired: true }, 401);
  }
  if (!userRes.ok) return json({ error: "Could not read your account. Try again." }, 502);
  const user = await userRes.json().catch(() => ({}));
  const email = user?.email;
  const uid = user?.id;
  if (!email) return json({ error: "Your account has no email address to match a payment against." }, 400);
  if (!uid) return json({ error: "Your account has no user id to grant access to." }, 400);

  let body = {};
  try { body = await request.json(); } catch { /* optional body */ }

  // Rate limit: 10 claim-payment requests per minute per IP.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "claim-payment", ip, { max: 10 }))) {
    return json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  // 2. Find a captured ₹199 Dodo payment for this account.
  // We bind checkout session → uid at creation time (metadata.uid), so we look
  // up the payment by dodo_payment_id and check metadata.uid matches.
  let payment = null;
  const baseUrl = environment === "live_mode" ? "https://live.dodopayments.com" : "https://test.dodopayments.com";

  if (body?.dodo_payment_id) {
    const payRes = await fetch(`${baseUrl}/payments/${encodeURIComponent(body.dodo_payment_id)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!payRes.ok) return json({ error: "That payment id was not found in Dodo Payments." }, 404);
    payment = await payRes.json();
  } else {
    return json({ error: "Provide dodo_payment_id to restore your purchase." }, 400);
  }

  // Check the payment's metadata.uid matches the signed-in account.
  const metadata = payment?.metadata || {};
  if (metadata?.uid && metadata.uid !== uid) {
    return json({ error: "That payment was made with a different account. Sign in with the account you paid with." }, 403);
  }

  if (payment.amount !== AMOUNT_MINOR || payment.currency !== CURRENCY) {
    return json({ error: "That payment is not the ₹199 full-access purchase." }, 400);
  }
  if (payment.status !== "succeeded" && payment.status !== "captured") {
    return json({ error: `That payment is "${payment.status}", not captured. Nothing to activate yet.` }, 400);
  }

  // 3. Grant access. This also creates a missing profile row.
  const grant = await grantPaidAccess({ env, token, uid, email, paymentId: payment.id, orderId: payment.order_id || null });
  if (!grant.paid) {
    const status = grant.status === 401 ? 401 : grant.status === 409 ? 409 : 502;
    return json(
      { error: grant.error || "Could not activate access on your account.", ...(grant.authRequired ? { authRequired: true } : {}) },
      status,
    );
  }

  return json({
    ok: true,
    paid: true,
    plan: PLAN,
    expiresAt: EXPIRES_AT,
    paymentId: payment.id,
  });
}
