-- The creator can omit unfinished Idea Development and commission Writing from the saved source.
-- Skipped rows are receipts and supply no output, approval, asset or substitute to the writer.
ALTER TABLE public.production_steps
  DROP CONSTRAINT production_steps_status_check,
  ADD CONSTRAINT production_steps_status_check CHECK (status IN ('pending','in_progress','passed','failed','skipped'));

CREATE FUNCTION public.cbted_skip_studio_ideas(p_run uuid, p_project uuid, p_step text, p_expected_attempt integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  owned_run public.production_runs%ROWTYPE;
  current_step public.production_steps%ROWTYPE;
  receipt jsonb;
BEGIN
  SELECT r.* INTO owned_run FROM public.production_runs r JOIN public.projects p ON p.id=r.project_id
  WHERE r.id=p_run AND p.id=p_project AND p.owner_id=auth.uid() FOR UPDATE OF r;
  IF NOT FOUND OR owned_run.workflow NOT IN ('idea_to_publish','idea_to_publish_audio')
    THEN RAISE EXCEPTION 'An owned Idea Development run is required'; END IF;

  SELECT evidence->'owner_skip' INTO receipt FROM public.production_steps
  WHERE run_id=p_run AND step_key='idea_refine' AND status='skipped';
  IF receipt IS NOT NULL THEN RETURN receipt; END IF;
  IF owned_run.status NOT IN ('prepared','active','blocked')
    THEN RAISE EXCEPTION 'The run is closed'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.source_versions v WHERE v.id=owned_run.source_version_id AND v.project_id=p_project
      AND (nullif(btrim(v.ideas),'') IS NOT NULL OR nullif(btrim(v.content),'') IS NOT NULL)
  ) THEN RAISE EXCEPTION 'Writing needs an existing saved project brief or manuscript before Ideas can be skipped'; END IF;

  IF EXISTS (SELECT 1 FROM public.production_steps WHERE run_id=p_run AND status='in_progress')
    THEN RAISE EXCEPTION 'This run is processing a claimed attempt. Try again after it finishes'; END IF;
  SELECT * INTO current_step FROM public.production_steps WHERE run_id=p_run AND status IN ('pending','failed')
  ORDER BY sequence_index LIMIT 1;
  IF NOT FOUND OR current_step.step_key NOT IN ('idea_develop','idea_critique','idea_refine')
      OR current_step.step_key IS DISTINCT FROM p_step OR current_step.attempt_number IS DISTINCT FROM p_expected_attempt
    THEN RAISE EXCEPTION 'The current Idea Development attempt has changed'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.production_steps WHERE run_id=p_run AND step_key='writing_draft' AND kind='text'
      AND status='pending' AND attempt_number=0 AND depends_on=ARRAY['idea_refine']::text[]
  ) OR EXISTS (
    SELECT 1 FROM public.production_steps WHERE run_id=p_run AND NOT starts_with(step_key,'idea_')
      AND (attempt_number>0 OR step_key<>'writing_draft' AND depends_on && ARRAY['idea_develop','idea_critique','idea_refine'])
  ) THEN RAISE EXCEPTION 'This run cannot bypass Idea Development without replacing an existing handoff'; END IF;

  receipt:=jsonb_build_object(
    'section','ideas','chosen_by',auth.uid(),'chosen_at',now(),'from_step',p_step,
    'from_attempt',p_expected_attempt,'source_version_id',owned_run.source_version_id,'next_step','writing_draft'
  );
  INSERT INTO public.production_step_attempts(run_id,project_id,step_key,attempt_number,status,output_text,evidence)
  SELECT run_id,project_id,step_key,attempt_number,status,output_text,evidence FROM public.production_steps
  WHERE run_id=p_run AND step_key IN ('idea_develop','idea_critique','idea_refine') AND attempt_number>0
    AND status IN ('passed','failed')
  ON CONFLICT (run_id,step_key,attempt_number) DO NOTHING;

  UPDATE public.production_steps SET status='skipped',output_text=NULL,asset_id=NULL,
    evidence=jsonb_build_object('owner_skip',receipt),finished_at=now()
  WHERE run_id=p_run AND step_key IN ('idea_develop','idea_critique','idea_refine');
  UPDATE public.production_steps SET depends_on=array_remove(depends_on,'idea_refine')
  WHERE run_id=p_run AND step_key='writing_draft';
  UPDATE public.production_runs SET status='active' WHERE id=p_run;
  RETURN receipt;
