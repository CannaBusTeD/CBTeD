-- Opt-in credentials for a private provider worker. Supabase keeps the
-- canonical stage, claim and version receipts. The worker does not get a DB key.
CREATE TABLE public.studio_text_workers (
  owner_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  credential_hash text NOT NULL UNIQUE CHECK (credential_hash ~ '^[a-f0-9]{64}$'),
  enabled boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz
);
ALTER TABLE public.studio_text_workers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.studio_text_workers FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.studio_text_workers TO service_role;

ALTER TABLE public.production_text_checkpoints
  ADD COLUMN worker_request_key text,
  ADD COLUMN worker_request jsonb,
  ADD COLUMN worker_requested_at timestamptz,
  ADD COLUMN worker_lease uuid,
  ADD COLUMN worker_expires_at timestamptz,
  ADD COLUMN worker_result jsonb;
GRANT SELECT, UPDATE ON public.production_text_checkpoints TO service_role;

CREATE INDEX production_text_checkpoints_worker_queue
  ON public.production_text_checkpoints (worker_requested_at)
  WHERE ready_for_next AND worker_request IS NOT NULL AND worker_lease IS NULL;

CREATE FUNCTION public.cbted_clear_restarted_worker_request() RETURNS trigger
LANGUAGE plpgsql SET search_path TO '' AS $$
BEGIN
  IF NEW.first_attempt IS DISTINCT FROM OLD.first_attempt THEN
    NEW.worker_request_key := NULL;
    NEW.worker_request := NULL;
    NEW.worker_requested_at := NULL;
    NEW.worker_lease := NULL;
    NEW.worker_expires_at := NULL;
    NEW.worker_result := NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER cbted_clear_restarted_worker_request
  BEFORE UPDATE OF first_attempt ON public.production_text_checkpoints
  FOR EACH ROW EXECUTE FUNCTION public.cbted_clear_restarted_worker_request();

