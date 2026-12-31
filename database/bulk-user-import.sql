-- BHINNEKA bulk user import: persist employee identifier and job position.
alter table public.profiles
  add column if not exists employee_id text,
  add column if not exists job_position text;

create unique index if not exists profiles_employee_id_unique
  on public.profiles (employee_id)
  where employee_id is not null and employee_id <> '';
