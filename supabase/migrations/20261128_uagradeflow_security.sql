-- UAGradeFlow security migration
-- Preflight: the live schema must use id/text plus data/jsonb, matching server.js.
do $$
begin
  if to_regclass('public.settings') is null
    or to_regclass('public.subjects') is null
    or to_regclass('public.courses') is null
    or to_regclass('public.sections') is null
    or to_regclass('public.classwork') is null
    or to_regclass('public.teachers') is null
    or to_regclass('public.students') is null
    or to_regclass('public.grades') is null
    or to_regclass('public.log') is null then
    raise exception 'UAGradeFlow preflight failed: one or more required tables are missing';
  end if;
  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'students'
      and column_name = 'data'
      and data_type = 'jsonb'
  ) then
    raise exception 'UAGradeFlow preflight failed: public.students.data must be jsonb';
  end if;
  if exists (
    select table_name
    from (
      select unnest(array[
        'settings','subjects','courses','sections','classwork',
        'teachers','students','grades','log'
      ]) as table_name
    ) required
    where not exists (
      select 1
      from information_schema.columns c
      where table_schema = 'public'
        and c.table_name = required.table_name
        and c.column_name = 'data'
        and c.data_type = 'jsonb'
    )
  ) then
    raise exception 'UAGradeFlow preflight failed: every application table must contain a jsonb data column';
  end if;
end;
$$;

alter table public.settings enable row level security;
alter table public.subjects enable row level security;
alter table public.courses enable row level security;
alter table public.sections enable row level security;
alter table public.classwork enable row level security;
alter table public.teachers enable row level security;
alter table public.students enable row level security;
alter table public.grades enable row level security;
alter table public.log enable row level security;

create index if not exists students_data_id_idx
  on public.students ((data->>'id'));

create index if not exists students_data_email_idx
  on public.students ((lower(data->>'email')));

create index if not exists grades_data_student_idx
  on public.grades ((data->>'studentId'));

create or replace function public.auth_role()
returns text
language sql
stable
as $$
  select coalesce(auth.jwt()->'app_metadata'->>'role', 'student');
$$;

create or replace function public.auth_student_number()
returns text
language sql
stable
as $$
  select coalesce(
    auth.jwt()->'app_metadata'->>'student_number',
    auth.jwt()->'user_metadata'->>'student_number',
    ''
  );
$$;

drop policy if exists "teachers read settings" on public.settings;
create policy "teachers read settings"
  on public.settings for select
  to authenticated
  using (public.auth_role() in ('teacher', 'administrator'));

drop policy if exists "teachers manage settings" on public.settings;
drop policy if exists "administrators manage settings" on public.settings;
create policy "administrators manage settings"
  on public.settings for all
  to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "authenticated read academic data" on public.subjects;
create policy "authenticated read academic data"
  on public.subjects for select
  to authenticated
  using (true);

drop policy if exists "faculty manage subjects" on public.subjects;
drop policy if exists "administrators manage subjects" on public.subjects;
create policy "administrators manage subjects"
  on public.subjects for all
  to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "authenticated read courses" on public.courses;
create policy "authenticated read courses"
  on public.courses for select to authenticated using (true);

drop policy if exists "faculty manage courses" on public.courses;
drop policy if exists "administrators manage courses" on public.courses;
create policy "administrators manage courses"
  on public.courses for all to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "authenticated read sections" on public.sections;
create policy "authenticated read sections"
  on public.sections for select to authenticated using (true);

drop policy if exists "faculty manage sections" on public.sections;
drop policy if exists "administrators manage sections" on public.sections;
create policy "administrators manage sections"
  on public.sections for all to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "faculty read classwork" on public.classwork;
create policy "faculty read classwork"
  on public.classwork for select to authenticated
  using (public.auth_role() in ('teacher', 'administrator'));

drop policy if exists "faculty manage classwork" on public.classwork;
create policy "faculty manage classwork"
  on public.classwork for all to authenticated
  using (public.auth_role() in ('teacher', 'administrator'))
  with check (public.auth_role() in ('teacher', 'administrator'));

drop policy if exists "faculty read teachers" on public.teachers;
create policy "faculty read teachers"
  on public.teachers for select to authenticated
  using (public.auth_role() in ('teacher', 'administrator'));

drop policy if exists "administrators manage teachers" on public.teachers;
create policy "administrators manage teachers"
  on public.teachers for all to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "student read own profile" on public.students;
create policy "student read own profile"
  on public.students for select to authenticated
  using (
    public.auth_role() in ('teacher', 'administrator')
    or (
      public.auth_role() = 'student'
      and id = public.auth_student_number()
    )
  );

drop policy if exists "faculty manage students" on public.students;
create policy "faculty manage students"
  on public.students for all to authenticated
  using (public.auth_role() in ('teacher', 'administrator'))
  with check (public.auth_role() in ('teacher', 'administrator'));

drop policy if exists "student read own grades" on public.grades;
create policy "student read own grades"
  on public.grades for select to authenticated
  using (
    public.auth_role() in ('teacher', 'administrator')
    or (
      public.auth_role() = 'student'
      and id = public.auth_student_number()
    )
  );

drop policy if exists "faculty manage grades" on public.grades;
create policy "faculty manage grades"
  on public.grades for all to authenticated
  using (public.auth_role() in ('teacher', 'administrator'))
  with check (public.auth_role() in ('teacher', 'administrator'));

drop policy if exists "faculty read log" on public.log;
drop policy if exists "administrators read log" on public.log;
create policy "administrators read log"
  on public.log for select to authenticated
  using (public.auth_role() = 'administrator');

drop policy if exists "faculty manage log" on public.log;
drop policy if exists "administrators manage log" on public.log;
create policy "administrators manage log"
  on public.log for all to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');
