-- Continue an existing approved manuscript through the canonical song workflow.
CREATE FUNCTION public.cbted_handoff_reviewed_writing_to_suno(p_writing_run uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  origin public.production_runs%ROWTYPE;
  review public.production_steps%ROWTYPE;
  request_key uuid;
  next_run uuid;
  manuscript text;
BEGIN
  SELECT r.* INTO origin
  FROM public.production_runs r JOIN public.projects p ON p.id = r.project_id
  WHERE r.id = p_writing_run AND p.owner_id = auth.uid()
  FOR UPDATE OF r;
  IF NOT FOUND OR origin.workflow <> 'writing' OR origin.status <> 'completed' THEN
    RAISE EXCEPTION 'A completed owned Writing run is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.source_versions s
    WHERE s.id = origin.source_version_id AND s.project_id = origin.project_id) THEN
    RAISE EXCEPTION 'The exact source version for the reviewed lyrics is unavailable';
  END IF;

  request_key := md5('cbted:reviewed-writing:suno:' || origin.id::text)::uuid;
  SELECT r.id INTO next_run FROM public.production_runs r
  JOIN public.production_steps s ON s.run_id = r.id AND s.step_key = 'writing_review'
  WHERE r.project_id = origin.project_id AND r.request_id = request_key
    AND r.workflow = 'idea_to_publish_audio' AND r.source_version_id = origin.source_version_id
    AND s.evidence->>'writing_handoff_origin_run_id' = origin.id::text;
  IF FOUND THEN RETURN next_run; END IF;

  IF (SELECT count(*) FROM public.production_steps s WHERE s.run_id = origin.id
      AND s.status = 'passed' AND nullif(btrim(s.output_text), '') IS NOT NULL
      AND s.step_key = ANY(ARRAY['writing_draft','writing_critique','writing_edit',
        'writing_language_audit','writing_rewrite','writing_proofread','writing_review'])) <> 7 THEN
    RAISE EXCEPTION 'Writing must pass all seven editorial steps before Suno';
  END IF;
  SELECT * INTO STRICT review FROM public.production_steps s
    WHERE s.run_id = origin.id AND s.step_key = 'writing_review';
  IF review.evidence->>'check' = 'three_role_scorecard' THEN
    manuscript := review.evidence->>'selected_manuscript';
    IF jsonb_typeof(review.evidence#>'{creative_scorecard,versions}') IS DISTINCT FROM 'array'
       OR jsonb_array_length(review.evidence#>'{creative_scorecard,versions}') <> 10
       OR review.evidence#>>'{creative_scorecard,status}' IS DISTINCT FROM 'selected'
       OR review.evidence#>>'{creative_scorecard,winner,artifact}' IS DISTINCT FROM manuscript
       OR NOT EXISTS (
         SELECT 1 FROM (
           SELECT step_key, attempt_number, output_text, status FROM public.production_steps WHERE run_id = origin.id
           UNION ALL
           SELECT step_key, attempt_number, output_text, status FROM public.production_step_attempts WHERE run_id = origin.id
         ) a WHERE a.step_key = review.evidence#>>'{creative_scorecard,winner,step}'
           AND a.attempt_number::text = review.evidence#>>'{creative_scorecard,winner,attempt}'
           AND a.status = 'passed' AND a.output_text = manuscript
       ) THEN
      RAISE EXCEPTION 'The manuscript selected by the editorial panel could not be verified';
    END IF;
  ELSIF review.output_text ~ '^VERDICT:[[:space:]]*PASS([[:space:]]|$)'
        AND review.evidence#>>'{editorial_reviews,critic}' ~ '^VERDICT:[[:space:]]*PASS([[:space:]]|$)'
        AND review.evidence#>>'{editorial_reviews,editor}' ~ '^VERDICT:[[:space:]]*PASS([[:space:]]|$)' THEN
    SELECT s.output_text INTO manuscript FROM public.production_steps s
    WHERE s.run_id = origin.id AND s.step_key = 'writing_proofread';
  END IF;
  IF nullif(btrim(manuscript), '') IS NULL THEN
    RAISE EXCEPTION 'A verified editorial decision and its exact manuscript are required';
  END IF;

  next_run := public.cbted_prepare_production(origin.project_id, request_key, 'idea_to_publish_audio',
    origin.instructions, origin.source_version_id, public.cbted_canonical_plan('idea_to_publish_audio', 1, 1));

  -- These steps belong to the new run only. The reviewed source and its history stay intact.
  DELETE FROM public.production_steps WHERE run_id = next_run AND starts_with(step_key, 'idea_');
  UPDATE public.production_steps target
  SET status = source.status, attempt_number = source.attempt_number, output_text = source.output_text,
      started_at = source.started_at, finished_at = source.finished_at,
      approval_required = false,
      depends_on = CASE WHEN target.step_key = 'writing_draft' THEN '{}'::text[] ELSE target.depends_on END,
      evidence = CASE WHEN target.step_key = 'writing_review' THEN source.evidence ||
        jsonb_build_object('writing_handoff_origin_run_id', origin.id) ELSE source.evidence END
  FROM public.production_steps source
  WHERE target.run_id = next_run AND source.run_id = origin.id
    AND source.step_key = target.step_key AND source.studio = 'writing';

  INSERT INTO public.production_step_attempts
    (run_id, project_id, step_key, attempt_number, status, output_text, evidence, recorded_at)
  SELECT next_run, project_id, step_key, attempt_number, status, output_text, evidence, recorded_at
  FROM public.production_step_attempts
  WHERE run_id = origin.id AND starts_with(step_key, 'writing_');

  PERFORM public.cbted_set_studio_automation(next_run, 'automatic', ARRAY['suno'], true);
  RETURN next_run;
END $$;

REVOKE ALL ON FUNCTION public.cbted_handoff_reviewed_writing_to_suno(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cbted_handoff_reviewed_writing_to_suno(uuid) TO authenticated;
