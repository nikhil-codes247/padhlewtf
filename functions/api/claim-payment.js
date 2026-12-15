/**
 * Cloudflare Pages Function: POST /api/claim-payment
 *
 * Recovers access for a Dodo payment that was captured but never activated —
 * the "I paid, it said success, but my account is still free" case.
 *
 * Safety comes from Dodo metadata, not from the browser: at checkout session
 * creation time we bind the session to the Supabase uid in `metadata.uid`.
 * Claim looks up the payment by `dodo_payment_id` and only grants when the
 * metadata uid matches the signed-in account (older payments fall back to the
 * customer email).
 *
 * Body: { dodo_payment_id }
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

export async function onRequestPost({ request, env }) {
  const apiKey = env.DODO_PAYMENTS_API_KEY;
  const environment = env.DODO_PAYMENTS_ENVIRONMENT || "test_mode";
  const supabaseUrl = env.PADHLE_SUPABASE_URL;
  const supabaseAnonKey = env.PADHLE_SUPABASE_ANON_KEY;

  if (!apiKey) return json({ error: "Payments are not configured on this deployment." }, 500);
  if (!supabaseUrl || !supabaseAnonKey) return json({ error: "The deployment is not connected to Supabase." }, 500);

  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return json({ error: "Sign in first, then restore your purchase.", authRequired: true }, 401);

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
  if (!uid) return json({ error: "Your account has no user id to grant access to." }, 400);

  let body = {};
  try { body = await request.json(); } catch { /* optional body */ }

  // Rate limit: 10 claim-payment requests per minute per IP.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "claim-payment", ip, { max: 10 }))) {
    return json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const paymentId = body?.dodo_payment_id;
  if (!paymentId) {
    // 404 keeps the automatic recovery quiet: there is simply nothing saved on
    // this browser to restore. A payment made elsewhere was already granted by
    // the webhook.
    return json({ error: "No saved payment to restore on this browser. If you paid, reload the Account page." }, 404);
  }

  // 2. Fetch the payment from Dodo. The browser only supplies the id.
  const baseUrl = environment === "live_mode"
    ? "https://live.dodopayments.com"
    : "https://test.dodopayments.com";

  const payRes = await fetch(`${baseUrl}/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!payRes.ok) return json({ error: "That payment id was not found in Dodo Payments." }, 404);
  const payment = await payRes.json().catch(() => ({}));

  // 3. Confirm the payment belongs to the signed-in account.
  const metadataUid = payment?.metadata?.uid;
  const payerEmail = String(payment?.customer?.email || "").toLowerCase();
  if (metadataUid) {
    if (metadataUid !== uid) {
      return json({ error: "That payment was made with a different account. Sign in with the account you paid with." }, 403);
    }
  } else if (!payerEmail || !email || payerEmail !== String(email).toLowerCase()) {
    return json({ error: "That payment is not linked to your account." }, 403);
  }

  const amount = Number(payment?.total_amount ?? payment?.amount ?? 0);
  const currency = String(payment?.currency || CURRENCY);
  if (amount !== AMOUNT_MINOR || currency !== CURRENCY) {
    return json({ error: "That payment is not the ₹199 full-access purchase." }, 400);
  }
  if (payment?.status !== "succeeded" && payment?.status !== "captured") {
    return json({ error: `That payment is "${payment?.status || "unknown"}", not captured. Nothing to activate yet.` }, 400);
  }

  // 4. Grant access. This also creates a missing profile row.
  const confirmedPaymentId = payment?.payment_id || payment?.id || paymentId;
  const grant = await grantPaidAccess({
    env,
    token,
    uid,
    email,
    paymentId: confirmedPaymentId,
    orderId: payment?.order_id || null,
  });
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
    paymentId: confirmedPaymentId,
  });
}
