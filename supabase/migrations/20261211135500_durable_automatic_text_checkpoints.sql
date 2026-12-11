-- Intermediate model replies stay private to the canonical orchestrator.
CREATE TABLE public.production_text_checkpoints (
  run_id uuid NOT NULL,
  step_key text NOT NULL,
  attempt_number integer NOT NULL,
  first_attempt integer NOT NULL,
  ready_for_next boolean NOT NULL DEFAULT false,
  replies jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (run_id,step_key),
  FOREIGN KEY (run_id,step_key) REFERENCES public.production_steps(run_id,step_key) ON DELETE CASCADE
);
ALTER TABLE public.production_text_checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.production_text_checkpoints FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.cbted_automatic_text_checkpoint(
  p_run uuid, p_owner uuid, p_step text, p_attempt integer, p_action text,
  p_key text DEFAULT NULL, p_value jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  run_row public.production_runs%ROWTYPE;
  step_row public.production_steps%ROWTYPE;
  checkpoint public.production_text_checkpoints%ROWTYPE;
  section text;
  previous_recoveries int;
BEGIN
  SELECT r.* INTO run_row FROM public.production_runs r JOIN public.projects p ON p.id=r.project_id
  WHERE r.id=p_run AND p.owner_id=p_owner FOR UPDATE OF r;
  IF NOT FOUND OR run_row.status<>'active' THEN RAISE EXCEPTION 'Active owned run required'; END IF;
  SELECT * INTO step_row FROM public.production_steps WHERE run_id=p_run AND step_key=p_step FOR UPDATE;
  IF NOT FOUND OR step_row.attempt_number IS DISTINCT FROM p_attempt OR step_row.status<>'in_progress'
    OR step_row.kind<>'text' OR step_row.agent IN ('audio_reviewer','image_reviewer','video_reviewer','release_auditor','publish_verifier')
  THEN RETURN jsonb_build_object('accepted',false); END IF;

  section:=public.cbted_automatic_section(p_step);
  IF p_action IN ('start','recover') AND run_row.studio_automation IS NOT NULL AND (
    run_row.studio_automation->>'mode'<>'automatic' OR section IS NULL OR NOT run_row.studio_automation->'sections' ? section
  ) THEN RETURN jsonb_build_object('accepted',false); END IF;

  SELECT * INTO checkpoint FROM public.production_text_checkpoints WHERE run_id=p_run AND step_key=p_step;
  IF p_action='start' THEN
    IF checkpoint.attempt_number=p_attempt AND NOT checkpoint.ready_for_next THEN
      RETURN jsonb_build_object('accepted',true,'first_attempt',checkpoint.first_attempt,'replies',checkpoint.replies);
    END IF;
    IF checkpoint.attempt_number=p_attempt-1 AND checkpoint.ready_for_next THEN
      UPDATE public.production_text_checkpoints SET attempt_number=p_attempt,ready_for_next=false
      WHERE run_id=p_run AND step_key=p_step RETURNING * INTO checkpoint;
    ELSE
      INSERT INTO public.production_text_checkpoints AS c(run_id,step_key,attempt_number,first_attempt)
      VALUES(p_run,p_step,p_attempt,p_attempt)
      ON CONFLICT(run_id,step_key) DO UPDATE SET attempt_number=excluded.attempt_number,
        first_attempt=excluded.first_attempt,ready_for_next=false,replies='{}'::jsonb
      RETURNING c.* INTO checkpoint;
    END IF;
    RETURN jsonb_build_object('accepted',true,'first_attempt',checkpoint.first_attempt,'replies',checkpoint.replies);
  ELSIF p_action='recover' THEN
    IF run_row.studio_automation->>'mode' IS DISTINCT FROM 'automatic' OR
      step_row.started_at IS NULL OR step_row.started_at>now()-interval '7 minutes'
    THEN RETURN jsonb_build_object('accepted',false); END IF;
    previous_recoveries:=coalesce((step_row.evidence#>>'{text_continuation,interruptions}')::int,0);
    INSERT INTO public.production_step_attempts(run_id,project_id,step_key,attempt_number,status,evidence)
    VALUES(p_run,run_row.project_id,p_step,p_attempt,'failed',
      step_row.evidence || jsonb_build_object('reason','Editorial worker stopped before recording the outcome of this attempt.'))
    ON CONFLICT(run_id,step_key,attempt_number) DO NOTHING;
    IF previous_recoveries>=1 THEN
      UPDATE public.production_steps SET status='failed',finished_at=now(),
        evidence=evidence || jsonb_build_object('reason','The editorial worker stopped twice before recording an outcome. Review the saved attempts before retrying.')
      WHERE id=step_row.id;
      UPDATE public.production_runs SET status='blocked' WHERE id=p_run;
    ELSE
      UPDATE public.production_text_checkpoints SET ready_for_next=true
      WHERE run_id=p_run AND step_key=p_step AND attempt_number=p_attempt;
      UPDATE public.production_steps SET status='pending',started_at=NULL,finished_at=NULL,
        evidence=jsonb_set(evidence,'{text_continuation}',jsonb_build_object('attempt',p_attempt,'interruptions',previous_recoveries+1))
      WHERE id=step_row.id;
    END IF;
    RETURN jsonb_build_object('accepted',true,'recovered',previous_recoveries=0);
  END IF;

  IF checkpoint.attempt_number IS DISTINCT FROM p_attempt OR checkpoint.ready_for_next THEN
    RETURN jsonb_build_object('accepted',false);
  END IF;
  IF p_action='save' AND p_key ~ '^[a-f0-9]{64}$' AND jsonb_typeof(p_value)='object'
      AND octet_length(p_value::text)<600000 THEN
    UPDATE public.production_text_checkpoints SET replies=jsonb_set(replies,ARRAY[p_key],p_value)
    WHERE run_id=p_run AND step_key=p_step;
  ELSIF p_action='yield' THEN
    UPDATE public.production_text_checkpoints SET ready_for_next=true WHERE run_id=p_run AND step_key=p_step;
    UPDATE public.production_steps SET status='pending',started_at=NULL,finished_at=NULL,
      evidence=jsonb_set(evidence,'{text_continuation}',jsonb_build_object('attempt',p_attempt,'interruptions',
        coalesce((step_row.evidence#>>'{text_continuation,interruptions}')::int,0)))
    WHERE id=step_row.id;
  ELSE
    RAISE EXCEPTION 'Invalid editorial checkpoint operation';
  END IF;
  RETURN jsonb_build_object('accepted',true);
END $$;
REVOKE ALL ON FUNCTION public.cbted_automatic_text_checkpoint(uuid,uuid,text,integer,text,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cbted_automatic_text_checkpoint(uuid,uuid,text,integer,text,text,jsonb) TO service_role;

CREATE FUNCTION public.cbted_clear_finished_text_checkpoint() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NEW.status IN ('passed','failed','skipped') THEN
    DELETE FROM public.production_text_checkpoints WHERE run_id=NEW.run_id AND step_key=NEW.step_key;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.cbted_clear_finished_text_checkpoint() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER cbted_clear_finished_text_checkpoint AFTER UPDATE OF status ON public.production_steps
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.cbted_clear_finished_text_checkpoint();
