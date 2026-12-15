-- Migration: revoke full access when Dodo refunds or disputes a payment
--
-- `payment_grants` mirrors Dodo Payments. A grant is revoked only after the
-- Dodo API confirms a full refund or an open/lost dispute, and a revoked grant
-- cannot grant access again unless Dodo reports the payment active once more
-- (for example a dispute the merchant won).
--
-- `profiles.plan` is therefore a cache of Dodo's decision. `/api/entitlement`
-- re-reads every grant on each boot, so a row edited by hand in the SQL editor
-- is reset when no verified payment backs it.
--
-- Apply in the Supabase SQL Editor after 0012_dodo_payments.sql, then deploy.
--
-- Environment: test_mode or live_mode (set via DODO_PAYMENTS_ENVIRONMENT)

-- Revocation audit trail. Null means the grant is still in force.
alter table public.payment_grants add column if not exists revoked_at timestamptz;
alter table public.payment_grants add column if not exists revoke_reason text;
alter table public.payment_grants add column if not exists updated_at timestamptz not null default now();

-- The service role (used by grant.js and the webhook) must be able to revoke
-- and restore a grant. 0012 only granted SELECT and INSERT.
drop policy if exists "Service role can update payment_grants" on public.payment_grants;
create policy "Service role can update payment_grants"
  on public.payment_grants for update
  to service_role
  using (true)
  with check (true);

-- `revoked_at` is cleared when Dodo reports the payment active again.
drop trigger if exists payment_grants_touch_updated_at on public.payment_grants;
create trigger payment_grants_touch_updated_at
  before update on public.payment_grants
  for each row execute function public.touch_updated_at();

-- The entitlement sync and revocation both look up grants by student.
create index if not exists payment_grants_user_idx
  on public.payment_grants (user_id, created_at desc);

create index if not exists payment_grants_active_idx
  on public.payment_grants (user_id)
  where revoked_at is null;

-- Handy check after applying:
--   select dodo_payment_id, user_id, revoked_at, revoke_reason
--   from public.payment_grants order by created_at desc;