CREATE FUNCTION public.cbted_external_text_job(
  p_owner uuid, p_run uuid, p_step text, p_attempt integer, p_action text,
  p_request_key text DEFAULT NULL, p_request jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path TO '' AS $$
DECLARE
  c public.production_text_checkpoints%ROWTYPE;
  r public.production_runs%ROWTYPE;
  worker public.studio_text_workers%ROWTYPE;
  section text := public.cbted_automatic_section(p_step);
BEGIN
  IF p_action NOT IN ('offer', 'waiting') THEN RAISE EXCEPTION 'Invalid text job action'; END IF;
  SELECT run.* INTO r FROM public.production_runs run JOIN public.projects project ON project.id=run.project_id
  WHERE run.id=p_run AND project.owner_id=p_owner;
  IF NOT FOUND THEN RAISE EXCEPTION 'Owned editorial run required'; END IF;

  IF p_action='waiting' THEN
    SELECT cp.* INTO c FROM public.production_text_checkpoints cp JOIN public.production_steps step USING (run_id,step_key)
    WHERE cp.run_id=p_run AND cp.step_key=p_step AND cp.attempt_number=p_attempt AND step.status='pending'
      AND cp.ready_for_next AND cp.worker_request_key IS NOT NULL;
    IF NOT FOUND THEN RETURN jsonb_build_object('state','clear'); END IF;
    IF c.worker_result IS NOT NULL OR c.worker_expires_at <= statement_timestamp() THEN
      RETURN jsonb_build_object('state','ready');
    END IF;
    SELECT * INTO worker FROM public.studio_text_workers WHERE owner_id=p_owner;
    RETURN jsonb_build_object('state','waiting','online',coalesce(worker.last_seen_at > statement_timestamp()-interval '1 minute',false));
  END IF;

  SELECT * INTO worker FROM public.studio_text_workers WHERE owner_id=p_owner;
  SELECT * INTO c FROM public.production_text_checkpoints
  WHERE run_id=p_run AND step_key=p_step AND attempt_number=p_attempt AND NOT ready_for_next FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Exact editorial checkpoint required'; END IF;
  IF NOT coalesce(worker.enabled,false) AND c.worker_request_key IS NULL THEN
    RETURN jsonb_build_object('state','hosted');
  END IF;
  IF r.status <> 'active' OR r.studio_automation->>'mode' IS DISTINCT FROM 'automatic'
     OR section IS NULL OR NOT coalesce(r.studio_automation->'sections' ? section,false) THEN
    RAISE EXCEPTION 'The owner has paused or excluded this automatic section';
  END IF;
  IF p_request_key IS NULL OR p_request_key !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(p_request) IS DISTINCT FROM 'object'
     OR p_request->>'model' IS DISTINCT FROM 'gpt-5.4'
     OR p_request->'store' IS DISTINCT FROM 'false'::jsonb
     OR octet_length(p_request::text)>70000000 THEN RAISE EXCEPTION 'Invalid private editorial request'; END IF;

  IF c.worker_request_key=p_request_key THEN
    IF c.worker_result IS NOT NULL THEN
      RETURN jsonb_build_object('state','ready','result',c.worker_result);
    END IF;
    IF c.worker_expires_at <= statement_timestamp() THEN
      RETURN jsonb_build_object('state','interrupted');
    END IF;
    RETURN jsonb_build_object('state','waiting');
  END IF;
  IF c.worker_request_key IS NOT NULL AND c.worker_result IS NULL THEN
    RAISE EXCEPTION 'The outstanding provider request differs from this checkpoint';
  END IF;

  UPDATE public.production_text_checkpoints
    SET worker_request_key=p_request_key,worker_request=p_request,worker_requested_at=statement_timestamp(),
        worker_lease=NULL,worker_expires_at=NULL,worker_result=NULL
  WHERE run_id=p_run AND step_key=p_step;
  RETURN jsonb_build_object('state','waiting');
END $$;

CREATE FUNCTION public.cbted_external_text_worker(
  p_credential_hash text, p_action text, p_lease uuid DEFAULT NULL, p_result jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path TO '' AS $$
DECLARE
  worker public.studio_text_workers%ROWTYPE;
  c public.production_text_checkpoints%ROWTYPE;
BEGIN
  SELECT * INTO worker FROM public.studio_text_workers WHERE credential_hash=p_credential_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('authorized',false); END IF;
  UPDATE public.studio_text_workers SET last_seen_at=statement_timestamp() WHERE owner_id=worker.owner_id;
  IF p_action='ping' THEN RETURN jsonb_build_object('authorized',true,'enabled',worker.enabled); END IF;

  IF p_action='take' THEN
    SELECT cp.* INTO c FROM public.production_text_checkpoints cp
    JOIN public.production_runs run ON run.id=cp.run_id
    JOIN public.projects project ON project.id=run.project_id
    JOIN public.production_steps step ON (step.run_id,step.step_key)=(cp.run_id,cp.step_key)
    WHERE project.owner_id=worker.owner_id
      AND run.status='active' AND run.studio_automation->>'mode'='automatic'
      AND run.studio_automation->'sections' ? public.cbted_automatic_section(cp.step_key)
      AND step.kind='text' AND step.status='pending' AND step.attempt_number=cp.attempt_number
      AND cp.ready_for_next AND cp.worker_request IS NOT NULL AND cp.worker_lease IS NULL
    ORDER BY cp.worker_requested_at,cp.run_id,cp.step_key LIMIT 1 FOR UPDATE OF run,cp SKIP LOCKED;
    IF NOT FOUND THEN RETURN jsonb_build_object('authorized',true,'job',NULL); END IF;
    UPDATE public.production_text_checkpoints
      SET worker_lease=gen_random_uuid(),worker_expires_at=statement_timestamp()+interval '6 minutes'
    WHERE run_id=c.run_id AND step_key=c.step_key RETURNING * INTO c;
    RETURN jsonb_build_object('authorized',true,'job',jsonb_build_object('lease',c.worker_lease,'request',c.worker_request));
  END IF;

  IF p_action<>'finish' OR p_lease IS NULL OR jsonb_typeof(p_result) IS DISTINCT FROM 'object'
     OR octet_length(p_result::text)>600000 OR NOT (
       (coalesce(p_result->>'error','') IN ('timeout','connection','authorization','rate_limit','provider','invalid_result') AND NOT p_result ? 'response')
       OR (jsonb_typeof(p_result->'response')='object' AND NOT p_result ? 'error')
     ) THEN RAISE EXCEPTION 'Invalid private editorial result'; END IF;
  SELECT cp.* INTO c FROM public.production_text_checkpoints cp
    JOIN public.production_runs run ON run.id=cp.run_id JOIN public.projects project ON project.id=run.project_id
    WHERE cp.worker_lease=p_lease AND project.owner_id=worker.owner_id FOR UPDATE OF cp;
  IF NOT FOUND THEN RETURN jsonb_build_object('authorized',true,'accepted',false,'stale',true); END IF;
  IF c.worker_result IS NOT NULL THEN
    RETURN jsonb_build_object('authorized',true,'accepted',c.worker_result=p_result);
  END IF;
  UPDATE public.production_text_checkpoints SET worker_result=p_result,worker_request=NULL
    WHERE run_id=c.run_id AND step_key=c.step_key;
  RETURN jsonb_build_object('authorized',true,'accepted',true);
END $$;

REVOKE ALL ON FUNCTION public.cbted_clear_restarted_worker_request() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.cbted_external_text_job(uuid,uuid,text,integer,text,text,jsonb) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.cbted_external_text_worker(text,text,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cbted_external_text_job(uuid,uuid,text,integer,text,text,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.cbted_external_text_worker(text,text,uuid,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.cbted_automatic_section(text) TO service_role;
