-- ============================================================================
-- ReBrokerAI — Pro Closer Only Database Migration (Cloud Sync + 2-Seat Team)
-- Run once in Supabase Dashboard -> SQL Editor (idempotent & safe to re-run)
--
-- Scope: Strictly restricted to active package_tier = 'pro' workspaces.
--        Starter ('starter') and Agency Elite ('agency') rows are excluded at
--        both Postgres RLS and SECURITY DEFINER RPC levels.
-- ============================================================================

-- 1. Link invited 2nd-seat agent accounts to their Pro Closer workspace owner
alter table public.approved_clients
  add column if not exists workspace_owner_email text;

create or replace function public.normalize_approved_client_email()
returns trigger language plpgsql as $$
begin
  new.email := lower(trim(new.email));
  if new.workspace_owner_email is not null then
    new.workspace_owner_email := nullif(lower(trim(new.workspace_owner_email)), '');
  end if;
  return new;
end;
$$;

create index if not exists idx_approved_clients_workspace_owner
  on public.approved_clients (workspace_owner_email);

-- 2. Resolve the active Pro Closer workspace owner for the authenticated user.
--    Returns NULL for Starter, Agency Elite, inactive, or expired accounts.
create or replace function public.current_pro_workspace_owner()
returns text
language plpgsql
security definer
stable
set search_path = public
as $$
declare
  v_email text := lower(trim(coalesce(auth.jwt() ->> 'email', '')));
  v_client public.approved_clients%rowtype;
  v_owner_email text;
  v_owner public.approved_clients%rowtype;
begin
  if v_email = '' then
    return null;
  end if;

  select * into v_client
  from public.approved_clients
  where lower(email) = v_email
  limit 1;

  if not found then
    return null;
  end if;

  if v_client.status <> 'ACTIVE' then
    return null;
  end if;

  if v_client.expires_at is not null and v_client.expires_at < current_date then
    return null;
  end if;

  -- Strictly Pro Closer only
  if lower(coalesce(v_client.package_tier, '')) <> 'pro' then
    return null;
  end if;

  v_owner_email := nullif(lower(trim(coalesce(v_client.workspace_owner_email, ''))), '');
  if v_owner_email is null or v_owner_email = v_email then
    return v_email;
  end if;

  -- Verify linked workspace owner is also an active Pro Closer
  select * into v_owner
  from public.approved_clients
  where lower(email) = v_owner_email
  limit 1;

  if not found
     or v_owner.status <> 'ACTIVE'
     or (v_owner.expires_at is not null and v_owner.expires_at < current_date)
     or lower(coalesce(v_owner.package_tier, '')) <> 'pro' then
    return null;
  end if;

  return v_owner_email;
end;
$$;

-- 3. Pro Closer Workspace Records Table (Leads, Properties, Visits, Deals, Docs, Commissions, Team)
create table if not exists public.pro_workspace_records (
  workspace_owner text not null,
  collection text not null check (collection in ('leads', 'properties', 'visits', 'deals', 'documents', 'commissions', 'teamRoster', 'team_roster')),
  record_id text not null,
  payload jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  version integer not null default 1,
  updated_by text,
  updated_by_device text,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  primary key (workspace_owner, collection, record_id)
);

-- Ensure existing installations accept both legacy team_roster and camelCase teamRoster cleanly
alter table public.pro_workspace_records drop constraint if exists pro_workspace_records_collection_check;
alter table public.pro_workspace_records add constraint pro_workspace_records_collection_check
  check (collection in ('leads', 'properties', 'visits', 'deals', 'documents', 'commissions', 'teamRoster', 'team_roster'));

create index if not exists idx_pro_workspace_records_owner_updated
  on public.pro_workspace_records (workspace_owner, updated_at desc);

alter table public.pro_workspace_records enable row level security;

drop policy if exists "Pro workspace isolated access" on public.pro_workspace_records;
create policy "Pro workspace isolated access"
on public.pro_workspace_records
for all
to authenticated
using (workspace_owner = public.current_pro_workspace_owner())
with check (workspace_owner = public.current_pro_workspace_owner());

