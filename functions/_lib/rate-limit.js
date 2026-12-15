/**
 * Sliding-window rate limiter using Cloudflare KV.
 *
 * Keys are namespaced by endpoint + identifier (IP or user id) + time window.
 * Values are request counts with a TTL of 2 minutes (2 windows).
 *
 * Usage:
 *   import { rateLimit } from "../_lib/rate-limit.js";
 *   const allowed = await rateLimit(env, "create-checkout-session", ip, { max: 10, windowMs: 60000 });
 *   if (!allowed) return json({ error: "Rate limited." }, 429);
 */

const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMIT_TTL_S = 120; // 2 minutes

/**
 * Check and increment the rate limit counter for a given key.
 * Returns true if the request is allowed, false if rate limited.
 */
export async function rateLimit(env, endpoint, identifier, { max = 10, windowMs = RATE_LIMIT_WINDOW_MS } = {}) {
  const kv = env.RATE_LIMIT_KV;
  if (!kv) {
    // No KV binding — fail open (allow the request) rather than blocking everything.
    return true;
  }

  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const key = `ratelimit:${endpoint}:${identifier}:${windowStart}`;

  try {
    const current = await kv.get(key);
    const count = current ? parseInt(current, 10) : 0;

    if (count >= max) {
      return false;
    }

    await kv.put(key, String(count + 1), { expirationTtl: RATE_LIMIT_TTL_S });
    return true;
  } catch {
    // Fail open on KV errors.
    return true;
  }
}

/**
 * Extract the client IP from the request headers.
 */
export function clientIp(request) {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf;
  const xff = request.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}
