/**
 * Cloudflare Pages Function: POST /api/dodo-webhook
 *
 * Receives Dodo Payments webhooks, verifies the Standard Webhooks signature,
 * and keeps full access in sync with the payment's real state in Dodo:
 *   · `payment.succeeded`  → grant access;
 *   · `refund.succeeded`   → revoke access after Dodo confirms a full refund;
 *   · `dispute.*`          → revoke access while the money is contested;
 *   · `refund.failed` / `dispute.won` → restore access.
 * Every refund/dispute decision is re-read from `GET /payments/{id}`; the event
 * body only says which payment changed, so a local flag can never drive access.
 *
 * Signature (per Dodo docs):
 *   1. signed content = `${webhook-id}.${webhook-timestamp}.${raw body}`
 *   2. secret: strip the `whsec_` prefix, then base64-decode the rest
 *   3. HMAC-SHA256(signed content, signing key), base64-encoded
 *   4. `webhook-signature` carries space-separated `v1,<base64>` entries
 *
 * Idempotency: the `webhook-id` header is recorded in `webhook_events`; a
 * duplicate delivery is acknowledged without acting twice. `payment_grants`
 * (keyed by dodo_payment_id) is the second line of defence in grant.js.
 *
 * Environment variables (set in Cloudflare dashboard):
 *   DODO_PAYMENTS_WEBHOOK_KEY
 *   DODO_PAYMENTS_API_KEY
 *   DODO_PAYMENTS_ENVIRONMENT      (test_mode | live_mode)
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 *   PADHLE_SUPABASE_SERVICE_KEY    (required for the ledger + profile grant)
 */

import { grantPaidAccess, PLAN, EXPIRES_AT } from "../_lib/grant.js";
import { reconcilePayment } from "../_lib/entitlement.js";
import { fetchPayment, isFullAccessPurchase, paymentEntitlement } from "../_lib/dodo.js";
import { rateLimit, clientIp } from "../_lib/rate-limit.js";

const TIMESTAMP_TOLERANCE_S = 5 * 60;

const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
    },
  });

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Signing key: base64-decode a `whsec_…` secret, else use the raw value. */
function signingKeyBytes(secret) {
  const raw = String(secret || "");
  if (raw.startsWith("whsec_")) {
    try {
      return base64ToBytes(raw.slice("whsec_".length));
    } catch {
      return new TextEncoder().encode(raw.slice("whsec_".length));
    }
  }
  return new TextEncoder().encode(raw);
}

async function validWebhookSignature(rawBody, headers, secret) {
  const webhookId = headers.get("webhook-id");
  const webhookTimestamp = headers.get("webhook-timestamp");
  const webhookSignature = headers.get("webhook-signature");
  if (!webhookId || !webhookTimestamp || !webhookSignature) return false;

  const timestamp = Number(webhookTimestamp);
  if (!Number.isFinite(timestamp)) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > TIMESTAMP_TOLERANCE_S) return false;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      signingKeyBytes(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedContent));
    const expected = bytesToBase64(new Uint8Array(mac));

    // The header holds one or more space-separated `v1,<base64>` signatures.
    const candidates = webhookSignature
      .split(" ")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const comma = part.indexOf(",");
        return comma === -1 ? part : part.slice(comma + 1);
      });

    return candidates.some((candidate) => constantTimeEqual(candidate, expected));
  } catch {
    return false;
  }
}