END $$;
REVOKE ALL ON FUNCTION public.cbted_skip_studio_ideas(uuid,uuid,text,integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.cbted_skip_studio_ideas(uuid,uuid,text,integer) TO authenticated;

-- The normal finish path remains authoritative. Explicitly omitted Ideas are terminal without being passes.
CREATE OR REPLACE FUNCTION public.cbted_finish_production_step(p_run uuid, p_step text, p_result text, p_text text DEFAULT NULL::text, p_asset uuid DEFAULT NULL::uuid, p_evidence jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_uid uuid:=auth.uid();v_r public.production_runs%ROWTYPE;v_s public.production_steps%ROWTYPE;v_left int;
BEGIN
 SELECT r.* INTO v_r FROM public.production_runs r JOIN public.projects p ON p.id=r.project_id
 WHERE r.id=p_run AND p.owner_id=v_uid FOR UPDATE OF r;
 IF v_r.id IS NULL THEN RAISE EXCEPTION 'Run access denied';END IF;
 SELECT * INTO v_s FROM public.production_steps WHERE run_id=p_run AND step_key=p_step FOR UPDATE;
 IF v_s.id IS NULL OR v_s.status<>'in_progress' THEN RAISE EXCEPTION 'No active claim to finish';END IF;
 IF p_result NOT IN ('passed','failed') THEN RAISE EXCEPTION 'Invalid result';END IF;
 -- Fail closed: no caller can mark a post as published until the publishing service exists
 -- and replaces this check with verification of a real provider result.
 IF p_result='passed' AND v_s.kind='publish'
   THEN RAISE EXCEPTION 'Publishing is not connected yet; only the publishing service can confirm a post';END IF;
 IF p_result='passed' AND v_s.kind='text' AND (p_text IS NULL OR btrim(p_text)='')
   THEN RAISE EXCEPTION 'A completed text operation needs actual output';END IF;
 IF p_result='passed' AND v_s.kind IN ('image','video','audio') AND NOT EXISTS(
    SELECT 1 FROM public.assets a
    JOIN public.projects p ON p.id=a.project_id
    JOIN storage.objects o ON o.bucket_id='cbted-project-assets' AND o.name=a.storage_path
    WHERE a.id=p_asset AND a.project_id=v_r.project_id
      AND left(a.storage_path,length(p.owner_id::text||'/'||a.project_id::text||'/'))=p.owner_id::text||'/'||a.project_id::text||'/'
   ) THEN RAISE EXCEPTION 'Media requires an owned persisted asset';END IF;
 UPDATE public.production_steps SET status=p_result,output_text=CASE WHEN v_s.kind='text' THEN left(p_text,250000) ELSE NULL END,
    asset_id=CASE WHEN v_s.kind<>'text' THEN p_asset ELSE NULL END,
    evidence=coalesce(p_evidence,'{}'::jsonb),finished_at=now() WHERE id=v_s.id;
 IF p_result='failed' THEN
   UPDATE public.production_runs SET status='blocked' WHERE id=p_run;
   IF p_evidence#>>'{creative_scorecard,status}'='regrading'
      AND p_evidence#>>'{creative_candidate,number}'='10'
      AND p_step IN ('writing_critique','writing_edit','writing_proofread','writing_review',
        'idea_critique','idea_refine','story_storyboard','animation_storyboard','animation_motion_plan') THEN
     UPDATE public.production_steps SET status='pending',started_at=NULL,finished_at=NULL WHERE id=v_s.id;
     UPDATE public.production_runs SET status='active' WHERE id=p_run;
     RETURN jsonb_build_object('step',p_step,'status','pending','creative_revision_reopened',true);
   END IF;
   IF p_evidence ? 'creative_candidate' AND public.cbted_reopen_creative_revision(p_run,p_step) THEN
     RETURN jsonb_build_object('step',p_step,'status','failed','run_completed',false,'creative_revision_reopened',true);
   END IF;
   IF public.cbted_queue_native_visual_repair(p_run,p_step,true) THEN
     RETURN jsonb_build_object('step',p_step,'status','failed','run_completed',false,
       'repair_queued',true,'run_status','active','next_step',regexp_replace(p_step,'^visual_review_','visual_prompt_'));
   END IF;
 ELSE
   SELECT count(*) INTO v_left FROM public.production_steps WHERE run_id=p_run AND status NOT IN ('passed','skipped');
   IF v_left=0 THEN UPDATE public.production_runs SET status='completed' WHERE id=p_run;END IF;
 END IF;
 RETURN jsonb_build_object('step',p_step,'status',p_result,'run_completed',p_result='passed' AND v_left=0);
END $function$;
