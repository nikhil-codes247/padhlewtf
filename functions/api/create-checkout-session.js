/**
 * Cloudflare Pages Function: POST /api/create-checkout-session
 *
 * Creates a Dodo Payments checkout session for the one-time ₹199 purchase.
 * Runs on Cloudflare's edge — DODO_PAYMENTS_API_KEY never reaches the browser.
 *
 * Environment variables (set in Cloudflare dashboard):
 *   DODO_PAYMENTS_API_KEY
 *   DODO_PAYMENTS_ENVIRONMENT   (test_mode | live_mode; keep test_mode)
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 */

import { rateLimit, clientIp } from "../_lib/rate-limit.js";

// One-time product: ₹199.00 → 19900 (minor units for INR). Server-fixed.
const AMOUNT_MINOR = 19900;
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
  } catch { /* keep body = {} */ }

  // Rate limit: 10 create-checkout-session requests per minute per IP.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "create-checkout-session", ip, { max: 10 }))) {
    return json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  // Who is signed in? Ask Supabase, which validates the token.
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return json({ error: "Sign in first, then create a checkout session." }, 401);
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
    return json({ error: "Your account has no user id to bind the checkout to." }, 400);
  }

  const productId = env.DODO_PRODUCT_ID;
  if (!productId) {
    return json({ error: "The Dodo Payments product is not configured on this deployment." }, 500);
  }

  // Create Dodo checkout session server-side. Amount comes from the product
  // configuration in Dodo; the client cannot change it. Bind metadata to the
  // uid so the webhook/claim flow can match the payment to the account.
  const baseUrl = environment === "live_mode" ? "https://live.dodopayments.com" : "https://test.dodopayments.com";
  const returnUrl = `${env.PADHLE_SITE_URL || "https://padhle.wtf"}/#/dashboard`;

  const dodoRes = await fetch(`${baseUrl}/checkout-sessions`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      product_cart: [{ product_id: productId, quantity: 1 }],
      customer: { email: email || "", name: user?.user_metadata?.full_name || "" },
      return_url: returnUrl,
      metadata: { purpose: "full_access_until_2027-03-10", uid },
    }),
  });

  if (!dodoRes.ok) {
    const errText = await dodoRes.text().catch(() => "");
    return json({ error: "Could not create the checkout session. Try again." }, 500);
  }

  const session = await dodoRes.json();

  return json({
    checkout_url: session.checkout_url,
    session_id: session.id,
    amount: AMOUNT_MINOR,
    currency: CURRENCY,
  });
}
