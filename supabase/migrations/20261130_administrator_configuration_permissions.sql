-- Restrict system configuration, curriculum structure, and audit logs to
-- administrators. Teachers retain access to classwork, students, and grades
-- under the existing policies. This migration is safe to apply repeatedly.

drop policy if exists "teachers manage settings" on public.settings;
drop policy if exists "administrators manage settings" on public.settings;
create policy "administrators manage settings"
  on public.settings for all
  to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "faculty manage subjects" on public.subjects;
drop policy if exists "administrators manage subjects" on public.subjects;
create policy "administrators manage subjects"
  on public.subjects for all
  to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "faculty manage courses" on public.courses;
drop policy if exists "administrators manage courses" on public.courses;
create policy "administrators manage courses"
  on public.courses for all
  to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "faculty manage sections" on public.sections;
drop policy if exists "administrators manage sections" on public.sections;
create policy "administrators manage sections"
  on public.sections for all
  to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');

drop policy if exists "faculty read log" on public.log;
drop policy if exists "administrators read log" on public.log;
create policy "administrators read log"
  on public.log for select
  to authenticated
  using (public.auth_role() = 'administrator');

drop policy if exists "faculty manage log" on public.log;
drop policy if exists "administrators manage log" on public.log;
create policy "administrators manage log"
  on public.log for all
  to authenticated
  using (public.auth_role() = 'administrator')
  with check (public.auth_role() = 'administrator');
