-- ============================================================================
-- ReBrokerAI — Free Supabase Email OTP + Invite-Only Client Whitelist Setup
-- Run this once in your Supabase Dashboard -> SQL Editor (100% Free Tier)
-- ============================================================================

-- 1. Create approved clients / brokerage license table
create table if not exists public.approved_clients (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  phone text,
  owner_name text not null,
  agency_name text not null,
  rera_number text default 'A51700012345',
  city text default 'Thane / Mumbai MMR',
  package_tier text not null default 'pro' check (package_tier in ('starter', 'pro', 'agency')),
  role text not null default 'PRINCIPAL_BROKER' check (role in ('SUPER_ADMIN', 'PRINCIPAL_BROKER')),
  status text not null default 'ACTIVE' check (status in ('ACTIVE', 'PAYMENT_DUE', 'SUSPENDED')),
  max_devices integer not null default 2,
  active_devices jsonb not null default '[]'::jsonb,
  expires_at date default (current_date + interval '365 days'),
  created_at timestamptz not null default now()
);

-- Safe idempotent migration for existing installations
alter table public.approved_clients add column if not exists max_devices integer not null default 2;
alter table public.approved_clients add column if not exists active_devices jsonb not null default '[]'::jsonb;
alter table public.approved_clients add column if not exists workspace_owner_email text;

-- Always store emails normalized to lowercase
create or replace function public.normalize_approved_client_email()
returns trigger language plpgsql as $$
begin
  new.email := lower(trim(new.email));
  return new;
end;
$$;

drop trigger if exists trg_normalize_approved_client_email on public.approved_clients;
create trigger trg_normalize_approved_client_email
before insert or update on public.approved_clients
for each row execute function public.normalize_approved_client_email();

-- 2. Enable strict Row-Level Security (RLS) so nobody can browse your client list
alter table public.approved_clients enable row level security;

-- Helper function to check Super Admin without infinite RLS recursion
create or replace function public.is_rebroker_super_admin()
returns boolean language sql security definer stable as $$
  select exists (
    select 1 from public.approved_clients
    where lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
      and role = 'SUPER_ADMIN'
      and status = 'ACTIVE'
  );
$$;

-- Policy 1: Verified logged-in users can read ONLY their own row
drop policy if exists "Clients read own license" on public.approved_clients;
create policy "Clients read own license"
on public.approved_clients for select
to authenticated
using (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));

-- Policy 2: Only SUPER_ADMIN can view, add, update, or suspend any client
drop policy if exists "Super admin manages all clients" on public.approved_clients;
create policy "Super admin manages all clients"
on public.approved_clients for all
to authenticated
using (public.is_rebroker_super_admin())
with check (public.is_rebroker_super_admin());

