-- UAGradeFlow: restore the custom login rate limiter
-- Run this in Supabase Dashboard -> SQL Editor -> New query.
-- Safe to re-run: table creation is conditional and functions are CREATE OR REPLACE.
-- This restores the custom database objects expected by server.js.
-- It does NOT modify profiles, Auth users, passwords, or academic records.

begin;

create table if not exists public.login_rate_limits (
  key_hash text primary key
    check (key_hash ~ '^[a-f0-9]{64}$'),
  window_started_at timestamptz not null,
  attempts integer not null check (attempts >= 0),
  updated_at timestamptz not null default now()
);

alter table public.login_rate_limits enable row level security;

-- No direct table access from browser-facing roles.
revoke all on table public.login_rate_limits from public, anon, authenticated;

create or replace function public.check_login_rate_limit(
  p_account_hash text,
  p_ip_hash text,
  p_account_max_attempts integer default 10,
  p_ip_max_attempts integer default 100,
  p_window_seconds integer default 900
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  row_item record;
  allowed boolean := true;
begin
  if p_account_hash !~ '^[a-f0-9]{64}$'
     or p_ip_hash !~ '^[a-f0-9]{64}$'
     or p_account_max_attempts < 1
     or p_ip_max_attempts < 1
     or p_window_seconds < 1 then
    raise exception 'Invalid login rate-limit input';
  end if;

  -- Stable ordering reduces the risk of deadlocks when requests overlap.
  for row_item in
    select key_hash
    from (values (p_account_hash), (p_ip_hash)) as v(key_hash)
    order by key_hash
  loop
    insert into public.login_rate_limits (
      key_hash, window_started_at, attempts, updated_at
    )
    values (row_item.key_hash, v_now, 1, v_now)
    on conflict (key_hash) do update
      set attempts = case
        when public.login_rate_limits.window_started_at
             <= v_now - make_interval(secs => p_window_seconds)
          then 1
        else public.login_rate_limits.attempts + 1
      end,
      window_started_at = case
        when public.login_rate_limits.window_started_at
             <= v_now - make_interval(secs => p_window_seconds)
          then v_now
        else public.login_rate_limits.window_started_at
      end,
      updated_at = v_now;

    if (
      select attempts
      from public.login_rate_limits
      where key_hash = row_item.key_hash
    ) > (
      case
        when row_item.key_hash = p_account_hash
          then p_account_max_attempts
        else p_ip_max_attempts
      end
    ) then
      allowed := false;
    end if;
  end loop;

  return allowed;
end;
$$;

create or replace function public.clear_login_rate_limit(p_account_hash text)
returns void
language sql
security definer
set search_path = pg_catalog, public
as $$
  delete from public.login_rate_limits
  where key_hash = p_account_hash
    and p_account_hash ~ '^[a-f0-9]{64}$';
$$;

-- Only the server's service-role credential may invoke these RPC functions.
revoke all on function public.check_login_rate_limit(text, text, integer, integer, integer)
  from public, anon, authenticated;
revoke all on function public.clear_login_rate_limit(text)
  from public, anon, authenticated;

grant execute on function public.check_login_rate_limit(text, text, integer, integer, integer)
  to service_role;
grant execute on function public.clear_login_rate_limit(text)
  to service_role;

comment on table public.login_rate_limits is
  'Stores keyed hashes of account/IP identifiers for shared login throttling; no raw identifiers.';
comment on function public.check_login_rate_limit(text, text, integer, integer, integer) is
  'Atomically enforces per-account and per-IP login attempt windows. Callable only with the server service role.';

commit;

-- Verification: these should return one table and two functions.
select to_regclass('public.login_rate_limits') as restored_table;
select
  to_regprocedure('public.check_login_rate_limit(text,text,integer,integer,integer)') as check_function,
  to_regprocedure('public.clear_login_rate_limit(text)') as clear_function;

-- Expected server.js behavior:
-- 10 attempts/account and 100 attempts/IP per rolling 15-minute window.
-- A successful login clears only the account counter; IP counter remains.
