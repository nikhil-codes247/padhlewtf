/**
 * Cloudflare Pages Function: POST /api/claim-payment
 *
 * Recovers access for a payment that was captured but never activated — the
 * "I paid, it said success, but my account is still free" case.
 *
 * Safety comes from Razorpay order notes, not from the browser: at order
 * creation time we bind the Razorpay order to the Supabase uid in `notes.uid`.
 * Claim looks up the payment by `razorpay_payment_id` (or `razorpay_order_id`)
 * and only grants when `notes.uid` matches the signed-in account.
 *
 * Body (optional): { razorpay_payment_id } or { razorpay_order_id }
 * When neither is provided, returns 400 (no email-scan fallback).
 *
 * Environment variables:
 *   RAZORPAY_KEY_ID
 *   RAZORPAY_KEY_SECRET
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 *   PADHLE_SUPABASE_SERVICE_KEY   (optional)
 */
import { grantPaidAccess, PLAN, EXPIRES_AT } from "../_lib/grant.js";
import { rateLimit, clientIp } from "../_lib/rate-limit.js";

const AMOUNT_PAISE = 19900;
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

const sameEmail = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

export async function onRequestPost({ request, env }) {
  const keyId = env.RAZORPAY_KEY_ID;
  const keySecret = env.RAZORPAY_KEY_SECRET;
  const supabaseUrl = env.PADHLE_SUPABASE_URL;
  const supabaseAnonKey = env.PADHLE_SUPABASE_ANON_KEY;

  if (!keyId || !keySecret) return json({ error: "Payments are not configured on this deployment." }, 500);
  if (!supabaseUrl || !supabaseAnonKey) return json({ error: "The deployment is not connected to Supabase." }, 500);

  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return json({ error: "Sign in first, then restore your purchase." }, 401);

  const base = supabaseUrl.replace(/\/$/, "");
  const basic = "Basic " + btoa(`${keyId}:${keySecret}`);

  // 1. Who is signed in? Ask Supabase, which also validates the token.
  const userRes = await fetch(`${base}/auth/v1/user`, {
    headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${token}` },
  });
  // Supabase Auth answers 401 for an expired token and 403 (`bad_jwt`) for an
  // unreadable one. Both mean "sign in again", not "the server is broken".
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

  // 2. Find a captured ₹199 payment for this account.
  // We bind order → uid at creation time (notes.uid), so we look up by
  // payment_id or order_id and check notes.uid matches. No email scanning.
  let payment = null;
  let orderId = null;

  if (body?.razorpay_payment_id) {
    const payRes = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(body.razorpay_payment_id)}`, {
      headers: { Authorization: basic },
    });
    if (!payRes.ok) return json({ error: "That payment id was not found in Razorpay." }, 404);
    payment = await payRes.json();
    orderId = payment?.order_id;
  } else if (body?.razorpay_order_id) {
    orderId = body.razorpay_order_id;
    const orderRes = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, {
      headers: { Authorization: basic },
    });
    if (!orderRes.ok) return json({ error: "That order id was not found in Razorpay." }, 404);
    const order = await orderRes.json();
    // Bind check: the order's notes.uid must match the signed-in account.
    if (!sameEmail(order?.notes?.uid, uid)) {
      return json({ error: "That payment was made with a different account. Sign in with the account you paid with." }, 403);
    }
    // Fetch the latest payment for this order.
    const payRes = await fetch(`https://api.razorpay.com/v1/payments?order_id=${encodeURIComponent(orderId)}&count=10`, {
      headers: { Authorization: basic },
    });
    if (!payRes.ok) return json({ error: "Could not look up payments for this order." }, 502);
    const list = await payRes.json().catch(() => ({}));
    const items = list?.items || [];
    payment = items.find((p) => p.status === "captured" && p.amount === AMOUNT_PAISE && p.currency === CURRENCY) || null;
    if (!payment) return json({ error: "No captured ₹199 payment was found for this order." }, 404);
  } else {
    return json({ error: "Provide razorpay_payment_id or razorpay_order_id to restore your purchase." }, 400);
  }

  // Double-check the payment's notes.uid matches (in case payment was fetched directly).
  if (payment?.notes?.uid && !sameEmail(payment.notes.uid, uid)) {
    return json({ error: "That payment was made with a different account. Sign in with the account you paid with." }, 403);
  }

  if (payment.amount !== AMOUNT_PAISE || payment.currency !== CURRENCY) {
    return json({ error: "That payment is not the ₹199 full-access purchase." }, 400);
  }
  if (payment.status !== "captured" && payment.status !== "authorized") {
    return json({ error: `That payment is "${payment.status}", not captured. Nothing to activate yet.` }, 400);
  }

  // 3. Grant access. This also creates a missing profile row.
  const grant = await grantPaidAccess({ env, token, uid, email, paymentId: payment.id, orderId });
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
