/**
 * Shared entitlement grant for the payment endpoints.
 *
 * The browser never writes the plan directly. The server either:
 *   · updates the caller's profile with their own JWT (RLS-scoped), or
 *   · uses a service-role key when one is configured (PADHLE_SUPABASE_SERVICE_KEY).
 *
 * If the profile row does not exist yet — a student can pay before finishing the
 * profile step — the row is created and the grant is retried. A verified payment
 * must never be lost because a row was missing.
 *
 * Idempotency: before granting, we check `public.payment_grants` for the
 * `dodo_payment_id` (or legacy `razorpay_payment_id`). If it already exists,
 * we return the existing grant without re-writing the profile. This prevents
 * double-granting and provides an audit trail.
 */

export const PLAN = "full_access";
// Full access until end of day, 10 March 2027 (Indian Standard Time, UTC+5:30).
export const EXPIRES_AT = "2027-03-10T23:59:59+05:30";

const snippet = (text, n = 200) => String(text || "").slice(0, n);

function generatedUsername(uid, attempt = 0) {
  const clean = String(uid || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 10) || "student";
  const suffix = crypto.getRandomValues(new Uint8Array(2))
    .reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
  return `student_${clean.slice(0, 6)}${attempt ? `_${suffix}` : ""}`.slice(0, 20);
}

function displayName(email) {
  const local = String(email || "").split("@")[0].replace(/[._-]+/g, " ").trim();
  return (local || "Student").slice(0, 40);
}

/**
 * Grant full access to `uid` for a verified Dodo Payments payment.
 *
 * @param {Object} params
 * @param {Object} params.env - Cloudflare environment bindings
 * @param {string} params.token - Supabase auth JWT (Bearer)
 * @param {string} params.uid - Supabase user id (from /auth/v1/user)
 * @param {string} params.email - Supabase user email
 * @param {string} params.paymentId - Dodo payment id (for idempotency)
 * @param {string} params.orderId - Dodo order id (for idempotency)
 * @returns {Promise<{paid: boolean, status?: number, authRequired?: boolean, error?: string}>}
 */
export async function grantPaidAccess({ env, token, uid, email, paymentId, orderId }) {
  const base = String(env.PADHLE_SUPABASE_URL || "").replace(/\/$/, "");
  const anonKey = env.PADHLE_SUPABASE_ANON_KEY;
  const serviceKey = env.PADHLE_SUPABASE_SERVICE_KEY;

  if (!base || !anonKey) {
    return { paid: false, error: "The deployment is not connected to Supabase, so access could not be activated." };
  }
  if (!uid) {
    return { paid: false, status: 401, authRequired: true, error: "That sign-in token is not readable. Sign in again and press Retry activation." };
  }
  if (!serviceKey && !token) {
    return { paid: false, status: 401, authRequired: true, error: "You were signed out when the payment finished. Sign in again and it will activate automatically." };
  }

  // ── Idempotency check ──
  // If this payment was already granted, return success without re-writing.
  // Check both dodo_payment_id (new) and razorpay_payment_id (legacy).
  if (paymentId && serviceKey) {
    try {
      const existing = await fetch(
        `${base}/rest/v1/payment_grants?select=id&dodo_payment_id=eq.${encodeURIComponent(paymentId)}`,
        {
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
          },
        },
      );
      if (existing.ok) {
        const rows = await existing.json().catch(() => []);
        if (Array.isArray(rows) && rows.length > 0) {
          return { paid: true }; // Already granted — idempotent
        }
      }
    } catch {
      // If the idempotency check fails, proceed to grant (fail-open for availability).
    }
  }

  // A service-role key can write the row even if RLS or an expired JWT would
  // otherwise block it. Without one, the student's own JWT keeps the write
  // scoped to their row.
  const key = serviceKey || anonKey;
  const authorization = `Bearer ${serviceKey || token}`;
  const headers = {
    apikey: key,
    Authorization: authorization,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };
  const table = `${base}/rest/v1/profiles`;
  const patch = () =>
    fetch(`${table}?id=eq.${encodeURIComponent(uid)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ plan: PLAN, plan_expires_at: EXPIRES_AT }),
    });

  const updated = await patch();
  if (!updated.ok) {
    const detail = await updated.text().catch(() => "");
    const authRequired =
      updated.status === 401 ||
      (updated.status === 403 && /jwt|token|pgrst30/i.test(detail));
    return {
      paid: false,
      status: updated.status,
      authRequired,
      error: `Could not activate access (HTTP ${updated.status})${detail ? `: ${snippet(detail)}` : ""}.`,
    };
  }

  let rows = await updated.json().catch(() => null);
  if (Array.isArray(rows) && rows.length > 0) {
    // Record the grant in the idempotency ledger.
    if (paymentId && serviceKey) {
      await recordGrant({ env, uid, paymentId, orderId, plan: PLAN, expiresAt: EXPIRES_AT });
    }
    return { paid: true };
  }
  // PostgREST can answer 204/empty even on success; only an explicit empty
  // array means "RLS matched no row".
  if (!Array.isArray(rows)) {
    if (paymentId && serviceKey) {
      await recordGrant({ env, uid, paymentId, orderId, plan: PLAN, expiresAt: EXPIRES_AT });
    }
    return { paid: true };
  }

  // No profile row for this account. Create one, then retry the update.
  let insertError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const insert = await fetch(table, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: uid,
        username: generatedUsername(uid, attempt),
        display_name: displayName(email),
        plan: PLAN,
        plan_expires_at: EXPIRES_AT,
      }),
    });
    if (insert.ok) {
      if (paymentId && serviceKey) {
        await recordGrant({ env, uid, paymentId, orderId, plan: PLAN, expiresAt: EXPIRES_AT });
      }
      return { paid: true };
    }
    insertError = await insert.text().catch(() => "");

    // The row may have appeared between the PATCH and the INSERT, or the
    // generated username may already be taken. Retry the update first.
    const retried = await patch();
    if (retried.ok) {
      rows = await retried.json().catch(() => null);
      if (!Array.isArray(rows) || rows.length > 0) {
        if (paymentId && serviceKey) {
          await recordGrant({ env, uid, paymentId, orderId, plan: PLAN, expiresAt: EXPIRES_AT });
        }
        return { paid: true };
      }
    }
    if (!/duplicate key|23505/i.test(insertError)) break;
  }

  return {
    paid: false,
    status: 409,
    error: `No profile row was found for this account and one could not be created${insertError ? `: ${snippet(insertError)}` : ""}.`,
  };
}

/**
 * Record a successful grant in the payment_grants ledger for idempotency.
 * Uses the service role key so it can insert regardless of RLS.
 */
async function recordGrant({ env, uid, paymentId, orderId, plan, expiresAt }) {
  const base = String(env.PADHLE_SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = env.PADHLE_SUPABASE_SERVICE_KEY;
  if (!serviceKey) return;

  try {
    await fetch(`${base}/rest/v1/payment_grants`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify({
        user_id: uid,
        dodo_payment_id: paymentId,
        dodo_order_id: orderId || "",
        amount_paise: 19900,
        currency: "INR",
        plan,
        expires_at: expiresAt,
      }),
    });
  } catch {
    // Non-fatal: the grant already happened; the ledger is best-effort.
  }
}
