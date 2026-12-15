/**
 * Reconciles a student's access with Dodo Payments.
 *
 * Every decision comes from Dodo:
 *   · a grant whose payment Dodo still reports as succeeded (not refunded,
 *     not disputed) keeps full access — and re-applies it if the profile row
 *     was changed by hand;
 *   · a grant whose payment was fully refunded or is disputed is revoked;
 *   · a profile that claims full access with no payment behind it is reset.
 *
 * A transient Dodo failure never removes access: the sync reports
 * `verified: false` and the caller leaves the current plan alone.
 */
import {
  EXPIRES_AT, FREE_PLAN, PLAN,
  grantPaidAccess, listGrants, readGrant, readProfile, revokePaidAccess, setProfilePlan,
} from "./grant.js";
import { fetchPayment, findPaymentForUser, paymentEntitlement } from "./dodo.js";

const hasPlanExpired = (profile) => {
  const expires = profile?.plan_expires_at;
  return Boolean(expires) && new Date(expires) <= new Date();
};

/**
 * Reconcile one student's plan against Dodo.
 *
 * @returns {Promise<{
 *   paid: boolean|null,
 *   plan: string|null,
 *   expiresAt: string|null,
 *   verified: boolean,
 *   revoked?: boolean,
 *   downgraded?: boolean,
 *   reason?: string|null,
 * }>}
 *   `verified: false` means the answer is not authoritative and the caller must
 *   keep whatever it already had.
 */
export async function reconcileEntitlement({ env, uid, email, token }) {
  if (!env.PADHLE_SUPABASE_SERVICE_KEY) {
    return { paid: null, plan: null, expiresAt: null, verified: false, reason: "missing_service_key" };
  }

  const grants = await listGrants(env, uid);
  let revoked = false;
  let revokedReason = null;
  let unconfirmed = 0;

  for (const grant of grants) {
    if (grant.revoked_at) continue;

    const payment = await fetchPayment(env, grant.dodo_payment_id);
    // Dodo unreachable or payment unreadable: do not punish the student.
    if (!payment) {
      unconfirmed += 1;
      continue;
    }

    const state = paymentEntitlement(payment);
    if (state.active) {
      const result = await grantPaidAccess({
        env,
        token,
        uid,
        email,
        paymentId: grant.dodo_payment_id,
        orderId: grant.dodo_order_id,
        restoreRevoked: true,
      });
      if (result.paid) {
        return {
          paid: true,
          plan: PLAN,
          expiresAt: grant.expires_at || EXPIRES_AT,
          verified: true,
          reason: state.reason,
        };
      }
      unconfirmed += 1;
      continue;
    }

    // Dodo says this payment no longer covers access.
    const result = await revokePaidAccess({
      env,
      paymentId: grant.dodo_payment_id,
      uid,
      reason: state.reason,
    });
    revokedReason = state.reason;
    if (!result.revoked) {
      // The revocation could not be recorded (for example migration 0013 has
      // not been applied). Keep the current plan and report the check as
      // unconfirmed instead of flip-flopping on the next boot.
      unconfirmed += 1;
      continue;
    }
    if (result.downgraded === false) {
      // Another grant row exists; let the loop verify it before deciding. If it
      // is still valid, the next iteration returns paid: true.
      continue;
    }
    revoked = true;
  }

  const profile = await readProfile(env, uid);
  if (!profile) {
    // A signed-in account always has a profile row, so this is a read failure,
    // not a free account. Never downgrade on it.
    return { paid: null, plan: null, expiresAt: null, verified: false, reason: "profile_unreadable" };
  }
  const claimsPaid = profile?.plan === PLAN && !hasPlanExpired(profile);

  // No payment supports the claim. If the ledger is empty, Dodo may still have
  // the payment (a lost ledger write); ask before taking access away.
  if (claimsPaid && unconfirmed === 0) {
    if (grants.length === 0) {
      const recovered = await findPaymentForUser(env, { uid, email });
      if (recovered === undefined) {
        return {
          paid: true,
          plan: PLAN,
          expiresAt: profile?.plan_expires_at || EXPIRES_AT,
          verified: false,
          reason: "unconfirmed",
        };
      }
      if (recovered) {
        const paymentId = recovered.payment_id || recovered.id;
        const result = await grantPaidAccess({
          env,
          token,
          uid,
          email,
          paymentId,
          orderId: recovered.order_id || null,
          restoreRevoked: true,
        });
        if (result.paid) {
          return { paid: true, plan: PLAN, expiresAt: EXPIRES_AT, verified: true, reason: "recovered" };
        }
      }
    }

    // A hand-edited `plan = full_access` is not proof of payment.
    const cleared = await setProfilePlan({ env, uid, plan: FREE_PLAN });
    return {
      paid: false,
      plan: FREE_PLAN,
      expiresAt: null,
      verified: true,
      downgraded: cleared,
      revoked,
      reason: revokedReason || "no_verified_payment",
    };
  }

  if (!claimsPaid) {
    return {
      paid: false,
      plan: FREE_PLAN,
      expiresAt: null,
      verified: unconfirmed === 0 || profile?.plan !== PLAN,
      revoked,
      reason: revokedReason,
    };
  }

  // Still full_access but Dodo could not confirm it this round: keep the plan
  // and tell the client the answer is not authoritative.
  return {
    paid: true,
    plan: PLAN,
    expiresAt: profile?.plan_expires_at || EXPIRES_AT,
    verified: false,
    reason: revokedReason || "unconfirmed",
  };
}

/**
 * Reconcile a single payment after a refund/dispute/state webhook.
 *
 * The webhook payload only identifies the payment; the decision is made from
 * `GET /payments/{id}`. Payments that were never granted are ignored so a
 * forged-but-signed event cannot touch unrelated accounts.
 *
 * @returns {Promise<{
 *   known: boolean,
 *   confirmed: boolean,
 *   paid?: boolean,
 *   revoked?: boolean,
 *   downgraded?: boolean,
 *   state?: string,
 * }>}
 */
export async function reconcilePayment({ env, paymentId }) {
  const grant = await readGrant(env, paymentId);
  if (!grant) return { known: false, confirmed: false };

  const payment = await fetchPayment(env, paymentId);
  if (!payment) return { known: true, confirmed: false };

  const state = paymentEntitlement(payment);
  if (state.active) {
    const result = await grantPaidAccess({
      env,
      token: null,
      uid: grant.user_id,
      email: payment?.customer?.email || "",
      paymentId,
      orderId: payment?.order_id || grant.dodo_order_id,
      restoreRevoked: true,
    });
    return { known: true, confirmed: true, paid: Boolean(result.paid), state: state.reason };
  }

  const result = await revokePaidAccess({
    env,
    paymentId,
    uid: grant.user_id,
    reason: state.reason,
  });
  if (!result.revoked) {
    return { known: true, confirmed: false, error: result.error || "revocation_failed", state: state.reason };
  }
  return {
    known: true,
    confirmed: true,
    paid: false,
    revoked: true,
    downgraded: Boolean(result.downgraded),
    state: state.reason,
  };
}
