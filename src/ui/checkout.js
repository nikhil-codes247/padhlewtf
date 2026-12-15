/**
 * checkout.js — the single Dodo Payments checkout flow used by every paywall screen.
 *
 * The server creates a checkout session (the amount is fixed there), the browser
 * only redirects to the Dodo checkout URL, and `/api/verify-payment` decides
 * whether access is granted when Dodo sends the customer back. Callers may pass
 * `onPaid`, but a redirect leaves the page, so activation is finished by
 * `completeCheckoutReturn()` on the next boot instead.
 *
 * Every failure is surfaced. A Dodo checkout redirect is not a grant: access is
 * only activated after the server confirms the payment.
 */
import { config } from "../core/config.js?v=pyqrun2";
import { accessToken } from "../core/account.js?v=pyqrun2";
import { toast } from "./app-toasts.js?v=pyqrun2";

/**
 * Create a Dodo checkout session and send the browser to the hosted checkout.
 * Resolves `false` only when payments are disabled; every other failure throws
 * with a message that is safe to show.
 */
export async function startCheckout({ receipt = "padhle", onPaid } = {}) {
  if (!config.paymentsEnabled) {
    toast("Payments are not configured on this deployment.", "err");
    return false;
  }

  const token = await accessToken();
  if (!token) {
    toast("Sign in first, then buy full access.", "warn");
    location.hash = "#/login";
    return false;
  }

  const res = await fetch("/api/create-checkout-session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ receipt: `${receipt}_${Date.now()}` }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (payload?.authRequired) {
      location.hash = "#/login";
      throw new Error(payload?.error || "Your sign-in expired. Sign in again, then retry.");
    }
    throw new Error(payload?.error || "Could not create the checkout session.");
  }
  if (!payload?.checkout_url) throw new Error("The checkout session came back empty.");

  // Hand the customer to Dodo's hosted checkout. Dodo returns them to
  // `return_url` with `payment_id`/`status` in the query string, where
  // completeCheckoutReturn() finishes the activation.
  void onPaid;
  location.href = payload.checkout_url;
  return true;
}
