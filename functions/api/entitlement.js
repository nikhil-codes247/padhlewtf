/**
 * Cloudflare Pages Function: POST /api/entitlement
 *
 * Reconciles the signed-in student's full access against Dodo Payments.
 *
 * The database is only a cache of Dodo's decision. This endpoint re-reads every
 * grant from Dodo, so:
 *   · a refund or a lost dispute revokes access;
 *   · a plan edited by hand in Supabase is reset when no payment backs it;
 *   · a profile downgraded by mistake is healed from the verified payment.
 *
 * Body: none. The account comes from the Bearer token.
 *
 * Environment variables:
 *   DODO_PAYMENTS_API_KEY
 *   DODO_PAYMENTS_ENVIRONMENT     (test_mode | live_mode)
 *   DODO_PRODUCT_ID               (used to scan for a lost grant)
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 *   PADHLE_SUPABASE_SERVICE_KEY   (required to reconcile)
 */
import { reconcileEntitlement } from "../_lib/entitlement.js";
import { rateLimit } from "../_lib/rate-limit.js";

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
  const supabaseUrl = env.PADHLE_SUPABASE_URL;
  const supabaseAnonKey = env.PADHLE_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    return json({ error: "The deployment is not connected to Supabase." }, 500);
  }
  if (!env.DODO_PAYMENTS_API_KEY) {
    return json({ error: "Payments are not configured on this deployment." }, 500);
  }

  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return json({ error: "Sign in first, then check your access.", authRequired: true }, 401);
  }

  const base = supabaseUrl.replace(/\/$/, "");
  const userRes = await fetch(`${base}/auth/v1/user`, {
    headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${token}` },
  });
  if (userRes.status === 401 || userRes.status === 403) {
    return json({ error: "Your sign-in expired. Sign in again.", authRequired: true }, 401);
  }
  if (!userRes.ok) return json({ error: "Could not read your account. Try again." }, 502);

  const user = await userRes.json().catch(() => ({}));
  const uid = user?.id;
  const email = user?.email;
  if (!uid) return json({ error: "Your account has no user id." }, 400);

  // This runs on every boot, so keep it generous but per-account.
  if (!(await rateLimit(env, "entitlement", uid, { max: 30 }))) {
    return json({ error: "Too many checks. Try again in a minute." }, 429);
  }

  const result = await reconcileEntitlement({ env, uid, email, token });
  return json({ ok: true, ...result });
}