-- ============================================================================
-- STRICT 2-DEVICE LOGIN ENFORCEMENT (SECURITY DEFINER RPCs)
-- Clients cannot tamper with package_tier or max_devices via REST UPDATE.
-- ============================================================================
create or replace function public.register_client_device(
  p_device_id text,
  p_device_label text default 'Web Browser'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_client public.approved_clients%rowtype;
  v_devices jsonb;
  v_updated jsonb := '[]'::jsonb;
  v_item jsonb;
  v_found boolean := false;
  v_limit integer;
  v_dev_id text := left(trim(coalesce(p_device_id, '')), 120);
  v_dev_label text := left(trim(coalesce(p_device_label, 'Web Browser')), 120);
  v_now text := to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
begin
  if v_email = '' or v_dev_id = '' then
    return jsonb_build_object('allowed', false, 'reason', 'INVALID_REQUEST');
  end if;

  select * into v_client
  from public.approved_clients
  where lower(email) = v_email
  for update;

  if not found then
    return jsonb_build_object('allowed', false, 'reason', 'NO_LICENSE');
  end if;

  if v_client.status <> 'ACTIVE' then
    return jsonb_build_object('allowed', false, 'reason', 'INACTIVE', 'status', v_client.status);
  end if;

  if v_client.expires_at is not null and v_client.expires_at < current_date then
    return jsonb_build_object('allowed', false, 'reason', 'EXPIRED');
  end if;

  v_devices := coalesce(v_client.active_devices, '[]'::jsonb);
  v_limit := case
    when v_client.role = 'SUPER_ADMIN' then greatest(coalesce(v_client.max_devices, 10), 10)
    else greatest(coalesce(v_client.max_devices, 2), 1)
  end;

  for v_item in select * from jsonb_array_elements(v_devices) loop
    if coalesce(v_item ->> 'device_id', '') = v_dev_id then
      v_found := true;
      v_updated := v_updated || jsonb_build_array(
        jsonb_build_object(
          'device_id', v_dev_id,
          'device_label', v_dev_label,
          'last_seen', v_now
        )
      );
    else
      v_updated := v_updated || jsonb_build_array(v_item);
    end if;
  end loop;

  if not v_found then
    if jsonb_array_length(v_devices) >= v_limit then
      return jsonb_build_object(
        'allowed', false,
        'reason', 'DEVICE_LIMIT_REACHED',
        'max_devices', v_limit,
        'device_count', jsonb_array_length(v_devices),
        'package_tier', v_client.package_tier,
        'devices', v_devices
      );
    end if;

    v_updated := v_updated || jsonb_build_array(
      jsonb_build_object(
        'device_id', v_dev_id,
        'device_label', v_dev_label,
        'last_seen', v_now
      )
    );
  end if;

  update public.approved_clients
  set active_devices = v_updated
  where id = v_client.id;

  return jsonb_build_object(
    'allowed', true,
    'max_devices', v_limit,
    'device_count', jsonb_array_length(v_updated),
    'package_tier', v_client.package_tier,
    'devices', v_updated
  );
end;
$$;

create or replace function public.unregister_client_device(p_device_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_client public.approved_clients%rowtype;
  v_updated jsonb := '[]'::jsonb;
  v_item jsonb;
  v_dev_id text := left(trim(coalesce(p_device_id, '')), 120);
begin
  if v_email = '' or v_dev_id = '' then
    return jsonb_build_object('removed', false);
  end if;

  select * into v_client
  from public.approved_clients
  where lower(email) = v_email
  for update;

  if not found then
    return jsonb_build_object('removed', false);
  end if;

  for v_item in select * from jsonb_array_elements(coalesce(v_client.active_devices, '[]'::jsonb)) loop
    if coalesce(v_item ->> 'device_id', '') <> v_dev_id then
      v_updated := v_updated || jsonb_build_array(v_item);
    end if;
  end loop;

  update public.approved_clients
  set active_devices = v_updated
  where id = v_client.id;

  return jsonb_build_object('removed', true, 'device_count', jsonb_array_length(v_updated));
end;
$$;

grant execute on function public.register_client_device(text, text) to authenticated;
grant execute on function public.unregister_client_device(text) to authenticated;

-- 3. Seed Platform Owner (replace email with your own login email before running)
insert into public.approved_clients (email, phone, owner_name, agency_name, rera_number, city, package_tier, role, status)
values (
  'mohakvaswani7@gmail.com',
  '+91 75062 15806',
  'Mohak Vaswani',
  'ReBrokerAI HQ',
  'A51700012345',
  'Thane / Mumbai MMR',
  'agency',
  'SUPER_ADMIN',
  'ACTIVE'
)
on conflict (email) do update set
  role = 'SUPER_ADMIN',
  package_tier = 'agency',
  status = 'ACTIVE';

-- ============================================================================
-- HOW TO ADD A NEW CLIENT (e.g. Pro Closer):
-- Step A: Supabase Dashboard -> Authentication -> Users -> Add User (Auto-Confirm)
-- Step B: Insert into approved_clients (or add directly from Owner Desk in CRM):
--
-- insert into public.approved_clients (email, phone, owner_name, agency_name, package_tier, role, status)
-- values ('client@agency.in', '+91 98200 12345', 'Aarav Mehta', 'Mehta Prime Realty', 'pro', 'PRINCIPAL_BROKER', 'ACTIVE');
--
-- IMPORTANT IN SUPABASE DASHBOARD (100% FREE TIER):
-- 1) Authentication -> Providers -> Email -> Turn OFF "Allow new users to sign up" (invite-only!).
-- 2) Authentication -> URL Configuration -> Set "Site URL" to: https://www.rebrokerai.in
--    (Add https://www.rebrokerai.in/** to Redirect URLs as well).
--    With this, Supabase's built-in Magic Link works at Rs 0 with zero template edits!
-- 3) OPTIONAL (only if you want a 6-digit numeric code instead of Magic Link):
--    Connect free Custom SMTP (e.g. Gmail App Password / Brevo) in Authentication -> SMTP Settings,
--    which unlocks Email Templates -> Magic Link so you can use {{ .Token }}.
-- ============================================================================
