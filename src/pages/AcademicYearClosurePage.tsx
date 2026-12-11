import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

type ClosureStatus = 'EM_FECHAMENTO' | 'APROVADO' | 'REPROVADO' | 'TRANSFERIDO' | 'CONCLUIU';

interface Student {
  id: string;
  full_name: string;
  enrollment_id: string;
  grade: string | null;
  academic_year: number | null;
}

interface Closure {
  id?: string;
  student_id: string;
  academic_year: number;
  source_grade: string | null;
  next_grade: string;
  status: ClosureStatus;
  notes: string;
}

const SOURCE_YEAR = 2026;
const TARGET_YEAR = 2027;

const STATUS_OPTIONS: Array<{ value: ClosureStatus; label: string; color: string }> = [
  { value: 'EM_FECHAMENTO', label: 'Em fechamento', color: 'border-slate-200 bg-slate-50 text-slate-700' },
  { value: 'APROVADO', label: 'Aprovado', color: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  { value: 'REPROVADO', label: 'Não aprovado', color: 'border-rose-200 bg-rose-50 text-rose-700' },
  { value: 'TRANSFERIDO', label: 'Transferido', color: 'border-amber-200 bg-amber-50 text-amber-700' },
  { value: 'CONCLUIU', label: 'Formado / Concluiu', color: 'border-blue-200 bg-blue-50 text-blue-700' },
];

export const AcademicYearClosurePage: React.FC = () => {
  const { profile } = useAuth();
  const [students, setStudents] = useState<Student[]>([]);
  const [closures, setClosures] = useState<Record<string, Closure>>({});
  const [search, setSearch] = useState('');
  const [gradeFilter, setGradeFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [migrating, setMigrating] = useState(false);

  const loadData = async () => {
    setLoading(true);
    const [studentsResult, recordsResult] = await Promise.all([
      supabase.from('students').select('id, full_name, enrollment_id, grade, academic_year').order('full_name'),
      supabase.from('student_academic_year_records').select('*').eq('academic_year', SOURCE_YEAR),
    ]);

    if (studentsResult.error) throw studentsResult.error;
    const studentRows = (studentsResult.data || []) as Student[];
    setStudents(studentRows);

    const recordMap: Record<string, Closure> = {};
    (recordsResult.data || []).forEach((record: any) => {
      recordMap[record.student_id] = {
        id: record.id,
        student_id: record.student_id,
        academic_year: record.academic_year,
        source_grade: record.source_grade,
        next_grade: record.next_grade || '',
        status: record.status,
        notes: record.notes || '',
      };
    });
    studentRows.forEach(student => {
      if (!recordMap[student.id]) {
        recordMap[student.id] = {
          student_id: student.id,
          academic_year: SOURCE_YEAR,
          source_grade: student.grade,
          next_grade: '',
          status: 'EM_FECHAMENTO',
          notes: '',
        };
      }
    });
    setClosures(recordMap);
    setLoading(false);
  };

  useEffect(() => {
    loadData().catch(error => {
      console.error(error);
      alert('Não foi possível carregar o fechamento: ' + error.message);
      setLoading(false);
    });
  }, []);

  const grades = useMemo(
    () => Array.from(new Set(students.map(student => student.grade).filter(Boolean) as string[])).sort(),
    [students],
  );

  const filteredStudents = useMemo(() => {
    const normalizedSearch = search.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return students.filter(student => {
      const matchesGrade = !gradeFilter || student.grade === gradeFilter;
      const searchable = `${student.full_name} ${student.enrollment_id}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      return matchesGrade && (!normalizedSearch || searchable.includes(normalizedSearch));
    });
  }, [students, search, gradeFilter]);

  const counts = useMemo(() => {
    const values = students.map(student => closures[student.id]?.status || 'EM_FECHAMENTO');
    return STATUS_OPTIONS.reduce((acc, option) => {
      acc[option.value] = values.filter(status => status === option.value).length;
      return acc;
    }, {} as Record<ClosureStatus, number>);
  }, [students, closures]);

  const updateClosure = (studentId: string, patch: Partial<Closure>) => {
    setClosures(current => ({
      ...current,
      [studentId]: { ...current[studentId], ...patch },
    }));
  };

  const isThirdYearGrade = (grade?: string | null) => {
    if (!grade) return false;
    const normalized = grade.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return /(^|[^0-9])(3\s*[oaºª°]?|terceiro)([^0-9]|$)/i.test(normalized)
      || /\b3[oaºª°]?\s*(ano|serie)\b/i.test(normalized);
  };

  const markGraduates = () => {
    const graduates = filteredStudents.filter(student => isThirdYearGrade(student.grade));
    if (graduates.length === 0) {
      alert('Nenhum aluno do terceiro ano foi encontrado no filtro atual.');
      return;
    }
    if (!window.confirm(`Marcar ${graduates.length} aluno(s) do terceiro ano como formados/concluintes?`)) return;

    setClosures(current => {
      const next = { ...current };
      graduates.forEach(student => {
        next[student.id] = {
          ...next[student.id],
          status: 'CONCLUIU',
          next_grade: '',
          notes: next[student.id].notes || 'Concluiu a última etapa ofertada pela escola.',
        };
      });
      return next;
    });
  };

  const saveClosures = async () => {
    setSaving(true);
    try {
      const rows = filteredStudents.map(student => {
        const closure = closures[student.id];
        const row: Record<string, any> = {
          student_id: student.id,
          academic_year: SOURCE_YEAR,
          source_grade: closure.source_grade || student.grade,
          next_grade: closure.next_grade || null,
          status: closure.status,
          notes: closure.notes || null,
          closed_by: closure.status === 'EM_FECHAMENTO' ? null : profile?.id,
          closed_at: closure.status === 'EM_FECHAMENTO' ? null : new Date().toISOString(),
        };
        if (closure.id) row.id = closure.id;
        return row;
      });

      const { error } = await supabase
        .from('student_academic_year_records')
        .upsert(rows, { onConflict: 'student_id,academic_year' });
      if (error) throw error;
      await loadData();
      alert('Fechamento salvo com sucesso.');
    } catch (error: any) {
      console.error(error);
      alert('Erro ao salvar fechamento: ' + error.message);
    } finally {
      setSaving(false);
    }
  };

  const migrateApproved = async () => {
    const approvedIds = filteredStudents
      .map(student => closures[student.id])
      .filter(closure => closure.status === 'APROVADO' && closure.next_grade.trim())
      .map(closure => closure.student_id);

    if (approvedIds.length === 0) {
      alert('Não há aprovados com próxima turma informada neste filtro.');
      return;
    }
    if (!window.confirm(`Migrar ${approvedIds.length} aluno(s) aprovados para ${TARGET_YEAR}? Esta ação atualiza a turma e redefine os controles da nova carteirinha.`)) return;

    setMigrating(true);
    try {
      const { data, error } = await supabase.rpc('migrate_students_to_academic_year', {
        p_student_ids: approvedIds,
        p_source_year: SOURCE_YEAR,
        p_target_year: TARGET_YEAR,
      });
      if (error) throw error;
      await loadData();
      alert(`${data || 0} aluno(s) migrado(s) para ${TARGET_YEAR}.`);
    } catch (error: any) {
      console.error(error);
      alert('Erro na migração: ' + error.message);
    } finally {
      setMigrating(false);
    }
  };

  const exportResults = () => {
    const rows = filteredStudents.map(student => {
      const closure = closures[student.id];
      const status = STATUS_OPTIONS.find(option => option.value === closure.status)?.label || closure.status;
      return {
        'Nome Completo': student.full_name,
        'Matrícula': student.enrollment_id,
        'Turma 2026': closure.source_grade || student.grade || '',
        'Próxima turma / etapa': closure.next_grade,
        'Resultado': status,
        'Observações': closure.notes,
        'Ano seguinte': TARGET_YEAR,
      };
    });
    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Fechamento 2026');
    XLSX.writeFile(workbook, `Fechamento_2026_Migracao_2027_${new Date().toISOString().split('T')[0]}.xlsx`);
  };

  return (
    <main className="min-h-screen px-4 py-6 md:px-10 md:py-8">
      <header className="mb-7 flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.2em] text-primary">Secretaria • Ano letivo</p>
          <h1 className="mt-2 font-headline text-3xl font-extrabold text-on-surface">Fechamento de 2026</h1>
          <p className="mt-1 text-sm text-on-surface-variant">Defina manualmente os resultados e prepare a migração para 2027.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={exportResults} className="inline-flex items-center gap-2 rounded-xl border border-primary/15 bg-white px-4 py-3 text-sm font-bold text-primary">
            <span className="material-symbols-outlined text-lg">download</span>Exportar
          </button>
          <button onClick={markGraduates} className="inline-flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm font-bold text-blue-700">
            <span className="material-symbols-outlined text-lg">school</span>Marcar terceiros como formados
          </button>
          <button onClick={saveClosures} disabled={saving || loading} className="inline-flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-700 disabled:opacity-50">
            <span className="material-symbols-outlined text-lg">save</span>{saving ? 'Salvando...' : 'Salvar fechamento'}
          </button>
          <button onClick={migrateApproved} disabled={migrating || loading} className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-bold text-white disabled:opacity-50">
            <span className="material-symbols-outlined text-lg">drive_file_move</span>{migrating ? 'Migrando...' : 'Migrar aprovados'}
          </button>
        </div>
      </header>

      <section className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
        {STATUS_OPTIONS.map(option => (
          <div key={option.value} className={`rounded-2xl border p-4 ${option.color}`}>
            <p className="text-2xl font-black">{counts[option.value]}</p>
            <p className="mt-1 text-[10px] font-bold uppercase tracking-wider">{option.label}</p>
          </div>
        ))}
      </section>

      <section className="mb-4 rounded-2xl border border-primary/10 bg-white/80 p-4">
        <div className="flex flex-col gap-3 md:flex-row">
          <label className="flex-1 text-xs font-bold uppercase tracking-wide text-on-surface-variant">
            Buscar aluno
            <input value={search} onChange={event => setSearch(event.target.value)} placeholder="Nome ou matrícula" className="mt-2 w-full rounded-xl border border-primary/15 bg-white px-4 py-3 text-sm outline-none focus:border-primary" />
          </label>
          <label className="w-full text-xs font-bold uppercase tracking-wide text-on-surface-variant md:w-64">
            Turma
            <select value={gradeFilter} onChange={event => setGradeFilter(event.target.value)} className="mt-2 w-full rounded-xl border border-primary/15 bg-white px-4 py-3 text-sm outline-none focus:border-primary">
              <option value="">Todas as turmas</option>
              {grades.map(grade => <option key={grade} value={grade}>{grade}</option>)}
            </select>
          </label>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
        {loading ? (
          <p className="py-16 text-center text-sm font-semibold text-on-surface-variant">Carregando alunos...</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left">
              <thead className="border-b border-gray-200 bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-5 py-4">Aluno</th>
                  <th className="px-4 py-4">Turma 2026</th>
                  <th className="px-4 py-4">Resultado</th>
                  <th className="px-4 py-4">Próxima turma 2027</th>
                  <th className="px-4 py-4">Observações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredStudents.map(student => {
                  const closure = closures[student.id];
                  return (
                    <tr key={student.id} className="hover:bg-primary/[0.025]">
                      <td className="px-5 py-4">
                        <p className="font-bold text-on-surface">{student.full_name}</p>
                        <p className="mt-0.5 text-xs text-on-surface-variant">RM {student.enrollment_id}</p>
                      </td>
                      <td className="px-4 py-4 text-sm font-semibold text-slate-700">{closure.source_grade || student.grade || 'Não informada'}</td>
                      <td className="px-4 py-4">
                        <select
                          value={closure.status}
                          onChange={event => {
                            const status = event.target.value as ClosureStatus;
                            updateClosure(student.id, {
                              status,
                              ...(status === 'CONCLUIU' ? { next_grade: '' } : {}),
                            });
                          }}
                          className="w-44 rounded-lg border border-gray-200 px-3 py-2 text-xs font-bold text-slate-700"
                        >
                          {STATUS_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                      </td>
                      <td className="px-4 py-4">
                        <input
                          value={closure.next_grade}
                          onChange={event => updateClosure(student.id, { next_grade: event.target.value })}
                          placeholder="Ex.: 2º Ano A"
                          disabled={closure.status === 'CONCLUIU'}
                          className="w-44 rounded-lg border border-gray-200 px-3 py-2 text-xs text-slate-700"
                        />
                      </td>
                      <td className="px-4 py-4">
                        <input
                          value={closure.notes}
                          onChange={event => updateClosure(student.id, { notes: event.target.value })}
                          placeholder="Opcional"
                          className="w-56 rounded-lg border border-gray-200 px-3 py-2 text-xs text-slate-700"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {filteredStudents.length === 0 && (
              <p className="py-16 text-center text-sm text-on-surface-variant">Nenhum aluno encontrado com os filtros selecionados.</p>
            )}
          </div>
        )}
      </section>
    </main>
  );
};
