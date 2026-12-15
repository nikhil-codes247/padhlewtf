/**
 * entitlement.js — turn a completed Dodo Payments checkout into paid access.
 *
 * The signature check must happen on the server, so this module only orchestrates
 * the browser-side steps:
 *   1. ask /api/verify-payment to check the payment status and grant access;
 *   2. fail loudly when the server verified the payment but could not save it;
 *   3. remember the payment so an expired session can never lose it.
 *
 * Never treat a payment as done unless the server says `paid: true` and the
 * refreshed profile actually reports full access.
 */
import { account, accessToken, initAccount, hasPaidAccess, isSignedIn } from "./account.js?v=pyqrun2";
import { cacheInvalidate } from "./requestCache.js?v=pyqrun2";

const PENDING_KEY = "padhle.pending.payment.v1";
const AUTO_CLAIM_KEY = "padhle.claim.auto.v1";

/** The session was missing or rejected, so the student must sign in again. */
export class PaymentAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "PaymentAuthError";
    this.status = 401;
  }
}

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function currentUid() {
  return account.profile?.id || account.session?.user?.id || null;
}

/**
 * Keep the verified-payment details until the grant actually sticks.
 *
 * The account id is stored alongside the payment. Two students can share a
 * browser, and a payment must never be applied to whichever account signs in
 * next — only to the account that paid.
 */
export function rememberPendingPayment(payment) {
  try {
    storage()?.setItem(PENDING_KEY, JSON.stringify({ ...payment, uid: currentUid() }));
  } catch { /* private mode */ }
}

export function pendingPayment() {
  try {
    const raw = storage()?.getItem(PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.paymentId ? parsed : null;
  } catch {
    return null;
  }
}

export function forgetPendingPayment() {
  try { storage()?.removeItem(PENDING_KEY); } catch { /* private mode */ }
}

async function verifyPayment({ paymentId, orderId }) {
  const token = await accessToken();
  if (!token) {
    throw new PaymentAuthError(
      "Your sign-in expired before the payment finished. Sign in again — your payment is saved and will activate automatically.",
    );
  }

  const res = await fetch("/api/verify-payment", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      dodo_payment_id: paymentId,
      dodo_order_id: orderId,
    }),
  });
  const body = await res.json().catch(() => ({}));

  if (!res.ok || !body.ok) {
    throw new Error(
      body?.error ||
        "Payment could not be verified. If money was debited, contact support — it will be refunded.",
    );
  }
  if (!body.paid) {
    if (body.authRequired) {
      throw new PaymentAuthError(
        body.error ||
          "Your sign-in expired before the payment finished. Sign in again — your payment is saved and will activate automatically.",
      );
    }
    throw new Error(
      body.error ||
        "Payment was verified, but access could not be saved. Sign in again and retry, or contact support.",
    );
  }
  return body;
}

/** Query parameters Dodo appends to `return_url` after checkout. */
const RETURN_PARAMS = ["payment_id", "status", "email", "license_key", "subscription_id"];

/**
 * Finish a purchase after Dodo redirects the customer back to the site.
 *
 * Dodo appends `payment_id`, `status` (and usually `email`) to `return_url`.
 * The status in the URL is only a hint: access is still granted by the server
 * after it fetches the payment from Dodo. The one-shot parameters are cleared
 * from the address bar so a reload never repeats the attempt.
 *
 * Returns `{ state }` where state is one of:
 *   paid | processing | failed | signin | error | none
 */