async function recordWebhookEvent({ env, webhookId, eventType, status, paymentId, uid, payload }) {
  const serviceKey = env.PADHLE_SUPABASE_SERVICE_KEY;
  if (!webhookId || !serviceKey) return;
  const base = String(env.PADHLE_SUPABASE_URL || "").replace(/\/$/, "");
  try {
    await fetch(`${base}/rest/v1/webhook_events?on_conflict=webhook_id`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=ignore-duplicates",
      },
      body: JSON.stringify({
        webhook_id: webhookId,
        event_type: eventType,
        status,
        payment_id: paymentId || null,
        user_id: uid || null,
        payload,
      }),
    });
  } catch {
    // Non-fatal: the grant/revoke already happened.
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const webhookKey = env.DODO_PAYMENTS_WEBHOOK_KEY;
  const apiKey = env.DODO_PAYMENTS_API_KEY;
  const supabaseUrl = env.PADHLE_SUPABASE_URL;
  const supabaseAnonKey = env.PADHLE_SUPABASE_ANON_KEY;
  const serviceKey = env.PADHLE_SUPABASE_SERVICE_KEY;

  if (!webhookKey || !apiKey) {
    return json({ error: "Dodo Payments is not configured on this deployment." }, 500);
  }
  if (!supabaseUrl || !supabaseAnonKey) {
    return json({ error: "The deployment is not connected to Supabase." }, 500);
  }
  if (!serviceKey) {
    // Without the service key the webhook cannot write the plan. Fail loudly so
    // Dodo retries instead of silently acknowledging an unfulfilled payment.
    console.error("[padhle] PADHLE_SUPABASE_SERVICE_KEY is not set; webhook cannot grant access");
    return json({ error: "The deployment cannot activate access (missing service key)." }, 500);
  }

  // Rate limit webhooks generously; Dodo may retry.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "dodo-webhook", ip, { max: 60 }))) {
    return json({ error: "Rate limit exceeded." }, 429);
  }

  // Read the raw body — the signature is computed over these exact bytes.
  const rawBody = await request.text();
  const headers = request.headers;

  if (!(await validWebhookSignature(rawBody, headers, webhookKey))) {
    return json({ error: "Invalid webhook signature." }, 401);
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid webhook payload." }, 400);
  }

  const webhookId = headers.get("webhook-id");
  const eventType = String(event?.type || event?.event_type || "");
  const data = event?.data || {};
  const paymentId = data?.payment_id || data?.id || null;

  // Duplicate delivery? Acknowledge without acting twice.
  if (webhookId) {
    try {
      const base = supabaseUrl.replace(/\/$/, "");
      const existing = await fetch(
        `${base}/rest/v1/webhook_events?select=id&webhook_id=eq.${encodeURIComponent(webhookId)}`,
        {
          headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
        },
      );
      if (existing.ok) {
        const rows = await existing.json().catch(() => []);
        if (Array.isArray(rows) && rows.length > 0) {
          return json({ received: true, duplicate: true });
        }
      }
    } catch {
      // If the check fails, process; the payment_grants ledger still dedupes.
    }
  }

  const isPaymentSucceeded =
    eventType === "payment.succeeded" ||
    eventType === "payment.captured" ||
    (String(data?.status).toLowerCase() === "succeeded" && eventType.includes("payment"));

  if (!isPaymentSucceeded) {
    // Refunds, disputes and later payment states are reconciled from Dodo. The
    // event body only identifies the payment; it never decides access.
    const isStateChange =
      /^(refund|dispute)\./i.test(eventType) || eventType.startsWith("payment.");

    if (isStateChange && paymentId) {
      const result = await reconcilePayment({ env, paymentId });
      const status = !result.known
        ? "ignored_unknown_payment"
        : result.error
          ? "error"
          : !result.confirmed
            ? "unconfirmed"
            : result.paid
              ? "restored"
              : "revoked";

      await recordWebhookEvent({
        env,
        webhookId,
        eventType,
        status,
        paymentId,
        uid: null,
        payload: data,
      });

      // A revocation that could not be written must make Dodo retry rather
      // than silently leave the refunded account active.
      if (result.error) {
        return json({ error: result.error }, 500);
      }

      return json({
        received: true,
        known: result.known,
        confirmed: result.confirmed,
        ...(result.paid !== undefined ? { paid: result.paid } : {}),
        ...(result.revoked ? { revoked: true } : {}),
        ...(result.state ? { state: result.state } : {}),
      });
    }

    await recordWebhookEvent({
      env,
      webhookId,
      eventType,
      status: "ignored",
      paymentId,
      uid: data?.metadata?.uid || null,
      payload: data,
    });
    return json({ received: true, ignored: true });
  }

  if (!paymentId) {
    return json({ error: "No payment id in webhook payload." }, 400);
  }

  let payment = {
    payment_id: paymentId,
    status: data?.status,
    total_amount: data?.total_amount ?? data?.amount,
    currency: data?.currency,
    metadata: data?.metadata || {},
    customer: data?.customer,
    order_id: data?.order_id,
  };
  let metadata = payment.metadata || {};
  let uid = metadata?.uid;
  let email = data?.customer?.email || data?.customer_email || "";

  // Fall back to the API for payments that predate metadata or carry none.
  if (!uid || !payment.total_amount) {
    const fresh = await fetchPayment(env, paymentId);
    if (fresh) {
      payment = fresh;
      metadata = fresh.metadata || metadata;
      uid = uid || metadata?.uid;
      email = email || fresh.customer?.email || "";
    }
  }

  if (!uid) {
    console.error("[padhle] Dodo webhook has no uid metadata for payment", paymentId);
    return json({ error: "Cannot determine the account for this payment." }, 400);
  }
  // Confirm the payment is for our product, is INR, and has a valid amount.
  // Coupons/discounts are allowed — a successful payment is enough.
  if (!isFullAccessPurchase(payment, env)) {
    await recordWebhookEvent({
      env,
      webhookId,
      eventType,
      status: "ignored_amount",
      paymentId,
      uid,
      payload: data,
    });
    return json({ received: true, ignored: true, reason: "not_full_access_purchase" });
  }

  const state = paymentEntitlement(payment);
  if (!state.active) {
    // A succeeded event for a payment that is already refunded or disputed must
    // not grant access.
    await recordWebhookEvent({
      env,
      webhookId,
      eventType,
      status: "ignored_inactive",
      paymentId,
      uid,
      payload: data,
    });
    return json({ received: true, ignored: true, reason: state.reason });
  }

  const grant = await grantPaidAccess({
    env,
    token: null, // no user JWT here; grant.js uses the service key
    uid,
    email,
    paymentId,
    orderId: data?.order_id || payment?.order_id || null,
    restoreRevoked: true,
  });

  if (!grant.paid) {
    console.error("[padhle] grant failed for payment", paymentId, grant.error);
    return json(
      { error: grant.error || "Could not activate access.", ...(grant.authRequired ? { authRequired: true } : {}) },
      grant.status || 502,
    );
  }

  await recordWebhookEvent({
    env,
    webhookId,
    eventType,
    status: "processed",
    paymentId,
    uid,
    payload: data,
  });

  return json({ received: true, paid: true, paymentId, plan: PLAN, expiresAt: EXPIRES_AT });
}
