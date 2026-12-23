-- External CBTeD creative database. Store only owner-scoped stem links and mix settings.
-- The web server verifies the signed worker and audio bytes before it saves either record.
CREATE TABLE public.audio_stem_assets (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  project_id uuid,
  asset_id uuid NOT NULL CHECK (asset_id = id),
  source_asset_id uuid NOT NULL CHECK (source_asset_id <> asset_id),
  source_job text NOT NULL CHECK (source_job ~ '^[a-f0-9]{64}$'),
  mode text NOT NULL CHECK (mode IN ('two', 'quick', 'five', 'six', 'detailed')),
  stem_id text NOT NULL CHECK (stem_id ~ '^[a-z0-9_-]{1,40}$'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  frames bigint NOT NULL CHECK (frames BETWEEN 1 AND 2147483647),
  sample_rate integer NOT NULL CHECK (sample_rate = 44100),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (owner_id, project_id, source_job, stem_id)
);

CREATE INDEX audio_stem_assets_workspace_recent
ON public.audio_stem_assets (owner_id, project_id, created_at DESC, id DESC);

CREATE TABLE public.audio_mixer_revisions (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  project_id uuid,
  source_job text NOT NULL CHECK (source_job ~ '^[a-f0-9]{64}$'),
  mode text NOT NULL CHECK (mode IN ('two', 'quick', 'five', 'six', 'detailed')),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 1000000),
  settings jsonb NOT NULL CHECK (octet_length(settings::text) <= 32768),
  bake_mute boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, project_id, id),
  UNIQUE NULLS NOT DISTINCT (owner_id, project_id, source_job, version)
);

ALTER TABLE public.audio_stem_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audio_stem_assets FORCE ROW LEVEL SECURITY;
ALTER TABLE public.audio_mixer_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audio_mixer_revisions FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.audio_stem_assets, public.audio_mixer_revisions
FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.audio_stem_assets, public.audio_mixer_revisions TO authenticated;

CREATE POLICY owner_read ON public.audio_stem_assets FOR SELECT TO authenticated USING (
  owner_id = (SELECT auth.uid()) AND (project_id IS NULL OR EXISTS (
    SELECT 1 FROM public.projects p WHERE p.id = audio_stem_assets.project_id AND p.owner_id = (SELECT auth.uid())
  ))
);
CREATE POLICY owner_insert ON public.audio_stem_assets FOR INSERT TO authenticated WITH CHECK (
  owner_id = (SELECT auth.uid()) AND (project_id IS NULL OR EXISTS (
    SELECT 1 FROM public.projects p WHERE p.id = audio_stem_assets.project_id AND p.owner_id = (SELECT auth.uid())
  ))
);
CREATE POLICY owner_read ON public.audio_mixer_revisions FOR SELECT TO authenticated USING (
  owner_id = (SELECT auth.uid()) AND (project_id IS NULL OR EXISTS (
    SELECT 1 FROM public.projects p WHERE p.id = audio_mixer_revisions.project_id AND p.owner_id = (SELECT auth.uid())
  ))
);
CREATE POLICY owner_insert ON public.audio_mixer_revisions FOR INSERT TO authenticated WITH CHECK (
  owner_id = (SELECT auth.uid()) AND (project_id IS NULL OR EXISTS (
    SELECT 1 FROM public.projects p WHERE p.id = audio_mixer_revisions.project_id AND p.owner_id = (SELECT auth.uid())
  ))
);

