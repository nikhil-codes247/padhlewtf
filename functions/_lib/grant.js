/**
 * Shared entitlement ledger and profile writes for the payment endpoints.
 *
 * The browser never writes the plan directly. The server either updates the
 * caller's profile with their own JWT (RLS-scoped) or uses a service-role key
 * when one is configured (PADHLE_SUPABASE_SERVICE_KEY).
 *
 * Dodo is the source of truth. `payment_grants` mirrors it:
 *   · a row exists once a verified payment has been accepted;
 *   · `revoked_at` is set only after Dodo confirms a refund or a lost dispute;
 *   · a revoked row cannot grant access again unless Dodo says the payment is
 *     active once more (for example a dispute the merchant won).
 * A profile that claims full access without a verified payment row is corrected
 * by the entitlement sync, so editing the database by hand neither grants nor
 * removes access on its own.
 */

export const PLAN = "full_access";
export const FREE_PLAN = "free";
// Full access until end of day, 10 March 2027 (Indian Standard Time, UTC+5:30).
export const EXPIRES_AT = "2027-03-10T23:59:59+05:30";

const snippet = (text, n = 200) => String(text || "").slice(0, n);

function supabaseBase(env) {
  return String(env.PADHLE_SUPABASE_URL || "").replace(/\/$/, "");
}

/** Service-role REST call, or `null` when no service key is configured. */
async function serviceRequest(env, path, init = {}) {
  const base = supabaseBase(env);
  const serviceKey = env.PADHLE_SUPABASE_SERVICE_KEY;
  if (!base || !serviceKey) return null;
  return fetch(`${base}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}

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

/** The ledger row for one Dodo payment, or `null`. */
export async function readGrant(env, paymentId) {
  if (!paymentId) return null;
  const res = await serviceRequest(
    env,
    `payment_grants?select=*&dodo_payment_id=eq.${encodeURIComponent(paymentId)}&limit=1`,
  );
  if (!res?.ok) return null;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) ? rows[0] || null : null;
}

/** Every payment ever granted to one student, newest first. */
export async function listGrants(env, uid) {
  if (!uid) return [];
  const res = await serviceRequest(
    env,
    `payment_grants?select=*&user_id=eq.${encodeURIComponent(uid)}&order=created_at.desc&limit=20`,
  );
  if (!res?.ok) return [];
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) ? rows : [];
}

/** The profile row fields the entitlement logic needs. */
export async function readProfile(env, uid) {
  if (!uid) return null;
  const res = await serviceRequest(
    env,
    `profiles?select=id,plan,plan_expires_at&id=eq.${encodeURIComponent(uid)}&limit=1`,
  );
  if (!res?.ok) return null;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) ? rows[0] || null : null;
}

/**
 * Write the plan directly with the service role. Used for revocation, and to
 * heal a profile from a verified payment. Returns true when the row was written.
 */
export async function setProfilePlan({ env, uid, plan, expiresAt = null }) {
  if (!uid) return false;
  const body = plan === PLAN
    ? { plan: PLAN, plan_expires_at: expiresAt || EXPIRES_AT }
    : { plan: FREE_PLAN, plan_expires_at: null };
  const res = await serviceRequest(env, `profiles?id=eq.${encodeURIComponent(uid)}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify(body),
  });
  return Boolean(res?.ok);
}

/** Record a verified payment in the ledger (idempotent). */
async function recordGrant({ env, uid, paymentId, orderId, plan, expiresAt }) {
  if (!paymentId) return;
  await serviceRequest(env, "payment_grants?on_conflict=dodo_payment_id", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates" },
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
}

/** Mark a grant as revoked. The row stays as an audit trail. */
async function markGrantRevoked(env, paymentId, reason) {
  const res = await serviceRequest(
    env,
    `payment_grants?dodo_payment_id=eq.${encodeURIComponent(paymentId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ revoked_at: new Date().toISOString(), revoke_reason: reason }),
    },
  );
  return Boolean(res?.ok);
}

/** Clear a revocation after Dodo confirms the payment is active again. */
async function clearGrantRevocation(env, paymentId) {
  await serviceRequest(
    env,
    `payment_grants?dodo_payment_id=eq.${encodeURIComponent(paymentId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ revoked_at: null, revoke_reason: null }),
    },
  );
}

