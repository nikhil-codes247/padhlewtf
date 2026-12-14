/**
 * Cloudflare Pages Function: POST /api/verify-payment
 *
 * Verifies a Razorpay payment signature and, when valid, activates full access
 * for the signed-in caller until 10 March 2027.
 *
 * Runs on Cloudflare's edge — RAZORPAY_KEY_SECRET never reaches the browser.
 *
 * Environment variables (set in Cloudflare dashboard):
 *   RAZORPAY_KEY_ID
 *   RAZORPAY_KEY_SECRET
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

/** Razorpay signature algorithm: HMAC-SHA256(order_id + "|" + payment_id, key_secret). */
async function validSignature(orderId, paymentId, signature, keySecret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keySecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${orderId}|${paymentId}`));
  const expected = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return expected === signature;
}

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
  } catch {
    return json({ error: "Request body must be valid JSON." }, 400);
  }

  // Rate limit: 20 verify-payment requests per minute per IP.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "verify-payment", ip, { max: 20 }))) {
    return json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const { razorpay_payment_id: paymentId, razorpay_order_id: orderId, razorpay_signature: signature } = body;
  if (!paymentId || !orderId || !signature) {
    return json(
      { error: "razorpay_payment_id, razorpay_order_id and razorpay_signature are all required." },
      { status: 400 },
    );
  }

  // Verify the Razorpay signature server-side.
  if (!(await validSignature(orderId, paymentId, signature, keySecret))) {
    return json(
      { error: "Payment signature did not match. This payment was not authorised." },
      { status: 400 },
    );
  }

  // Signature is valid. Who is signed in? Ask Supabase, which validates the token.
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
