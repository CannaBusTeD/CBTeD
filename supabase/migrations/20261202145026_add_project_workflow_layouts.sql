-- Canonical CBTeD database. A layout is separate from production run state.
create table public.project_workflow_layouts (
  project_id uuid primary key references public.projects (id) on delete cascade,
  revision integer not null default 1 check (revision > 0),
  steps jsonb not null default '[]'::jsonb
    check (jsonb_typeof(steps) = 'array' and octet_length(steps::text) <= 262144)
);

alter table public.project_workflow_layouts enable row level security;

revoke all on table public.project_workflow_layouts from public, anon, authenticated;
grant select, insert (project_id, revision, steps), update (revision, steps)
  on table public.project_workflow_layouts to authenticated;

create policy "Read owned workflow layout"
  on public.project_workflow_layouts for select to authenticated
  using (exists (
    select 1 from public.projects p
    where p.id = project_workflow_layouts.project_id and p.owner_id = (select auth.uid())
  ));

create policy "Create owned workflow layout"
  on public.project_workflow_layouts for insert to authenticated
  with check (exists (
    select 1 from public.projects p
    where p.id = project_workflow_layouts.project_id and p.owner_id = (select auth.uid())
  ));

create policy "Update owned workflow layout"
  on public.project_workflow_layouts for update to authenticated
  using (exists (
    select 1 from public.projects p
    where p.id = project_workflow_layouts.project_id and p.owner_id = (select auth.uid())
  ))
  with check (exists (
    select 1 from public.projects p
    where p.id = project_workflow_layouts.project_id and p.owner_id = (select auth.uid())
  ));

create index if not exists projects_owner_recent_idx
  on public.projects (owner_id, updated_at desc nulls last, id desc);
create index if not exists production_runs_project_recent_idx
  on public.production_runs (project_id, created_at desc nulls last, id desc);