/**
 * Grant full access to `uid` for a verified Dodo Payments payment.
 *
 * Callers must fetch the payment from Dodo and confirm `paymentEntitlement`
 * says it is active first. `restoreRevoked` lets a verified active payment
 * clear an older revocation (a won dispute, a failed refund).
 *
 * @param {Object} params
 * @param {Object} params.env - Cloudflare environment bindings
 * @param {string} params.token - Supabase auth JWT (Bearer)
 * @param {string} params.uid - Supabase user id (from /auth/v1/user)
 * @param {string} params.email - Supabase user email
 * @param {string} params.paymentId - Dodo payment id (for idempotency)
 * @param {string} params.orderId - Dodo order id (for idempotency)
 * @param {boolean} params.restoreRevoked - Dodo says this payment is active again
 * @returns {Promise<{paid: boolean, status?: number, authRequired?: boolean, error?: string}>}
 */
export async function grantPaidAccess({
  env, token, uid, email, paymentId, orderId, restoreRevoked = false,
}) {
  const base = supabaseBase(env);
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

  // A refunded or disputed payment is dead. Only a fresh confirmation from Dodo
  // may bring it back.
  if (paymentId && serviceKey) {
    const existing = await readGrant(env, paymentId);
    if (existing?.revoked_at) {
      if (!restoreRevoked) {
        return {
          paid: false,
          status: 409,
          error: "That payment was refunded or disputed, so full access cannot be restored. A new purchase is needed.",
        };
      }
      await clearGrantRevocation(env, paymentId);
    }
  }

  // Record first: if the profile write fails afterwards, the entitlement sync
  // still sees the verified payment and can heal the profile.
  if (paymentId && serviceKey) {
    await recordGrant({ env, uid, paymentId, orderId, plan: PLAN, expiresAt: EXPIRES_AT });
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
  if (Array.isArray(rows) && rows.length > 0) return { paid: true };
  // PostgREST can answer 204/empty even on success; only an explicit empty
  // array means "RLS matched no row".
  if (!Array.isArray(rows)) return { paid: true };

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
    if (insert.ok) return { paid: true };
    insertError = await insert.text().catch(() => "");

    // The row may have appeared between the PATCH and the INSERT, or the
    // generated username may already be taken. Retry the update first.
    const retried = await patch();
    if (retried.ok) {
      rows = await retried.json().catch(() => null);
      if (!Array.isArray(rows) || rows.length > 0) return { paid: true };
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
 * Revoke full access after Dodo confirms the payment no longer covers it.
 *
 * The grant row keeps its history; the profile drops to free only when no other
 * verified payment still covers the account.
 *
 * @returns {Promise<{revoked: boolean, userId?: string|null, downgraded?: boolean, reason?: string}>}
 */
export async function revokePaidAccess({ env, paymentId, uid, reason = "refunded" }) {
  if (!paymentId) return { revoked: false };

  const grant = await readGrant(env, paymentId);
  const userId = uid || grant?.user_id || null;
  if (!userId) return { revoked: false };

  // Record the revocation before touching the profile. If the ledger write
  // fails (missing migration 0013, RLS, outage) the profile must stay as-is,
  // otherwise the next sync would see an active grant and re-grant access.
  const marked = await markGrantRevoked(env, paymentId, reason);
  if (!marked) return { revoked: false, error: "Could not record the revocation." };

  // Another verified purchase on the account still entitles access.
  const grants = await listGrants(env, userId);
  const remaining = grants.filter(
    (row) => !row.revoked_at && row.dodo_payment_id !== paymentId,
  );
  if (remaining.length > 0) {
    return { revoked: true, userId, downgraded: false, reason };
  }

  const downgraded = await setProfilePlan({ env, uid: userId, plan: FREE_PLAN });
  return { revoked: true, userId, downgraded, reason };
}
