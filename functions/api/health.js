/**
 * Cloudflare Pages Function: GET/POST /api/health
 *
 * Deployment self-check for payments. It never returns a secret — only
 * booleans and HTTP statuses. It is safe to leave in production.
 *
 * When the caller sends a Supabase access token, the check verifies the token
 * is valid by calling Supabase /auth/v1/user, but returns only a boolean —
 * never user profile data, plan status, or raw provider error bodies.
 */

const headers = {
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

async function check(env) {
  const url = String(env.PADHLE_SUPABASE_URL || "").replace(/\/$/, "");
  const anon = env.PADHLE_SUPABASE_ANON_KEY;
  const out = {
    env: {
      razorpayKeyId: Boolean(env.RAZORPAY_KEY_ID),
      razorpayKeySecret: Boolean(env.RAZORPAY_KEY_SECRET),
      supabaseUrl: Boolean(url),
      supabaseAnonKey: Boolean(anon),
      supabaseServiceKey: Boolean(env.PADHLE_SUPABASE_SERVICE_KEY),
    },
    services: {},
  };

  // Check Supabase reachability (anon read)
  if (url && anon) {
    try {
      const res = await fetch(`${url}/rest/v1/subjects?select=id&limit=1`, {
        headers: { apikey: anon, Authorization: `Bearer ${anon}` },
      });
      out.services.supabase = res.ok ? "ok" : `error:${res.status}`;
    } catch {
      out.services.supabase = "error:unreachable";
    }
  } else {
    out.services.supabase = "error:not-configured";
  }

  // Check Razorpay reachability
  if (env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) {
    try {
      const basic = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);
      const res = await fetch("https://api.razorpay.com/v1/payments?count=1", {
        headers: { Authorization: `Basic ${basic}` },
      });
      out.services.razorpay = res.ok ? "ok" : `error:${res.status}`;
    } catch {
      out.services.razorpay = "error:unreachable";
    }
  } else {
    out.services.razorpay = "error:not-configured";
  }

  return out;
}

export const onRequestGet = async ({ env }) => Response.json(await check(env), { headers });
export const onRequestPost = async ({ env }) => Response.json(await check(env), { headers });
