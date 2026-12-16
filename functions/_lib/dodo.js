/**
 * Dodo Payments helpers shared by the API functions.
 *
 * `paymentEntitlement` is the single place that decides whether a payment that
 * Dodo reports still means full access. It reads Dodo's own records — payment
 * status, refunds and disputes — so a refund or a lost dispute revokes access
 * while a resolved dispute can restore it. The local database mirrors this
 * decision; it never overrides it.
 */

export const AMOUNT_MINOR = 19900;
export const CURRENCY = "INR";

/** Test mode unless the deployment explicitly opts in to live. */
export function dodoBaseUrl(env) {
  return (env.DODO_PAYMENTS_ENVIRONMENT || "test_mode") === "live_mode"
    ? "https://live.dodopayments.com"
    : "https://test.dodopayments.com";
}

/** Retrieve one payment from Dodo. `null` means "could not read it now". */
export async function fetchPayment(env, paymentId) {
  if (!paymentId) return null;
  const res = await fetch(`${dodoBaseUrl(env)}/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${env.DODO_PAYMENTS_API_KEY}` },
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

/** Dispute states where the money is contested or already gone. */
const REVOKING_DISPUTES = new Set([
  "dispute_opened",
  "dispute_challenged",
  "dispute_lost",
  "dispute_accepted",
  "dispute_expired",
]);

/**
 * Does this Dodo payment still entitle the buyer to full access?
 *
 * @returns {{active: boolean, reason: string}}
 *   reason is a short machine-readable code: `paid`, `refunded`,
 *   `disputed:<status>`, or `payment_<status>`.
 */
export function paymentEntitlement(payment) {
  if (!payment) return { active: false, reason: "unreadable" };

  const status = String(payment.status || "").toLowerCase();
  if (status !== "succeeded" && status !== "captured") {
    return { active: false, reason: `payment_${status || "unknown"}` };
  }

  // A full refund means the student got their money back.
  if (String(payment.refund_status || "").toLowerCase() === "full") {
    return { active: false, reason: "refunded" };
  }

  const disputes = Array.isArray(payment.disputes) ? payment.disputes : [];
  const disputed = disputes.find((d) =>
    REVOKING_DISPUTES.has(String(d?.dispute_status || "").toLowerCase()));
  if (disputed) return { active: false, reason: `disputed:${disputed.dispute_status}` };

  // The payments list endpoint returns a single `dispute_status` instead of the
  // `disputes` array, so check both shapes.
  const scalarDispute = String(payment.dispute_status || "").toLowerCase();
  if (REVOKING_DISPUTES.has(scalarDispute)) {
    return { active: false, reason: `disputed:${scalarDispute}` };
  }

  // `refund_status` may be absent on older payloads; the refund list is enough.
  const refunds = Array.isArray(payment.refunds) ? payment.refunds : [];
  const refunded = refunds.find(
    (r) => String(r?.status || "").toLowerCase() === "succeeded" && r?.is_partial !== true,
  );
  if (refunded) return { active: false, reason: "refunded" };

  return { active: true, reason: "paid" };
}

/** Is this payment for the Padhle full-access product (any amount, incl. coupons)? */
export function isFullAccessPurchase(payment, env) {
  const amount = Number(payment?.total_amount ?? payment?.amount ?? 0);
  const currency = String(payment?.currency || CURRENCY);
  // Allow any amount — even ₹0 from a 100% coupon — as long as it is INR.
  // Dodo sets the final amount server-side, so the browser cannot tamper with it.
  if (currency !== CURRENCY || amount < 0) return false;

  // Verify the payment is for our configured product. This prevents someone
  // paying for a different (cheaper) product in the same Dodo account and
  // receiving padhle full access.
  if (env?.DODO_PRODUCT_ID) {
    const productCart = Array.isArray(payment?.product_cart) ? payment.product_cart : [];
    const hasOurProduct = productCart.some(
      (item) => String(item?.product_id) === String(env.DODO_PRODUCT_ID),
    );
    if (!hasOurProduct) return false;
  }

  return true;
}

/**
 * Find a verified full-access payment for a student by scanning Dodo.
 *
 * Used only to heal a profile that claims full access but has no grant row
 * (for example when the ledger write was lost). Matching is by the uid bound at
 * checkout; older payments fall back to the customer email.
 *
 * Returns the payment, `null` when Dodo has no matching payment, or
 * `undefined` when Dodo could not be asked (never treat that as "no payment").
 */
export async function findPaymentForUser(env, { uid, email }) {
  if (!uid) return null;
  const normalizedEmail = String(email || "").toLowerCase();
  const matches = (payment) => {
    if (!isFullAccessPurchase(payment, env)) return false;
    if (!paymentEntitlement(payment).active) return false;
    const metadataUid = payment?.metadata?.uid;
    if (metadataUid) return String(metadataUid) === String(uid);
    return Boolean(normalizedEmail) &&
      String(payment?.customer?.email || "").toLowerCase() === normalizedEmail;
  };

  // Scan a bounded number of pages: a lost ledger row is rare, and the newest
  // page covers almost every real case.
  const PAGE_SIZE = 100;
  const MAX_PAGES = 5;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      page_size: String(PAGE_SIZE),
      page_number: String(page),
      status: "succeeded",
    });
    if (env.DODO_PRODUCT_ID) query.set("product_id", env.DODO_PRODUCT_ID);

    const res = await fetch(`${dodoBaseUrl(env)}/payments?${query}`, {
      headers: { Authorization: `Bearer ${env.DODO_PAYMENTS_API_KEY}` },
    });
    if (!res.ok) return undefined;
    const body = await res.json().catch(() => null);
    if (!body || !Array.isArray(body.items)) return undefined;

    const found = body.items.find(matches);
    if (found) return found;
    if (body.items.length < PAGE_SIZE) return null; // last page
  }
  return null;
}