CREATE FUNCTION stem_progress_private.validate_saved_stem() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.audio_stem_jobs j
    CROSS JOIN LATERAL jsonb_array_elements(j.report->'stems') AS s(part)
    WHERE j.owner_id = NEW.owner_id AND j.project_id IS NOT DISTINCT FROM NEW.project_id
      AND j.id = NEW.source_job AND j.mode = NEW.mode AND j.state = 'complete'
      AND j.input_asset_id = NEW.source_asset_id AND j.report->>'inputId' = NEW.source_asset_id::text
      AND j.report->'frames' = to_jsonb(NEW.frames) AND j.report->'sampleRate' = to_jsonb(NEW.sample_rate)
      AND s.part->>'id' = NEW.stem_id AND s.part->>'sha256' = NEW.sha256
  ) THEN
    RAISE EXCEPTION 'Saved stem does not match a completed job in this workspace' USING ERRCODE = '23514';
  END IF;

  IF NOT (CASE WHEN NEW.project_id IS NULL THEN EXISTS (
    SELECT 1 FROM public.studio_personal_media m
    WHERE m.id = NEW.asset_id AND m.owner_id = NEW.owner_id AND m.mime_type = 'audio/wav'
  ) AND EXISTS (
    SELECT 1 FROM public.studio_personal_media m WHERE m.id = NEW.source_asset_id AND m.owner_id = NEW.owner_id
  ) ELSE EXISTS (
    SELECT 1 FROM public.assets a
    WHERE a.id = NEW.asset_id AND a.project_id = NEW.project_id AND a.mime_type = 'audio/wav'
  ) AND EXISTS (
    SELECT 1 FROM public.assets a WHERE a.id = NEW.source_asset_id AND a.project_id = NEW.project_id
  ) END) THEN
    RAISE EXCEPTION 'Stem assets must belong to this workspace' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION stem_progress_private.validate_audio_mixer_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  stems jsonb;
  setting jsonb;
  gain numeric;
  position integer := 0;
BEGIN
  SELECT j.report->'stems' INTO stems FROM public.audio_stem_jobs j
  WHERE j.owner_id = NEW.owner_id AND j.project_id IS NOT DISTINCT FROM NEW.project_id
    AND j.id = NEW.source_job AND j.mode = NEW.mode AND j.state = 'complete';

  IF jsonb_typeof(NEW.settings) IS DISTINCT FROM 'array'
    OR jsonb_typeof(stems) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Mixer settings must refer to a completed split in this workspace' USING ERRCODE = '23514';
  END IF;
  IF jsonb_array_length(NEW.settings) NOT BETWEEN 1 AND 53
    OR jsonb_array_length(NEW.settings) <> jsonb_array_length(stems) THEN
    RAISE EXCEPTION 'Save settings for every stem in the source split' USING ERRCODE = '23514';
  END IF;

  FOR setting IN SELECT value FROM jsonb_array_elements(NEW.settings) LOOP
    IF jsonb_typeof(setting) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Invalid mixer setting' USING ERRCODE = '23514';
    END IF;
    IF NOT (setting ?& ARRAY['id', 'gainDb', 'mute'])
      OR (SELECT count(*) FROM jsonb_object_keys(setting)) <> 3
      OR jsonb_typeof(setting->'id') IS DISTINCT FROM 'string'
      OR setting->>'id' IS DISTINCT FROM stems->position->>'id'
      OR jsonb_typeof(setting->'gainDb') IS DISTINCT FROM 'number'
      OR jsonb_typeof(setting->'mute') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'Mixer settings must follow the source stem order' USING ERRCODE = '23514';
    END IF;
    gain := (setting->>'gainDb')::numeric;
    IF gain NOT BETWEEN -60 AND 12 OR trunc(gain * 10) <> gain * 10 THEN
      RAISE EXCEPTION 'Mixer gain must be within range and use tenths of a dB' USING ERRCODE = '23514';
    END IF;
    position := position + 1;
  END LOOP;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION stem_progress_private.validate_saved_stem(),
  stem_progress_private.validate_audio_mixer_revision() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER audio_stem_assets_validate BEFORE INSERT ON public.audio_stem_assets
FOR EACH ROW EXECUTE FUNCTION stem_progress_private.validate_saved_stem();
CREATE TRIGGER audio_mixer_validate BEFORE INSERT ON public.audio_mixer_revisions
FOR EACH ROW EXECUTE FUNCTION stem_progress_private.validate_audio_mixer_revision();
