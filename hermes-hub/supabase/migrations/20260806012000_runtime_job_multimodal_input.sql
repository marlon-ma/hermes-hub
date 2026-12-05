alter table public.runtime_jobs
  add column if not exists input_content jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'runtime_jobs_input_content_array'
      and conrelid = 'public.runtime_jobs'::regclass
  ) then
    alter table public.runtime_jobs
      add constraint runtime_jobs_input_content_array
      check (input_content is null or jsonb_typeof(input_content) = 'array');
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'runtime_jobs_input_content_size'
      and conrelid = 'public.runtime_jobs'::regclass
  ) then
    alter table public.runtime_jobs
      add constraint runtime_jobs_input_content_size
      check (input_content is null or octet_length(input_content::text) <= 6000000);
  end if;
end
$$;

comment on column public.runtime_jobs.input_content is
  'Ephemeral native multimodal input forwarded to Hermes, cleared by the worker after completion.';

grant insert (input_content), update (input_content)
  on public.runtime_jobs to authenticated;
