/**
 * Cloudflare Pages Function: POST /api/create-checkout-session
 *
 * Creates a Dodo Payments checkout session for the one-time ₹199 purchase.
 * Runs on Cloudflare's edge — DODO_PAYMENTS_API_KEY never reaches the browser.
 *
 * Environment variables (set in Cloudflare dashboard):
 *   DODO_PAYMENTS_API_KEY          (Dodo secret key; sk_test_… for test, dodo_live_… for live)
 *   DODO_PAYMENTS_ENVIRONMENT      (test_mode | live_mode)
 *   DODO_PRODUCT_ID                (pdt_… for the Padhle.wtf ₹199 product)
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 *   PADHLE_SITE_URL                (optional; defaults to https://padhle.wtf)
 */

import { rateLimit, clientIp } from "../_lib/rate-limit.js";

const CURRENCY = "INR";
const AMOUNT_MINOR = 19900; // ₹199.00 — informational; Dodo charges the product price.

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
  const productId = env.DODO_PRODUCT_ID;

  if (!apiKey) {
    return json({ error: "Payments are not configured on this deployment." }, 500);
  }
  if (!supabaseUrl || !supabaseAnonKey) {
    return json({ error: "The deployment is not connected to Supabase." }, 500);
  }
  if (!productId) {
    return json({ error: "The Dodo Payments product is not configured on this deployment." }, 500);
  }

  // Rate limit: 10 create-checkout-session requests per minute per IP.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "create-checkout-session", ip, { max: 10 }))) {
    return json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  // Who is signed in? Ask Supabase, which validates the token.
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return json({ error: "Sign in first, then create a checkout session.", authRequired: true }, 401);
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
  if (!email) {
    return json({ error: "Your account has no email address for the receipt." }, 400);
  }

  // Dodo returns the customer to this URL with ?payment_id=…&status=… appended.
  // Keep it free of a hash fragment so the parameters land in the real query
  // string where completeCheckoutReturn() can read them.
  const siteUrl = String(env.PADHLE_SITE_URL || "https://padhle.wtf").replace(/\/+$/, "");
  const returnUrl = `${siteUrl}/?checkout=return`;

  const customer = { email };
  const fullName = user?.user_metadata?.full_name || user?.user_metadata?.name;
  if (fullName) customer.name = String(fullName);

  // Create the checkout session server-side. The price comes from the product
  // in Dodo, so the browser cannot change the amount. `metadata.uid` binds the
  // payment to this Supabase account for the webhook and the claim endpoint.
  const baseUrl = environment === "live_mode"
    ? "https://live.dodopayments.com"
    : "https://test.dodopayments.com";

  const dodoRes = await fetch(`${baseUrl}/checkouts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      product_cart: [{ product_id: productId, quantity: 1 }],
      customer,
      billing_currency: CURRENCY,
      return_url: returnUrl,
      metadata: { uid, product: "padhle_full_access_2027" },
    }),
  });

  if (!dodoRes.ok) {
    const errText = await dodoRes.text().catch(() => "");
    console.error("[padhle] Dodo checkout session failed", dodoRes.status, errText.slice(0, 500));
    return json({ error: `Could not create the checkout session (Dodo HTTP ${dodoRes.status}). Try again.` }, 502);
  }

  const session = await dodoRes.json().catch(() => ({}));
  const checkoutUrl = session?.checkout_url;
  const sessionId = session?.session_id || session?.id || null;

  if (!checkoutUrl) {
    console.error("[padhle] Dodo checkout session returned no checkout_url", JSON.stringify(session).slice(0, 500));
    return json({ error: "Dodo did not return a checkout URL. Try again." }, 502);
  }

  return json({
    checkout_url: checkoutUrl,
    session_id: sessionId,
    amount: AMOUNT_MINOR,
    currency: CURRENCY,
  });
}
