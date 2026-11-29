-- A creator authorises a total Runway allowance for one existing production run.
-- A committed entry is kept through a lost or ambiguous provider acknowledgement.
create schema if not exists cbted_runway_budget;
revoke all on schema cbted_runway_budget from public, anon;
grant usage on schema cbted_runway_budget to authenticated;

create table cbted_runway_budget.runway_run_budgets (
  run_id uuid primary key references public.production_runs(id) on delete cascade,
  credit_limit integer not null check (credit_limit >= 0),
  revision integer not null default 1 check (revision > 0)
);

create table cbted_runway_budget.runway_budget_claims (
  job_id uuid primary key,
  run_id uuid not null references cbted_runway_budget.runway_run_budgets(run_id) on delete cascade,
  quote_fingerprint text not null check (quote_fingerprint ~ '^[0-9a-f]{64}$'),
  credits integer not null check (credits in (25, 50)),
  committed_at timestamptz not null default now()
);
create index runway_budget_claims_run_idx on cbted_runway_budget.runway_budget_claims(run_id);
alter table cbted_runway_budget.runway_run_budgets enable row level security;
alter table cbted_runway_budget.runway_budget_claims enable row level security;
revoke all on cbted_runway_budget.runway_run_budgets, cbted_runway_budget.runway_budget_claims from public, anon, authenticated;

