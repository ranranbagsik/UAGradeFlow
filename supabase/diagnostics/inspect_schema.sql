-- Read-only diagnostics for UAGradeFlow's current Supabase project.
-- Run in Supabase SQL Editor. This inspects metadata, not application records.

-- Tables, columns, types, defaults, nullability, and primary-key columns.
select
  c.table_schema,
  c.table_name,
  c.ordinal_position,
  c.column_name,
  c.data_type,
  c.udt_name,
  c.is_nullable,
  c.column_default,
  (tc.constraint_type = 'PRIMARY KEY') as is_primary_key
from information_schema.columns c
left join information_schema.key_column_usage kcu
  on kcu.table_schema = c.table_schema
 and kcu.table_name = c.table_name
 and kcu.column_name = c.column_name
left join information_schema.table_constraints tc
  on tc.table_schema = kcu.table_schema
 and tc.table_name = kcu.table_name
 and tc.constraint_name = kcu.constraint_name
where c.table_schema = 'public'
  and c.table_name in (
    'settings', 'subjects', 'courses', 'sections', 'classwork',
    'teachers', 'students', 'grades', 'log', 'profiles'
  )
order by c.table_name, c.ordinal_position;

-- Foreign keys and their referenced columns.
select
  tc.table_name,
  kcu.column_name,
  ccu.table_name as referenced_table,
  ccu.column_name as referenced_column,
  tc.constraint_name
from information_schema.table_constraints tc
join information_schema.key_column_usage kcu
  on tc.constraint_schema = kcu.constraint_schema
 and tc.constraint_name = kcu.constraint_name
join information_schema.constraint_column_usage ccu
  on ccu.constraint_schema = tc.constraint_schema
 and ccu.constraint_name = tc.constraint_name
where tc.constraint_type = 'FOREIGN KEY'
  and tc.table_schema = 'public'
  and tc.table_name in (
    'settings', 'subjects', 'courses', 'sections', 'classwork',
    'teachers', 'students', 'grades', 'log', 'profiles'
  )
order by tc.table_name, tc.constraint_name;

-- Unique constraints and check constraints.
select
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  cc.check_clause
from information_schema.table_constraints tc
left join information_schema.check_constraints cc
  on cc.constraint_schema = tc.constraint_schema
 and cc.constraint_name = tc.constraint_name
where tc.table_schema = 'public'
  and tc.table_name in (
    'settings', 'subjects', 'courses', 'sections', 'classwork',
    'teachers', 'students', 'grades', 'log', 'profiles'
  )
  and tc.constraint_type in ('UNIQUE', 'CHECK', 'PRIMARY KEY')
order by tc.table_name, tc.constraint_type, tc.constraint_name;

-- Index definitions for those tables.
select schemaname, tablename, indexname, indexdef
from pg_indexes
where schemaname = 'public'
  and tablename in (
    'settings', 'subjects', 'courses', 'sections', 'classwork',
    'teachers', 'students', 'grades', 'log', 'profiles'
  )
order by tablename, indexname;

-- RLS enabled/forced status.
select
  schemaname,
  tablename,
  rowsecurity as rls_enabled,
  coalesce((select c.relforcerowsecurity
            from pg_class c
            join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = p.schemaname and c.relname = p.tablename), false)
    as rls_forced
from pg_tables p
where schemaname = 'public'
  and tablename in (
    'settings', 'subjects', 'courses', 'sections', 'classwork',
    'teachers', 'students', 'grades', 'log', 'profiles'
  )
order by tablename;

-- Existing policies and their conditions.
select schemaname, tablename, policyname, permissive, roles,
       cmd, qual, with_check
from pg_policies
where schemaname = 'public'
  and tablename in (
    'settings', 'subjects', 'courses', 'sections', 'classwork',
    'teachers', 'students', 'grades', 'log', 'profiles'
  )
order by tablename, policyname;
