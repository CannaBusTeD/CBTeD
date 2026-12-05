-- Canonical, owner-scoped automation choices and atomic editorial returns.
ALTER TABLE public.production_runs
  ADD COLUMN studio_automation jsonb;

CREATE FUNCTION public.cbted_set_studio_automation(p_run uuid, p_mode text, p_sections text[], p_initialize boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE saved jsonb;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('automatic','review_each_stage') OR p_sections IS NULL
     OR cardinality(p_sections) NOT BETWEEN 1 AND 7
     OR array_position(p_sections,NULL) IS NOT NULL
     OR NOT p_sections <@ ARRAY['ideas','writing','suno','storyboard','images','video','publisher']
  THEN RAISE EXCEPTION 'Invalid Studio automation selection'; END IF;
  SELECT r.studio_automation INTO saved
  FROM public.production_runs r JOIN public.projects p ON p.id=r.project_id
  WHERE r.id=p_run AND p.owner_id=auth.uid() FOR UPDATE OF r;
  IF NOT FOUND THEN RAISE EXCEPTION 'Owned production run required'; END IF;
  IF p_initialize AND saved IS NOT NULL THEN RETURN saved; END IF;
  saved:=jsonb_build_object('mode',p_mode,'sections',p_sections);
  UPDATE public.production_runs SET studio_automation=saved WHERE id=p_run;
  RETURN saved;
END $$;
REVOKE ALL ON FUNCTION public.cbted_set_studio_automation(uuid,text,text[],boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.cbted_set_studio_automation(uuid,text,text[],boolean) TO authenticated;

-- A new song can start from a brief alone. Give that exact brief durable source lineage
-- for later Suno and storyboard receipts without manufacturing a manuscript.
CREATE FUNCTION public.cbted_prepare_studio_production(p_project uuid,p_request uuid,p_workflow text,
  p_instructions text,p_source uuid,p_steps jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE existing uuid; new_source uuid; version_id uuid:=p_source;
BEGIN
  PERFORM 1 FROM public.projects WHERE id=p_project AND owner_id=auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Owned creative project required'; END IF;
  SELECT id INTO existing FROM public.production_runs WHERE project_id=p_project AND request_id=p_request;
  IF existing IS NOT NULL THEN RETURN existing; END IF;
  IF version_id IS NULL AND p_workflow IN ('idea_to_publish','idea_to_publish_audio','writing') THEN
    INSERT INTO public.sources(project_id,title,source_kind)
    VALUES(p_project,'Studio launch brief','idea') RETURNING id INTO new_source;
    INSERT INTO public.source_versions(project_id,source_id,version_number,ideas,change_note)
    VALUES(p_project,new_source,1,p_instructions,'Saved the exact Studio launch brief') RETURNING id INTO version_id;
  END IF;
  RETURN public.cbted_prepare_production(p_project,p_request,p_workflow,p_instructions,version_id,p_steps);
END $$;
REVOKE ALL ON FUNCTION public.cbted_prepare_studio_production(uuid,uuid,text,text,uuid,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.cbted_prepare_studio_production(uuid,uuid,text,text,uuid,jsonb) TO authenticated;

CREATE FUNCTION public.cbted_automatic_section(p_step text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO '' AS $$
  SELECT CASE
    WHEN starts_with(p_step,'idea_') THEN 'ideas'
    WHEN starts_with(p_step,'writing_') THEN 'writing'
    WHEN starts_with(p_step,'audio_') THEN 'suno'
    WHEN p_step='story_storyboard' OR p_step='animation_storyboard' THEN 'storyboard'
    WHEN starts_with(p_step,'visual_') THEN 'images'
    WHEN starts_with(p_step,'animation_') OR p_step='release_audit' THEN 'video'
    WHEN starts_with(p_step,'publish_') THEN 'publisher'
  END
$$;
REVOKE ALL ON FUNCTION public.cbted_automatic_section(text) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.cbted_claim_automatic_text(p_run uuid, p_step text, p_expected_attempt integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE prefs jsonb; next_step text; next_kind text; current_attempt int; section text;
BEGIN
  SELECT r.studio_automation INTO prefs FROM public.production_runs r JOIN public.projects p ON p.id=r.project_id
  WHERE r.id=p_run AND p.owner_id=auth.uid() FOR UPDATE OF r;
  IF NOT FOUND THEN RAISE EXCEPTION 'Owned production run required'; END IF;
  SELECT step_key,kind,attempt_number INTO next_step,next_kind,current_attempt FROM public.production_steps WHERE run_id=p_run
    AND status IN ('pending','failed','in_progress') ORDER BY sequence_index LIMIT 1;
  IF next_step IS DISTINCT FROM p_step OR next_kind IS DISTINCT FROM 'text'
     OR p_expected_attempt IS NOT NULL AND current_attempt<>p_expected_attempt THEN
    RAISE EXCEPTION 'The next canonical text stage has changed';
  END IF;
  section:=public.cbted_automatic_section(p_step);
  IF prefs IS NOT NULL AND (prefs->>'mode'<>'automatic' OR section IS NULL OR NOT (prefs->'sections' ? section)) THEN
    RAISE EXCEPTION 'Studio automatic scope stops at this section';
  END IF;
  RETURN public.cbted_claim_production_step(p_run,p_step);
END $$;
REVOKE ALL ON FUNCTION public.cbted_claim_automatic_text(uuid,text,integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.cbted_claim_automatic_text(uuid,text,integer) TO authenticated;

-- Called inside the claim's finish or the owner's explicit retry transaction.
CREATE FUNCTION public.cbted_reopen_creative_revision(p_run uuid,p_review text)
RETURNS boolean LANGUAGE plpgsql SET search_path TO '' AS $$
DECLARE failure public.production_steps%ROWTYPE; writer public.production_steps%ROWTYPE;
  candidate jsonb; revision jsonb; writer_key text; pipeline_end int; round_number int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.production_runs r JOIN public.projects p ON p.id=r.project_id
    WHERE r.id=p_run AND p.owner_id=auth.uid() AND r.status='blocked') THEN RETURN false; END IF;
  SELECT * INTO failure FROM public.production_steps WHERE run_id=p_run AND step_key=p_review AND status='failed';
  IF NOT FOUND OR failure.kind<>'text' OR coalesce(failure.output_text,'') !~* '^VERDICT:[[:space:]]*REPAIR([[:space:]]|$)'
     OR failure.evidence ? 'creative_scorecard' THEN RETURN false; END IF;

  IF p_review IN ('idea_critique','idea_refine') THEN
    writer_key:='idea_develop';
    SELECT sequence_index INTO pipeline_end FROM public.production_steps WHERE run_id=p_run AND step_key='idea_refine';
  ELSIF p_review IN ('writing_critique','writing_edit','writing_proofread','writing_review') THEN
    SELECT step_key INTO writer_key FROM public.production_steps WHERE run_id=p_run
      AND (step_key='writing_draft' OR (p_review='writing_review' AND step_key='writing_rewrite')) ORDER BY sequence_index LIMIT 1;
    SELECT sequence_index INTO pipeline_end FROM public.production_steps WHERE run_id=p_run AND step_key='writing_review';
  ELSIF p_review IN ('story_storyboard','animation_storyboard','animation_motion_plan') THEN
    writer_key:=p_review;
    pipeline_end:=failure.sequence_index;
  ELSE RETURN false;
  END IF;
  SELECT * INTO writer FROM public.production_steps WHERE run_id=p_run AND step_key=writer_key AND kind='text';
  IF writer.id IS NULL OR pipeline_end IS NULL OR EXISTS (
    SELECT 1 FROM public.production_steps WHERE run_id=p_run AND sequence_index>pipeline_end AND attempt_number>0
  ) THEN RETURN false; END IF;
  round_number:=coalesce((writer.evidence#>>'{creative_revision,number}')::int,0);
  IF round_number>=10 THEN RETURN false; END IF;

  candidate:=failure.evidence->'creative_candidate';
  IF candidate IS NULL AND p_review='writing_review' THEN
    -- Runs blocked by the older selector can recover from the exact persisted proof.
    SELECT jsonb_build_object('writer',writer.step_key,'number',round_number,'step',s.step_key,
      'attempt',s.attempt_number,'artifact',s.output_text) INTO candidate
    FROM public.production_steps s WHERE s.run_id=p_run AND s.step_key='writing_proofread' AND s.status='passed';
  END IF;
  IF candidate IS NULL OR candidate->>'writer' IS DISTINCT FROM writer_key
     OR candidate->>'number' IS DISTINCT FROM round_number::text OR nullif(btrim(candidate->>'artifact'),'') IS NULL
  THEN RETURN false; END IF;
  revision:=jsonb_build_object('number',round_number+1,'review_step',p_review,'review_attempt',failure.attempt_number,
    'reviewer',coalesce(failure.evidence->>'reviewer',failure.agent),
    'artifact',candidate->>'artifact','findings',failure.output_text);
  INSERT INTO public.production_step_attempts(run_id,project_id,step_key,attempt_number,status,output_text,evidence)
  SELECT s.run_id,s.project_id,s.step_key,s.attempt_number,s.status,s.output_text,
    CASE WHEN s.id=failure.id THEN s.evidence || jsonb_build_object('creative_candidate',candidate) ELSE s.evidence END
  FROM public.production_steps s WHERE s.run_id=p_run AND s.sequence_index BETWEEN writer.sequence_index AND pipeline_end
    AND s.status IN ('passed','failed')
  ON CONFLICT(run_id,step_key,attempt_number) DO NOTHING;
  UPDATE public.production_steps s SET status='pending',output_text=NULL,asset_id=NULL,
    evidence=CASE WHEN s.id=writer.id THEN jsonb_build_object('creative_revision',revision) ELSE '{}'::jsonb END,
    started_at=NULL,finished_at=NULL
  WHERE s.run_id=p_run AND s.sequence_index BETWEEN writer.sequence_index AND pipeline_end;
  UPDATE public.production_runs SET status='active' WHERE id=p_run;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.cbted_reopen_creative_revision(uuid,text) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.cbted_retry_production_step(p_run uuid, p_step text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_uid uuid:=auth.uid(); v_r public.production_runs%ROWTYPE; v_failed public.production_steps%ROWTYPE;
BEGIN
 SELECT r.* INTO v_r FROM public.production_runs r JOIN public.projects p ON p.id=r.project_id
 WHERE r.id=p_run AND p.owner_id=v_uid FOR UPDATE OF r;
 IF v_r.id IS NULL OR v_r.status<>'blocked' THEN
   RAISE EXCEPTION 'Blocked owned run required';
 END IF;
 SELECT * INTO v_failed FROM public.production_steps
 WHERE run_id=p_run AND step_key=p_step FOR UPDATE;
 IF v_failed.id IS NULL OR v_failed.status<>'failed' THEN
   RAISE EXCEPTION 'Only a failed stage may retry';
 END IF;

 IF p_step ~ '^visual_review_[1-9][0-9]*$'
   AND coalesce(v_failed.output_text,'') ~* '^[[:space:]]*(VERDICT:[[:space:]]*)?REPAIR([[:space:]:.]|$)' THEN
   IF NOT public.cbted_queue_native_visual_repair(p_run,p_step,false) THEN
     RAISE EXCEPTION 'Image repair requires inspected output, approved native zero-credit scope, and no downstream work; cannot retry the unchanged image';
   END IF;
   RETURN true;
 END IF;
 IF public.cbted_reopen_creative_revision(p_run,p_step) THEN RETURN true; END IF;
 IF v_failed.evidence#>>'{creative_scorecard,status}'='incomplete' THEN
   UPDATE public.production_steps SET status='pending',started_at=NULL,finished_at=NULL WHERE id=v_failed.id;
   UPDATE public.production_runs SET status='active' WHERE id=p_run;
   RETURN true;
 END IF;
 INSERT INTO public.production_step_attempts(run_id,project_id,step_key,attempt_number,status,output_text,evidence)
 SELECT s.run_id,s.project_id,s.step_key,s.attempt_number,s.status,s.output_text,s.evidence
 FROM public.production_steps s WHERE s.id=v_failed.id
 ON CONFLICT(run_id,step_key,attempt_number) DO NOTHING;
 UPDATE public.production_steps SET status='pending',output_text=NULL,
   evidence=CASE WHEN v_failed.evidence ? 'creative_revision' THEN jsonb_build_object('creative_revision',v_failed.evidence->'creative_revision') ELSE '{}'::jsonb END,
   started_at=NULL,finished_at=NULL
 WHERE id=v_failed.id;
 UPDATE public.production_runs SET status='active' WHERE id=p_run;
 RETURN true;
END $function$;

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
   SELECT count(*) INTO v_left FROM public.production_steps WHERE run_id=p_run AND status<>'passed';
   IF v_left=0 THEN UPDATE public.production_runs SET status='completed' WHERE id=p_run;END IF;
 END IF;
 RETURN jsonb_build_object('step',p_step,'status',p_result,'run_completed',p_result='passed' AND v_left=0);
END $function$;

CREATE OR REPLACE FUNCTION public.cbted_delegated_stage(p_run uuid,p_secret text,p_action text,p_step text DEFAULT NULL,p_ticket uuid DEFAULT NULL,p_result text DEFAULT NULL,p_text text DEFAULT NULL,p_evidence jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE g public.cbted_run_delegations%ROWTYPE; project uuid; ticket uuid; receipt jsonb;
BEGIN
 SELECT d.* INTO g FROM public.cbted_run_delegations d JOIN public.production_runs r ON r.id=d.run_id JOIN public.projects p ON p.id=r.project_id AND p.owner_id=d.owner_id WHERE d.run_id=p_run AND d.digest=sha256(convert_to(p_secret,'UTF8')) FOR UPDATE OF d;
 IF NOT FOUND OR (NOT g.active AND p_action<>'finish') THEN RAISE EXCEPTION 'Inactive run delegation'; END IF;
 SELECT project_id INTO project FROM public.production_runs WHERE id=p_run;
 IF p_action='scope' THEN RETURN jsonb_build_object('owner_id',g.owner_id,'project_id',project); END IF;
 IF p_step IS NULL OR NOT EXISTS (SELECT 1 FROM public.production_steps WHERE run_id=p_run AND step_key=p_step AND kind='text' AND studio IN ('core','writing','visual','audio','animation') AND agent NOT IN ('audio_reviewer','video_reviewer','image_reviewer','release_auditor'))
 THEN RAISE EXCEPTION 'Stage outside run delegation'; END IF;
 -- Only the service-role-only function may invoke these fixed operations after validating the run capability.
 PERFORM set_config('request.jwt.claim.sub',g.owner_id::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',g.owner_id,'role','authenticated')::text,true);
 IF p_action='claim' THEN
  IF g.claim_ticket IS NOT NULL AND EXISTS (SELECT 1 FROM public.production_steps WHERE run_id=p_run AND step_key=g.claimed_step AND status='in_progress') THEN RAISE EXCEPTION 'Stage already claimed'; END IF;
  PERFORM public.cbted_claim_automatic_text(p_run,p_step,(p_evidence->>'expected_attempt')::int);
  ticket:=gen_random_uuid(); UPDATE public.cbted_run_delegations SET claimed_step=p_step,claim_ticket=ticket,claimed_at=now() WHERE run_id=p_run;
  RETURN to_jsonb(ticket);
 ELSIF p_action='finish' THEN
  IF p_ticket IS NULL OR g.claim_ticket IS DISTINCT FROM p_ticket OR g.claimed_step IS DISTINCT FROM p_step THEN RAISE EXCEPTION 'Claim receipt required'; END IF;
  receipt:=public.cbted_finish_production_step(p_run,p_step,p_result,p_text,NULL,p_evidence);
  UPDATE public.cbted_run_delegations SET claim_ticket=NULL,claimed_step=NULL,claimed_at=NULL WHERE run_id=p_run;
  RETURN receipt;
 ELSIF p_action='retry' AND p_step='writing_review' THEN
  PERFORM public.cbted_retry_production_step(p_run,p_step);
 ELSE RAISE EXCEPTION 'Unsupported delegated operation'; END IF;
 RETURN '{}'::jsonb;
END $$;
REVOKE ALL ON FUNCTION public.cbted_delegated_stage(uuid,text,text,text,uuid,text,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cbted_delegated_stage(uuid,text,text,text,uuid,text,text,jsonb) TO service_role;