export async function completeCheckoutReturn() {
  if (typeof location === "undefined") return { state: "none" };

  // Dodo appends to the query string; tolerate a hash-routed URL too.
  const search = new URLSearchParams(location.search);
  const hashQuery = location.hash.includes("?")
    ? new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1))
    : null;
  const get = (key) => search.get(key) || hashQuery?.get(key) || null;

  const paymentId = get("payment_id");
  if (!paymentId) return { state: "none" };

  const status = String(get("status") || "").toLowerCase();

  try {
    const url = new URL(location.href);
    RETURN_PARAMS.forEach((key) => url.searchParams.delete(key));
    if (url.hash.includes("?")) {
      const [hashPath, hashSearch] = url.hash.split("?");
      const cleaned = new URLSearchParams(hashSearch);
      RETURN_PARAMS.forEach((key) => cleaned.delete(key));
      const rest = cleaned.toString();
      url.hash = rest ? `${hashPath}?${rest}` : hashPath;
    }
    history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  } catch { /* history is best-effort */ }

  if (status && status !== "succeeded" && status !== "captured" && status !== "processing") {
    return { state: "failed", paymentId };
  }

  if (!isSignedIn()) {
    // Keep the id so signing in finishes the activation instead of asking to pay again.
    rememberPendingPayment({ paymentId });
    return { state: "signin", paymentId };
  }

  if (status === "processing") {
    rememberPendingPayment({ paymentId });
    return { state: "processing", paymentId };
  }

  try {
    await activatePaidAccess({ paymentId });
    return { state: "paid", paymentId };
  } catch (err) {
    if (err instanceof PaymentAuthError) {
      rememberPendingPayment({ paymentId });
      return { state: "signin", paymentId };
    }
    rememberPendingPayment({ paymentId });
    return { state: "error", paymentId, error: err?.message || "" };
  }
}

/** Re-read the profile with the read cache cleared, then report real access. */
async function reloadEntitlement() {
  // The server wrote the row directly, so the browser's short-lived profile
  // cache still holds the old `free` copy. Bust it before re-reading.
  cacheInvalidate("GET /rest/v1/profiles");
  try { await initAccount({ force: true }); } catch { /* keep the old state */ }
  return hasPaidAccess();
}

/**
 * Verify a checkout response and grant access. Throws unless the refreshed
 * profile really reports full access.
 */
export async function activatePaidAccess({ paymentId, orderId }) {
  const payment = { paymentId, orderId };
  rememberPendingPayment(payment);
  await verifyPayment(payment);

  let paid = await reloadEntitlement();
  if (!paid) {
    // The write and the read can race at the edge; give the row one moment.
    await new Promise((resolve) => setTimeout(resolve, 900));
    paid = await reloadEntitlement();
  }
  if (!paid) {
    throw new Error(
      "Payment was verified, but your plan did not refresh. Sign in again and press Restore access — your payment is saved.",
    );
  }

  forgetPendingPayment();
  return true;
}

/**
 * Retry a payment that was verified but could not be saved because the session
 * had expired. Called after sign-in; safe to call when there is nothing pending.
 */
export async function retryPendingPayment() {
  const payment = pendingPayment();
  if (!payment || !isSignedIn()) return false;
  // A payment remembered on this browser belongs to the account that made it.
  // If someone else is signed in now, drop it instead of granting them access.
  if (payment.uid && currentUid() && payment.uid !== currentUid()) {
    forgetPendingPayment();
    return false;
  }
  try {
    await activatePaidAccess(payment);
    return true;
  } catch (err) {
    // A dead session must reach the caller so it can ask for a fresh sign-in.
    if (err instanceof PaymentAuthError) throw err;
    return false;
  }
}

/**
 * Recover a purchase that was captured but never activated. The server checks
 * the payment against the signed-in account before granting; the payment id is
 * remembered from the checkout return, so a reload can still restore access.
 */
export async function claimPurchase() {
  const token = await accessToken();
  if (!token) throw new PaymentAuthError("Sign in first, then restore your purchase.");

  const pending = pendingPayment();
  const res = await fetch("/api/claim-payment", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(pending?.paymentId ? { dodo_payment_id: pending.paymentId } : {}),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.paid) {
    const err = new Error(body?.error || "Could not restore your purchase. Contact support with your payment id.");
    err.status = res.status;
    if (res.status === 401 || body?.authRequired) throw new PaymentAuthError(err.message);
    throw err;
  }

  const paid = await reloadEntitlement();
  if (!paid) {
    throw new Error("Access was granted, but your profile did not refresh. Reload the page to see it.");
  }
  forgetPendingPayment();
  return body;
}

