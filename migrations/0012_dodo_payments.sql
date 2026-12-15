-- Migration: Dodo Payments grant tracking
-- 
-- Creates the idempotency ledger (payment_grants) and webhook audit trail
-- (webhook_events) tables used by the Dodo Payments integration.
--
-- Run this in your Supabase SQL Editor before deploying the Dodo integration.
--
-- Environment: test_mode or live_mode (set via DODO_PAYMENTS_ENVIRONMENT)

-- Idempotency ledger: prevents double-granting for the same payment.
-- Before granting full access, grant.js checks whether a row already exists
-- for the given dodo_payment_id. If it does, access is granted without
-- re-writing the profile, preventing duplicate entitlements from duplicate
-- webhook events.
create table if not exists public.payment_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  dodo_payment_id text unique not null,
  dodo_order_id text,
  amount_paise integer not null,
  currency text not null default 'INR',
  plan text not null default 'full_access',
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- Webhook audit trail: records every webhook Dodo sends us, keyed by
-- webhook-id. Prevents processing the same webhook twice and provides an
-- audit trail for debugging payment issues.
create table if not exists public.webhook_events (
  id uuid primary key default gen_random_uuid(),
  webhook_id text unique not null,
  event_type text not null,
  status text not null,
  payment_id text,
  user_id uuid references auth.users(id) on delete set null,
  payload jsonb,
  created_at timestamptz not null default now()
);

-- Enable RLS so only the service role can write (grant.js and dodo-webhook.js
-- use PADHLE_SUPABASE_SERVICE_KEY when configured).
alter table public.payment_grants enable row level security;
alter table public.webhook_events enable row level security;

-- Service role can insert/select payment_grants.
create policy "Service role can insert payment_grants"
  on public.payment_grants for insert
  to service_role with check (true);

create policy "Service role can select payment_grants"
  on public.payment_grants for select
  to service_role using (true);

-- Service role can insert/select webhook_events.
create policy "Service role can insert webhook_events"
  on public.webhook_events for insert
  to service_role with check (true);

create policy "Service role can select webhook_events"
  on public.webhook_events for select
  to service_role using (true);
