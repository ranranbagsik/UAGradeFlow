-- Profiles are linked to Supabase Auth. Existing profile rows are never deleted.
-- Apply only after reviewing the live schema diagnostic output.
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  username text not null,
  role text not null check (role in ('administrator', 'teacher', 'student')),
  created_at timestamptz not null default now(),
  constraint profiles_email_unique unique (email),
  constraint profiles_username_unique unique (username)
);

-- Fail closed when an existing table does not have the columns this app uses.
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema='public' and table_name='profiles' and column_name='id' and udt_name='uuid')
     or not exists (select 1 from information_schema.columns where table_schema='public' and table_name='profiles' and column_name='email')
     or not exists (select 1 from information_schema.columns where table_schema='public' and table_name='profiles' and column_name='username')
     or not exists (select 1 from information_schema.columns where table_schema='public' and table_name='profiles' and column_name='role')
     or exists (select 1 from information_schema.columns where table_schema='public' and table_name='profiles' and column_name in ('email','username','role') and data_type not in ('text', 'character varying')) then
    raise exception 'Existing public.profiles is incomplete; reconcile it manually before applying this migration';
  end if;
end;
$$;

-- Existing schemas are validated rather than silently rewritten. These
-- indexes enforce case-insensitive uniqueness used by normalized login lookup.
do $$
begin
  if exists (select 1 from public.profiles where id is null or email is null or username is null or role is null or role not in ('administrator', 'teacher', 'student')) then
    raise exception 'public.profiles contains null identity fields or an unsupported role; reconcile it before applying this migration';
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.profiles'::regclass and contype = 'p') then
    alter table public.profiles add constraint profiles_pkey primary key (id);
  end if;
  alter table public.profiles alter column email set not null;
  alter table public.profiles alter column username set not null;
  alter table public.profiles alter column role set not null;
end;
$$;
create unique index if not exists profiles_email_case_insensitive_unique
  on public.profiles (lower(email));
create unique index if not exists profiles_username_case_insensitive_unique
  on public.profiles (lower(username));
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.profiles'::regclass and contype = 'f'
      and confrelid = 'auth.users'::regclass
  ) then
    alter table public.profiles add constraint profiles_auth_user_fk
      foreign key (id) references auth.users(id) on delete cascade;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.profiles'::regclass and conname = 'profiles_role_check'
  ) then
    alter table public.profiles add constraint profiles_role_check
      check (role in ('administrator', 'teacher', 'student'));
  end if;
end;
$$;

alter table public.profiles enable row level security;
revoke insert, update, delete, truncate, references, trigger on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
drop policy if exists "profile owner or trusted administrator read" on public.profiles;
create policy "profile owner or trusted administrator read"
  on public.profiles for select to authenticated
  using (
    id = auth.uid()
    or (auth.jwt()->'app_metadata'->>'role') = 'administrator'
  );

comment on table public.profiles is
  'Application identity records; only trusted server-side provisioning may change roles or profile identity.';

-- Shared, short-window throttling for horizontally scaled Node/Vercel runtimes.
-- The app stores only keyed SHA-256 digests of normalized identifiers and IPs.
create table if not exists public.login_rate_limits (
  key_hash text primary key check (key_hash ~ '^[a-f0-9]{64}$'),
  window_started_at timestamptz not null,
  attempts integer not null check (attempts >= 0),
  updated_at timestamptz not null default now()
);
alter table public.login_rate_limits enable row level security;
revoke all on public.login_rate_limits from public, anon, authenticated;

create or replace function public.check_login_rate_limit(
  p_account_hash text,
  p_ip_hash text,
  p_account_max_attempts integer default 10,
  p_ip_max_attempts integer default 100,
  p_window_seconds integer default 900
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  row_item record;
  allowed boolean := true;
begin
  if p_account_hash !~ '^[a-f0-9]{64}$' or p_ip_hash !~ '^[a-f0-9]{64}$'
     or p_account_max_attempts < 1 or p_ip_max_attempts < 1 or p_window_seconds < 1 then
    raise exception 'Invalid login rate-limit input';
  end if;
  for row_item in
    select key_hash from (values (p_account_hash), (p_ip_hash)) v(key_hash) order by key_hash
  loop
    insert into public.login_rate_limits(key_hash, window_started_at, attempts, updated_at)
    values (row_item.key_hash, v_now, 1, v_now)
    on conflict (key_hash) do update set
      attempts = case
        when public.login_rate_limits.window_started_at <= v_now - make_interval(secs => p_window_seconds) then 1
        else public.login_rate_limits.attempts + 1
      end,
      window_started_at = case
        when public.login_rate_limits.window_started_at <= v_now - make_interval(secs => p_window_seconds) then v_now
        else public.login_rate_limits.window_started_at
      end,
      updated_at = v_now;
    if (select attempts from public.login_rate_limits where key_hash = row_item.key_hash) >
       (case when row_item.key_hash = p_account_hash then p_account_max_attempts else p_ip_max_attempts end) then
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
  delete from public.login_rate_limits where key_hash = p_account_hash and p_account_hash ~ '^[a-f0-9]{64}$';
$$;

revoke all on function public.check_login_rate_limit(text, text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.clear_login_rate_limit(text) from public, anon, authenticated;
grant execute on function public.check_login_rate_limit(text, text, integer, integer, integer) to service_role;
grant execute on function public.clear_login_rate_limit(text) to service_role;

comment on function public.check_login_rate_limit(text, text, integer, integer, integer) is
  'Atomically enforces per-account and per-IP login attempt windows. Callable only with the server service role.';
