-- Browsing preferences are scoped to the existing owned project layout.
alter table public.project_workflow_layouts
  add column hidden_stages text[] not null default '{}',
  add constraint project_workflow_hidden_stages_known check (
    array_position(hidden_stages, null) is null
    and cardinality(hidden_stages) <= 9
    and hidden_stages <@ array[
      '/studio/ideas', '/studio/writing', '/studio/reviews', '/studio/song',
      '/studio/storyboard', '/studio/images', '/studio/animation',
      '/studio/video', '/studio/publishing'
    ]
  );

grant insert (hidden_stages), update (hidden_stages)
  on public.project_workflow_layouts to authenticated;