create function cbted_runway_budget.read_runway_run_budget(p_run uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_limit integer;
  v_revision integer;
  v_committed bigint;
begin
  if auth.uid() is null or not exists (
    select 1 from public.production_runs r join public.projects p on p.id = r.project_id
    where r.id = p_run and p.owner_id = auth.uid()
  ) then raise exception 'Run access denied'; end if;

  select credit_limit, revision into v_limit, v_revision
  from cbted_runway_budget.runway_run_budgets where run_id = p_run;
  select coalesce(sum(credits), 0) into v_committed from cbted_runway_budget.runway_budget_claims where run_id = p_run;
  return jsonb_build_object('limit', coalesce(v_limit, 0), 'committed', v_committed,
    'remaining', greatest(coalesce(v_limit, 0) - v_committed, 0), 'revision', coalesce(v_revision, 0));
end;
$$;

create function cbted_runway_budget.set_runway_run_budget(p_run uuid, p_limit integer, p_revision integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_current jsonb;
begin
  if p_limit is null or p_limit < 0 or p_revision is null or p_revision < 0 then
    raise exception 'Enter a whole number of Runway credits';
  end if;
  perform 1 from public.production_runs r join public.projects p on p.id = r.project_id
  where r.id = p_run and p.owner_id = auth.uid() and r.status in ('prepared','active','blocked') for update of r;
  if not found then raise exception 'Run access denied or closed'; end if;

  v_current := cbted_runway_budget.read_runway_run_budget(p_run);
  if (v_current->>'limit')::integer = p_limit then return v_current; end if;
  if (v_current->>'revision')::integer <> p_revision then
    raise exception 'The credit limit changed in another session. Refresh it and try again';
  end if;
  if p_limit > 0 and p_limit < (v_current->>'committed')::bigint then
    raise exception 'The limit cannot be lower than credits already committed';
  end if;

  insert into cbted_runway_budget.runway_run_budgets as budget (run_id, credit_limit)
  values (p_run, p_limit)
  on conflict (run_id) do update set credit_limit = excluded.credit_limit, revision = budget.revision + 1;
  return cbted_runway_budget.read_runway_run_budget(p_run);
end;
$$;

create function cbted_runway_budget.claim_runway_budget_job(p_run uuid, p_job uuid, p_fingerprint text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_project uuid;
  v_rules jsonb;
  v_job public.cbted_media_jobs%rowtype;
  v_stage public.production_steps%rowtype;
  v_scene text;
  v_window text[];
  v_timed boolean;
  v_state jsonb;
  v_price integer;
  v_decision text;
  v_claim jsonb;
begin
  -- Configuration and claims take the same run lock before touching the balance.
  select r.project_id, r.rules_snapshot into v_project, v_rules
  from public.production_runs r join public.projects p on p.id = r.project_id
  where r.id = p_run and p.owner_id = v_owner and r.status in ('prepared','active') for update of r;
  if not found then raise exception 'Run access denied or closed'; end if;
  if v_rules is distinct from public.cbted_locked_rules(v_project) then
    return jsonb_build_object('claimed', false, 'reason', 'The run rules changed. Refresh this plan before spending credits');
  end if;

  select * into v_job from public.cbted_media_jobs
  where id = p_job and project_id = v_project and owner_id = v_owner for update;
  if not found then raise exception 'Exact video job not found in this run'; end if;
  v_scene := v_job.settings#>>'{quality,scene_id}';
  v_timed := v_job.run_id is null and v_job.step_key is null and
    coalesce(v_scene ~ ('^song-' || p_run::text || '-[0-9]+-[0-9]+$'), false);
  if not v_timed and (v_job.run_id is distinct from p_run or v_job.step_key is null or
    v_job.step_key !~ '^animation_generate_[1-9][0-9]*$') then
    raise exception 'Choose a video generation stage in this run';
  end if;

  select * into v_stage from public.production_steps
  where run_id = p_run and (step_key = v_job.step_key or (v_timed and status = 'pending'))
  order by sequence_index limit 1 for update;
  if not found or v_stage.kind <> 'video' or not v_stage.approval_required
    or v_stage.status <> 'pending' or v_stage.step_key !~ '^animation_generate_[1-9][0-9]*$'
    or exists (select 1 from public.production_steps s where s.run_id = p_run and (
      s.status in ('in_progress','failed') or (s.sequence_index < v_stage.sequence_index and s.status <> 'passed')
    )) then return jsonb_build_object('claimed', false, 'reason', 'This animation stage is no longer the next pending job'); end if;

  -- Runway Gen-4 Turbo standard MP4 has a fixed price of 5 credits per second.
  -- Studio's adapter supports these two exact single-output configurations.
  v_price := case v_job.settings->>'duration' when '5' then 25 when '10' then 50 end;
  if v_job.status <> 'awaiting_approval' or v_job.provider <> 'runway'
    or v_job.kind <> 'video' or v_job.model is distinct from 'gen4_turbo' or v_job.billing_mode <> 'credits'
    or v_job.settings->>'count' is distinct from '1' or v_job.source_asset_id is null
    or v_price is null or v_job.quote_credits is distinct from v_price
    or p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' or v_job.quote_fingerprint is distinct from p_fingerprint
    or v_job.quote_observed_at is null or v_job.quote_observed_at < now() - interval '15 minutes'
    or v_job.quote_observed_at > now()
    or not exists (select 1 from public.assets a where a.id = v_job.source_asset_id
      and a.project_id = v_project and a.mime_type like 'image/%') then
    return jsonb_build_object('claimed', false, 'reason', 'A current verified quote for this exact Runway shot is required');
  end if;
  if (select count(*) from public.cbted_media_jobs j where j.owner_id = v_owner and j.project_id = v_project
    and ((j.run_id = p_run and j.step_key = v_stage.step_key) or (v_timed and j.run_id is null and j.step_key is null
      and j.settings#>>'{quality,scene_id}' = v_scene))
    and j.status in ('awaiting_quote','awaiting_approval','ready','approved','claimed','submitted','needs_review','completed')) <> 1 then
    return jsonb_build_object('claimed', false, 'reason', 'Choose a single prepared animation job for this stage');
  end if;
  if v_timed then
    v_window := regexp_match(v_scene, '-([0-9]+)-([0-9]+)$');
    if v_window[1]::numeric >= v_window[2]::numeric or exists (
      select 1 from public.cbted_media_jobs j
      cross join lateral regexp_matches(j.settings#>>'{quality,scene_id}', '^song-' || p_run::text || '-([0-9]+)-([0-9]+)$') as timing
      where j.id <> p_job and j.owner_id = v_owner and j.project_id = v_project and j.run_id is null and j.step_key is null
        and j.status in ('awaiting_quote','awaiting_approval','ready','approved','claimed','submitted','needs_review','completed')
        and timing[1]::numeric < v_window[2]::numeric and timing[2]::numeric > v_window[1]::numeric
    ) then return jsonb_build_object('claimed', false, 'reason', 'Choose one timed shot for this part of the song'); end if;
  end if;

  select decision into v_decision from public.production_approvals
  where run_id = p_run and step_key = v_stage.step_key order by created_at desc, id desc limit 1;
  if v_decision in ('rejected','revoked') then
    return jsonb_build_object('claimed', false, 'reason', 'This animation stage needs a new approval');
  end if;

  v_state := cbted_runway_budget.read_runway_run_budget(p_run);
  if (v_state->>'remaining')::bigint < v_price then
    return jsonb_build_object('claimed', false, 'reason', 'This shot exceeds the remaining pre-approved Runway credits');
  end if;
  if exists (select 1 from cbted_runway_budget.runway_budget_claims where job_id = p_job) then
    return jsonb_build_object('claimed', false, 'reason', 'This job already has a credit commitment. Check its status before retrying');
  end if;

  if not v_timed and v_decision is null then
    perform public.cbted_decide_production_step(p_run, v_stage.step_key, 'approved', 'Pre-approved Runway budget for this exact quote');
  end if;
  -- Older song runs recorded one animation stage. Their other saved timed shots share the allowance,
  -- while the original stage completion continues to depend on its own verified media.
  if not v_timed then perform public.cbted_claim_production_step(p_run, v_stage.step_key); end if;
  update public.cbted_media_jobs set status = 'approved', approved_at = now(), approved_max_credits = v_price,
    approved_fingerprint = p_fingerprint, approval_reason = 'Covered by this run''s pre-approved Runway credit limit', updated_at = now()
  where id = p_job;
  v_claim := public.cbted_claim_media_job(p_job);
  if v_claim->>'claimed' is distinct from 'true' then raise exception 'The exact paid job could not be claimed'; end if;

  insert into cbted_runway_budget.runway_budget_claims(job_id, run_id, quote_fingerprint, credits)
  values (p_job, p_run, p_fingerprint, v_price);
  insert into public.cbted_media_job_events(owner_id, job_id, event, details)
  values (v_owner, p_job, 'runway_budget_committed', jsonb_build_object('run_id', p_run, 'credits', v_price, 'budget_revision', v_state->'revision'));
  return v_claim || jsonb_build_object('budget', cbted_runway_budget.read_runway_run_budget(p_run));
end;
$$;

-- PostgREST exposes these small invoker wrappers. Tables stay private.
create function public.cbted_read_runway_run_budget(p_run uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select cbted_runway_budget.read_runway_run_budget(p_run);
$$;
create function public.cbted_set_runway_run_budget(p_run uuid, p_limit integer, p_revision integer)
returns jsonb language sql security invoker set search_path = '' as $$
  select cbted_runway_budget.set_runway_run_budget(p_run, p_limit, p_revision);
$$;
create function public.cbted_claim_runway_budget_job(p_run uuid, p_job uuid, p_fingerprint text)
returns jsonb language sql security invoker set search_path = '' as $$
  select cbted_runway_budget.claim_runway_budget_job(p_run, p_job, p_fingerprint);
$$;

revoke all on function cbted_runway_budget.read_runway_run_budget(uuid), cbted_runway_budget.set_runway_run_budget(uuid,integer,integer),
  cbted_runway_budget.claim_runway_budget_job(uuid,uuid,text), public.cbted_read_runway_run_budget(uuid),
  public.cbted_set_runway_run_budget(uuid,integer,integer), public.cbted_claim_runway_budget_job(uuid,uuid,text) from public, anon, authenticated;
grant execute on function cbted_runway_budget.read_runway_run_budget(uuid), cbted_runway_budget.set_runway_run_budget(uuid,integer,integer),
  cbted_runway_budget.claim_runway_budget_job(uuid,uuid,text), public.cbted_read_runway_run_budget(uuid),
  public.cbted_set_runway_run_budget(uuid,integer,integer), public.cbted_claim_runway_budget_job(uuid,uuid,text) to authenticated;
