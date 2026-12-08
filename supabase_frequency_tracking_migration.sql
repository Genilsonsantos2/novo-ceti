-- Execute este arquivo no SQL Editor do projeto Supabase.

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

CREATE TABLE IF NOT EXISTS public.student_frequency_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  grade TEXT,
  file_name TEXT NOT NULL,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end_date >= period_start_date)
);

CREATE INDEX IF NOT EXISTS student_frequency_imports_created_idx
  ON public.student_frequency_imports (created_at DESC);

CREATE TABLE IF NOT EXISTS public.student_frequency_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id UUID NOT NULL REFERENCES public.student_frequency_imports(id) ON DELETE CASCADE,
  student_id UUID REFERENCES public.students(id) ON DELETE SET NULL,
  enrollment_id TEXT NOT NULL DEFAULT '',
  student_name TEXT NOT NULL,
  grade TEXT NOT NULL DEFAULT '',
  school_days INTEGER NOT NULL DEFAULT 0 CHECK (school_days >= 0),
  absence_count INTEGER NOT NULL DEFAULT 0 CHECK (absence_count >= 0),
  frequency NUMERIC(5, 2) NOT NULL CHECK (frequency >= 0 AND frequency <= 100)
);

CREATE INDEX IF NOT EXISTS student_frequency_records_import_grade_idx
  ON public.student_frequency_records (import_id, grade);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.student_frequency_imports, public.student_frequency_records
  TO authenticated;

ALTER TABLE public.student_frequency_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_frequency_records ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "School administrators can manage frequency imports"
  ON public.student_frequency_imports;
CREATE POLICY "School administrators can manage frequency imports"
  ON public.student_frequency_imports FOR ALL TO authenticated
  USING (public.is_school_administrator())
  WITH CHECK (public.is_school_administrator());

DROP POLICY IF EXISTS "School administrators can manage frequency records"
  ON public.student_frequency_records;
CREATE POLICY "School administrators can manage frequency records"
  ON public.student_frequency_records FOR ALL TO authenticated
  USING (public.is_school_administrator())
  WITH CHECK (public.is_school_administrator());

NOTIFY pgrst, 'reload schema';
