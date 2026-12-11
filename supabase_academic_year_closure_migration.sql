CREATE TABLE IF NOT EXISTS public.student_academic_year_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  academic_year INTEGER NOT NULL,
  source_grade TEXT,
  next_grade TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'EM_FECHAMENTO',
    'APROVADO',
    'REPROVADO',
    'TRANSFERIDO',
    'CONCLUIU'
  )),
  notes TEXT,
  closed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (student_id, academic_year)
);

CREATE TABLE IF NOT EXISTS public.student_year_migrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  source_year INTEGER NOT NULL,
  target_year INTEGER NOT NULL,
  source_grade TEXT,
  target_grade TEXT,
  migrated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  migrated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (student_id, source_year, target_year)
);

ALTER TABLE public.students
  ADD COLUMN IF NOT EXISTS academic_year INTEGER,
  ADD COLUMN IF NOT EXISTS card_validity_year INTEGER,
  ADD COLUMN IF NOT EXISTS is_authorized BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_printed BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS term_returned_physical BOOLEAN DEFAULT false;

UPDATE public.students
SET academic_year = COALESCE(academic_year, 2026),
    card_validity_year = COALESCE(card_validity_year, 2026)
WHERE academic_year IS NULL OR card_validity_year IS NULL;

ALTER TABLE public.students
  ALTER COLUMN academic_year SET DEFAULT 2026,
  ALTER COLUMN academic_year SET NOT NULL,
  ALTER COLUMN card_validity_year SET DEFAULT 2026,
  ALTER COLUMN card_validity_year SET NOT NULL;

ALTER TABLE public.student_academic_year_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_year_migrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "School administrators can manage academic year records"
  ON public.student_academic_year_records;
CREATE POLICY "School administrators can manage academic year records"
  ON public.student_academic_year_records
  FOR ALL TO authenticated
  USING (public.is_school_administrator())
  WITH CHECK (public.is_school_administrator());

DROP POLICY IF EXISTS "School administrators can manage year migrations"
  ON public.student_year_migrations;
CREATE POLICY "School administrators can manage year migrations"
  ON public.student_year_migrations
  FOR ALL TO authenticated
  USING (public.is_school_administrator())
  WITH CHECK (public.is_school_administrator());

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.student_academic_year_records
  TO authenticated;
GRANT SELECT, INSERT
  ON public.student_year_migrations
  TO authenticated;

CREATE OR REPLACE FUNCTION public.migrate_students_to_academic_year(
  p_student_ids UUID[],
  p_source_year INTEGER,
  p_target_year INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  migrated_count INTEGER := 0;
  student_record RECORD;
BEGIN
  IF NOT public.is_school_administrator() THEN
    RAISE EXCEPTION 'Apenas administrador ou diretor pode migrar alunos';
  END IF;

  FOR student_record IN
    SELECT record.student_id,
           record.source_grade,
           record.next_grade,
           record.status
    FROM public.student_academic_year_records AS record
    WHERE record.academic_year = p_source_year
      AND record.student_id = ANY(p_student_ids)
      AND record.status = 'APROVADO'
      AND COALESCE(NULLIF(BTRIM(record.next_grade), ''), '') <> ''
  LOOP
    UPDATE public.students
    SET grade = student_record.next_grade,
        academic_year = p_target_year,
        card_validity_year = p_target_year,
        is_printed = false,
        is_authorized = false,
        term_returned_physical = false
    WHERE id = student_record.student_id;

    INSERT INTO public.student_year_migrations (
      student_id,
      source_year,
      target_year,
      source_grade,
      target_grade,
      migrated_by
    )
    VALUES (
      student_record.student_id,
      p_source_year,
      p_target_year,
      student_record.source_grade,
      student_record.next_grade,
      auth.uid()
    )
    ON CONFLICT (student_id, source_year, target_year) DO UPDATE
    SET source_grade = EXCLUDED.source_grade,
        target_grade = EXCLUDED.target_grade,
        migrated_by = EXCLUDED.migrated_by,
        migrated_at = now();

    migrated_count := migrated_count + 1;
  END LOOP;

  RETURN migrated_count;
END;
$$;

REVOKE ALL ON FUNCTION public.migrate_students_to_academic_year(UUID[], INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.migrate_students_to_academic_year(UUID[], INTEGER, INTEGER) TO authenticated;

CREATE INDEX IF NOT EXISTS academic_year_records_year_idx
  ON public.student_academic_year_records (academic_year, status);
CREATE INDEX IF NOT EXISTS year_migrations_target_idx
  ON public.student_year_migrations (target_year);

NOTIFY pgrst, 'reload schema';
