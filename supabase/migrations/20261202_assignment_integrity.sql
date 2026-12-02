-- Keep the established JSON assignment model; validate it at the database
-- boundary rather than creating a second source of truth.
-- Preflight is read-only. Resolve any reported records manually before retrying.
do $$
begin
  if to_regclass('public.teachers') is null then
    raise exception 'Assignment integrity requires public.teachers';
  end if;
  if exists (
    select 1 from public.teachers t
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(t.data->'assignments') = 'array' then t.data->'assignments' else '[]'::jsonb end
    ) a(item)
    where coalesce(a.item->>'status', 'active') = 'active'
      and (
        nullif(a.item->>'sectionId', '') is null
        or nullif(a.item->>'subjectId', '') is null
        or nullif(a.item->>'academicYear', '') is null
        or nullif(a.item->>'semester', '') is null
      )
  ) then
    raise exception 'Active teaching assignment is missing section, subject, academic year, or semester';
  end if;
  if exists (
    select t.id
    from public.teachers t
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(t.data->'assignments') = 'array' then t.data->'assignments' else '[]'::jsonb end
    ) a(item)
    where coalesce(a.item->>'status', 'active') = 'active'
    group by t.id, a.item->>'sectionId', a.item->>'subjectId', a.item->>'academicYear', a.item->>'semester'
    having count(*) > 1
  ) then
    raise exception 'Duplicate active teaching assignment found; review teacher records before applying this migration';
  end if;
end;
$$;

create or replace function public.validate_teacher_assignment_data()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if new.data ? 'assignments' and jsonb_typeof(new.data->'assignments') is distinct from 'array' then
    raise exception 'Teacher assignments must be a JSON array';
  end if;
  if exists (
    select 1 from jsonb_array_elements(
      case when jsonb_typeof(new.data->'assignments') = 'array' then new.data->'assignments' else '[]'::jsonb end
    ) a(item)
    where coalesce(a.item->>'status', 'active') = 'active'
      and (
        nullif(a.item->>'sectionId', '') is null
        or nullif(a.item->>'subjectId', '') is null
        or nullif(a.item->>'academicYear', '') is null
        or nullif(a.item->>'semester', '') is null
      )
  ) then
    raise exception 'Active teaching assignments require section, subject, academic year, and semester';
  end if;
  if exists (
    select 1 from jsonb_array_elements(
      case when jsonb_typeof(new.data->'assignments') = 'array' then new.data->'assignments' else '[]'::jsonb end
    ) a(item)
    where coalesce(a.item->>'status', 'active') = 'active'
    group by a.item->>'sectionId', a.item->>'subjectId', a.item->>'academicYear', a.item->>'semester'
    having count(*) > 1
  ) then
    raise exception 'Duplicate active teaching assignment for this teacher';
  end if;
  return new;
end;
$$;

drop trigger if exists validate_teacher_assignment_data on public.teachers;
create trigger validate_teacher_assignment_data
  before insert or update of data on public.teachers
  for each row execute function public.validate_teacher_assignment_data();

comment on function public.validate_teacher_assignment_data() is
  'Validates active teacher assignment fields and prevents duplicate teacher/subject/section/year/semester tuples.';
