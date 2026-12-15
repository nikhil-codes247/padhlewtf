/**
 * Cloudflare Pages Function: POST /api/dodo-webhook
 *
 * Receives Dodo Payments webhooks, verifies the HMAC-SHA256 signature, and
 * grants entitlement for `payment.succeeded` events.
 *
 * Idempotency: uses the `webhook-id` header to ignore duplicate events.
 *
 * Environment variables (set in Cloudflare dashboard):
 *   DODO_PAYMENTS_WEBHOOK_KEY
 *   DODO_PAYMENTS_API_KEY
 *   PADHLE_SUPABASE_URL
 *   PADHLE_SUPABASE_ANON_KEY
 *   PADHLE_SUPABASE_SERVICE_KEY   (optional; for idempotency ledger writes)
 */

import { grantPaidAccess, PLAN, EXPIRES_AT } from "../_lib/grant.js";
import { rateLimit, clientIp } from "../_lib/rate-limit.js";

const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
    },
  });

/** Verify Dodo webhook HMAC-SHA256 signature. */
async function validWebhookSignature(rawBody, headers, webhookKey) {
  const webhookId = headers.get("webhook-id");
  const webhookTimestamp = headers.get("webhook-timestamp");
  const webhookSignature = headers.get("webhook-signature");

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    return false;
  }

  // Dodo signs: webhook-id + "." + webhook-timestamp + "." + rawBody
  const signedPayload = `${webhookId}.${webhookTimestamp}.${rawBody}`;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(webhookKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedPayload));
    const expected = Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return expected === webhookSignature;
  } catch {
    return false;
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

  // Rate limit webhooks generously; Dodo may retry.
  const ip = clientIp(request);
  if (!(await rateLimit(env, "dodo-webhook", ip, { max: 60 }))) {
    return json({ error: "Rate limit exceeded." }, 429);
  }

  // Read raw body for signature verification.
  const rawBody = await request.text();
  const headers = request.headers;

  // Verify signature.
  if (!(await validWebhookSignature(rawBody, headers, webhookKey))) {
    return json({ error: "Invalid webhook signature." }, 401);
  }

  // Parse the event.
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid webhook payload." }, 400);
  }

  const webhookId = headers.get("webhook-id");
  const eventType = event?.type || event?.event_type || "";
  const data = event?.data || {};

  // Idempotency: check if we already processed this webhook-id.
  if (webhookId && serviceKey) {
    try {
      const base = supabaseUrl.replace(/\/$/, "");
      const existing = await fetch(
        `${base}/rest/v1/webhook_events?select=id&webhook_id=eq.${encodeURIComponent(webhookId)}`,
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
          return json({ received: true, duplicate: true });
        }
      }
    } catch {
      // If the idempotency check fails, proceed to process (fail-open).
    }
  }

  // Only act on payment success.
  const isPaymentSucceeded =
    eventType === "payment.succeeded" ||
    eventType === "payment.captured" ||
    (data?.status === "succeeded" && eventType.includes("payment"));

  if (!isPaymentSucceeded) {
    // Record non-success events for audit but don't grant.
    if (webhookId && serviceKey) {
      try {
        const base = supabaseUrl.replace(/\/$/, "");
        await fetch(`${base}/rest/v1/webhook_events`, {
          method: "POST",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates",
          },
          body: JSON.stringify({
            webhook_id: webhookId,
            event_type: eventType,
            status: "ignored",
            payload: data,
          }),
        });
      } catch {
        // Non-fatal.
      }
    }
    return json({ received: true, ignored: true });
  }

  const paymentId = data?.id || data?.payment_id;
  const customerId = data?.customer_id || data?.customer?.id;
  const amount = data?.amount || data?.amount_minor;
  const currency = data?.currency || "INR";
  const metadata = data?.metadata || {};

  if (!paymentId) {
    return json({ error: "No payment id in webhook payload." }, 400);
  }

  // Extract the uid from metadata. Dodo checkout sessions accept a metadata
  // object; we stored `uid` there at session creation time.
  const uid = metadata?.uid;
  const email = data?.customer_email || data?.customer?.email || "";

  if (!uid) {
    // Fallback: look up the payment via the Dodo API to find customer info.
    try {
      const baseUrl = "https://test.dodopayments.com";
      const payRes = await fetch(`${baseUrl}/payments/${encodeURIComponent(paymentId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (payRes.ok) {
        const payData = await payRes.json();
        const payCustomer = payData?.customer || {};
        const payMetadata = payData?.metadata || {};
        if (!uid) {
          // Try to find uid from customer metadata or external reference.
          const custMeta = payCustomer?.metadata || {};
          // We can't reliably get uid without it being stored; bail.
        }
        if (!email && payCustomer?.email) {
          // email already set above
        }
      }
    } catch {
      // Ignore lookup failures; we'll return an error below.
    }
  }

  if (!uid) {
    return json({ error: "Cannot determine account for this payment." }, 400);
  }

  // Grant entitlement using the shared grant helper.
  const grant = await grantPaidAccess({
    env,
    token: null, // webhook has no user JWT; grant.js uses serviceKey when token is absent
    uid,
    email,
    paymentId,
    orderId: data?.order_id || null,
  });

  if (!grant.paid) {
    return json(
      { error: grant.error || "Could not activate access.", ...(grant.authRequired ? { authRequired: true } : {}) },
      grant.status || 502,
    );
  }

  // Record the webhook event for audit/idempotency.
  if (webhookId && serviceKey) {
    try {
      const base = supabaseUrl.replace(/\/$/, "");
      await fetch(`${base}/rest/v1/webhook_events`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify({
          webhook_id: webhookId,
          event_type: eventType,
          status: "processed",
          payment_id: paymentId,
          user_id: uid,
          payload: data,
        }),
      });
    } catch {
      // Non-fatal: grant already happened.
    }
  }

  return json({ received: true, paid: true, paymentId });
}