-- 4. Conflict-Safe Upsert / Soft-Delete RPC for Pro Closer Devices
create or replace function public.sync_pro_workspace_record(
  p_collection text,
  p_record_id text,
  p_payload jsonb default '{}'::jsonb,
  p_deleted boolean default false,
  p_expected_version integer default null,
  p_device_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(trim(coalesce(auth.jwt() ->> 'email', '')));
  v_owner text := public.current_pro_workspace_owner();
  v_collection text := case when p_collection = 'team_roster' then 'teamRoster' else p_collection end;
  v_existing public.pro_workspace_records%rowtype;
  v_saved public.pro_workspace_records%rowtype;
begin
  if v_owner is null then
    raise exception 'PRO_PLAN_REQUIRED: Cloud sync is restricted to active Pro Closer workspaces.'
      using errcode = '42501';
  end if;

  if v_collection not in ('leads', 'properties', 'visits', 'deals', 'documents', 'commissions', 'teamRoster') then
    raise exception 'INVALID_COLLECTION: %', p_collection using errcode = '22023';
  end if;

  if coalesce(trim(p_record_id), '') = '' then
    raise exception 'INVALID_RECORD_ID' using errcode = '22023';
  end if;

  select * into v_existing
  from public.pro_workspace_records
  where workspace_owner = v_owner
    and collection = v_collection
    and record_id = trim(p_record_id)
  for update;

  if found and p_expected_version is not null and v_existing.version > p_expected_version then
    return jsonb_build_object(
      'applied', false,
      'conflict', true,
      'status', 'conflict',
      'server_record', to_jsonb(v_existing),
      'record', to_jsonb(v_existing)
    );
  end if;

  if found then
    update public.pro_workspace_records
    set payload = coalesce(p_payload, '{}'::jsonb),
        deleted = coalesce(p_deleted, false),
        version = v_existing.version + 1,
        updated_by = v_email,
        updated_by_device = left(trim(coalesce(p_device_id, '')), 120),
        updated_at = now()
    where workspace_owner = v_owner
      and collection = v_collection
      and record_id = trim(p_record_id)
    returning * into v_saved;
  else
    insert into public.pro_workspace_records (
      workspace_owner, collection, record_id, payload, deleted, version, updated_by, updated_by_device
    )
    values (
      v_owner,
      v_collection,
      trim(p_record_id),
      coalesce(p_payload, '{}'::jsonb),
      coalesce(p_deleted, false),
      1,
      v_email,
      left(trim(coalesce(p_device_id, '')), 120)
    )
    returning * into v_saved;
  end if;

  return jsonb_build_object(
    'applied', true,
    'conflict', false,
    'status', 'ok',
    'record', to_jsonb(v_saved)
  );
end;
$$;

-- 5. Backend-Enforced 2-Seat Team Management RPC for Pro Closer Owners
create or replace function public.pro_manage_team_seat(
  p_action text,
  p_member_email text,
  p_member_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller_email text := lower(trim(coalesce(auth.jwt() ->> 'email', '')));
  v_caller public.approved_clients%rowtype;
  v_owner text := public.current_pro_workspace_owner();
  v_target_email text := lower(trim(coalesce(p_member_email, '')));
  v_target public.approved_clients%rowtype;
  v_seat_count integer := 0;
  v_record_id text := coalesce(nullif(trim(coalesce(p_member_payload ->> 'id', '')), ''), 'seat-' || v_target_email);
begin
  if v_owner is null then
    raise exception 'PRO_PLAN_REQUIRED' using errcode = '42501';
  end if;

  select * into v_caller
  from public.approved_clients
  where lower(email) = v_caller_email
  limit 1;

  -- Only the workspace owner (Seat 1) can invite, edit, or remove Seat 2
  if not found or v_caller.role <> 'PRINCIPAL_BROKER' or v_caller_email <> v_owner then
    raise exception 'WORKSPACE_OWNER_REQUIRED: Only the main Pro Closer broker can manage team seats.'
      using errcode = '42501';
  end if;

  if v_target_email = '' or position('@' in v_target_email) = 0 then
    raise exception 'INVALID_MEMBER_EMAIL' using errcode = '22023';
  end if;

  if p_action = 'add' then
    -- Count active non-owner team rows (excluding this same record_id so updates/E2EE don't double-count)
    select count(*) into v_seat_count
    from public.pro_workspace_records
    where workspace_owner = v_owner
      and collection in ('teamRoster', 'team_roster')
      and deleted = false
      and record_id <> v_record_id
      and lower(coalesce(payload ->> 'email', '')) <> v_owner
      and lower(coalesce(payload ->> 'email', '')) <> v_target_email;

    -- Owner counts as Seat 1, so max 1 additional non-owner seat (total = 2 seats)
    if v_target_email <> v_owner and v_seat_count >= 1 then
      raise exception 'PRO_SEAT_LIMIT_REACHED: Pro Closer allows up to 2 total seats (Owner + 1 Team Agent).'
        using errcode = 'P0001';
    end if;

    -- Check if target already has an independent active account or belongs to another workspace
    select * into v_target
    from public.approved_clients
    where lower(email) = v_target_email
    limit 1;

    if found then
      if v_target.role = 'SUPER_ADMIN' then
        raise exception 'UNAUTHORIZED_INVITATION: Cannot assign Super Admin to a broker seat.' using errcode = '42501';
      end if;
      if nullif(lower(trim(coalesce(v_target.workspace_owner_email, ''))), '') is not null
         and lower(trim(v_target.workspace_owner_email)) <> v_owner then
        raise exception 'WORKSPACE_CONFLICT: Agent already belongs to another brokerage workspace.' using errcode = '42501';
      end if;
      if v_target_email <> v_owner and nullif(lower(trim(coalesce(v_target.workspace_owner_email, ''))), '') is null
         and exists (select 1 from public.pro_workspace_records r where r.workspace_owner = v_target_email and r.deleted = false) then
        raise exception 'WORKSPACE_CONFLICT: Account already owns an independent Pro workspace.' using errcode = '42501';
      end if;

      if v_target_email <> v_owner then
        update public.approved_clients
        set workspace_owner_email = v_owner,
            package_tier = 'pro',
            role = 'PRINCIPAL_BROKER',
            max_devices = 1,
            status = 'ACTIVE',
            expires_at = v_caller.expires_at
        where id = v_target.id;
      end if;
    elsif v_target_email <> v_owner then
      -- Auto-provision approved_clients license row for newly invited Seat 2 agent
      insert into public.approved_clients (
        email, phone, owner_name, agency_name, rera_number, city,
        package_tier, role, status, max_devices, workspace_owner_email, expires_at
      )
      values (
        v_target_email,
        nullif(trim(coalesce(p_member_payload ->> 'phone', '')), ''),
        coalesce(nullif(trim(coalesce(p_member_payload ->> 'name', '')), ''), 'Associate Closer'),
        v_caller.agency_name,
        v_caller.rera_number,
        v_caller.city,
        'pro',
        'PRINCIPAL_BROKER',
        'ACTIVE',
        1,
        v_owner,
        v_caller.expires_at
      );
    end if;

    insert into public.pro_workspace_records (
      workspace_owner, collection, record_id, payload, deleted, version, updated_by
    )
    values (
      v_owner, 'teamRoster', v_record_id,
      coalesce(p_member_payload, '{}'::jsonb) || jsonb_build_object('id', v_record_id, 'email', v_target_email, 'workspaceOwner', v_owner),
      false, 1, v_caller_email
    )
    on conflict (workspace_owner, collection, record_id) do update
    set payload = case
          when coalesce((public.pro_workspace_records.payload ->> '_e2ee')::boolean, false)
            then public.pro_workspace_records.payload
          else excluded.payload
        end,
        deleted = false,
        version = public.pro_workspace_records.version + 1,
        updated_by = v_caller_email,
        updated_at = now();

    return jsonb_build_object('ok', true, 'seat_limit', 2, 'workspace_owner', v_owner, 'record_id', v_record_id);
  elsif p_action = 'remove' then
    if v_target_email = v_owner then
      raise exception 'CANNOT_REMOVE_OWNER: Primary broker seat cannot be removed.' using errcode = '42501';
    end if;

    update public.pro_workspace_records
    set deleted = true,
        version = version + 1,
        updated_by = v_caller_email,
        updated_at = now()
    where workspace_owner = v_owner
      and collection = 'teamRoster'
      and (record_id = v_record_id or lower(coalesce(payload ->> 'email', '')) = v_target_email);

    update public.approved_clients
    set workspace_owner_email = null,
        status = 'SUSPENDED'
    where lower(email) = v_target_email
      and lower(coalesce(workspace_owner_email, '')) = v_owner;

    return jsonb_build_object('ok', true, 'removed', v_target_email);
  else
    raise exception 'INVALID_ACTION: %', p_action using errcode = '22023';
  end if;
end;
$$;

grant execute on function public.current_pro_workspace_owner() to authenticated;
grant execute on function public.sync_pro_workspace_record(text, text, jsonb, boolean, integer, text) to authenticated;
grant execute on function public.pro_manage_team_seat(text, text, jsonb) to authenticated;
