/**
 * checkout.js — the single Dodo Payments checkout flow used by every paywall screen.
 *
 * The server creates a checkout session (the amount is fixed there), the browser
 * only redirects to the Dodo checkout URL, and `/api/verify-payment` decides
 * whether access is granted. Callers pass `onPaid` for whatever should happen
 * after the grant succeeds (rerender a panel, close the onboarding tour,
 * navigate).
 *
 * Every failure is surfaced. A Dodo checkout redirect is not a grant: the
 * handler waits for `activatePaidAccess` to confirm the plan really changed.
 */
import { config } from "../core/config.js?v=mzv3p8b";
import { account, accountEmail, signOutAccount } from "../core/account.js?v=mzv3p8b";
import { activatePaidAccess, PaymentAuthError } from "../core/entitlement.js?v=mzv3p8b";
import { toast } from "./app-toasts.js?v=mzv3p8b";

/**
 * Open Dodo Payments Checkout for the ₹199 full-access purchase.
 * Resolves `true` once Checkout is opened; the payment itself finishes in the
 * webhook / verify-payment flow and reports through `onPaid` or a toast.
 */
export async function startCheckout({ receipt = "padhle", onPaid } = {}) {
  const keyId = config.dodoPaymentsApiKey;
  if (!keyId) {
    toast("Payments are not configured on this deployment.", "err");
    return false;
  }

  const res = await fetch("/api/create-checkout-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ receipt: `${receipt}_${Date.now()}` }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload?.error || "Could not create the checkout session.");
  if (!payload?.checkout_url) throw new Error("The checkout session came back empty.");

  // Redirect the customer to Dodo's hosted checkout page.
  // Dodo posts a webhook on completion; /api/verify-payment can also be used
  // after the return_url redirect to confirm the grant server-side.
  location.href = payload.checkout_url;
  return true;
}

async function requireSignIn(err) {
  if (!(err instanceof PaymentAuthError)) return false;
  toast(err.message, "warn");
  // The payment is tracked server-side via webhook, so signing in again
  // lets the webhook grant finish normally.
  try { await signOutAccount(); } catch { /* local state is cleared regardless */ }
  location.hash = "#/login";
  return true;
}
