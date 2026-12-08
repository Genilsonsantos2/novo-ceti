-- Execute este arquivo no SQL Editor do projeto Supabase.
-- Requer que supabase_frequency_tracking_migration.sql já tenha sido aplicado.

CREATE TABLE IF NOT EXISTS public.student_frequency_components (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id UUID NOT NULL REFERENCES public.student_frequency_imports(id) ON DELETE CASCADE,
  student_id UUID REFERENCES public.students(id) ON DELETE SET NULL,
  enrollment_id TEXT NOT NULL DEFAULT '',
  student_name TEXT NOT NULL,
  grade TEXT NOT NULL DEFAULT '',
  component_name TEXT NOT NULL,
  unit1 NUMERIC,
  unit2 NUMERIC,
  unit3 NUMERIC,
  final_recovery NUMERIC,
  final_average NUMERIC,
  absence_count INTEGER CHECK (absence_count IS NULL OR absence_count >= 0),
  component_status TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS student_frequency_components_import_idx
  ON public.student_frequency_components (import_id);

CREATE INDEX IF NOT EXISTS student_frequency_components_student_subject_idx
  ON public.student_frequency_components (student_id, component_name);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.student_frequency_components
  TO authenticated;

ALTER TABLE public.student_frequency_components ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "School administrators can manage frequency components"
  ON public.student_frequency_components;
CREATE POLICY "School administrators can manage frequency components"
  ON public.student_frequency_components FOR ALL TO authenticated
  USING (public.is_school_administrator())
  WITH CHECK (public.is_school_administrator());

NOTIFY pgrst, 'reload schema';
