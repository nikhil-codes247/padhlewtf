/**
 * Cloudflare Pages Function: POST /api/create-order
 *
 * Creates a Razorpay order for the one-time ₹199 purchase.
 * Runs on Cloudflare's edge — RAZORPAY_KEY_SECRET never reaches the browser.
 *
 * Environment variables (set in Cloudflare dashboard):
 *   RAZORPAY_KEY_ID
 *   RAZORPAY_KEY_SECRET
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 */

import { rateLimit, clientIp } from "../_lib/rate-limit.js";

// One-time product: ₹199.00 → 19900 paise. Server-fixed; client cannot change it.
const AMOUNT_PAISE = 19900;
const CURRENCY = "INR";
const RECEIPT_PREFIX = "padhle-full-access";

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

  const keyId = env.RAZORPAY_KEY_ID;
  const keySecret = env.RAZORPAY_KEY_SECRET;
  const supabaseUrl = env.PADHLE_SUPABASE_URL;
  const supabaseAnonKey = env.PADHLE_SUPABASE_ANON_KEY;

  if (!keyId || !keySecret) {
    return json({ error: "Payments are not configured on this deployment." }, 500);
  }
  if (!supabaseUrl || !supabaseAnonKey) {
    return json({ error: "The deployment is not connected to Supabase." }, 500);
  }

  let body = {};
  try {
    body = await request.json();
  } catch { /* keep body = {} */ }

  // Rate limit: 10 create-order requests per minute per IP.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "create-order", ip, { max: 10 }))) {
    return json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  // Who is signed in? Ask Supabase, which validates the token.
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return json({ error: "Sign in first, then create a payment order." }, 401);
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
  if (!uid) {
    return json({ error: "Your account has no user id to bind the payment to." }, 400);
  }

  // Create Razorpay order server-side. Amount is server-fixed (₹199);
  // the client cannot change it. Bind the order to the uid so claim-payment
  // can look it up without scanning by email.
  const razorpayRes = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      "Authorization": "Basic " + btoa(keyId + ":" + keySecret),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: AMOUNT_PAISE, // server-fixed: ₹199
      currency: CURRENCY,
      receipt: `${RECEIPT_PREFIX}_${Date.now()}`,
      notes: { purpose: "full_access_until_2027-03-10", uid },
    }),
  });

  if (!razorpayRes.ok) {
    const errText = await razorpayRes.text().catch(() => "");
    return json({ error: "Could not create the payment order. Try again." }, 500);
  }

  const order = await razorpayRes.json();

  return json({
    order_id: order.id,
    amount: order.amount,
    currency: order.currency,
  });
}
