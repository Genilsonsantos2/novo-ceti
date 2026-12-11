-- Execute este arquivo depois de supabase_student_services_migration.sql
-- no SQL Editor do projeto Supabase.

CREATE OR REPLACE FUNCTION public.is_school_administrator()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND role IN ('ADM', 'DIRETOR')
  );
$$;

REVOKE ALL ON FUNCTION public.is_school_administrator() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_school_administrator() TO authenticated;

CREATE TABLE IF NOT EXISTS public.recovery_exam_relations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  entries JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(entries) = 'array'),
  grade_names JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(grade_names) = 'object'),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS recovery_exam_relations_updated_idx
  ON public.recovery_exam_relations (updated_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.recovery_exam_relations
  TO authenticated;

ALTER TABLE public.recovery_exam_relations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authenticated users can view recovery exam relations"
  ON public.recovery_exam_relations;
CREATE POLICY "Authenticated users can view recovery exam relations"
  ON public.recovery_exam_relations FOR SELECT TO authenticated
  USING (true);

DROP POLICY IF EXISTS "School administrators can manage recovery exam relations"
  ON public.recovery_exam_relations;
CREATE POLICY "School administrators can manage recovery exam relations"
  ON public.recovery_exam_relations FOR ALL TO authenticated
  USING (public.is_school_administrator())
  WITH CHECK (public.is_school_administrator());

DO $migration$
BEGIN
  IF to_regclass('public.user_report_preferences') IS NOT NULL THEN
    INSERT INTO public.recovery_exam_relations (
      id,
      title,
      entries,
      grade_names,
      created_by,
      created_at,
      updated_at
    )
    SELECT
      (relation->>'id')::UUID,
      COALESCE(NULLIF(BTRIM(relation->>'title'), ''), 'Relação de recuperação'),
      CASE
        WHEN jsonb_typeof(relation->'entries') = 'array'
          THEN relation->'entries'
        ELSE '[]'::jsonb
      END,
      CASE
        WHEN jsonb_typeof(relation->'gradeNames') = 'object'
          THEN relation->'gradeNames'
        ELSE '{}'::jsonb
      END,
      preferences.user_id,
      COALESCE(
        NULLIF(relation->>'createdAt', '')::TIMESTAMPTZ,
        preferences.updated_at,
        now()
      ),
      COALESCE(
        NULLIF(relation->>'updatedAt', '')::TIMESTAMPTZ,
        preferences.updated_at,
        now()
      )
    FROM public.user_report_preferences AS preferences
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(preferences.preferences->'relations') = 'array'
          THEN preferences.preferences->'relations'
        ELSE '[]'::jsonb
      END
    ) AS saved_relation(relation)
    WHERE preferences.report_key = 'recovery-exam-relations'
      AND relation->>'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND jsonb_typeof(relation->'entries') = 'array'
    ON CONFLICT (id) DO NOTHING;
  END IF;
END
$migration$;

NOTIFY pgrst, 'reload schema';