let recovering = false;

/**
 * The single recovery entry point used after boot and after sign-in. Guarded so
 * the account re-read inside a successful grant cannot trigger another attempt.
 */
export async function recoverPurchase() {
  if (recovering || !isSignedIn() || hasPaidAccess()) return false;
  recovering = true;
  try {
    if (await retryPendingPayment()) return true;
    return await autoClaimOnce();
  } catch (err) {
    if (err instanceof PaymentAuthError) return "auth";
    return false;
  } finally {
    recovering = false;
  }
}

/**
 * One automatic recovery attempt per account. A student whose payment was
 * captured before this fix should not have to hunt for a button; the first
 * boot after signing in checks Dodo once and restores access if a matching
 * captured payment exists. A normal free student gets a quiet 404 and is not
 * checked again on this browser.
 */
export async function autoClaimOnce() {
  if (!isSignedIn() || hasPaidAccess()) return false;
  const uid = account.profile?.id || account.session?.user?.id || "anon";
  const key = `${AUTO_CLAIM_KEY}.${uid}`;
  const store = storage();
  try {
    if (store?.getItem(key)) return false;
    store?.setItem(key, "1");
  } catch { /* private mode */ }

  try {
    await claimPurchase();
    return true;
  } catch (err) {
    // 404 means "this email has no captured payment" — remember that and stay quiet.
    if (err?.status !== 404) {
      try { store?.removeItem(key); } catch { /* private mode */ }
    }
    if (err instanceof PaymentAuthError) throw err;
    return false;
  }
}

/*
 * Dodo is the authority for access, not the local plan column.
 *
 * `profiles.plan` is a cache. This asks the server to re-read every grant from
 * Dodo, so a refund or a lost dispute revokes access on the next boot and a
 * plan row edited by hand in Supabase is reset unless a verified payment backs
 * it. One check per account per minute keeps boot cheap.
 */
let entitlementCheck = { uid: null, at: 0 };
let entitlementInFlight = null;

/**
 * Reconcile the local plan with Dodo through /api/entitlement.
 *
 * Returns `{ state }` where state is:
 *   paid | free | anon | unknown | cached
 * plus `revoked` (paid → free), `restored` (free → paid) and `reason`.
 * `unknown` means the server could not confirm anything; keep what you had.
 */
export function verifyEntitlement({ force = false } = {}) {
  if (!isSignedIn()) return Promise.resolve({ state: "anon" });

  const uid = currentUid();
  if (entitlementInFlight) return entitlementInFlight;
  if (!force && entitlementCheck.uid === uid && Date.now() - entitlementCheck.at < 60_000) {
    return Promise.resolve({ state: "cached" });
  }
  entitlementCheck = { uid, at: Date.now() };

  entitlementInFlight = (async () => {
    try {
      const token = await accessToken();
      if (!token) return { state: "anon" };

      const res = await fetch("/api/entitlement", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.verified !== true) return { state: "unknown", reason: body?.reason || null };

      const wasPaid = hasPaidAccess();
      const nowPaid = Boolean(body.paid);
      if (wasPaid === nowPaid) {
        return { state: nowPaid ? "paid" : "free", reason: body.reason || null };
      }

      // The server changed the row; re-read it so the UI reflects reality.
      const refreshed = await reloadEntitlement();
      return {
        state: refreshed ? "paid" : "free",
        // Only a Dodo refund/dispute counts as a revocation worth announcing; a
        // hand-edited plan being reset is the server quietly correcting a row.
        revoked: wasPaid && !refreshed && body.revoked === true,
        restored: !wasPaid && refreshed,
        reason: body.reason || null,
      };
    } catch {
      return { state: "unknown" };
    } finally {
      entitlementInFlight = null;
    }
  })();

  return entitlementInFlight;
}
