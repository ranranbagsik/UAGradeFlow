-- Restrict faculty data access to active faculty and their assigned classes.
-- Teaching assignments are stored in teachers.data.assignments by server.js.

do $$
begin
  if to_regclass('public.profiles') is null
    or not exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'profiles'
        and column_name = 'username'
    )
    or not exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'profiles'
        and column_name = 'role'
    ) then
    raise exception 'Faculty access migration requires public.profiles with username and role columns';
  end if;
end;
$$;

create or replace function public.faculty_is_active()
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
    from public.profiles p
    join public.teachers t on t.id = p.username
    where p.id = auth.uid()
      and p.role = 'teacher'
      and coalesce(t.data->>'status', 'active') = 'active'
  );
$$;

create or replace function public.faculty_has_assignment(target_section text, target_subject text)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
    from public.profiles p
    join public.teachers t on t.id = p.username
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(t.data->'assignments') = 'array'
        then t.data->'assignments' else '[]'::jsonb end
    ) a(item)
    where p.id = auth.uid()
      and p.role = 'teacher'
      and coalesce(t.data->>'status', 'active') = 'active'
      and coalesce(a.item->>'status', 'active') = 'active'
      and a.item->>'sectionId' = target_section
      and a.item->>'subjectId' = target_subject
  );
$$;

create or replace function public.faculty_can_access_section(target_section text)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
    from public.profiles p
    join public.teachers t on t.id = p.username
    join public.sections s on s.id = target_section
    where p.id = auth.uid()
      and p.role = 'teacher'
      and coalesce(t.data->>'status', 'active') = 'active'
      and (
        s.data->>'adviserId' = t.id
        or exists (
          select 1
          from jsonb_array_elements(
            case when jsonb_typeof(t.data->'assignments') = 'array'
              then t.data->'assignments' else '[]'::jsonb end
          ) a(item)
          where coalesce(a.item->>'status', 'active') = 'active'
            and a.item->>'sectionId' = s.id
        )
      )
  );
$$;

create or replace function public.student_owns_section(target_section text)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1 from public.students s
    where s.id = public.auth_student_number()
      and s.data->>'section' = target_section
  );
$$;

revoke all on function public.faculty_is_active() from public;
revoke all on function public.faculty_has_assignment(text, text) from public;
revoke all on function public.faculty_can_access_section(text) from public;
revoke all on function public.student_owns_section(text) from public;
grant execute on function public.faculty_is_active() to authenticated;
grant execute on function public.faculty_has_assignment(text, text) to authenticated;
grant execute on function public.faculty_can_access_section(text) to authenticated;
grant execute on function public.student_owns_section(text) to authenticated;

drop policy if exists "authenticated read sections" on public.sections;
create policy "assigned faculty and enrolled students read sections"
  on public.sections for select to authenticated
  using (
    public.auth_role() = 'administrator'
    or public.faculty_can_access_section(id::text)
    or (public.auth_role() = 'student' and public.student_owns_section(id::text))
  );

drop policy if exists "faculty read teachers" on public.teachers;
create policy "faculty read own teacher record"
  on public.teachers for select to authenticated
  using (
    public.auth_role() = 'administrator'
    or exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.role = 'teacher' and p.username = teachers.id
    )
  );

drop policy if exists "faculty read classwork" on public.classwork;
create policy "assigned faculty read classwork"
  on public.classwork for select to authenticated
  using (
    public.auth_role() = 'administrator'
    or (
      public.faculty_is_active()
      and public.faculty_has_assignment(
        split_part(id::text, '|', 1), split_part(id::text, '|', 2)
      )
    )
  );

drop policy if exists "faculty manage classwork" on public.classwork;
create policy "assigned faculty manage classwork"
  on public.classwork for all to authenticated
  using (
    public.auth_role() = 'administrator'
    or (
      public.faculty_is_active()
      and public.faculty_has_assignment(
        split_part(id::text, '|', 1), split_part(id::text, '|', 2)
      )
    )
  )
  with check (
    public.auth_role() = 'administrator'
    or (
      public.faculty_is_active()
      and public.faculty_has_assignment(
        split_part(id::text, '|', 1), split_part(id::text, '|', 2)
      )
    )
  );

drop policy if exists "student read own profile" on public.students;
create policy "students and assigned faculty read students"
  on public.students for select to authenticated
  using (
    public.auth_role() = 'administrator'
    or (public.auth_role() = 'student' and id = public.auth_student_number())
    or (
      public.auth_role() = 'teacher'
      and public.faculty_can_access_section(data->>'section')
    )
  );

drop policy if exists "faculty manage students" on public.students;
create policy "administrators and assigned faculty manage students"
  on public.students for all to authenticated
  using (
    public.auth_role() = 'administrator'
    or (
      public.auth_role() = 'teacher'
      and public.faculty_can_access_section(data->>'section')
    )
  )
  with check (
    public.auth_role() = 'administrator'
    or (
      public.auth_role() = 'teacher'
      and public.faculty_can_access_section(data->>'section')
    )
  );

drop policy if exists "student read own grades" on public.grades;
create policy "students read own grades"
  on public.grades for select to authenticated
  using (
    public.auth_role() = 'administrator'
    or (public.auth_role() = 'student' and id = public.auth_student_number())
  );

drop policy if exists "faculty manage grades" on public.grades;
create policy "administrators manage grades"
  on public.grades for all to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');
