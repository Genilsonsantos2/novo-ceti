// @ts-nocheck
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { supabase } from '../lib/supabase';
import { useSearchParams } from 'react-router-dom';
import { addDays, addYears, differenceInCalendarDays, eachDayOfInterval, format, parseISO, subDays, isAfter } from 'date-fns';
import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import { PieChart, Pie, Cell, BarChart, Bar, XAxis, YAxis, Tooltip as RechartsTooltip, ResponsiveContainer, Legend } from 'recharts';
import { exportElementToPDF } from '../utils/exportUtils';
import { buildAiSuggestion, getAiAbsenceRecommendation } from '../lib/aiAbsenceAssist';
import { extractSigeducPdf } from '../utils/sigeducPdf';
import type { SigeducComponentRow } from '../utils/sigeducPdf';

// ─── Types ────────────────────────────────────────────────────────────────────
interface AbsenceRecord {
  id: string;
  student_id: string | null;
  guest_student_id?: string | null;
  type: 'FALTA_JUSTIFICADA' | 'ABONO';
  is_intermittent?: boolean;
  intermittent_group_id?: string | null;
  is_intermittent_active?: boolean;
  date: string;
  reason: string | null;
  sigeduc_synced: boolean;
  created_at: string;
  created_by: string | null;
  students: {
    full_name: string;
    enrollment_id: string;
    grade: string;
    photo_url: string;
  } | null;
}

interface StudentResult {
  id: string;
  full_name: string;
  enrollment_id: string;
  grade: string;
  photo_url: string;
}

interface GuestStudent {
  id: string;
  full_name: string;
  grade: string;
  created_at?: string;
}

interface DraftRecord {
  type: 'FALTA_JUSTIFICADA' | 'ABONO';
  isIntermittent: boolean;
  reason: string;
  authorizedBy: string;
}

interface ImportRow {
  Data: string;
  Aluno: string;
  Matrícula: string;
  Turma: string;
  Tipo: string;
  Motivo: string;
  'Status Sigeduc': string;
}

interface ImportValidationResult {
  row: ImportRow;
  studentId: string | null;
  status: 'VALID' | 'ERROR';
  errorReason?: string;
  parsedDate: string;
  parsedType: 'FALTA_JUSTIFICADA' | 'ABONO';
  parsedSynced: boolean;
}

interface SchoolCalendarPeriod {
  start_date: string;
  end_date: string;
  affects_school_days: boolean;
}

interface FrequencyBulletinRow {
  studentId: string | null;
  enrollmentId: string;
  studentName: string;
  grade: string;
  schoolDays: number;
  absences: number;
  frequency: number | null;
  source: 'SISTEMA' | 'BOLETIM';
}

interface FrequencyImportBatch {
  id: string;
  period_start_date: string;
  period_end_date: string;
  grade: string | null;
  file_name: string;
  created_at: string;
}

interface FrequencyStoredRecord {
  import_id?: string;
  student_id: string | null;
  enrollment_id: string;
  student_name: string;
  grade: string;
  school_days: number;
  absence_count: number;
  frequency: number | string;
}

interface FrequencyRecoveryComponent extends SigeducComponentRow {
  studentId: string | null;
  grade: string;
  importId: string;
  createdAt: string;
}

interface RecoveryExamEntry {
  id: string;
  grade: string;
  subject: string;
  teacher: string;
  examDate: string;
  studentIds: string[];
}

interface SavedRecoveryRelation {
  id: string;
  title: string;
  entries: RecoveryExamEntry[];
  gradeNames: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

interface SavedRecoveryGradeGroup {
  grade: string;
  displayGrade: string;
  relations: Array<{
    relation: SavedRecoveryRelation;
    entries: RecoveryExamEntry[];
    studentCount: number;
  }>;
  relationCount: number;
  examCount: number;
}

interface FrequencyStoredComponent {
  import_id: string;
  student_id: string | null;
  enrollment_id: string;
  student_name: string;
  grade: string;
  component_name: string;
  unit1: number | null;
  unit2: number | null;
  unit3: number | null;
  final_recovery: number | null;
  final_average: number | null;
  absence_count: number | null;
  component_status: string;
  created_at: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────
// Amber for Faltas, Teal for Abonos
const COLORS = ['#f59e0b', '#14b8a6']; 
const MAX_ALLOWED_ABSENCES = 450;
const normalizeText = (value: string | null | undefined) =>
  (value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const getRecoveryStudentKey = (row: Pick<FrequencyRecoveryComponent, 'studentId' | 'enrollmentId' | 'nomeAluno' | 'grade'>) =>
  row.studentId || normalizeText(row.enrollmentId) || normalizeText(`${row.nomeAluno}-${row.grade}`);
const FREQUENCY_PAGE_SIZE = 1000;

const loadSavedFrequencyHistory = async () => {
  const batches: FrequencyImportBatch[] = [];
  for (let offset = 0; ; offset += FREQUENCY_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('student_frequency_imports')
      .select('id, period_start_date, period_end_date, grade, file_name, created_at')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + FREQUENCY_PAGE_SIZE - 1);
    if (error) throw new Error(`Não foi possível carregar o histórico compartilhado: ${error.message}`);
    const page = (data || []) as FrequencyImportBatch[];
    batches.push(...page);
    if (page.length < FREQUENCY_PAGE_SIZE) break;
  }

  const batchIndexes = new Map(batches.map((batch, index) => [batch.id, index]));
  const latestByStudent = new Map<string, { record: FrequencyStoredRecord; batchIndex: number }>();
  const batchChunkSize = 50;

  for (let batchOffset = 0; batchOffset < batches.length; batchOffset += batchChunkSize) {
    const batchIds = batches.slice(batchOffset, batchOffset + batchChunkSize).map(batch => batch.id);
    for (let offset = 0; ; offset += FREQUENCY_PAGE_SIZE) {
      const { data, error } = await supabase
        .from('student_frequency_records')
        .select('import_id, student_id, enrollment_id, student_name, grade, school_days, absence_count, frequency')
        .in('import_id', batchIds)
        .order('id', { ascending: true })
        .range(offset, offset + FREQUENCY_PAGE_SIZE - 1);
      if (error) throw new Error(`Não foi possível carregar os dados dos boletins: ${error.message}`);
      const page = (data || []) as FrequencyStoredRecord[];

      page.forEach(record => {
        const batchIndex = batchIndexes.get(record.import_id || '');
        if (batchIndex === undefined) return;
        const key = normalizeText(record.enrollment_id)
          || record.student_id
          || normalizeText(`${record.student_name}-${record.grade}`);
        const existing = latestByStudent.get(key);
        if (!existing || batchIndex < existing.batchIndex) {
          latestByStudent.set(key, { record, batchIndex });
        }
      });

      if (page.length < FREQUENCY_PAGE_SIZE) break;
    }
  }

  const rows = [...latestByStudent.values()].map(({ record }) => ({
    studentId: record.student_id,
    enrollmentId: record.enrollment_id,
    studentName: record.student_name,
    grade: record.grade,
    schoolDays: record.school_days,
    absences: record.absence_count,
    frequency: Number(record.frequency),
    source: 'BOLETIM' as const,
  }));
  return { batches, rows };
};

// ─── Main Component ───────────────────────────────────────────────────────────
interface AbsencesReportPageProps {
  standaloneFrequency?: boolean;
}

export const AbsencesReportPage: React.FC<AbsencesReportPageProps> = ({ standaloneFrequency = false }) => {
  const [searchParams] = useSearchParams();
  // ── Tab State ───────────────────────────────────────────────────────────────
  const [activeTab, setActiveTab] = useState<'dashboard' | 'importacao' | 'historico' | 'diario' | 'frequencia' | 'relatorios' | 'planilha'>(standaloneFrequency ? 'frequencia' : 'dashboard');

  // ── Data States ─────────────────────────────────────────────────────────────
  const [absences, setAbsences] = useState<AbsenceRecord[]>([]);
  const [allStudents, setAllStudents] = useState<StudentResult[]>([]);
  const [guestStudents, setGuestStudents] = useState<GuestStudent[]>([]);
  const dashboardRef = useRef<HTMLDivElement>(null);
  const reportRef = useRef<HTMLDivElement>(null);
  const recentlyDeletedIdsRef = useRef<Set<string>>(new Set());
  const hydratedFromRealtimeRef = useRef(false);
  const reportPreferencesLoadedRef = useRef(false);
  const reportPreferencesUserIdRef = useRef<string | null>(null);
  const recoveryFrequencyFallbackIdRef = useRef<string>(crypto.randomUUID());

  // ── Period Filter ───────────────────────────────────────────────────────────
  const [startDate, setStartDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return format(d, 'yyyy-MM-dd');
  });
  const [endDate, setEndDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [reportStartDate, setReportStartDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return format(d, 'yyyy-MM-dd');
  });
  const [reportEndDate, setReportEndDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [frequencyStartDate, setFrequencyStartDate] = useState(() => `${new Date().getFullYear()}-01-01`);
  const [frequencyEndDate, setFrequencyEndDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [reportGradeFilter, setReportGradeFilter] = useState<'ALL' | string>('ALL');
  const [schoolCalendarPeriod, setSchoolCalendarPeriod] = useState<SchoolCalendarPeriod[]>([]);
  const [schoolCalendarError, setSchoolCalendarError] = useState('');
  const [schoolCalendarLoading, setSchoolCalendarLoading] = useState(false);
  const [frequencyCalendarPeriod, setFrequencyCalendarPeriod] = useState<SchoolCalendarPeriod[]>([]);
  const [frequencyCalendarError, setFrequencyCalendarError] = useState('');
  const [frequencyCalendarLoading, setFrequencyCalendarLoading] = useState(false);

  useEffect(() => {
    let active = true;
    const loadPreferences = async () => {
      const { data: authData } = await supabase.auth.getUser();
      const userId = authData.user?.id;
      if (!active) return;
      reportPreferencesUserIdRef.current = userId || null;
      if (!userId) {
        reportPreferencesLoadedRef.current = true;
        return;
      }

      const { data, error } = await supabase.from('user_report_preferences').select('preferences').eq('user_id', userId).eq('report_key', 'absences-executive').maybeSingle();
      let preferences: Record<string, unknown> | null = data?.preferences || null;
      if (error || !preferences) {
        try {
          const stored = localStorage.getItem(`ceti-report-preferences-${userId}`);
          preferences = stored ? JSON.parse(stored) : null;
        } catch {
          preferences = null;
        }
      }
      if (!active) return;
      if (typeof preferences?.startDate === 'string') setReportStartDate(preferences.startDate);
      if (typeof preferences?.endDate === 'string') setReportEndDate(preferences.endDate);
      if (typeof preferences?.grade === 'string') setReportGradeFilter(preferences.grade);
      reportPreferencesLoadedRef.current = true;
    };
    loadPreferences();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const userId = reportPreferencesUserIdRef.current;
    if (!reportPreferencesLoadedRef.current || !userId) return;
    const preferences = { startDate: reportStartDate, endDate: reportEndDate, grade: reportGradeFilter };
    localStorage.setItem(`ceti-report-preferences-${userId}`, JSON.stringify(preferences));
    const timer = window.setTimeout(async () => {
      const { error } = await supabase.from('user_report_preferences').upsert({
        user_id: userId,
        report_key: 'absences-executive',
        preferences,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id,report_key' });
      if (error) console.warn('As preferências do relatório estão salvas neste navegador; aplique a migração para sincronizá-las entre dispositivos.', error.message);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [reportStartDate, reportEndDate, reportGradeFilter]);

  useEffect(() => {
    if (!reportStartDate || !reportEndDate || reportStartDate > reportEndDate) {
      setSchoolCalendarPeriod([]);
      return;
    }
    let active = true;
    setSchoolCalendarLoading(true);
    supabase.from('school_calendar_events').select('start_date, end_date, affects_school_days')
      .lte('start_date', reportEndDate)
      .gte('end_date', reportStartDate)
      .then(({ data, error }) => {
        if (!active) return;
        setSchoolCalendarPeriod((data || []) as SchoolCalendarPeriod[]);
        setSchoolCalendarError(error ? 'Calendário escolar indisponível; aplique a migração para calcular os dias letivos.' : '');
        setSchoolCalendarLoading(false);
      });
    return () => { active = false; };
  }, [reportStartDate, reportEndDate]);

  useEffect(() => {
      if (!frequencyStartDate || !frequencyEndDate || frequencyStartDate > frequencyEndDate) {
        setFrequencyCalendarPeriod([]);
        return;
      }
      let active = true;
      setFrequencyCalendarLoading(true);
      supabase.from('school_calendar_events').select('start_date, end_date, affects_school_days')
        .lte('start_date', frequencyEndDate)
        .gte('end_date', frequencyStartDate)
        .then(({ data, error }) => {
          if (!active) return;
          setFrequencyCalendarPeriod((data || []) as SchoolCalendarPeriod[]);
          setFrequencyCalendarError(error ? 'Calendário escolar indisponível; confirme os dias letivos no boletim.' : '');
          setFrequencyCalendarLoading(false);
        });
      return () => { active = false; };
  }, [frequencyStartDate, frequencyEndDate]);

  // ── Filters ─────────────────────────────────────────────────────────────────
  const [filterType, setFilterType] = useState<'ALL' | 'FALTA_JUSTIFICADA' | 'ABONO'>('ALL');
  const [filterSigeduc, setFilterSigeduc] = useState<'ALL' | 'PENDING' | 'SYNCED'>('ALL');
  const [filterStatus, setFilterStatus] = useState<'ALL' | 'PENDENTE' | 'EM_ANALISE' | 'VALIDADA'>('ALL');
  const [filterRecurrence, setFilterRecurrence] = useState<'ALL' | 'INTERMITENTES' | 'NORMAIS' | 'ATIVOS' | 'BAIXADOS' | 'RECORRENTES'>('ALL');
  const [filterGrade, setFilterGrade] = useState<'ALL' | string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [pendingSigeducTotal, setPendingSigeducTotal] = useState(0);

  useEffect(() => {
    if (standaloneFrequency) {
      setActiveTab('frequencia');
      return;
    }

    const tab = searchParams.get('aba');
    const filter = searchParams.get('filtro');
    const validTabs = ['dashboard', 'importacao', 'historico', 'diario', 'frequencia', 'relatorios', 'planilha'];

    if (tab && validTabs.includes(tab)) {
      setActiveTab(tab as typeof activeTab);
    }

    if (filter === 'sigeduc-pending') {
      setActiveTab('historico');
      setFilterSigeduc('PENDING');
      setEndDate(format(addYears(new Date(), 1), 'yyyy-MM-dd'));
    }
    if (filter === 'intermitentes' || filter === 'intermitentes-ativos' || filter === 'intermitentes-baixados') {
      setActiveTab('historico');
      setFilterRecurrence(filter === 'intermitentes-ativos' ? 'ATIVOS' : filter === 'intermitentes-baixados' ? 'BAIXADOS' : 'INTERMITENTES');
    }
    if (filter === 'reincidentes') {
      setActiveTab('historico');
      setFilterRecurrence('RECORRENTES');
    }
    if (filter === 'sem-justificativa') {
      setActiveTab('historico');
      setFilterStatus('PENDENTE');
    }
    if (filter === 'tendencia') {
      setActiveTab('relatorios');
    }
    if (filter === 'hoje-faltas' || filter === 'hoje-abonos') {
      const today = format(new Date(), 'yyyy-MM-dd');
      setActiveTab('historico');
      setStartDate(today);
      setEndDate(today);
      setFilterType(filter === 'hoje-faltas' ? 'FALTA_JUSTIFICADA' : 'ABONO');
    }
  }, [searchParams, standaloneFrequency]);

  // ── Planilha State ──────────────────────────────────────────────────────────
  const [planilhaStartDate, setPlanilhaStartDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [planilhaEndDate, setPlanilhaEndDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [planilhaGrade, setPlanilhaGrade] = useState('');
  const [planilhaSearch, setPlanilhaSearch] = useState('');
  const [draftRecords, setDraftRecords] = useState<Record<string, DraftRecord>>({});
  const [isSavingPlanilha, setIsSavingPlanilha] = useState(false);
  const [frequencyThreshold, setFrequencyThreshold] = useState(75);
  const [frequencyGrade, setFrequencyGrade] = useState<'ALL' | string>('ALL');
  const [frequencySearch, setFrequencySearch] = useState('');
  const [frequencyBulletinRows, setFrequencyBulletinRows] = useState<FrequencyBulletinRow[]>([]);
  const [allSavedFrequencyBulletinRows, setAllSavedFrequencyBulletinRows] = useState<FrequencyBulletinRow[]>([]);
  const [frequencyImportError, setFrequencyImportError] = useState('');
  const [frequencyImportBatches, setFrequencyImportBatches] = useState<FrequencyImportBatch[]>([]);
  const [selectedFrequencyImportId, setSelectedFrequencyImportId] = useState('');
  const [frequencyUploadFileName, setFrequencyUploadFileName] = useState('');
  const [frequencyHistoryLoading, setFrequencyHistoryLoading] = useState(false);
  const [frequencySaving, setFrequencySaving] = useState(false);
  const [frequencyImportMessage, setFrequencyImportMessage] = useState('');
  const [frequencyImportProcessing, setFrequencyImportProcessing] = useState(false);
  const [frequencyImportProgress, setFrequencyImportProgress] = useState({ current: 0, total: 0 });
  const [frequencyPendingComponents, setFrequencyPendingComponents] = useState<FrequencyRecoveryComponent[]>([]);
  const [frequencyRecoveryComponents, setFrequencyRecoveryComponents] = useState<FrequencyRecoveryComponent[]>([]);
  const [recoveryExamEntries, setRecoveryExamEntries] = useState<RecoveryExamEntry[]>([]);
  const [recoveryCustomSubjects, setRecoveryCustomSubjects] = useState<string[]>([]);
  const [recoveryAddingSubjectEntryId, setRecoveryAddingSubjectEntryId] = useState<string | null>(null);
  const [recoveryNewSubject, setRecoveryNewSubject] = useState('');
  const [recoveryStudentSearchByEntry, setRecoveryStudentSearchByEntry] = useState<Record<string, string>>({});
  const [recoveryGradeNames, setRecoveryGradeNames] = useState<Record<string, string>>({});
  const [recoveryRelationTitle, setRecoveryRelationTitle] = useState('');
  const [recoverySavedRelations, setRecoverySavedRelations] = useState<SavedRecoveryRelation[]>([]);
  const [recoveryCurrentRelationId, setRecoveryCurrentRelationId] = useState<string | null>(null);
  const [recoverySelectedSavedRelationIds, setRecoverySelectedSavedRelationIds] = useState<string[]>([]);
  const [recoverySavedGradeOpen, setRecoverySavedGradeOpen] = useState<string | null>(null);
  const [recoverySavedSearch, setRecoverySavedSearch] = useState('');
  const [recoveryPrintRelations, setRecoveryPrintRelations] = useState<SavedRecoveryRelation[]>([]);
  const [recoveryRelationsLoading, setRecoveryRelationsLoading] = useState(false);
  const [recoveryRelationsSaving, setRecoveryRelationsSaving] = useState(false);
  const [recoveryRelationsError, setRecoveryRelationsError] = useState('');
  const [recoveryRelationsMessage, setRecoveryRelationsMessage] = useState('');
  const [recoveryReportReady, setRecoveryReportReady] = useState(false);

  // ── Diário State ────────────────────────────────────────────────────────────
  const [diarioDate, setDiarioDate] = useState(format(new Date(), 'yyyy-MM-dd'));

  // ── Import State ────────────────────────────────────────────────────────────
  const [importValidation, setImportValidation] = useState<ImportValidationResult[]>([]);
  const [isImporting, setIsImporting] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  // ── Modals & Inline Edit State ──────────────────────────────────────────────
  const [selectedTimelineStudent, setSelectedTimelineStudent] = useState<{id: string, name: string} | null>(null);
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{type: 'FALTA_JUSTIFICADA' | 'ABONO', reason: string}>({ type: 'FALTA_JUSTIFICADA', reason: '' });

  // ── Effects ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    fetchAbsences();

    const subscription = supabase
      .channel('public:student_absences_page')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'student_absences' }, (payload) => {
        if (payload.eventType === 'DELETE') {
          recentlyDeletedIdsRef.current.add(String(payload.old?.id ?? ''));
          setAbsences(prev => prev.filter(item => item.id !== payload.old?.id));
          window.setTimeout(() => recentlyDeletedIdsRef.current.delete(String(payload.old?.id ?? '')), 3000);
          return;
        }

        if (payload.eventType === 'UPDATE' || payload.eventType === 'INSERT') {
          const id = payload.new?.id;
          if (id && recentlyDeletedIdsRef.current.has(String(id))) {
            return;
          }
        }

        fetchAbsences();
      })
      .subscribe();

    hydratedFromRealtimeRef.current = true;

    return () => {
      supabase.removeChannel(subscription);
    };
  }, [startDate, endDate, reportStartDate, reportEndDate, frequencyStartDate, frequencyEndDate]);

  useEffect(() => {
    fetchAllStudents();
    fetchGuestStudents();
    fetchPendingSigeducTotal();
  }, []);

  useEffect(() => {
    let active = true;
    const loadSavedRecoveryRelations = async () => {
      setRecoveryRelationsLoading(true);
      setRecoveryRelationsError('');
      if (!active) return;
      const { data: authData } = await supabase.auth.getUser();
      const userId = authData.user?.id;
      if (!active) return;
      const [currentResult, legacyResult] = await Promise.all([
        supabase
          .from('recovery_exam_relations')
          .select('id, title, entries, grade_names, created_at, updated_at')
          .order('updated_at', { ascending: false }),
        userId
          ? supabase
              .from('user_report_preferences')
              .select('preferences, updated_at')
              .eq('user_id', userId)
              .eq('report_key', 'recovery-exam-relations')
              .maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ]);
      if (!active) return;
      const { data, error } = currentResult;
      const legacyRelations: SavedRecoveryRelation[] = !legacyResult.error
        ? ([legacyResult.data].filter(Boolean) as Array<{ preferences: unknown; updated_at: string }>).flatMap(row => {
            const preferences = row.preferences as Record<string, unknown> | null;
            if (!preferences || !Array.isArray(preferences.relations)) return [];
            return preferences.relations.flatMap((rawRelation: unknown) => {
              if (!rawRelation || typeof rawRelation !== 'object' || Array.isArray(rawRelation)) return [];
              const relation = rawRelation as Record<string, unknown>;
              if (typeof relation.id !== 'string' || !Array.isArray(relation.entries)) return [];
              if (relation.id.trim() === '') return [];
              const entries = relation.entries.flatMap((rawEntry: unknown) => {
                if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return [];
                const entry = rawEntry as Record<string, unknown>;
                const studentIds = Array.isArray(entry.studentIds)
                  ? entry.studentIds.filter((studentId): studentId is string => typeof studentId === 'string')
                  : [];
                return [{
                  id: typeof entry.id === 'string' && entry.id.trim() ? entry.id : crypto.randomUUID(),
                  grade: typeof entry.grade === 'string' ? entry.grade : '',
                  subject: typeof entry.subject === 'string' ? entry.subject : '',
                  teacher: typeof entry.teacher === 'string' ? entry.teacher : '',
                  examDate: typeof entry.examDate === 'string' ? entry.examDate : '',
                  studentIds,
                }];
              });
              if (entries.length === 0) return [];
              const fallbackDate = typeof row.updated_at === 'string'
                ? row.updated_at
                : new Date().toISOString();
              const gradeNames = relation.gradeNames
                && typeof relation.gradeNames === 'object'
                && !Array.isArray(relation.gradeNames)
                ? relation.gradeNames as Record<string, string>
                : {};
              return [{
                id: relation.id,
                title: typeof relation.title === 'string' && relation.title.trim()
                  ? relation.title
                  : 'Relação de recuperação',
                entries,
                gradeNames,
                createdAt: typeof relation.createdAt === 'string' ? relation.createdAt : fallbackDate,
                updatedAt: typeof relation.updatedAt === 'string' ? relation.updatedAt : fallbackDate,
              }];
            });
          })
        : [];

      if (legacyRelations.length > 0 && authData.user) {
        await supabase
          .from('recovery_exam_relations')
          .upsert(
            legacyRelations.map(relation => ({
              id: relation.id,
              title: relation.title,
              entries: relation.entries,
              grade_names: relation.gradeNames,
              created_by: authData.user?.id,
              created_at: relation.createdAt,
              updated_at: relation.updatedAt,
            })),
            { onConflict: 'id' },
          );
      }

      if (error) {
        if (legacyRelations.length > 0) {
          setRecoverySavedRelations(previous => {
            const merged = new Map(previous.map(relation => [relation.id, relation]));
            legacyRelations.forEach(relation => merged.set(relation.id, relation));
            return [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          });
          setRecoveryRelationsLoading(false);
          return;
        }
        setRecoveryRelationsError(`Não foi possível carregar as relações salvas. Execute supabase_recovery_exam_relations_migration.sql no Supabase. Detalhe: ${error.message}`);
        setRecoveryRelationsLoading(false);
        return;
      }

      const savedRelations = ((data || []) as Array<{
        id: string;
        title: string;
        entries: unknown;
        grade_names: unknown;
        created_at: string;
        updated_at: string;
      }>).flatMap(record => {
        if (!Array.isArray(record.entries)) return [];
        const entries = record.entries.flatMap((rawEntry: unknown) => {
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return [];
          const entry = rawEntry as Record<string, unknown>;
          const studentIds = Array.isArray(entry.studentIds)
            ? entry.studentIds.filter((studentId): studentId is string => typeof studentId === 'string')
            : [];
          const id = typeof entry.id === 'string' && entry.id.trim()
            ? entry.id
            : crypto.randomUUID();
          const grade = typeof entry.grade === 'string' ? entry.grade : '';
          const subject = typeof entry.subject === 'string' ? entry.subject : '';
          if (!grade && !subject && studentIds.length === 0) return [];
          return [{
            id,
            grade,
            subject,
            teacher: typeof entry.teacher === 'string' ? entry.teacher : '',
            examDate: typeof entry.examDate === 'string' ? entry.examDate : '',
            studentIds,
          }];
        });
        if (entries.length === 0) return [];
        const gradeNames = Object.fromEntries(
          record.grade_names
            && typeof record.grade_names === 'object'
            && !Array.isArray(record.grade_names)
            ? Object.entries(record.grade_names as Record<string, unknown>)
              .filter(([, name]) => typeof name === 'string')
              .map(([grade, name]) => [grade, name as string])
            : [],
        );
        const fallbackDate = record.updated_at || record.created_at || new Date().toISOString();
        const relation = {
          id: record.id,
          title: record.title?.trim() || 'Relação de recuperação',
          entries,
          gradeNames,
          createdAt: record.created_at || fallbackDate,
          updatedAt: record.updated_at || fallbackDate,
        };
        return [relation];
      });
      const mergedRelations = new Map(savedRelations.map(relation => [relation.id, relation]));
      legacyRelations.forEach(relation => {
        if (!mergedRelations.has(relation.id)) mergedRelations.set(relation.id, relation);
      });
      setRecoverySavedRelations(
        [...mergedRelations.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      );
      setRecoveryRelationsLoading(false);
    };

    void loadSavedRecoveryRelations();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (recoveryPrintRelations.length === 0) return undefined;

    document.body.classList.add('recovery-relations-batch-print');
    const timer = window.setTimeout(() => window.print(), 100);
    const finishPrint = () => setRecoveryPrintRelations([]);
    window.addEventListener('afterprint', finishPrint, { once: true });

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('afterprint', finishPrint);
      document.body.classList.remove('recovery-relations-batch-print');
    };
  }, [recoveryPrintRelations]);

  useEffect(() => {
    let active = true;
    const loadLatestFrequencyImport = async () => {
      setFrequencyHistoryLoading(true);
      let allBatches: FrequencyImportBatch[];
      let latestRows: FrequencyBulletinRow[];
      try {
        const history = await loadSavedFrequencyHistory();
        allBatches = history.batches;
        latestRows = history.rows;
      } catch (error) {
        if (!active) return;
        const detail = error instanceof Error ? error.message : String(error);
        setFrequencyImportError(`${detail}. Aplique a migração supabase_frequency_tracking_migration.sql no Supabase, se ainda não foi aplicada.`);
        setFrequencyHistoryLoading(false);
        return;
      }

      if (!active) return;
      const batches = allBatches.slice(0, 100);
      setFrequencyImportBatches(batches);
      const latest = allBatches[0];
      if (!latest) {
        setFrequencyBulletinRows([]);
        setAllSavedFrequencyBulletinRows([]);
        setFrequencyRecoveryComponents([]);
        setFrequencyHistoryLoading(false);
        return;
      }

      setSelectedFrequencyImportId('');
      setFrequencyGrade('ALL');
      setFrequencyStartDate(latest.period_start_date);
      setFrequencyEndDate(latest.period_end_date);
      setFrequencyBulletinRows(latestRows);
      setAllSavedFrequencyBulletinRows(latestRows);

      const { data: componentRecords, error: componentError } = await supabase
        .from('student_frequency_components')
        .select('import_id, student_id, enrollment_id, student_name, grade, component_name, unit1, unit2, unit3, final_recovery, final_average, absence_count, component_status, created_at')
        .in('import_id', batches.map(batch => batch.id))
        .order('created_at', { ascending: false });

      if (!active) return;
      if (componentError) {
        setFrequencyImportError(`Não foi possível carregar as notas por matéria. Aplique a migração supabase_frequency_recovery_migration.sql no Supabase. Detalhe: ${componentError.message}`);
      } else {
        setFrequencyRecoveryComponents(((componentRecords || []) as FrequencyStoredComponent[]).map(record => ({
          studentId: record.student_id,
          matricula: record.enrollment_id,
          enrollmentId: record.enrollment_id,
          nomeAluno: record.student_name,
          grade: record.grade,
          componente: record.component_name,
          unidade1: record.unit1,
          unidade2: record.unit2,
          unidade3: record.unit3,
          recuperacaoFinal: record.final_recovery,
          mediaFinal: record.final_average,
          faltas: record.absence_count,
          situacaoComponente: record.component_status,
          importId: record.import_id,
          createdAt: record.created_at,
        })));
      }
      setFrequencyHistoryLoading(false);
    };

    loadLatestFrequencyImport();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let refreshTimer: number | null = null;
    const refreshFrequencyData = () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void handleRefreshFrequencyHistory();
      }, 300);
    };
    const subscription = supabase
      .channel('frequency-history-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'student_frequency_imports' }, refreshFrequencyData)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'student_frequency_records' }, refreshFrequencyData)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'student_frequency_components' }, refreshFrequencyData)
      .subscribe();

    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      supabase.removeChannel(subscription);
    };
  }, []);

  // ── Data Fetching ───────────────────────────────────────────────────────────
  const fetchAllStudents = async () => {
    const { data, error } = await supabase
      .from('students')
      .select('id, full_name, enrollment_id, grade, photo_url')
      .order('full_name');
    if (!error && data) {
      setAllStudents(data as StudentResult[]);
    }
  };

  const fetchGuestStudents = async () => {
    const { data, error } = await supabase
      .from('absence_guest_students')
      .select('id, full_name, grade, created_at')
      .order('full_name');
    if (!error && data) setGuestStudents(data as GuestStudent[]);
  };

  const fetchPendingSigeducTotal = async () => {
    const { count, error } = await supabase
      .from('student_absences')
      .select('id', { count: 'exact', head: true })
      .eq('sigeduc_synced', false);
    if (!error) setPendingSigeducTotal(count || 0);
  };

  const fetchAbsences = async () => {
    const queryStartDate = [startDate, reportStartDate, frequencyStartDate].filter(Boolean).sort()[0] || startDate;
    const queryEndDate = [endDate, reportEndDate, frequencyEndDate].filter(Boolean).sort().at(-1) || endDate;
    const { data, error } = await supabase
      .from('student_absences')
      .select('*, students(full_name, enrollment_id, grade, photo_url), absence_guest_students(full_name, grade)')
      .gte('date', queryStartDate)
      .lte('date', queryEndDate)
      .order('date', { ascending: false });

    if (error) {
      console.error('Erro ao buscar faltas:', error);
    } else {
      const filtered = ((data || []) as Array<AbsenceRecord & { absence_guest_students?: { full_name: string; grade: string } | null }>)
        .map(record => record.absence_guest_students
          ? { ...record, students: { full_name: record.absence_guest_students.full_name, enrollment_id: 'Avulso', grade: record.absence_guest_students.grade || '', photo_url: '' } }
          : record)
        .filter(record => !recentlyDeletedIdsRef.current.has(record.id));
      setAbsences(prev => {
        const next = filtered;
        const removed = prev.filter(item => !next.some(record => record.id === item.id) && !recentlyDeletedIdsRef.current.has(item.id));
        return removed.length > 0 ? next : next;
      });
    }
  };

  // ── Filtered Data (Historico) ────────────────────────────────────────────────
  const getAbsenceStatus = (record: AbsenceRecord): 'PENDENTE' | 'EM_ANALISE' | 'VALIDADA' => {
    const hasReason = !!record.reason && record.reason.trim().length > 0;
    if (record.sigeduc_synced && hasReason) return 'VALIDADA';
    if (hasReason && !record.sigeduc_synced) return 'EM_ANALISE';
    return 'PENDENTE';
  };

  const recurrentStudentIds = useMemo(() => {
    const thirtyDaysAgo = subDays(new Date(), 30);
    const counts = absences.reduce<Record<string, number>>((acc, record) => {
      if (record.student_id && isAfter(parseISO(record.date), thirtyDaysAgo)) {
        acc[record.student_id] = (acc[record.student_id] || 0) + 1;
      }
      return acc;
    }, {});
    return new Set(Object.entries(counts).filter(([, count]) => count >= 3).map(([studentId]) => studentId));
  }, [absences]);

  const filteredAbsences = useMemo(() => {
    return absences.filter(a => {
      if (filterType !== 'ALL' && a.type !== filterType) return false;
      if (filterSigeduc === 'PENDING' && a.sigeduc_synced) return false;
      if (filterSigeduc === 'SYNCED' && !a.sigeduc_synced) return false;
      if (filterStatus !== 'ALL' && getAbsenceStatus(a) !== filterStatus) return false;
      if (filterGrade !== 'ALL' && a.students?.grade !== filterGrade) return false;
      if (filterRecurrence === 'INTERMITENTES' && !a.is_intermittent) return false;
      if (filterRecurrence === 'NORMAIS' && a.is_intermittent) return false;
      if (filterRecurrence === 'ATIVOS' && (!a.is_intermittent || a.is_intermittent_active === false)) return false;
      if (filterRecurrence === 'BAIXADOS' && (!a.is_intermittent || a.is_intermittent_active !== false)) return false;
      if (filterRecurrence === 'RECORRENTES' && !recurrentStudentIds.has(a.student_id || '')) return false;
      
      if (searchQuery) {
        const query = searchQuery.toLowerCase();
        if (
          !a.students?.full_name.toLowerCase().includes(query) &&
          !a.students?.enrollment_id.includes(query)
        ) {
          return false;
        }
      }
      return true;
    });
  }, [absences, filterType, filterSigeduc, filterStatus, filterRecurrence, recurrentStudentIds, filterGrade, searchQuery]);

  const pendentesCount = filteredAbsences.filter(a => !a.sigeduc_synced).length;
  const faltasCount = filteredAbsences.filter(a => a.type === 'FALTA_JUSTIFICADA').length;
  const abonosCount = filteredAbsences.filter(a => a.type === 'ABONO').length;
  const intermittentCount = filteredAbsences.filter(a => a.is_intermittent).length;
  const activeIntermittentCount = filteredAbsences.filter(a => a.is_intermittent && a.is_intermittent_active !== false).length;
  const closedIntermittentCount = filteredAbsences.filter(a => a.is_intermittent && a.is_intermittent_active === false).length;

  // ── Recurrence Logic (Alerta de Reincidência) ────────────────────────────────
  const recurrentStudents = useMemo(() => {
    const thirtyDaysAgo = subDays(new Date(), 30);
    const counts = absences.reduce((acc, a) => {
      if (isAfter(parseISO(a.date), thirtyDaysAgo)) {
        acc[a.student_id] = (acc[a.student_id] || 0) + 1;
      }
      return acc;
    }, {} as Record<string, number>);
    
    const recurrent = new Set<string>();
    Object.entries(counts).forEach(([id, count]) => {
      if (count >= 3) recurrent.add(id);
    });
    return recurrent;
  }, [absences]);

  // ── Dashboard Data (Gráficos) ───────────────────────────────────────────────
  const chartDataPie = [
    { name: 'Faltas Justificadas', value: faltasCount },
    { name: 'Abonos', value: abonosCount }
  ];

  const chartDataBar = useMemo(() => {
    const gradesCounts = absences.reduce((acc, a) => {
      const grade = a.students?.grade || 'Sem Turma';
      if (!acc[grade]) acc[grade] = { name: grade, Faltas: 0, Abonos: 0, Intermitentes: 0 };
      if (a.type === 'FALTA_JUSTIFICADA') acc[grade].Faltas += 1;
      else acc[grade].Abonos += 1;
      if (a.is_intermittent) acc[grade].Intermitentes += 1;
      return acc;
    }, {} as Record<string, any>);
    
    return Object.values(gradesCounts).sort((a: any, b: any) => (b.Faltas + b.Abonos) - (a.Faltas + a.Abonos)).slice(0, 5);
  }, [absences]);

  const topStudentsData = useMemo(() => {
    const counts = absences.reduce((acc, record) => {
      const key = record.student_id;
      const studentName = record.students?.full_name || 'Aluno sem nome';
      if (!acc[key]) acc[key] = { name: studentName, total: 0, faltas: 0, abonos: 0 };
      acc[key].total += 1;
      if (record.type === 'FALTA_JUSTIFICADA') acc[key].faltas += 1;
      else acc[key].abonos += 1;
      return acc;
    }, {} as Record<string, { name: string; total: number; faltas: number; abonos: number }>);

    return Object.values(counts).sort((a, b) => b.total - a.total).slice(0, 5);
  }, [absences]);

  const reportFilteredAbsences = useMemo(() => {
    return absences.filter(record => {
      const inDateRange = (!reportStartDate || record.date >= reportStartDate) && (!reportEndDate || record.date <= reportEndDate);
      const matchesGrade = reportGradeFilter === 'ALL' || record.students?.grade === reportGradeFilter;
      return inDateRange && matchesGrade;
    });
  }, [absences, reportStartDate, reportEndDate, reportGradeFilter]);

  const reportByGrade = useMemo(() => {
    const grouped = reportFilteredAbsences.reduce((acc, record) => {
      const grade = record.students?.grade || 'Sem turma';
      if (!acc[grade]) {
        acc[grade] = { grade, faltas: 0, abonos: 0, intermitentes: 0, total: 0 };
      }
      acc[grade].total += 1;
      if (record.type === 'FALTA_JUSTIFICADA') acc[grade].faltas += 1;
      else acc[grade].abonos += 1;
      if (record.is_intermittent) acc[grade].intermitentes += 1;
      return acc;
    }, {} as Record<string, { grade: string; faltas: number; abonos: number; intermitentes: number; total: number }>);

    return Object.values(grouped).sort((a, b) => b.total - a.total);
  }, [reportFilteredAbsences]);

  const reportByStudent = useMemo(() => {
    const grouped = reportFilteredAbsences.reduce((acc, record) => {
      const studentName = record.students?.full_name || 'Aluno sem nome';
      const key = record.student_id || studentName;
      if (!acc[key]) {
        acc[key] = { student: studentName, grade: record.students?.grade || '-', faltas: 0, abonos: 0, intermitentes: 0, total: 0 };
      }
      acc[key].total += 1;
      if (record.type === 'FALTA_JUSTIFICADA') acc[key].faltas += 1;
      else acc[key].abonos += 1;
      if (record.is_intermittent) acc[key].intermitentes += 1;
      return acc;
    }, {} as Record<string, { student: string; grade: string; faltas: number; abonos: number; intermitentes: number; total: number }>);

    return Object.values(grouped).sort((a, b) => b.total - a.total).slice(0, 10);
  }, [reportFilteredAbsences]);

  const reportSchoolDays = useMemo(() => {
    if (!reportStartDate || !reportEndDate || reportStartDate > reportEndDate || schoolCalendarError) return null;
    return eachDayOfInterval({ start: parseISO(reportStartDate), end: parseISO(reportEndDate) }).filter(day => {
      const weekday = day.getDay();
      if (weekday === 0 || weekday === 6) return false;
      const date = format(day, 'yyyy-MM-dd');
      return !schoolCalendarPeriod.some(event => event.affects_school_days && event.start_date <= date && event.end_date >= date);
    }).length;
  }, [reportStartDate, reportEndDate, schoolCalendarPeriod, schoolCalendarError]);

  const frequencySchoolDays = useMemo(() => {
    if (!frequencyStartDate || !frequencyEndDate || frequencyStartDate > frequencyEndDate || frequencyCalendarError || frequencyCalendarLoading) return null;
    return eachDayOfInterval({ start: parseISO(frequencyStartDate), end: parseISO(frequencyEndDate) }).filter(day => {
      const weekday = day.getDay();
      if (weekday === 0 || weekday === 6) return false;
      const date = format(day, 'yyyy-MM-dd');
      return !frequencyCalendarPeriod.some(event => event.affects_school_days && event.start_date <= date && event.end_date >= date);
    }).length;
  }, [frequencyStartDate, frequencyEndDate, frequencyCalendarPeriod, frequencyCalendarError, frequencyCalendarLoading]);

  const frequencyRows = useMemo(() => {
    const students = allStudents.filter(student =>
      frequencyGrade === 'ALL' || student.grade === frequencyGrade
    ).filter(student =>
      !frequencySearch ||
      student.full_name.toLowerCase().includes(frequencySearch.toLowerCase()) ||
      student.enrollment_id.toLowerCase().includes(frequencySearch.toLowerCase())
    );

    const importedByStudentId = new Map<string, FrequencyBulletinRow>();
    const unmatchedImports: FrequencyBulletinRow[] = [];
    for (const row of frequencyBulletinRows) {
      const matchedStudent = allStudents.find(student =>
        (row.enrollmentId && normalizeText(row.enrollmentId) === normalizeText(student.enrollment_id)) ||
        normalizeText(row.studentName) === normalizeText(student.full_name)
      );
      const rowGrade = row.grade || matchedStudent?.grade || '';
      if (frequencyGrade !== 'ALL' && rowGrade !== frequencyGrade) continue;
      if (frequencySearch &&
        !row.studentName.toLowerCase().includes(frequencySearch.toLowerCase()) &&
        !row.enrollmentId.toLowerCase().includes(frequencySearch.toLowerCase())) continue;
      if (matchedStudent) importedByStudentId.set(matchedStudent.id, row);
      else unmatchedImports.push({ ...row, grade: rowGrade });
    }

    const systemRows = students.map(student => {
      const bulletin = importedByStudentId.get(student.id);
      const studentAbsences = new Set(absences.filter(record =>
        record.student_id === student.id &&
        record.type === 'FALTA_JUSTIFICADA' &&
        record.date >= frequencyStartDate &&
        record.date <= frequencyEndDate
      ).map(record => record.date)).size;
      const frequency = bulletin
        ? bulletin.frequency
        : frequencySchoolDays && frequencySchoolDays > 0
          ? Math.max(0, ((frequencySchoolDays - studentAbsences) / frequencySchoolDays) * 100)
          : null;

      return {
        studentId: student.id,
        enrollmentId: student.enrollment_id,
        studentName: student.full_name,
        grade: student.grade,
        schoolDays: bulletin?.schoolDays || frequencySchoolDays || 0,
        absences: bulletin?.absences ?? studentAbsences,
        frequency,
        source: bulletin?.source || 'SISTEMA',
      } as FrequencyBulletinRow;
    });

    return [...systemRows, ...unmatchedImports]
      .sort((a, b) => (a.frequency ?? Infinity) - (b.frequency ?? Infinity));
  }, [allStudents, frequencyGrade, frequencySearch, frequencyBulletinRows, absences, frequencyStartDate, frequencyEndDate, frequencySchoolDays]);

  const allFrequencyRows = useMemo(() => {
    const importedByStudentId = new Map<string, FrequencyBulletinRow>();
    const unmatchedImports: FrequencyBulletinRow[] = [];

    for (const row of allSavedFrequencyBulletinRows) {
      const matchedStudent = allStudents.find(student =>
        (row.enrollmentId && normalizeText(row.enrollmentId) === normalizeText(student.enrollment_id)) ||
        normalizeText(row.studentName) === normalizeText(student.full_name)
      );
      const rowGrade = row.grade || matchedStudent?.grade || '';
      if (matchedStudent) importedByStudentId.set(matchedStudent.id, row);
      else unmatchedImports.push({ ...row, grade: rowGrade });
    }

    const systemRows = allStudents.map(student => {
      const bulletin = importedByStudentId.get(student.id);
      const studentAbsences = new Set(absences.filter(record =>
        record.student_id === student.id &&
        record.type === 'FALTA_JUSTIFICADA' &&
        record.date >= frequencyStartDate &&
        record.date <= frequencyEndDate
      ).map(record => record.date)).size;
      const frequency = bulletin
        ? bulletin.frequency
        : frequencySchoolDays && frequencySchoolDays > 0
          ? Math.max(0, ((frequencySchoolDays - studentAbsences) / frequencySchoolDays) * 100)
          : null;

      return {
        studentId: student.id,
        enrollmentId: student.enrollment_id,
        studentName: student.full_name,
        grade: student.grade,
        schoolDays: bulletin?.schoolDays || frequencySchoolDays || 0,
        absences: bulletin?.absences ?? studentAbsences,
        frequency,
        source: bulletin?.source || 'SISTEMA',
      } as FrequencyBulletinRow;
    });

    return [...systemRows, ...unmatchedImports];
  }, [allStudents, allSavedFrequencyBulletinRows, absences, frequencyStartDate, frequencyEndDate, frequencySchoolDays]);

  const frequencyRiskRows = useMemo(() => frequencyRows
    .filter(row => row.absences >= MAX_ALLOWED_ABSENCES)
    .map(row => ({
      ...row,
      maximumAbsences: MAX_ALLOWED_ABSENCES,
      excessAbsences: Math.max(0, row.absences - MAX_ALLOWED_ABSENCES),
    })), [frequencyRows]);

  const frequencyBelowThresholdRows = useMemo(() =>
    allFrequencyRows
      .filter(row => row.frequency !== null && row.frequency < frequencyThreshold)
      .sort((a, b) => a.studentName.localeCompare(b.studentName, 'pt-BR', { sensitivity: 'base' })),
  [allFrequencyRows, frequencyThreshold]);

  useEffect(() => {
    let active = true;
    const loadCustomSubjects = async () => {
      const { data } = await supabase.auth.getUser();
      const userId = data.user?.id;
      if (!active) return;
      try {
        const stored = localStorage.getItem(`ceti-recovery-custom-subjects-${userId || 'anonymous'}`);
        const subjects = stored ? JSON.parse(stored) : [];
        if (Array.isArray(subjects)) {
          setRecoveryCustomSubjects(
            [...new Set(subjects.filter((subject): subject is string =>
              typeof subject === 'string' && subject.trim().length > 0
            ).map(subject => subject.trim()))]
              .sort((a, b) => a.localeCompare(b, 'pt-BR')),
          );
        }
      } catch {
        setRecoveryCustomSubjects([]);
      }
    };
    void loadCustomSubjects();
    return () => { active = false; };
  }, []);

  const latestRecoveryComponents = useMemo(() => {
    const latestByStudentSubject = new Map<string, FrequencyRecoveryComponent>();
    [...frequencyRecoveryComponents]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .forEach(row => {
        const studentKey = getRecoveryStudentKey(row);
        const key = `${studentKey}:${normalizeText(row.componente)}`;
        if (!latestByStudentSubject.has(key)) latestByStudentSubject.set(key, row);
      });
    return [...latestByStudentSubject.values()];
  }, [frequencyRecoveryComponents]);

  useEffect(() => {
    if (recoveryRelationsLoading || recoverySavedRelations.length > 0 || latestRecoveryComponents.length === 0) return;

    const entriesByGrade = new Map<string, RecoveryExamEntry>();
    latestRecoveryComponents.forEach(row => {
      const grade = row.grade.trim() || 'Sem turma';
      const subject = row.componente.trim();
      if (!subject) return;
      const student = allStudents.find(item =>
        (row.studentId && item.id === row.studentId)
        || (row.enrollmentId && normalizeText(row.enrollmentId) === normalizeText(item.enrollment_id))
        || normalizeText(row.nomeAluno) === normalizeText(item.full_name)
      );
      if (!student) return;

      const entryKey = `${grade}::${normalizeText(subject)}`;
      const entry = entriesByGrade.get(entryKey) || {
        id: crypto.randomUUID(),
        grade,
        subject,
        teacher: '',
        examDate: '',
        studentIds: [],
      };
      if (!entry.studentIds.includes(student.id)) entry.studentIds.push(student.id);
      entriesByGrade.set(entryKey, entry);
    });

    const entries = [...entriesByGrade.values()].filter(entry => entry.studentIds.length > 0);
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    setRecoverySavedRelations([{
      id: recoveryFrequencyFallbackIdRef.current,
      title: 'Turmas recuperadas do boletim',
      entries,
      gradeNames: {},
      createdAt: now,
      updatedAt: now,
    }]);
  }, [allStudents, latestRecoveryComponents, recoveryRelationsLoading, recoverySavedRelations.length]);

  const recoverySubjects = useMemo(() =>
    [...new Set([
      ...latestRecoveryComponents.map(row => row.componente).filter(Boolean),
      ...recoverySavedRelations.flatMap(relation => relation.entries.map(entry => entry.subject.trim()).filter(Boolean)),
      ...recoveryCustomSubjects,
    ])]
      .sort((a, b) => a.localeCompare(b, 'pt-BR')),
  [latestRecoveryComponents, recoverySavedRelations, recoveryCustomSubjects]);

  const recoveryStudentGrades = useMemo(() =>
    [...new Set(allStudents.map(student => student.grade.trim() || 'Sem turma'))]
      .sort((a, b) => a.localeCompare(b, 'pt-BR')),
  [allStudents]);

  const addRecoveryExamEntry = () => {
    setRecoveryReportReady(false);
    setRecoveryExamEntries(previous => [...previous, {
      id: crypto.randomUUID(),
      grade: '',
      subject: '',
      teacher: '',
      examDate: '',
      studentIds: [],
    }]);
  };

  const updateRecoveryExamEntry = (entryId: string, updates: Partial<RecoveryExamEntry>) => {
    setRecoveryReportReady(false);
    setRecoveryExamEntries(previous => previous.map(entry =>
      entry.id === entryId ? { ...entry, ...updates } : entry
    ));
  };

  const addRecoveryCustomSubject = (entryId: string) => {
    const subject = recoveryNewSubject.trim();
    if (!subject) return;

    setRecoveryCustomSubjects(previous => {
      const next = [...new Set([
        ...previous,
        subject,
      ].filter(item => item.trim()))]
        .filter((item, index, subjects) =>
          subjects.findIndex(candidate => normalizeText(candidate) === normalizeText(item)) === index,
        )
        .sort((a, b) => a.localeCompare(b, 'pt-BR'));

      void supabase.auth.getUser().then(({ data }) => {
        const userId = data.user?.id || 'anonymous';
        localStorage.setItem(`ceti-recovery-custom-subjects-${userId}`, JSON.stringify(next));
      });

      return next;
    });
    updateRecoveryExamEntry(entryId, { subject });
    setRecoveryAddingSubjectEntryId(null);
    setRecoveryNewSubject('');
  };

  const persistRecoveryRelation = async (relation: SavedRecoveryRelation) => {
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user) {
      setRecoveryRelationsError(`Não foi possível identificar o usuário para salvar a relação${authError ? `: ${authError.message}` : '.'}`);
      return false;
    }

    const { error } = await supabase.from('recovery_exam_relations').upsert({
      id: relation.id,
      title: relation.title,
      entries: relation.entries,
      grade_names: relation.gradeNames,
      created_by: authData.user.id,
      created_at: relation.createdAt,
      updated_at: relation.updatedAt,
    }, { onConflict: 'id' });
    if (error) {
      setRecoveryRelationsError(`Não foi possível salvar a relação no banco de dados. Execute supabase_recovery_exam_relations_migration.sql no Supabase. Detalhe: ${error.message}`);
      return false;
    }

    setRecoverySavedRelations(previous => [
      relation,
      ...previous.filter(item => item.id !== relation.id),
    ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    setRecoveryRelationsError('');
    return true;
  };

  const handleSaveRecoveryRelation = async (saveAsNew = false) => {
    const title = recoveryRelationTitle.trim();
    if (!title) {
      setRecoveryRelationsMessage('');
      setRecoveryRelationsError('Informe um nome para esta relação antes de salvar.');
      return;
    }
    if (!recoveryExamEntriesComplete) {
      setRecoveryRelationsMessage('');
      setRecoveryRelationsError('Complete todas as provas e selecione ao menos um aluno em cada uma antes de salvar.');
      return;
    }

    setRecoveryRelationsSaving(true);
    setRecoveryRelationsError('');
    setRecoveryRelationsMessage('');
    const now = new Date().toISOString();
    const existing = !saveAsNew
      ? recoverySavedRelations.find(relation => relation.id === recoveryCurrentRelationId)
      : undefined;
    const savedRelation: SavedRecoveryRelation = {
      id: existing?.id || crypto.randomUUID(),
      title,
      entries: recoveryExamEntries,
      gradeNames: recoveryGradeNames,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    if (await persistRecoveryRelation(savedRelation)) {
      setRecoveryCurrentRelationId(savedRelation.id);
      setRecoveryRelationsMessage(`Relação “${title}” salva. Você poderá abri-la e continuar editando depois.`);
    }
    setRecoveryRelationsSaving(false);
  };

  const handleOpenSavedRecoveryRelation = (relation: SavedRecoveryRelation) => {
    setRecoveryCurrentRelationId(relation.id);
    setRecoveryRelationTitle(relation.title);
    setRecoveryExamEntries(relation.entries);
    setRecoveryGradeNames(relation.gradeNames || {});
    setRecoveryStudentSearchByEntry({});
    setRecoveryReportReady(false);
    setRecoveryRelationsError('');
    setRecoveryRelationsMessage(`Relação “${relation.title}” aberta para edição.`);
  };

  const handlePrintSavedRecoveryRelations = (relations: SavedRecoveryRelation[]) => {
    if (relations.length === 0) return;
    setRecoveryReportReady(false);
    setRecoveryPrintRelations(relations);
  };

  const handleDeleteSavedRecoveryRelation = async (relation: SavedRecoveryRelation) => {
    if (!window.confirm(`Excluir a relação salva “${relation.title}”?`)) return;
    setRecoveryRelationsSaving(true);
    setRecoveryRelationsError('');
    setRecoveryRelationsMessage('');
    const { error } = await supabase
      .from('recovery_exam_relations')
      .delete()
      .eq('id', relation.id);
    if (error) {
      setRecoveryRelationsError(`Não foi possível excluir a relação do banco de dados. Detalhe: ${error.message}`);
    } else {
      setRecoverySavedRelations(previous => previous.filter(item => item.id !== relation.id));
      if (recoveryCurrentRelationId === relation.id) setRecoveryCurrentRelationId(null);
      setRecoverySelectedSavedRelationIds(previous => previous.filter(id => id !== relation.id));
      setRecoveryRelationsMessage(`Relação “${relation.title}” excluída.`);
    }
    setRecoveryRelationsSaving(false);
  };

  const recoverySavedRelationsByGrade = useMemo(() => {
    const groups = new Map<string, SavedRecoveryGradeGroup>();
    recoverySavedRelations.forEach(relation => {
      const entriesByGrade = new Map<string, RecoveryExamEntry[]>();
      relation.entries.forEach(entry => {
        const grade = entry.grade.trim() || 'Sem turma';
        entriesByGrade.set(grade, [...(entriesByGrade.get(grade) || []), entry]);
      });

      entriesByGrade.forEach((entries, grade) => {
        const group = groups.get(grade) || {
          grade,
          displayGrade: relation.gradeNames[grade]?.trim() || grade,
          relations: [],
          relationCount: 0,
          examCount: 0,
        };
        group.relations.push({
          relation,
          entries,
          studentCount: new Set(entries.flatMap(entry => entry.studentIds)).size,
        });
        group.relationCount += 1;
        group.examCount += entries.length;
        groups.set(grade, group);
      });
    });

    return [...groups.values()]
      .map(group => ({
        ...group,
        relations: group.relations.sort((a, b) => b.relation.updatedAt.localeCompare(a.relation.updatedAt)),
      }))
      .sort((a, b) => a.displayGrade.localeCompare(b.displayGrade, 'pt-BR'));
  }, [recoverySavedRelations]);

  const visibleRecoverySavedGrades = useMemo(() => {
    const search = normalizeText(recoverySavedSearch);
    if (!search) return recoverySavedRelationsByGrade;

    return recoverySavedRelationsByGrade.flatMap(group => {
      const gradeMatches = normalizeText(group.displayGrade).includes(search);
      const relations = group.relations.filter(({ relation, entries }) => {
        const relationContent = [
          relation.title,
          ...entries.flatMap(entry => [entry.subject, entry.teacher, entry.examDate]),
          ...entries.flatMap(entry => allStudents
            .filter(student => entry.studentIds.includes(student.id))
            .flatMap(student => [student.full_name, student.enrollment_id])),
        ];
        return gradeMatches || relationContent.some(value => normalizeText(value).includes(search));
      });
      if (relations.length === 0) return [];
      return [{
        ...group,
        relations,
        relationCount: relations.length,
        examCount: relations.reduce((count, item) => count + item.entries.length, 0),
      }];
    });
  }, [allStudents, recoverySavedRelationsByGrade, recoverySavedSearch]);

  const recoveryReportRows = useMemo(() => {
    const rows: Array<{
      studentId: string;
      enrollmentId: string;
      matricula: string;
      nomeAluno: string;
      grade: string;
      componente: string;
      examDate: string;
      teacher: string;
    }> = [];
    recoveryExamEntries.forEach(entry => {
      const subject = entry.subject.trim();
      const teacher = entry.teacher.trim();
      const grade = entry.grade.trim() || 'Sem turma';
      if (!subject || !teacher || !entry.examDate || entry.studentIds.length === 0) return;
      const gradeName = recoveryGradeNames[grade]?.trim() || grade;
      allStudents
        .filter(student =>
          entry.studentIds.includes(student.id)
          && (student.grade.trim() || 'Sem turma') === grade
        )
        .forEach(student => rows.push({
          studentId: student.id,
          enrollmentId: student.enrollment_id,
          matricula: student.enrollment_id,
          nomeAluno: student.full_name,
          grade: gradeName,
          componente: subject,
          examDate: entry.examDate,
          teacher,
        }));
    });
    return rows.sort((a, b) =>
      a.grade.localeCompare(b.grade, 'pt-BR')
      || a.componente.localeCompare(b.componente, 'pt-BR')
      || a.examDate.localeCompare(b.examDate)
      || a.nomeAluno.localeCompare(b.nomeAluno, 'pt-BR')
    );
  }, [
    allStudents,
    recoveryExamEntries,
    recoveryGradeNames,
  ]);

  const recoveryExamEntriesComplete = recoveryExamEntries.length > 0
    && recoveryExamEntries.every(entry =>
      Boolean(entry.grade)
      && Boolean(entry.subject.trim())
      && Boolean(entry.teacher.trim())
      && Boolean(entry.examDate)
      && entry.studentIds.length > 0
    );

  const recoveryReportStudents = useMemo(() => {
    return [...new Set(recoveryReportRows.map(row => row.studentId))];
  }, [recoveryReportRows]);

  const recoveryReportGroups = useMemo(() => {
    const groups = new Map<string, {
      grade: string;
      rows: Array<{
        studentId: string;
        enrollmentId: string;
        name: string;
        subject: string;
        teacher: string;
        examDate: string;
      }>;
    }>();

    recoveryReportRows.forEach(row => {
      const gradeName = row.grade.trim() || 'Sem turma';
      const group = groups.get(gradeName) || { grade: gradeName, rows: [] };
      const reportRow = {
        studentId: row.studentId,
        enrollmentId: row.matricula,
        name: row.nomeAluno,
        subject: row.componente,
        teacher: row.teacher,
        examDate: row.examDate,
      };
      const duplicate = group.rows.some(existing =>
        existing.studentId === reportRow.studentId
        && normalizeText(existing.subject) === normalizeText(reportRow.subject)
        && normalizeText(existing.teacher) === normalizeText(reportRow.teacher)
        && existing.examDate === reportRow.examDate
      );
      if (!duplicate) {
        group.rows.push(reportRow);
      }
      groups.set(gradeName, group);
    });

    return [...groups.values()]
      .map(group => ({
        ...group,
        rows: group.rows.sort((a, b) =>
          a.name.localeCompare(b.name, 'pt-BR')
          || a.subject.localeCompare(b.subject, 'pt-BR')
          || a.examDate.localeCompare(b.examDate)
        ),
      }))
      .sort((a, b) => a.grade.localeCompare(b.grade, 'pt-BR'));
  }, [recoveryReportRows]);

  // ── Filtered Data (Planilha) ─────────────────────────────────────────────────
  const allGrades = useMemo(() => {
    const set = new Set([...allStudents.map(s => s.grade), ...guestStudents.map(s => s.grade)].filter(Boolean));
    return Array.from(set).sort();
  }, [allStudents, guestStudents]);

  const frequencyGrades = useMemo(() => {
    const grades = new Set([
      ...allGrades,
      ...frequencyImportBatches.map(batch => batch.grade || ''),
      ...frequencyBulletinRows.map(row => row.grade),
    ].filter(Boolean));
    return Array.from(grades).sort();
  }, [allGrades, frequencyImportBatches, frequencyBulletinRows]);

  const planilhaStudents = useMemo(() => {
    const search = planilhaSearch.trim().toLowerCase();
    const registeredStudents = search
      ? allStudents
      : planilhaGrade ? allStudents.filter(s => s.grade === planilhaGrade) : [];
    const guestStudentsForDiary = guestStudents
      .filter(s => search || !planilhaGrade || s.grade === planilhaGrade)
      .map(s => ({ id: s.id, full_name: s.full_name, enrollment_id: 'Avulso', grade: s.grade, photo_url: '' }));
    const students = [...registeredStudents, ...guestStudentsForDiary];
    if (!search) return students;
    return students.filter(student => student.full_name.toLowerCase().includes(search) || student.enrollment_id.toLowerCase().includes(search));
  }, [allStudents, guestStudents, planilhaGrade, planilhaSearch]);

  useEffect(() => {
    if (allGrades.length > 0 && !planilhaGrade) {
      setPlanilhaGrade(allGrades[0]);
    }
  }, [allGrades, planilhaGrade]);

  // ── Actions ─────────────────────────────────────────────────────────────────
  const getStudentInitials = (fullName?: string) => {
    if (!fullName) return '?';

    const names = fullName.trim().split(/\s+/).filter(Boolean);
    if (names.length === 1) return names[0].slice(0, 2).toUpperCase();

    return `${names[0][0]}${names[names.length - 1][0]}`.toUpperCase();
  };

  const handleFrequencyBulletinImport = async (file: File) => {
    setFrequencyImportError('');
    setFrequencyImportMessage('');
    setFrequencyPendingComponents([]);
    setRecoveryReportReady(false);
    const extension = file.type === 'application/pdf' ? 'pdf' : file.name.split('.').pop()?.toLowerCase();
    const isPdf = extension === 'pdf';
    setFrequencyImportProcessing(isPdf);
    setFrequencyImportProgress({ current: 0, total: 0 });

    const processRows = (rows: Record<string, any>[]) => {
      const nonEmptyRows = rows.filter(row => Object.values(row || {}).some(value => String(value ?? '').trim() !== ''));
      const parsed = rows.map(row => {
        const enrollmentId = String(getRowValue(row, ['Matrícula', 'Matricula', 'RM', 'Matrícula (RM)', 'RM Aluno', 'MATRICULA']) || '').trim();
        const studentName = String(getRowValue(row, ['Aluno', 'Nome', 'Nome Completo', 'Nome do Aluno', 'ALUNO', 'NOME']) || '').trim();
        const grade = String(getRowValue(row, ['Turma', 'Série/Turma', 'Serie/Turma', 'Grade', 'Curso']) || '').trim();
        const frequencyValue = getRowValue(row, ['Frequência', 'Frequencia', '% Frequência', '% Frequencia', 'Percentual de Frequência', 'Percentual']);
        const absencesValue = getRowValue(row, ['Faltas', 'Total de Faltas', 'Nº de Faltas', 'Ausências', 'Ausencias']);
        const schoolDaysValue = getRowValue(row, ['Dias Letivos', 'Dias letivos', 'Total de Dias', 'Dias']);

        const matched = allStudents.find(student =>
          (enrollmentId && normalizeText(enrollmentId) === normalizeText(student.enrollment_id)) ||
          (studentName && normalizeText(studentName) === normalizeText(student.full_name))
        );

        let frequency = Number.NaN;
        if (frequencyValue !== '') {
          const parsedPercent = String(frequencyValue).replace('%', '').replace(',', '.').trim();
          const numericPercent = Number(parsedPercent);
          if (Number.isFinite(numericPercent)) frequency = numericPercent > 1 && numericPercent <= 100 ? numericPercent : numericPercent * 100;
        }

        const absences = Number(String(absencesValue ?? '').replace(',', '.')) || 0;
        const schoolDays = Number(String(schoolDaysValue ?? '').replace(',', '.')) || (frequencySchoolDays || 0);
        if (!Number.isFinite(frequency) && schoolDays > 0) {
          frequency = Math.max(0, ((schoolDays - absences) / schoolDays) * 100);
        }

        if (!matched && !studentName) return null;
        if (!Number.isFinite(frequency)) return null;

        return {
          studentId: matched?.id || null,
          enrollmentId: enrollmentId || matched?.enrollment_id || '',
          studentName: studentName || matched?.full_name || '',
          grade: grade || matched?.grade || (frequencyGrade !== 'ALL' ? frequencyGrade : ''),
          schoolDays,
          absences,
          frequency: Math.min(100, Math.max(0, frequency)),
          source: 'BOLETIM',
        } as FrequencyBulletinRow;
      }).filter((row): row is FrequencyBulletinRow => row !== null);

      if (parsed.length === 0) {
        setFrequencyImportError('Nenhuma linha válida foi encontrada. Use colunas Aluno/Matrícula e Frequência ou Faltas/Dias Letivos.');
        return;
      }
      setFrequencyBulletinRows(parsed);
      setSelectedFrequencyImportId('');
      setFrequencyUploadFileName(file.name);
      const skippedRows = Math.max(0, nonEmptyRows.length - parsed.length);
      setFrequencyImportMessage(`${parsed.length} estudante(s) identificado(s)${skippedRows ? `; ${skippedRows} linha(s) ignorada(s), confira o boletim` : ''}. Salve o boletim para compartilhar com a equipe.`);
    };

    try {
      if (extension === 'pdf') {
        const extracted = await extractSigeducPdf(file, (current, total) => {
          setFrequencyImportProgress({ current, total });
        });
        if (extracted.length === 0) {
          setFrequencyImportError('Nenhum boletim SIGEduc foi reconhecido neste PDF. Verifique se o arquivo contém texto selecionável e está no formato de boletim esperado.');
          return;
        }

        const extractedComponents = extracted.flatMap(({ student, components }) => {
          const matchedStudent = allStudents.find(item =>
            (student.matricula && normalizeText(student.matricula) === normalizeText(item.enrollment_id)) ||
            (student.nome && normalizeText(student.nome) === normalizeText(item.full_name))
          );
          return components.map(component => ({
            ...component,
            studentId: matchedStudent?.id || null,
            grade: student.turma || matchedStudent?.grade || '',
            importId: '',
            createdAt: '',
          }));
        });
        setFrequencyPendingComponents(extractedComponents);

        processRows(extracted.map(({ student }) => ({
          'Matrícula': student.matricula,
          'Aluno': student.nome,
          'Turma': student.turma,
          'Frequência': student.frequencia ?? '',
          'Faltas': student.faltasGlobais ?? '',
          'Dias Letivos': student.diasLetivos ?? '',
        })));
        return;
      }

      if (extension === 'csv') {
        Papa.parse(file, {
          header: true,
          skipEmptyLines: true,
          complete: results => processRows(results.data as Record<string, any>[]),
          error: error => setFrequencyImportError(`Erro ao ler CSV: ${error.message}`),
        });
        return;
      }

      if (extension === 'xlsx' || extension === 'xls') {
        const buffer = await file.arrayBuffer();
        const workbook = XLSX.read(buffer, { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        const rows: any[][] = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '' });
        if (rows.length < 2) {
          setFrequencyImportError('A planilha precisa ter um cabeçalho e pelo menos uma linha de alunos.');
          return;
        }
        const headers = rows[0].map(header => String(header ?? '').trim());
        processRows(rows.slice(1).filter(row => row.some(cell => String(cell ?? '').trim())).map(row => {
          const mapped: Record<string, any> = {};
          headers.forEach((header, index) => { mapped[header] = row[index] ?? ''; });
          return mapped;
        }));
        return;
      }

      setFrequencyImportError('Formato não suportado. Envie um boletim SIGEduc em PDF ou uma planilha CSV, XLS ou XLSX.');
    } catch (error: any) {
      setFrequencyImportError(`Erro ao importar boletim: ${error.message}`);
    } finally {
      if (isPdf) setFrequencyImportProcessing(false);
    }
  };

  const handleSaveFrequencyBulletin = async () => {
    if (!frequencyBulletinRows.length || !frequencyUploadFileName) {
      setFrequencyImportError('Importe um boletim antes de salvar.');
      return;
    }
    if (!frequencyStartDate || !frequencyEndDate || frequencyStartDate > frequencyEndDate) {
      setFrequencyImportError('Informe um período válido para este boletim.');
      return;
    }

    setFrequencySaving(true);
    setFrequencyImportError('');
    setFrequencyImportMessage('');

    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user) {
      setFrequencyImportError(`Não foi possível identificar o usuário conectado: ${authError?.message || 'sessão expirada'}`);
      setFrequencySaving(false);
      return;
    }

    const batchId = crypto.randomUUID();
    const distinctGrades = [...new Set(frequencyBulletinRows.map(row => row.grade).filter(Boolean))];
    const batchGrade = frequencyGrade !== 'ALL'
      ? frequencyGrade
      : distinctGrades.length === 1 ? distinctGrades[0] : null;
    const batch: FrequencyImportBatch = {
      id: batchId,
      period_start_date: frequencyStartDate,
      period_end_date: frequencyEndDate,
      grade: batchGrade,
      file_name: frequencyUploadFileName,
      created_at: new Date().toISOString(),
    };

    const { error: batchError } = await supabase.from('student_frequency_imports').insert({
      ...batch,
      created_by: authData.user.id,
    });
    if (batchError) {
      setFrequencyImportError(`Não foi possível salvar o boletim compartilhado. Confirme se a migração do painel foi aplicada no Supabase. Detalhe: ${batchError.message}`);
      setFrequencySaving(false);
      return;
    }

    const recordsToSave = frequencyBulletinRows.map(row => ({
      import_id: batchId,
      student_id: row.studentId,
      enrollment_id: row.enrollmentId,
      student_name: row.studentName,
      grade: row.grade || batchGrade || '',
      school_days: Math.max(0, Math.round(row.schoolDays)),
      absence_count: Math.max(0, Math.round(row.absences)),
      frequency: Number(row.frequency?.toFixed(2)),
    }));
    const { error: recordsError } = await supabase.from('student_frequency_records').insert(recordsToSave);
    if (recordsError) {
      const { error: rollbackError } = await supabase.from('student_frequency_imports').delete().eq('id', batchId);
      const rollbackMessage = rollbackError ? ` A limpeza do lote também falhou: ${rollbackError.message}` : '';
      setFrequencyImportError(`Não foi possível salvar os estudantes do boletim: ${recordsError.message}.${rollbackMessage}`);
      setFrequencySaving(false);
      return;
    }

    const componentsToSave = frequencyPendingComponents.map(component => ({
      import_id: batchId,
      student_id: component.studentId,
      enrollment_id: component.matricula,
      student_name: component.nomeAluno,
      grade: component.grade || batchGrade || '',
      component_name: component.componente,
      unit1: component.unidade1,
      unit2: component.unidade2,
      unit3: component.unidade3,
      final_recovery: component.recuperacaoFinal,
      final_average: component.mediaFinal,
      absence_count: component.faltas,
      component_status: component.situacaoComponente,
      created_at: batch.created_at,
    }));

    if (componentsToSave.length > 0) {
      const { error: componentsError } = await supabase
        .from('student_frequency_components')
        .insert(componentsToSave);
      if (componentsError) {
        const { error: rollbackError } = await supabase.from('student_frequency_imports').delete().eq('id', batchId);
        const rollbackMessage = rollbackError ? ` A limpeza do lote também falhou: ${rollbackError.message}` : '';
        setFrequencyImportError(`Não foi possível salvar as notas por matéria. Aplique a migração supabase_frequency_recovery_migration.sql no Supabase. Detalhe: ${componentsError.message}.${rollbackMessage}`);
        setFrequencySaving(false);
        return;
      }
    }

    setFrequencyImportBatches(previous => [batch, ...previous]);
    setSelectedFrequencyImportId(batchId);
    setFrequencyBulletinRows(rows => rows.map(row => ({ ...row, grade: row.grade || batchGrade || '', source: 'BOLETIM' })));
    setFrequencyRecoveryComponents(previous => [
      ...frequencyPendingComponents.map(component => ({
        ...component,
        grade: component.grade || batchGrade || '',
        importId: batchId,
        createdAt: batch.created_at,
      })),
      ...previous,
    ]);
    setFrequencyPendingComponents([]);
    setFrequencyImportMessage(
      frequencyPendingComponents.length > 0
        ? 'Boletim, frequência e notas por matéria salvos. Os dados já estão disponíveis para o relatório de recuperação.'
        : 'Boletim salvo no histórico compartilhado; a equipe autorizada já pode consultá-lo.'
    );
    await handleRefreshFrequencyHistory();
    setFrequencySaving(false);
  };

  const handleSelectFrequencyImport = async (importId: string) => {
    setSelectedFrequencyImportId(importId);
    setFrequencyImportError('');
    setFrequencyImportMessage('');
    if (!importId) {
      setFrequencyUploadFileName('');
      setFrequencyGrade('ALL');
      setFrequencyBulletinRows([]);
      await handleRefreshFrequencyHistory();
      return;
    }

    const batch = frequencyImportBatches.find(item => item.id === importId);
    if (!batch) {
      setFrequencyImportError('O boletim selecionado não está disponível no histórico.');
      return;
    }

    setFrequencyHistoryLoading(true);
    setFrequencyBulletinRows([]);
    const { data, error } = await supabase
      .from('student_frequency_records')
      .select('student_id, enrollment_id, student_name, grade, school_days, absence_count, frequency')
      .eq('import_id', importId);
    if (error) {
      setFrequencyImportError(`Não foi possível carregar o boletim selecionado: ${error.message}`);
      setFrequencyHistoryLoading(false);
      return;
    }

    setFrequencyStartDate(batch.period_start_date);
    setFrequencyEndDate(batch.period_end_date);
    if (batch.grade) setFrequencyGrade(batch.grade);
    setFrequencyUploadFileName(batch.file_name);
    setFrequencyBulletinRows(((data || []) as FrequencyStoredRecord[]).map(record => ({
      studentId: record.student_id,
      enrollmentId: record.enrollment_id,
      studentName: record.student_name,
      grade: record.grade,
      schoolDays: record.school_days,
      absences: record.absence_count,
      frequency: Number(record.frequency),
      source: 'BOLETIM',
    })));
    setFrequencyHistoryLoading(false);
  };

  const handleRefreshFrequencyHistory = async () => {
    setFrequencyHistoryLoading(true);
    setFrequencyImportError('');
    try {
      const history = await loadSavedFrequencyHistory();
      const batches = history.batches.slice(0, 100);
      setFrequencyImportBatches(batches);
      setAllSavedFrequencyBulletinRows(history.rows);

      if (batches.length === 0) {
        setFrequencyBulletinRows([]);
        setFrequencyRecoveryComponents([]);
      } else {
        const { data: componentRecords, error: componentError } = await supabase
          .from('student_frequency_components')
          .select('import_id, student_id, enrollment_id, student_name, grade, component_name, unit1, unit2, unit3, final_recovery, final_average, absence_count, component_status, created_at')
          .in('import_id', batches.map(batch => batch.id))
          .order('created_at', { ascending: false });

        if (!componentError) {
          setFrequencyRecoveryComponents(((componentRecords || []) as FrequencyStoredComponent[]).map(record => ({
            studentId: record.student_id,
            matricula: record.enrollment_id,
            enrollmentId: record.enrollment_id,
            nomeAluno: record.student_name,
            grade: record.grade,
            componente: record.component_name,
            unidade1: record.unit1,
            unidade2: record.unit2,
            unidade3: record.unit3,
            recuperacaoFinal: record.final_recovery,
            mediaFinal: record.final_average,
            faltas: record.absence_count,
            situacaoComponente: record.component_status,
            importId: record.import_id,
            createdAt: record.created_at,
          })) as FrequencyRecoveryComponent[]);
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setFrequencyImportError(`Não foi possível atualizar o histórico compartilhado: ${detail}`);
    }
    setFrequencyHistoryLoading(false);
  };

  const downloadFrequencyTemplate = () => {
    const worksheet = XLSX.utils.json_to_sheet([
      { Matrícula: '12345', Aluno: 'Nome do aluno', Turma: '1º Ano A', Faltas: 8, 'Dias Letivos': 100 },
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Boletim');
    XLSX.writeFile(workbook, 'modelo-frequencia-turma.xlsx');
  };

  const handleToggleSigeduc = async (id: string, currentStatus: boolean) => {
    const { error } = await supabase
      .from('student_absences')
      .update({ sigeduc_synced: !currentStatus })
      .eq('id', id);
    if (error) alert('Erro ao atualizar status: ' + error.message);
    else fetchPendingSigeducTotal();
  };

  const handleToggleIntermittent = async (record: AbsenceRecord) => {
    if (!record.is_intermittent) return;
    const nextActive = record.is_intermittent_active === false;
    const action = nextActive ? 'reativar' : 'dar baixa';
    if (!window.confirm(`Deseja ${action} este acompanhamento intermitente?`)) return;

    let query = supabase.from('student_absences').update({ is_intermittent_active: nextActive });
    query = record.intermittent_group_id
      ? query.eq('intermittent_group_id', record.intermittent_group_id)
      : query.eq('id', record.id);
    const { error } = await query;
    if (error) {
      alert('Erro ao atualizar o acompanhamento intermitente: ' + error.message);
      return;
    }
    fetchAbsences();
  };

  const handleBatchSyncSigeduc = async () => {
    const pendentes = filteredAbsences.filter(a => !a.sigeduc_synced).map(a => a.id);
    if (pendentes.length === 0) return alert('Nenhum pendente selecionado.');
    if (!window.confirm(`Deseja marcar ${pendentes.length} registros como baixados no Sigeduc?`)) return;
    const { error } = await supabase.from('student_absences').update({ sigeduc_synced: true }).in('id', pendentes);
    if (error) alert('Erro ao atualizar em lote: ' + error.message);
    else {
      await fetchPendingSigeducTotal();
      alert('Registros sincronizados com sucesso!');
    }
  };

  const handleDelete = async (id: string, studentName: string) => {
    if (!window.confirm(`Excluir registro de "${studentName}"? Esta ação não pode ser desfeita.`)) return;

    recentlyDeletedIdsRef.current.add(id);
    setAbsences(prev => prev.filter(a => a.id !== id));

    const { error } = await supabase.from('student_absences').delete().eq('id', id);
    if (error) {
      recentlyDeletedIdsRef.current.delete(id);
      alert('Erro ao excluir: ' + error.message);
      fetchAbsences();
    } else {
      alert('Registro excluído com sucesso.');
      window.setTimeout(() => recentlyDeletedIdsRef.current.delete(id), 2000);
    }
  };

  // ── Inline Editing ──────────────────────────────────────────────────────────
  const startEditing = (record: AbsenceRecord) => {
    setEditingRowId(record.id);
    setEditDraft({ type: record.type, reason: record.reason || '' });
  };

  const saveEditing = async (id: string) => {
    const { error } = await supabase
      .from('student_absences')
      .update({ type: editDraft.type, reason: editDraft.reason || null })
      .eq('id', id);
    
    if (error) {
      alert('Erro ao salvar: ' + error.message);
    } else {
      setEditingRowId(null);
      // Update local state to avoid refetch wait
      setAbsences(prev => prev.map(a => a.id === id ? { ...a, type: editDraft.type, reason: editDraft.reason || null } : a));
    }
  };

  // ── WhatsApp Notificator ────────────────────────────────────────────────────
  const generateWhatsAppMessage = (studentName: string) => {
    const text = `Olá, somos a coordenação da escola. Notamos ausências recentes do(a) aluno(a) *${studentName}* e gostaríamos de alinhar com os responsáveis para garantir o acompanhamento pedagógico. Por favor, entre em contato conosco.`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
  };

  const handleExportCSV = () => {
    const headers = ['Data', 'Aluno', 'Matrícula', 'Turma', 'Tipo', 'Motivo', 'Status Sigeduc'];
    const rows = filteredAbsences.map(a => [
      `"${format(parseISO(a.date), 'dd/MM/yyyy')}"`,
      `"${a.students?.full_name || ''}"`,
      `"${a.students?.enrollment_id || ''}"`,
      `"${a.students?.grade || ''}"`,
      `"${a.type === 'FALTA_JUSTIFICADA' ? 'Falta Justificada' : 'Abono'}"`,
      `"${a.reason || ''}"`,
      `"${a.sigeduc_synced ? 'Baixado' : 'Pendente'}"`,
    ]);

    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    const blob = new Blob(['\ufeff' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `Faltas_Abonos_${startDate}_a_${endDate}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleExportPDF = async () => {
    await exportElementToPDF(
      dashboardRef.current,
      `Relatorio_Faltas_${startDate}_a_${endDate}`,
      'Relatório Gerencial de Faltas e Abonos'
    );
  };

  const handleExportReportPDF = async () => {
    await exportElementToPDF(
      reportRef.current,
      `Relatorio_Detalhado_${startDate}_a_${endDate}`,
      'Relatório de Faltas e Abonos'
    );
  };

  // ── Planilha Actions ────────────────────────────────────────────────────────
  const getDraft = (id: string): DraftRecord | undefined => draftRecords[id];

  const handleDraftTypeChange = (studentId: string, typeStr: string) => {
    if (!typeStr) {
      setDraftRecords(prev => {
        const newDrafts = { ...prev };
        delete newDrafts[studentId];
        return newDrafts;
      });
      return;
    }
    const type = typeStr as 'FALTA_JUSTIFICADA' | 'ABONO';
    setDraftRecords(prev => ({
      ...prev,
      [studentId]: { type, isIntermittent: prev[studentId]?.isIntermittent || false, reason: prev[studentId]?.reason || '', authorizedBy: prev[studentId]?.authorizedBy || '' }
    }));
  };

  const handleDraftIntermittentChange = (studentId: string, value: string) => {
    if (!draftRecords[studentId]) return;
    setDraftRecords(prev => ({
      ...prev,
      [studentId]: { ...prev[studentId], isIntermittent: value === 'INTERMITENTE' }
    }));
  };

  const handleDraftReasonChange = (studentId: string, reason: string) => {
    setDraftRecords(prev => prev[studentId] ? { ...prev, [studentId]: { ...prev[studentId], reason } } : prev);
  };

  const handleDraftAuthorizedByChange = (studentId: string, authorizedBy: string) => {
    setDraftRecords(prev => prev[studentId] ? { ...prev, [studentId]: { ...prev[studentId], authorizedBy } } : prev);
  };

  const handleBatchSavePlanilha = async () => {
    const keys = Object.keys(draftRecords);
    if (keys.length === 0) return alert('Nenhuma falta ou abono marcado para salvar.');
    if (!planilhaStartDate || !planilhaEndDate || planilhaEndDate < planilhaStartDate) {
      return alert('Informe um intervalo válido: a data final deve ser igual ou posterior à inicial.');
    }

    setIsSavingPlanilha(true);
    const { data: userData } = await supabase.auth.getUser();
    const dates = [];
    let currentDate = parseISO(planilhaStartDate);
    const lastDate = parseISO(planilhaEndDate);
    while (currentDate <= lastDate) {
      dates.push(format(currentDate, 'yyyy-MM-dd'));
      currentDate = addDays(currentDate, 1);
    }

    const registeredStudentIds = keys.filter(studentId => !guestStudents.some(student => student.id === studentId));
    const registeredGuestIds = keys.filter(studentId => guestStudents.some(student => student.id === studentId));
    const { data: existingRecords, error: existingRecordsError } = await supabase
      .from('student_absences')
      .select('student_id, guest_student_id, type, date')
      .or([
        registeredStudentIds.length ? `student_id.in.(${registeredStudentIds.join(',')})` : '',
        registeredGuestIds.length ? `guest_student_id.in.(${registeredGuestIds.join(',')})` : ''
      ].filter(Boolean).join(','))
      .gte('date', planilhaStartDate)
      .lte('date', planilhaEndDate);

    if (existingRecordsError) {
      alert('Não foi possível verificar registros já lançados: ' + existingRecordsError.message);
      setIsSavingPlanilha(false);
      return;
    }

    const existingKeys = new Set((existingRecords || []).map(record =>
      `${record.student_id || record.guest_student_id}|${record.type}|${record.date}`
    ));

    const recordsToInsert = keys
      .filter(studentId => !guestStudents.some(student => student.id === studentId))
      .flatMap(studentId => dates.map(date => {
        const data = draftRecords[studentId];
        let finalReason = data.reason;
        if (data.authorizedBy && data.authorizedBy.trim()) {
          finalReason = `[Autorizado por: ${data.authorizedBy.trim()}] ${data.reason}`.trim();
        }
        if (existingKeys.has(`${studentId}|${data.type}|${date}`)) return null;
        return {
          student_id: studentId,
          type: data.type,
          is_intermittent: data.isIntermittent,
          intermittent_group_id: data.isIntermittent ? crypto.randomUUID() : null,
          date,
          reason: finalReason || null,
          created_by: userData.user?.id
        };
      })).filter(Boolean);

    const intermittentGroups = new Map<string, string>();
    const getIntermittentGroupId = (studentId: string, isIntermittent: boolean) => {
      if (!isIntermittent) return null;
      if (!intermittentGroups.has(studentId)) intermittentGroups.set(studentId, crypto.randomUUID());
      return intermittentGroups.get(studentId);
    };

    const recordsToInsertWithGroups = recordsToInsert.map(record => ({
      ...record,
      intermittent_group_id: getIntermittentGroupId(record.student_id, record.is_intermittent)
    }));

    const guestRecordsToInsert = keys
      .filter(studentId => guestStudents.some(student => student.id === studentId))
      .flatMap(guestStudentId => dates.map(date => {
        const data = draftRecords[guestStudentId];
        let finalReason = data.reason;
        if (data.authorizedBy && data.authorizedBy.trim()) {
          finalReason = `[Autorizado por: ${data.authorizedBy.trim()}] ${data.reason}`.trim();
        }
        if (existingKeys.has(`${guestStudentId}|${data.type}|${date}`)) return null;
        return {
          guest_student_id: guestStudentId,
          type: data.type,
          is_intermittent: data.isIntermittent,
          intermittent_group_id: getIntermittentGroupId(guestStudentId, data.isIntermittent),
          date,
          reason: finalReason || null,
          created_by: userData.user?.id
        };
      })).filter(Boolean);

    const totalToInsert = recordsToInsert.length + guestRecordsToInsert.length;
    if (totalToInsert === 0) {
      alert('Todos os lançamentos selecionados já existem nesse intervalo.');
      setIsSavingPlanilha(false);
      return;
    }

    const [registeredResult, guestResult] = await Promise.all([
      recordsToInsertWithGroups.length ? supabase.from('student_absences').insert(recordsToInsertWithGroups) : Promise.resolve({ error: null }),
      guestRecordsToInsert.length ? supabase.from('student_absences').insert(guestRecordsToInsert) : Promise.resolve({ error: null }),
    ]);
    const error = registeredResult.error || guestResult.error;
    if (error) {
      const missingIntermittentColumn = error.code === 'PGRST204' || error.message?.includes("is_intermittent");
      alert(missingIntermittentColumn
        ? 'O banco ainda não foi atualizado para o status Intermitente. Execute o arquivo supabase_intermittent_absences_migration.sql no SQL Editor do Supabase e tente novamente.'
        : 'Erro ao salvar lançamentos: ' + error.message);
    } else {
      const skippedCount = keys.length * dates.length - totalToInsert;
      alert(`${totalToInsert} lançamento(s) salvo(s) com sucesso${skippedCount ? `; ${skippedCount} já existente(s) foram ignorado(s)` : ''}.`);
      setDraftRecords({});
      setEndDate(currentEndDate => currentEndDate < planilhaEndDate ? planilhaEndDate : currentEndDate);
      fetchAbsences();
      fetchPendingSigeducTotal();
    }
    setIsSavingPlanilha(false);
  };

  const draftFaltasCount = Object.values(draftRecords).filter(r => r.type === 'FALTA_JUSTIFICADA').length;
  const draftAbonosCount = Object.values(draftRecords).filter(r => r.type === 'ABONO').length;
  const draftTotalCount = Object.keys(draftRecords).length;
  const planilhaDaysCount = planilhaStartDate && planilhaEndDate && planilhaEndDate >= planilhaStartDate
    ? differenceInCalendarDays(parseISO(planilhaEndDate), parseISO(planilhaStartDate)) + 1
    : 0;

  // ── Import Actions (PapaParse) ─────────────────────────────────────────────
  const buildCanonicalRow = (row: any) => {
    const canonical: Record<string, string> = {};
    const entries = Object.entries(row || {});

    const aliases: Record<string, string[]> = {
      data: ['data', 'dia', 'datadafalta', 'dataderegistro', 'datadocadastro', 'dataausencia', 'datalancamento'],
      aluno: ['aluno', 'nome', 'nomecompleto', 'nomedoaluno', 'nomealuno', 'aluna', 'estudante'],
      matricula: ['matricula', 'rm', 'rmaluno', 'matricularm', 'matriculas'],
      curso: ['curso', 'turma', 'serie', 'clas', 'serieeturma', 'periodo'],
      tipo: ['tipo', 'tipoderegistro', 'status', 'motivo', 'abono', 'justificativa', 'faltajustificada'],
      motivo: ['motivo', 'justificativa', 'mensagemdadiracao', 'mensagem', 'observacao', 'descricao'],
      autorizadopor: ['autorizadopor', 'autorizado', 'responsavel', 'responsavelpor'],
      lancesigeduc: ['lancamentonosigeduc', 'lancamentonosigeduc', 'statussigeduc', 'sigeduc', 'baixasigeduc'],
      duracao: ['duracao', 'tempo', 'dias', 'periodo'],
    };

    for (const [rawKey, value] of entries) {
      const normalizedKey = normalizeText(rawKey).replace(/[^a-z0-9]/g, '');
      let matchedKey = '';

      for (const [canonicalKey, values] of Object.entries(aliases)) {
        if (values.some(v => normalizedKey === v || normalizedKey.includes(v) || v.includes(normalizedKey))) {
          matchedKey = canonicalKey;
          break;
        }
      }

      if (matchedKey && value !== undefined && value !== null && String(value).trim() !== '') {
        canonical[matchedKey] = String(value).trim();
      }
    }

    return canonical;
  };

  const getRowValue = (row: any, keys: string[]) => {
    const canonicalRow = buildCanonicalRow(row);
    const normalizedKeys = keys.map(k => normalizeText(k).replace(/[^a-z0-9]/g, ''));

    for (const [key, value] of Object.entries(canonicalRow)) {
      const normalizedKey = normalizeText(key).replace(/[^a-z0-9]/g, '');
      if (normalizedKeys.some(k => normalizedKey === k || normalizedKey.includes(k) || k.includes(normalizedKey))) {
        const trimmed = String(value ?? '').trim();
        if (trimmed !== '') return trimmed;
      }
    }

    for (const [rawKey, value] of Object.entries(row || {})) {
      const normalizedKey = normalizeText(rawKey).replace(/[^a-z0-9]/g, '');
      if (normalizedKeys.some(k => normalizedKey === k || normalizedKey.includes(k) || k.includes(normalizedKey))) {
        const trimmed = String(value ?? '').trim();
        if (trimmed !== '') return trimmed;
      }
    }

    for (const key of keys) {
      const value = row?.[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
    }
    return '';
  };

  const getDisplayRowValue = (row: any, keys: string[]) => {
    const value = getRowValue(row, keys);
    return value || '—';
  };

  const extractDateFromText = (value: string) => {
    const match = String(value || '').match(/\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/g);
    if (!match) return '';

    const candidate = match[0];
    const normalized = candidate.replace(/\./g, '/');
    const parts = normalized.split(/[\/\-]/);

    if (parts.length === 3) {
      const last = parts[2];
      const year = last.length === 2 ? `20${last}` : last;
      const month = parts[1].padStart(2, '0');
      const day = parts[0].padStart(2, '0');
      const iso = `${year}-${month}-${day}`;
      return isNaN(Date.parse(iso)) ? '' : iso;
    }

    return '';
  };

  const extractStudentNameFromText = (value: string) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';

    const regexes = [
      /(?:A|O) (?:aluna|aluno|estudante) ([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\.\- ]+?)(?:,| do | da | de |\.|\s+\|)/i,
      /(?:A|O) aluna ([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\.\- ]+?)(?:,| do | da | de |\.|\s+\|)/i,
      /(?:A|O) aluno ([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\.\- ]+?)(?:,| do | da | de |\.|\s+\|)/i,
      /(?:A|O) estudante ([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\.\- ]+?)(?:,| do | da | de |\.|\s+\|)/i,
      /(?:estudante|aluno|aluna) ([A-ZÀ-Ÿ][A-Za-zÀ-ÿ\.\- ]+?)(?:,| do | da | de |\.|\s+\|)/i,
      /([A-ZÀ-Ÿ][a-zà-ÿA-ZÀ-Ÿ\.\- ]{3,})\s*,\s*(?:do|da|de)\s*(?:1|2|3|4|5|6|7|8|9|10|11|12|Etapa|º|°)/i
    ];

    for (const regex of regexes) {
      const match = text.match(regex);
      if (match && match[1]) return match[1].replace(/\s+/g, ' ').trim();
    }

    const words = text.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      const maybeName = words.slice(0, Math.min(8, words.length)).join(' ');
      if (/^[A-ZÀ-Ÿ]/.test(maybeName) && !/[0-9]/.test(maybeName)) return maybeName;
    }

    return '';
  };

  const parseImportDate = (row: any) => {
    const dateKeys = ['Data', 'Dia', 'Data da Falta', 'Data do Registro', 'DATA', 'Data do Lançamento', 'Data da Ausência', 'Data da ausência', 'Data do estado', 'Data do evento'];
    const rawDate = getRowValue(row, dateKeys);
    if (rawDate) {
      const cleaned = String(rawDate).trim();
      const directDate = cleaned.replace(/\s+/g, '');
      const parts = directDate.split(/[\/\-]/);

      if (parts.length === 3) {
        if (parts[0].length === 4) {
          const [year, month, day] = parts;
          const iso = `${year}-${month}-${day}`;
          if (!isNaN(Date.parse(iso))) return iso;
        }

        if (parts[0].length === 2 && parts[1].length === 2) {
          const [day, month, year] = parts;
          const iso = `${year}-${month}-${day}`;
          if (!isNaN(Date.parse(iso))) return iso;
        }
      }

      const parsed = new Date(cleaned);
      if (!Number.isNaN(parsed.getTime())) return format(parsed, 'yyyy-MM-dd');
    }

    const messageText = getImportReason(row) || '';
    const textDate = extractDateFromText(messageText) || extractDateFromText(String(Object.values(row || {}).join(' ') || ''));
    if (textDate) return textDate;

    return '';
  };

  const parseImportType = (row: any): 'FALTA_JUSTIFICADA' | 'ABONO' => {
    const rawType = getRowValue(row, ['Tipo', 'Tipo de Registro', 'Status', 'Motivo', 'ABONO', 'Abono', 'Falta', 'FALTA', 'Tipo de Falta', 'Status do Registro', 'Tipo do Registro', 'Justificativa', 'Justificativa da Falta']);
    const normalizedType = normalizeText(rawType);

    if (normalizedType.includes('abono') || ['sim', 's', 'x', '1', 'yes', 'true'].includes(normalizedType)) {
      return 'ABONO';
    }

    const messageText = normalizeText(getImportReason(row) || '');
    if (messageText.includes('atestado') || messageText.includes('apresentou atestado') || messageText.includes('comparecimento medico') || messageText.includes('odontologico') || messageText.includes('medico')) {
      return 'ABONO';
    }

    if (normalizedType.includes('falta') || normalizedType.includes('justificada') || normalizedType.includes('nao') || normalizedType.includes('não') || messageText.includes('justificou') || messageText.includes('justificou a ausencia') || messageText.includes('justificou a ausência')) {
      return 'FALTA_JUSTIFICADA';
    }

    return 'FALTA_JUSTIFICADA';
  };

  const getImportReason = (row: any) => {
    const reasonParts = [
      getRowValue(row, ['Motivo', 'Justificativa', 'Justificativa da Falta', 'Mensagem da Direção', 'Mensagem da direcao', 'Mensagem', 'Observação', 'Observacao', 'Descrição', 'Descricao', 'MENSAGEM DA DIREÇÃO', 'Mensagem da Dirección', 'Mensagem da direção', 'Mensagem da direção', 'Mensagem da Direção']),
      getRowValue(row, ['Autorizado por', 'AUTORIZADO POR', 'Autorizado Por', 'Autoriza', 'Responsável', 'Responsavel', 'Autorizado']),
      getRowValue(row, ['ABONO', 'ABONO?'])
    ].filter(Boolean);

    if (reasonParts.length === 0) return null;
    return reasonParts.join(' | ');
  };

  const handleCreateMissingStudent = async (row: ImportRow) => {
    const rawName = getRowValue(row, ['Aluno', 'Nome', 'Nome Completo', 'Nome do Aluno', 'NOME']);
    const rawMatricula = getRowValue(row, ['Matrícula', 'Matricula', 'RM', 'Matrícula (RM)', 'RM Aluno', 'MATRICULA', 'RM ALUNO']);
    const rawGrade = getRowValue(row, ['Turma', 'Série/Turma', 'Serie/Turma', 'Grade', 'Curso', 'CURSO']);

    const fullName = rawName || window.prompt('Digite o nome completo do aluno para cadastrar:')?.trim();
    if (!fullName) return;

    let enrollmentId = rawMatricula || window.prompt('Digite a matrícula do aluno:', rawMatricula || '')?.trim();
    if (!enrollmentId) return alert('A matrícula é obrigatória para cadastrar o aluno.');

    const grade = rawGrade || window.prompt('Digite a turma/série do aluno:', rawGrade || '')?.trim() || '';

    try {
      const photoUrl = `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(fullName)}&backgroundColor=random`;
      const { error } = await supabase.from('students').insert({
        full_name: fullName,
        enrollment_id: enrollmentId,
        grade,
        photo_url: photoUrl,
        is_authorized: true,
        qr_code_id: `QR-${enrollmentId}-${Date.now().toString().slice(-4)}`
      });

      if (error) throw error;

      await fetchAllStudents();
      alert('Aluno cadastrado com sucesso e agora pode ser importado.');
      const nextRows = importValidation.map(item => item.row === row ? { ...item, status: 'VALID', errorReason: '', studentId: null } : item);
      setImportValidation(nextRows);
      validateImportData(nextRows.map(item => item.row));
    } catch (error: any) {
      alert('Erro ao cadastrar aluno: ' + error.message);
    }
  };

  const inferLegacyAtestadoRows = (rows: any[][]) => {
    const cleanRows = rows.filter(row => row.some(cell => String(cell ?? '').trim() !== ''));
    const inferred: Record<string, string>[] = [];

    for (const row of cleanRows) {
      const values = row.map(cell => String(cell ?? '').trim()).filter(v => v !== '');
      if (!values.length) continue;

      const text = values.join(' | ');
      const dateMatch = text.match(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/);
      const nameCandidates = values.filter(v => /^[A-ZÀ-Ÿ][A-Za-zÀ-ÿ\s\.\-]{3,}$/.test(v) && !/^(abono|justificativa|ok|dia|dados|curso|etapa|integral|tecnico|técnico)$/i.test(v));
      const typeValue = values.find(v => /abono|justificativa|falta/i.test(v)) || '';
      const courseValue = values.find(v => /(integral|tecnico|técnico|etapa|ano|curso)/i.test(v)) || '';
      const authValue = values.find(v => /^[A-ZÀ-Ÿ]{3,}$/.test(v) && !/^(OK|DATAS|DIA|ABONO|JUSTIFICATIVA)$/i.test(v)) || '';

      const candidateName = nameCandidates.find(v => !/\d/.test(v) && !/(integral|tecnico|técnico|etapa|ano)/i.test(v)) || nameCandidates[0] || '';
      const normalizedText = text.replace(/\s+/g, ' ');
      const finalDate = dateMatch ? dateMatch[0] : '';
      const finalName = candidateName || extractStudentNameFromText(normalizedText);
      const finalReason = values.filter(v => /justific|atestado|apresentou|autoriz|bom dia|boa tarde|boas|falta|ausencia|ausência|relatorio|medico|médico|odontolog|comparecimento/i.test(v)).join(' | ') || normalizedText;

      if (!finalDate && !finalName) continue;

      const inferredRow: Record<string, string> = {
        Data: finalDate,
        Aluno: finalName,
        Curso: courseValue,
        Tipo: /abono/i.test(typeValue) ? 'ABONO' : 'FALTA_JUSTIFICADA',
        Motivo: finalReason,
        'Autorizado por': authValue,
        Mensagem: normalizedText,
      };

      if (inferredRow.Data || inferredRow.Aluno || inferredRow.Motivo) {
        inferred.push(inferredRow as ImportRow);
      }
    }

    return inferred;
  };

  const parseImportFile = async (file: File) => {
    const extension = file.name.split('.').pop()?.toLowerCase();

    if (extension === 'pdf' || file.type === 'application/pdf') {
      alert('Boletins PDF devem ser importados pelo menu “Frequência por turma”. Esta área aceita apenas planilhas de faltas justificadas e abonos.');
      return;
    }

    const cleanRows = (rows: Record<string, any>[]) => {
      return rows.filter(row => {
        const values = Object.values(row || {}).map(v => String(v ?? '').trim());
        return values.some(v => v !== '');
      });
    };

    const scoreHeaderRow = (row: any[]) => {
      const text = row.map(cell => String(cell ?? '').trim()).join(' ');
      const normalized = normalizeText(text);
      let score = 0;
      if (normalized.includes('data')) score += 3;
      if (normalized.includes('nome') || normalized.includes('aluno')) score += 3;
      if (normalized.includes('matri')) score += 3;
      if (normalized.includes('curso') || normalized.includes('turma')) score += 2;
      if (normalized.includes('abono')) score += 2;
      if (normalized.includes('justificativa')) score += 2;
      if (normalized.includes('duracao')) score += 1;
      if (normalized.includes('sigeduc')) score += 2;
      return score;
    };

    if (extension === 'csv') {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        complete: (results) => {
          const rows = cleanRows(results.data as Record<string, any>[]);
          validateImportData(rows as ImportRow[]);
        },
        error: (err: any) => alert('Erro ao ler CSV: ' + err.message)
      });
      return;
    }

    if (extension === 'xlsx' || extension === 'xls') {
      try {
        const buffer = await file.arrayBuffer();
        const workbook = XLSX.read(buffer, { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[sheetName];
        const rows: any[][] = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });

        if (!rows.length) {
          alert('Arquivo Excel vazio.');
          return;
        }

        const headerRowIndex = rows.reduce((bestIndex, row, index) => {
          if (index === 0) return 0;
          const score = scoreHeaderRow(row);
          if (score > scoreHeaderRow(rows[bestIndex])) return index;
          return bestIndex;
        }, 0);

        const baseIndex = headerRowIndex;
        const rawHeaders = (rows[baseIndex] || []).map((header: any) => String(header ?? '').trim());
        const headers = rawHeaders.length ? rawHeaders : ['Data', 'Nome', 'Curso', 'Abono', 'Justificativa', 'Duração', 'Lançamento no Sigeduc', 'Autorizado por', 'Mensagem'];
        const dataRows = rows.slice(baseIndex + 1).filter(row => row.some(cell => String(cell ?? '').trim() !== ''));

        const mappedRows = dataRows.map((row) => {
          const rowObject: Record<string, string> = {};
          headers.forEach((header, idx) => {
            rowObject[header] = row[idx] ?? '';
          });
          const extraText = row.filter(cell => String(cell ?? '').trim() !== '').join(' | ');
          if (extraText) rowObject['Mensagem'] = rowObject['Mensagem'] || extraText;
          return rowObject as ImportRow;
        }).filter(row => Object.values(row).some(v => String(v ?? '').trim() !== ''));

        const finalRows = mappedRows.length ? mappedRows : inferLegacyAtestadoRows(rows.slice(1));
        validateImportData(finalRows);
      } catch (error: any) {
        alert('Erro ao ler Excel: ' + error.message);
      }
      return;
    }

    alert('Formato de arquivo não suportado. Envie CSV, XLS ou XLSX.');
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") setDragActive(true);
    else if (e.type === "dragleave") setDragActive(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      parseImportFile(e.dataTransfer.files[0]);
    }
  };

  const validateImportData = (rows: ImportRow[]) => {
    const validations: ImportValidationResult[] = rows.map(row => {
      const matricula = getRowValue(row, ['Matrícula', 'Matricula', 'RM', 'Matrícula (RM)', 'RM Aluno', 'MATRICULA', 'RM ALUNO']);
      const studentName = getRowValue(row, ['Aluno', 'Nome', 'Nome Completo', 'Nome do Aluno', 'NOME', 'ALUNO']);
      const fallbackNameFromText = extractStudentNameFromText(String(Object.values(row || {}).join(' ') || ''));

      const resolvedStudentName = studentName || fallbackNameFromText;
      const fallbackMatriculaFromText = String(Object.values(row || {}).join(' ') || '').match(/\b\d{4,}\b/);
      const resolvedMatricula = matricula || (fallbackMatriculaFromText ? fallbackMatriculaFromText[0] : '');

      const matchStudent = (value: string) => {
        const normalizedValue = normalizeText(value).replace(/[^a-z0-9]/g, '');
        return allStudents.find(s => {
          const normalizedEnrollment = normalizeText(s.enrollment_id).replace(/[^a-z0-9]/g, '');
          const normalizedName = normalizeText(s.full_name).replace(/[^a-z0-9]/g, '');
          return normalizedEnrollment === normalizedValue || normalizedName === normalizedValue || normalizedName.includes(normalizedValue) || normalizedValue.includes(normalizedName);
        }) || allStudents.find(s => {
          const normalizedName = normalizeText(s.full_name).replace(/[^a-z0-9]/g, '');
          const firstName = normalizedName.split(' ')[0];
          const lastName = normalizedName.split(' ').slice(-1)[0];
          return normalizedValue.includes(firstName) || normalizedValue.includes(lastName) || firstName.includes(normalizedValue) || lastName.includes(normalizedValue);
        });
      };

      const studentByMatricula = resolvedMatricula ? matchStudent(resolvedMatricula) : null;
      const studentByName = !studentByMatricula && resolvedStudentName ? matchStudent(resolvedStudentName) : null;
      const student = studentByMatricula || studentByName;

      let status: 'VALID' | 'ERROR' = 'VALID';
      let errorReason = '';

      if (!student) {
        const hasStudentIdentifier = !!(resolvedStudentName || resolvedMatricula);
        status = 'ERROR';
        errorReason = hasStudentIdentifier
          ? 'Aluno não cadastrado. Cadastre antes ou use o cadastro rápido.'
          : 'Dados incompletos: informe nome ou matrícula do aluno.';
      }

      const parsedDate = parseImportDate(row);
      if (!parsedDate) {
        status = 'ERROR';
        errorReason = errorReason ? `${errorReason}; Data inválida` : 'Data inválida';
      }

      const parsedType = parseImportType(row);
      const sigeducValue = getRowValue(row, ['Status Sigeduc', 'Sigeduc', 'Status do Sigeduc', 'LANÇAMENTO NO SIGEDUC', 'Lançamento no Sigeduc', 'Status do Sigeduc']);
      const parsedSynced = normalizeText(sigeducValue).includes('baixado') ||
        ['sim', 's', '1', 'yes', 'baixado', 'enviado', 'sincronizado', 'ok'].includes(normalizeText(sigeducValue));

      return {
        row,
        studentId: student?.id || null,
        status,
        errorReason,
        parsedDate,
        parsedType,
        parsedSynced
      };
    });

    setImportValidation(validations);
  };

  const confirmImport = async () => {
    const validRows = importValidation.filter(v => v.status === 'VALID' && v.studentId);
    if (validRows.length === 0) return alert('Não há registros válidos para importar.');

    setIsImporting(true);
    const { data: userData } = await supabase.auth.getUser();

    const recordsToInsert = validRows.map(v => ({
      student_id: v.studentId,
      type: v.parsedType,
      date: v.parsedDate,
      reason: getImportReason(v.row),
      sigeduc_synced: v.parsedSynced,
      created_by: userData.user?.id
    }));

    const { error } = await supabase.from('student_absences').insert(recordsToInsert);
    if (error) {
      alert('Erro ao importar: ' + error.message);
    } else {
      alert(`${recordsToInsert.length} registros importados com sucesso!`);
      setImportValidation([]);
      setActiveTab('historico');
      fetchAbsences();
    }
    setIsImporting(false);
  };

  // ── Render ──────────────────────────────────────────────────────────────────
  return (
    <div className="absences-report-root flex-1 px-4 md:px-10 py-6 md:py-8 min-h-screen pb-40 relative bg-gray-50 dark:bg-zinc-900 transition-colors">
      
      {/* ── TIMELINE MODAL ── */}
      {selectedTimelineStudent && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="bg-white dark:bg-zinc-800 rounded-2xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[80vh]">
            <div className="p-4 border-b border-gray-100 dark:border-zinc-700 flex justify-between items-center bg-gray-50 dark:bg-zinc-800/50">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-full overflow-hidden border border-gray-200 bg-gray-100 dark:border-zinc-700 dark:bg-zinc-700 flex items-center justify-center">
                  {absences.find(a => a.student_id === selectedTimelineStudent.id)?.students?.photo_url ? (
                    <img
                      src={absences.find(a => a.student_id === selectedTimelineStudent.id)?.students?.photo_url}
                      alt={selectedTimelineStudent.name}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <span className="text-xs font-bold text-gray-600 dark:text-gray-200">
                      {getStudentInitials(selectedTimelineStudent.name)}
                    </span>
                  )}
                </div>
                <div>
                  <h3 className="font-bold text-gray-800 dark:text-gray-100">Linha do Tempo</h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{selectedTimelineStudent.name}</p>
                </div>
              </div>
              <button onClick={() => setSelectedTimelineStudent(null)} className="p-2 bg-gray-200 dark:bg-zinc-700 rounded-full hover:bg-gray-300 transition-colors">
                <span className="material-symbols-outlined text-sm dark:text-white">close</span>
              </button>
            </div>
            <div className="p-6 overflow-y-auto flex-1">
              {absences.filter(a => a.student_id === selectedTimelineStudent.id).length === 0 ? (
                <p className="text-center text-gray-500">Nenhum registro encontrado no período filtrado.</p>
              ) : (
                <div className="space-y-6 relative before:absolute before:inset-0 before:ml-5 before:-translate-x-px md:before:mx-auto md:before:translate-x-0 before:h-full before:w-0.5 before:bg-gradient-to-b before:from-transparent before:via-slate-300 before:to-transparent">
                  {absences
                    .filter(a => a.student_id === selectedTimelineStudent.id)
                    .map((a, i) => (
                      <div key={i} className="relative flex items-center justify-between md:justify-normal md:odd:flex-row-reverse group is-active">
                        <div className={`flex items-center justify-center w-10 h-10 rounded-full border-4 border-white dark:border-zinc-800 shrink-0 md:order-1 md:group-odd:-translate-x-1/2 md:group-even:translate-x-1/2 shadow-sm ${a.type === 'ABONO' ? 'bg-teal-500' : 'bg-amber-500'}`}>
                           <span className="material-symbols-outlined text-white text-sm">{a.type === 'ABONO' ? 'medical_services' : 'event_busy'}</span>
                        </div>
                        <div className="w-[calc(100%-4rem)] md:w-[calc(50%-2.5rem)] p-4 rounded-xl border border-gray-100 dark:border-zinc-700 bg-white dark:bg-zinc-800 shadow-sm">
                          <div className="flex items-center justify-between mb-1">
                            <time className="text-xs font-bold text-gray-500 dark:text-gray-400">{format(parseISO(a.date), 'dd/MM/yyyy')}</time>
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded ${a.type === 'ABONO' ? 'bg-teal-100 text-teal-700' : 'bg-amber-100 text-amber-700'}`}>{a.type === 'ABONO' ? 'Abono' : 'Falta'}</span>
                          </div>
                          <div className="text-sm text-gray-700 dark:text-gray-300 mt-2">{a.reason || 'Sem justificativa detalhada.'}</div>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Header */}
      {standaloneFrequency && (
        <header className="mb-6 rounded-2xl border border-red-200 bg-white p-5 shadow-sm dark:border-red-900/50 dark:bg-zinc-800">
          <p className="text-xs font-bold uppercase tracking-[0.2em] text-red-600">Acompanhamento do ano letivo</p>
          <h1 className="mt-2 text-2xl font-extrabold text-gray-900 dark:text-white">Frequência por turma</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">Importe boletins SIGEduc e acompanhe os alunos em risco por frequência.</p>
        </header>
      )}
      <header className={`mb-6 md:mb-8 ${standaloneFrequency ? 'hidden' : ''}`}>
        <div className="rounded-2xl bg-gradient-to-r from-emerald-500 via-emerald-600 to-amber-500 p-[1px] shadow-lg shadow-emerald-500/10">
          <div className="rounded-[15px] bg-white/90 dark:bg-zinc-800/90 backdrop-blur-sm px-4 py-4 md:px-6 md:py-5">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <p className="text-[10px] md:text-xs font-bold text-emerald-700 dark:text-emerald-300 uppercase tracking-[0.2em] mb-2">Controle Operacional</p>
                <h2 className="font-headline font-extrabold text-2xl md:text-3xl text-gray-900 dark:text-white tracking-tight">Faltas Justificadas e Abonos</h2>
                <p className="text-gray-600 dark:text-gray-400 font-medium mt-1 text-sm">Painel rápido para acompanhamento, validação e registro diário.</p>
              </div>

              <div className="flex flex-wrap gap-2">
                <span className="inline-flex items-center gap-2 rounded-full bg-amber-50 text-amber-700 border border-amber-200 px-3 py-1.5 text-xs font-bold">
                  <span className="material-symbols-outlined text-sm">event_busy</span>
                  {faltasCount} faltas
                </span>
                <span className="inline-flex items-center gap-2 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 px-3 py-1.5 text-xs font-bold">
                  <span className="material-symbols-outlined text-sm">medical_services</span>
                  {abonosCount} abonos
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('historico');
                    setFilterSigeduc('PENDING');
                    setEndDate(format(addYears(new Date(), 1), 'yyyy-MM-dd'));
                  }}
                  className="inline-flex items-center gap-2 rounded-full bg-yellow-50 text-yellow-700 border border-yellow-200 px-3 py-1.5 text-xs font-bold hover:bg-yellow-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-yellow-500"
                  aria-label={`Ver ${pendingSigeducTotal} registros pendentes no Sigeduc`}
                >
                  <span className="material-symbols-outlined text-sm" aria-hidden="true">notifications_active</span>
                  {pendingSigeducTotal} pendentes Sigeduc
                </button>
              </div>
            </div>

            <div className="mt-4 flex bg-slate-100/80 dark:bg-zinc-900/80 border border-slate-200 dark:border-zinc-700 rounded-xl overflow-hidden">
              <button
                onClick={() => setActiveTab('dashboard')}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold transition-all flex-1 ${activeTab === 'dashboard' ? 'bg-emerald-600 text-white shadow-sm' : 'text-gray-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-zinc-700'}`}
              >
                <span className="material-symbols-outlined text-[18px]">dashboard</span>
                Dashboard
              </button>
              <button
                onClick={() => setActiveTab('importacao')}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold transition-all flex-1 ${activeTab === 'importacao' ? 'bg-indigo-600 text-white shadow-sm' : 'text-gray-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-zinc-700'}`}
              >
                <span className="material-symbols-outlined text-[18px]">upload_file</span>
                Importar
              </button>
              <button
                onClick={() => setActiveTab('historico')}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold transition-all flex-1 ${activeTab === 'historico' ? 'bg-emerald-600 text-white shadow-sm' : 'text-gray-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-zinc-700'}`}
              >
                <span className="material-symbols-outlined text-[18px]">history</span>
                Histórico
              </button>
              <button
                onClick={() => setActiveTab('diario')}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold transition-all flex-1 ${activeTab === 'diario' ? 'bg-amber-500 text-white shadow-sm' : 'text-gray-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-zinc-700'}`}
              >
                <span className="material-symbols-outlined text-[18px]">summarize</span>
                Resumo
              </button>
              <button
                onClick={() => setActiveTab('relatorios')}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold transition-all flex-1 ${activeTab === 'relatorios' ? 'bg-violet-600 text-white shadow-sm' : 'text-gray-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-zinc-700'}`}
              >
                <span className="material-symbols-outlined text-[18px]">analytics</span>
                Relatórios
              </button>
              <button
                onClick={() => setActiveTab('planilha')}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold transition-all flex-1 ${activeTab === 'planilha' ? 'bg-teal-600 text-white shadow-sm' : 'text-gray-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-zinc-700'}`}
              >
                <span className="material-symbols-outlined text-[18px]">today</span>
                Diário
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* ── DASHBOARD VIEW ─────────────────────────────────────────────────── */}
      {activeTab === 'dashboard' && (
        <div ref={dashboardRef} className="space-y-6">
          <div className="flex justify-between items-center bg-white/80 dark:bg-zinc-800/80 backdrop-blur p-4 rounded-xl shadow-sm border border-gray-100 dark:border-zinc-700">
             <div className="flex gap-4 items-center">
               <span className="font-bold text-gray-700 dark:text-gray-300">Período:</span>
               <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)} className="border border-gray-300 dark:border-zinc-600 p-2 rounded-lg text-sm outline-none bg-white dark:bg-zinc-900 dark:text-white"/>
               <span className="text-gray-400">até</span>
               <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)} className="border border-gray-300 dark:border-zinc-600 p-2 rounded-lg text-sm outline-none bg-white dark:bg-zinc-900 dark:text-white"/>
             </div>
             <button onClick={handleExportPDF} data-html2canvas-ignore="true" className="bg-red-500 hover:bg-red-600 text-white px-4 py-2 rounded-lg font-bold text-sm flex items-center gap-2 transition-colors">
                <span className="material-symbols-outlined text-lg">picture_as_pdf</span> Gerar Relatório (PDF)
             </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
             <div className="bg-gradient-to-br from-white to-yellow-50 dark:from-zinc-800 dark:to-zinc-800 p-5 rounded-2xl shadow-sm border border-yellow-100 dark:border-zinc-700 flex items-center justify-between relative overflow-hidden">
                <div>
                  <p className="text-xs font-bold text-yellow-700 dark:text-yellow-300 uppercase tracking-[0.18em]">Pendentes</p>
                  <p className="text-4xl font-black text-yellow-600 mt-2">{pendentesCount}</p>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Sigeduc</p>
                </div>
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-yellow-100 text-yellow-700">
                  <span className="material-symbols-outlined text-3xl">schedule</span>
                </div>
             </div>
             <div className="bg-gradient-to-br from-white to-amber-50 dark:from-zinc-800 dark:to-zinc-800 p-5 rounded-2xl shadow-sm border border-amber-100 dark:border-zinc-700 flex items-center justify-between relative overflow-hidden">
                <div>
                  <p className="text-xs font-bold text-amber-700 dark:text-amber-300 uppercase tracking-[0.18em]">Faltas</p>
                  <p className="text-4xl font-black text-amber-600 mt-2">{faltasCount}</p>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Justificadas</p>
                </div>
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-100 text-amber-700">
                  <span className="material-symbols-outlined text-3xl">event_busy</span>
                </div>
             </div>
             <div className="bg-gradient-to-br from-white to-emerald-50 dark:from-zinc-800 dark:to-zinc-800 p-5 rounded-2xl shadow-sm border border-emerald-100 dark:border-zinc-700 flex items-center justify-between relative overflow-hidden">
                <div>
                  <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300 uppercase tracking-[0.18em]">Abonos</p>
                  <p className="text-4xl font-black text-emerald-600 mt-2">{abonosCount}</p>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Registrados</p>
                </div>
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-100 text-emerald-700">
                  <span className="material-symbols-outlined text-3xl">medical_services</span>
                </div>
             </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
             <div className="bg-white dark:bg-zinc-800 p-6 rounded-2xl shadow-sm border border-gray-100 dark:border-zinc-700 h-80 flex flex-col">
                <h3 className="font-bold text-gray-700 dark:text-gray-200 mb-4">Proporção: Faltas vs Abonos</h3>
                <div className="flex-1">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={chartDataPie} innerRadius={60} outerRadius={80} paddingAngle={5} dataKey="value">
                        {chartDataPie.map((entry, index) => <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />)}
                      </Pie>
                      <RechartsTooltip />
                      <Legend verticalAlign="bottom" height={36}/>
                    </PieChart>
                  </ResponsiveContainer>
                </div>
             </div>

             <div className="bg-white dark:bg-zinc-800 p-6 rounded-2xl shadow-sm border border-gray-100 dark:border-zinc-700 h-80 flex flex-col">
                <h3 className="font-bold text-gray-700 dark:text-gray-200 mb-4">Top 5 Turmas com Ausências</h3>
                <div className="flex-1">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={chartDataBar} margin={{ top: 20, right: 30, left: 0, bottom: 5 }}>
                      <XAxis dataKey="name" fontSize={10} stroke="#888"/>
                      <YAxis allowDecimals={false} fontSize={10} stroke="#888" />
                      <RechartsTooltip />
                      <Legend />
                      <Bar dataKey="Faltas" stackId="a" fill="#f59e0b" radius={[0, 0, 4, 4]} />
                      <Bar dataKey="Abonos" stackId="a" fill="#14b8a6" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
             </div>
          </div>

          <div className="bg-white dark:bg-zinc-800 p-6 rounded-2xl shadow-sm border border-gray-100 dark:border-zinc-700 mt-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-gray-700 dark:text-gray-200">Top 5 Alunos com mais registros</h3>
              <span className="text-xs font-bold uppercase tracking-wide text-gray-500">Recorrência</span>
            </div>

            <div className="space-y-3">
              {topStudentsData.map((student, index) => (
                <div key={`${student.name}-${index}`} className="flex items-center justify-between gap-3 rounded-xl border border-gray-200 dark:border-zinc-700 bg-gray-50 dark:bg-zinc-900/60 px-3 py-2">
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-100 text-indigo-700 font-black text-xs">#{index + 1}</span>
                    <div className="min-w-0">
                      <p className="font-bold text-gray-800 dark:text-gray-100 truncate">{student.name}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">{student.faltas} faltas · {student.abonos} abonos</p>
                    </div>
                  </div>
                  <div className="text-right">
                    <p className="text-xl font-black text-gray-900 dark:text-white">{student.total}</p>
                    <p className="text-[10px] uppercase text-gray-500">registros</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── IMPORTACAO VIEW ─────────────────────────────────────────────────── */}
      {activeTab === 'importacao' && (
        <div className="bg-white dark:bg-zinc-800 p-6 md:p-10 rounded-2xl shadow-lg border border-gray-100 dark:border-zinc-700 min-h-[500px]">
           <div className="mb-6">
             <h3 className="text-xl font-bold text-indigo-700 dark:text-indigo-400 flex items-center gap-2">
               <span className="material-symbols-outlined">upload_file</span>
               Importação Inteligente
             </h3>
             <p className="text-gray-500 dark:text-gray-400 text-sm mt-1">Importe CSV, XLS ou XLSX de faltas justificadas/abonos. Para boletins PDF SIGEduc, use o menu Frequência por turma.</p>
           </div>

           {importValidation.length === 0 ? (
             <div 
               className={`border-2 border-dashed rounded-2xl p-12 flex flex-col items-center justify-center transition-all ${dragActive ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-900/20 scale-105' : 'border-gray-300 dark:border-zinc-600 bg-gray-50 dark:bg-zinc-800/50 hover:bg-gray-100 dark:hover:bg-zinc-700'}`}
               onDragEnter={handleDrag} onDragLeave={handleDrag} onDragOver={handleDrag} onDrop={handleDrop}
             >
                <div className="w-16 h-16 bg-white dark:bg-zinc-900 rounded-full shadow-sm flex items-center justify-center mb-4">
                   <span className="material-symbols-outlined text-indigo-500 text-3xl">cloud_upload</span>
                </div>
                <p className="font-bold text-gray-700 dark:text-gray-200 text-lg mb-2">Arraste e solte um arquivo Excel ou CSV</p>
                <p className="text-gray-400 text-sm mb-6">ou clique para selecionar manualmente</p>
                <label className="bg-indigo-600 hover:bg-indigo-700 text-white px-6 py-3 rounded-xl font-bold cursor-pointer transition-colors shadow-sm">
                   Procurar Arquivo
                   <input
                     type="file"
                     accept=".csv,.xlsx,.xls"
                     className="hidden"
                     onChange={e => {
                       const file = e.currentTarget.files?.[0];
                       e.currentTarget.value = '';
                       if (file) void parseImportFile(file);
                     }}
                   />
                </label>
             </div>
           ) : (
             <div>
                <div className="flex justify-between items-center mb-4 p-4 bg-indigo-50 dark:bg-indigo-900/30 rounded-xl border border-indigo-100 dark:border-indigo-800">
                   <div>
                     <h4 className="font-bold text-indigo-900 dark:text-indigo-200">Preview da Importação</h4>
                     <p className="text-sm text-indigo-700 dark:text-indigo-400">{importValidation.filter(v => v.status === 'VALID').length} de {importValidation.length} registros válidos.</p>
                   </div>
                   <div className="flex gap-3">
                     <button onClick={() => setImportValidation([])} className="px-4 py-2 bg-white dark:bg-zinc-700 text-gray-600 dark:text-gray-200 rounded-lg font-bold border border-gray-200 dark:border-zinc-600 hover:bg-gray-50">Cancelar</button>
                     <button onClick={confirmImport} disabled={isImporting} className="px-6 py-2 bg-indigo-600 text-white rounded-lg font-bold hover:bg-indigo-700 disabled:opacity-50 flex items-center gap-2">
                       {isImporting ? 'Salvando...' : 'Confirmar e Salvar'}
                       {!isImporting && <span className="material-symbols-outlined text-sm">save</span>}
                     </button>
                   </div>
                </div>

                <div className="overflow-x-auto border border-gray-200 dark:border-zinc-700 rounded-xl shadow-sm">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-gray-50 dark:bg-zinc-800 text-gray-600 dark:text-gray-300">
                      <tr>
                        <th className="px-4 py-3 font-bold border-b dark:border-zinc-700">Status</th>
                        <th className="px-4 py-3 font-bold border-b dark:border-zinc-700">Data</th>
                        <th className="px-4 py-3 font-bold border-b dark:border-zinc-700">Aluno (CSV)</th>
                        <th className="px-4 py-3 font-bold border-b dark:border-zinc-700">Matrícula</th>
                        <th className="px-4 py-3 font-bold border-b dark:border-zinc-700">Tipo</th>
                        <th className="px-4 py-3 font-bold border-b dark:border-zinc-700">Problema</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-zinc-700">
                      {importValidation.map((row, i) => (
                        <tr key={i} className={row.status === 'ERROR' ? 'bg-red-50/50 dark:bg-red-900/20' : 'hover:bg-gray-50 dark:hover:bg-zinc-800'}>
                          <td className="px-4 py-2 text-center">
                            {row.status === 'VALID' ? (
                              <span className="material-symbols-outlined text-emerald-500 font-bold">check_circle</span>
                            ) : (
                              <span className="material-symbols-outlined text-red-500 font-bold" title={row.errorReason}>error</span>
                            )}
                          </td>
                          <td className="px-4 py-2 dark:text-gray-300">{row.parsedDate || getDisplayRowValue(row.row, ['Data', 'Dia', 'Data da Falta', 'Data do Registro', 'DATA', 'Data do Lançamento', 'Data da Ausência'])}</td>
                          <td className="px-4 py-2 dark:text-gray-300">{getDisplayRowValue(row.row, ['Aluno', 'Nome', 'Nome Completo', 'Nome do Aluno', 'NOME', 'ALUNO'])}</td>
                          <td className="px-4 py-2 font-mono text-xs dark:text-gray-400">{getDisplayRowValue(row.row, ['Matrícula', 'Matricula', 'RM', 'Matrícula (RM)', 'RM Aluno', 'MATRICULA', 'RM ALUNO'])}</td>
                          <td className="px-4 py-2">
                            <span className={`px-2 py-0.5 rounded text-xs font-bold ${row.parsedType === 'ABONO' ? 'bg-teal-100 text-teal-700' : 'bg-amber-100 text-amber-700'}`}>
                               {row.parsedType}
                            </span>
                          </td>
                          <td className="px-4 py-2 text-red-600 text-xs font-bold">
                            {row.errorReason && row.errorReason.includes('Aluno não cadastrado') ? (
                              <div className="flex flex-col items-start gap-2">
                                <span>{row.errorReason}</span>
                                <button
                                  type="button"
                                  onClick={() => handleCreateMissingStudent(row.row)}
                                  className="bg-red-600 hover:bg-red-700 text-white px-2 py-1 rounded text-[10px] font-bold"
                                >
                                  Cadastrar aluno
                                </button>
                              </div>
                            ) : (
                              row.errorReason
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
             </div>
           )}
        </div>
      )}

      {/* ── HISTORICO VIEW ─────────────────────────────────────────────────── */}
      {activeTab === 'historico' && (
        <>
          <div className="mb-4 rounded-2xl border border-gray-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-800/80 p-3 shadow-sm backdrop-blur-sm">
            <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
              <div className="flex-1 flex flex-col md:flex-row gap-3">
                <div className="relative flex-1">
                  <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-lg">search</span>
                  <input 
                    type="text" 
                    placeholder="Buscar por nome ou matrícula..." 
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-gray-300 dark:border-zinc-600 bg-white dark:bg-zinc-900 dark:text-white focus:ring-2 focus:ring-emerald-200 focus:border-emerald-400 outline-none shadow-sm"
                  />
                </div>
                <div className="flex gap-2">
                  <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)} className="border border-gray-300 dark:border-zinc-600 bg-white dark:bg-zinc-900 dark:text-white px-3 py-2.5 rounded-xl text-sm outline-none shadow-sm"/>
                  <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)} className="border border-gray-300 dark:border-zinc-600 bg-white dark:bg-zinc-900 dark:text-white px-3 py-2.5 rounded-xl text-sm outline-none shadow-sm"/>
                </div>
              </div>

              <div className="flex flex-wrap gap-2 justify-end">
                {pendentesCount > 0 && filterSigeduc === 'PENDING' && (
                  <button onClick={handleBatchSyncSigeduc} className="bg-green-600 hover:bg-green-700 text-white px-4 py-2.5 rounded-xl font-bold text-sm transition-colors flex items-center gap-2 shadow-sm">
                    <span className="material-symbols-outlined text-sm">done_all</span> Sincronizar
                  </button>
                )}
                <button onClick={handleExportCSV} className="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2.5 rounded-xl font-bold text-sm transition-colors flex items-center gap-2 shadow-sm">
                  <span className="material-symbols-outlined text-sm">download</span> CSV
                </button>
              </div>
            </div>
          </div>

          <div className="mb-4 rounded-2xl border border-gray-200 dark:border-zinc-700 bg-slate-50/80 dark:bg-zinc-800/80 p-3 shadow-sm">
            <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
              <div className="flex flex-wrap gap-2">
                <button onClick={() => setFilterType('ALL')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterType === 'ALL' ? 'bg-slate-800 text-white border-slate-800 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Todos</button>
                <button onClick={() => setFilterType('FALTA_JUSTIFICADA')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterType === 'FALTA_JUSTIFICADA' ? 'bg-amber-500 text-white border-amber-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Faltas</button>
                <button onClick={() => setFilterType('ABONO')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterType === 'ABONO' ? 'bg-emerald-500 text-white border-emerald-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Abonos</button>

                <div className="w-px h-8 bg-gray-300 dark:bg-zinc-600 mx-1 hidden md:block"></div>

                <button onClick={() => setFilterSigeduc('ALL')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterSigeduc === 'ALL' ? 'bg-gray-100 dark:bg-zinc-700 text-gray-800 dark:text-white border-gray-300 dark:border-zinc-600 shadow-inner' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Todos</button>
                <button onClick={() => setFilterSigeduc('PENDING')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterSigeduc === 'PENDING' ? 'bg-yellow-500 text-white border-yellow-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Pendentes</button>
                <button onClick={() => setFilterSigeduc('SYNCED')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterSigeduc === 'SYNCED' ? 'bg-green-600 text-white border-green-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Baixados</button>

                <div className="w-px h-8 bg-gray-300 dark:bg-zinc-600 mx-1 hidden md:block"></div>

                <button onClick={() => setFilterStatus('ALL')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterStatus === 'ALL' ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Todos</button>
                <button onClick={() => setFilterStatus('PENDENTE')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterStatus === 'PENDENTE' ? 'bg-yellow-500 text-white border-yellow-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Pendentes</button>
                <button onClick={() => setFilterStatus('EM_ANALISE')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterStatus === 'EM_ANALISE' ? 'bg-orange-500 text-white border-orange-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Em análise</button>
                <button onClick={() => setFilterStatus('VALIDADA')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterStatus === 'VALIDADA' ? 'bg-emerald-500 text-white border-emerald-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Validadas</button>

                <div className="w-px h-8 bg-gray-300 dark:bg-zinc-600 mx-1 hidden md:block"></div>

                <button onClick={() => setFilterRecurrence('ALL')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterRecurrence === 'ALL' ? 'bg-slate-800 text-white border-slate-800 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Todos os alunos</button>
                <button onClick={() => setFilterRecurrence('INTERMITENTES')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterRecurrence === 'INTERMITENTES' ? 'bg-violet-600 text-white border-violet-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Intermitentes</button>
                <button onClick={() => setFilterRecurrence('NORMAIS')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterRecurrence === 'NORMAIS' ? 'bg-sky-600 text-white border-sky-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Normais</button>
                <button onClick={() => setFilterRecurrence('ATIVOS')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterRecurrence === 'ATIVOS' ? 'bg-violet-600 text-white border-violet-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Intermitentes ativos</button>
                <button onClick={() => setFilterRecurrence('BAIXADOS')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterRecurrence === 'BAIXADOS' ? 'bg-gray-600 text-white border-gray-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Intermitentes baixados</button>
                <button onClick={() => setFilterRecurrence('RECORRENTES')} className={`px-4 py-1.5 rounded-lg text-sm font-bold border transition-colors ${filterRecurrence === 'RECORRENTES' ? 'bg-rose-600 text-white border-rose-600 shadow-sm' : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:bg-gray-50'}`}>Reincidentes</button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label className="text-xs font-bold text-gray-600 dark:text-gray-300">Turma</label>
                <select value={filterGrade} onChange={(e) => setFilterGrade(e.target.value)} className="border border-gray-300 dark:border-zinc-600 bg-white dark:bg-zinc-900 text-gray-700 dark:text-gray-200 rounded-xl px-3 py-2 text-sm outline-none shadow-sm">
                  <option value="ALL">Todas</option>
                  {allGrades.map(grade => (
                    <option key={grade} value={grade}>{grade}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="flex justify-end mb-4">
            <div className="flex items-center gap-2 text-xs font-bold text-gray-500 dark:text-gray-400">
              <span className="inline-flex items-center gap-2 rounded-full bg-slate-100 dark:bg-zinc-700 px-2.5 py-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-500"></span>
                {filteredAbsences.filter(a => a.type === 'FALTA_JUSTIFICADA').length} faltas
              </span>
              <span className="inline-flex items-center gap-2 rounded-full bg-slate-100 dark:bg-zinc-700 px-2.5 py-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-500"></span>
                {filteredAbsences.filter(a => a.type === 'ABONO').length} abonos
              </span>
            </div>
          </div>

          <div className="bg-white/80 dark:bg-zinc-800/80 backdrop-blur rounded-2xl border border-gray-200 dark:border-zinc-700 shadow-sm overflow-x-auto">
             <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b dark:border-zinc-700 bg-gray-50 dark:bg-zinc-900/50">
                    <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300">Data</th>
                    <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300">Aluno / acompanhamento</th>
                    <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300 text-center">Tipo</th>
                    <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300 text-center">Sigeduc</th>
                    <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300">Motivo / Auditoria</th>
                    <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300 text-center">Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-zinc-700">
                  {filteredAbsences.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-gray-500 dark:text-gray-400">Nenhum registro encontrado.</td>
                    </tr>
                  ) : filteredAbsences.map(r => {
                    const isEditing = editingRowId === r.id;

                    return (
                      <tr key={r.id} className="hover:bg-gray-50 dark:hover:bg-zinc-800 transition-colors">
                        <td className="px-4 py-3 text-gray-700 dark:text-gray-300 font-medium">
                          {format(parseISO(r.date), 'dd/MM/yyyy')}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                             <div className="w-10 h-10 rounded-full overflow-hidden border border-gray-200 bg-gray-100 dark:border-zinc-700 dark:bg-zinc-700 flex items-center justify-center shrink-0">
                               {r.students?.photo_url ? (
                                 <img src={r.students.photo_url} alt={r.students.full_name || 'Aluno'} className="w-full h-full object-cover" />
                               ) : (
                                 <span className="text-[10px] font-bold text-gray-600 dark:text-gray-200">
                                   {getStudentInitials(r.students?.full_name)}
                                 </span>
                               )}
                             </div>
                             <div>
                               <button
                                 onClick={() => setSelectedTimelineStudent({ id: r.student_id, name: r.students?.full_name || '' })} 
                                 className="font-bold text-gray-800 dark:text-gray-200 hover:text-indigo-600 dark:hover:text-indigo-400 underline decoration-indigo-300 underline-offset-2 transition-colors text-left"
                                 title="Ver Linha do Tempo"
                               >
                                 {r.students?.full_name}
                               </button>
                               <div className="text-xs text-gray-500 dark:text-gray-400">{r.students?.grade} - {r.students?.enrollment_id}</div>
                               {r.is_intermittent && (
                                 <span className={`mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${r.is_intermittent_active === false ? 'bg-gray-200 text-gray-700 dark:bg-zinc-700 dark:text-gray-300' : 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300'}`}>
                                   <span className="material-symbols-outlined text-xs" aria-hidden="true">event_repeat</span>
                                   {r.is_intermittent_active === false ? 'Intermitente baixado' : 'Intermitente ativo'}
                                 </span>
                               )}
                             </div>
                           </div>
                           {recurrentStudents.has(r.student_id) && (
                             <div className="flex gap-1 mt-2">
                               <span className="flex items-center text-[10px] bg-red-100 text-red-700 px-1.5 py-0.5 rounded border border-red-200" title="Mais de 3 registros nos últimos 30 dias">
                                 <span className="material-symbols-outlined text-[12px] mr-0.5">warning</span> Reincidente
                               </span>
                               <button onClick={() => generateWhatsAppMessage(r.students?.full_name || '')} className="flex items-center text-[10px] bg-green-100 text-green-700 px-1.5 py-0.5 rounded border border-green-200 hover:bg-green-200 transition-colors" title="Notificar via WhatsApp">
                                 <span className="material-symbols-outlined text-[12px] mr-0.5">chat</span> Notificar
                               </button>
                             </div>
                           )}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {isEditing ? (
                            <select 
                              value={editDraft.type} 
                              onChange={e => setEditDraft({...editDraft, type: e.target.value as any})}
                              className="w-full min-w-[100px] border border-gray-300 rounded px-2 py-1 text-xs dark:bg-zinc-700 dark:border-zinc-600 dark:text-white outline-none"
                            >
                              <option value="FALTA_JUSTIFICADA">Falta</option>
                              <option value="ABONO">Abono</option>
                            </select>
                          ) : (
                            <span className={`px-2 py-1 rounded text-xs font-bold ${r.type === 'ABONO' ? 'bg-teal-100 text-teal-700' : 'bg-amber-100 text-amber-700'}`}>
                              {r.type === 'ABONO' ? 'Abono' : 'Falta'}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center">
                          <div className="flex flex-col items-center gap-1">
                            {r.is_intermittent && (
                              <button
                                type="button"
                                onClick={() => handleToggleIntermittent(r)}
                                className={`rounded-full px-3 py-1 text-xs font-bold transition-all shadow-sm ${r.is_intermittent_active === false ? 'bg-violet-100 text-violet-700 hover:bg-violet-200' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
                                aria-label={r.is_intermittent_active === false ? 'Reativar acompanhamento intermitente' : 'Dar baixa no acompanhamento intermitente'}
                              >
                                {r.is_intermittent_active === false ? 'Reativar' : 'Dar baixa'}
                              </button>
                            )}
                            <button 
                              onClick={() => handleToggleSigeduc(r.id, r.sigeduc_synced)} 
                              className={`px-3 py-1 rounded-full text-xs font-bold transition-all shadow-sm ${r.sigeduc_synced ? 'bg-green-500 text-white hover:bg-green-600' : 'bg-yellow-500 text-white hover:bg-yellow-600'}`}
                            >
                              {r.sigeduc_synced ? 'Baixado' : 'Pendente'}
                            </button>
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${getAbsenceStatus(r) === 'VALIDADA' ? 'bg-emerald-100 text-emerald-700' : getAbsenceStatus(r) === 'EM_ANALISE' ? 'bg-orange-100 text-orange-700' : 'bg-yellow-100 text-yellow-700'}`}>
                              {getAbsenceStatus(r)}
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          {isEditing ? (
                            <input 
                              type="text" 
                              value={editDraft.reason} 
                              onChange={e => setEditDraft({...editDraft, reason: e.target.value})}
                              className="w-full border border-gray-300 rounded px-2 py-1 text-xs dark:bg-zinc-700 dark:border-zinc-600 dark:text-white outline-none"
                              placeholder="Motivo..."
                            />
                          ) : (
                            <div className="text-xs text-gray-500 dark:text-gray-400 max-w-[200px] truncate" title={r.reason || 'Sem motivo'}>{r.reason || '-'}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center">
                           {isEditing ? (
                             <div className="flex gap-1 justify-center">
                               <button onClick={() => saveEditing(r.id)} className="text-green-600 hover:text-green-800 transition-colors p-1 bg-green-50 rounded shadow-sm" title="Salvar">
                                 <span className="material-symbols-outlined text-[18px]">check</span>
                               </button>
                               <button onClick={() => setEditingRowId(null)} className="text-gray-600 hover:text-gray-800 transition-colors p-1 bg-gray-100 rounded shadow-sm" title="Cancelar">
                                 <span className="material-symbols-outlined text-[18px]">close</span>
                               </button>
                             </div>
                           ) : (
                             <div className="flex gap-1 justify-center">
                               <button onClick={() => startEditing(r)} className="text-blue-500 hover:text-blue-700 transition-colors p-1 bg-blue-50 rounded shadow-sm" title="Editar">
                                 <span className="material-symbols-outlined text-[18px]">edit</span>
                               </button>
                               <button onClick={() => handleDelete(r.id, r.students?.full_name||'')} className="text-red-400 hover:text-red-600 transition-colors p-1 bg-red-50 rounded shadow-sm" title="Excluir">
                                 <span className="material-symbols-outlined text-[18px]">delete</span>
                               </button>
                             </div>
                           )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
             </table>
          </div>
        </>
      )}

      {/* ── RESUMO (DIARIO) ─────────────────────────────────────────────────── */}
      {activeTab === 'diario' && (() => {
        const diarioRecords = filteredAbsences.filter(a => format(parseISO(a.date), 'yyyy-MM-dd') === diarioDate);
        const diarioFaltas = diarioRecords.filter(a => a.type === 'FALTA_JUSTIFICADA').length;
        const diarioAbonos = diarioRecords.filter(a => a.type === 'ABONO').length;
        const isToday = diarioDate === format(new Date(), 'yyyy-MM-dd');

        return (
        <div className="space-y-5">
          {/* ── Date Navigator ──────────────────────────────── */}
          <div className="overflow-hidden rounded-2xl border border-amber-600 bg-gradient-to-r from-amber-500 via-amber-600 to-orange-500 shadow-lg shadow-amber-500/10">
            <div className="flex flex-col gap-4 p-4 text-white md:p-5 lg:flex-row lg:items-center lg:justify-between">
              <div>
                <p className="mb-1 text-[10px] font-bold uppercase tracking-[0.22em] text-amber-100">Diário de Registros</p>
                <h3 className="font-headline text-xl font-extrabold tracking-tight md:text-2xl">
                  {isToday ? 'Hoje' : format(parseISO(diarioDate), 'dd/MM/yyyy')}
                  {isToday && <span className="ml-2 text-sm font-medium text-amber-100">{format(parseISO(diarioDate), 'dd/MM/yyyy')}</span>}
                </h3>
                <p className="mt-1 text-xs text-amber-100/80">Navegue entre datas para visualizar os registros.</p>
              </div>

              <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto">
                {/* Navigation buttons */}
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setDiarioDate(format(subDays(parseISO(diarioDate), 1), 'yyyy-MM-dd'))}
                    className="flex min-h-[44px] items-center justify-center rounded-xl border border-white/20 bg-white/10 px-3 py-2 text-sm font-bold text-white backdrop-blur-sm hover:bg-white/20 transition-colors"
                    title="Dia anterior"
                  >
                    <span className="material-symbols-outlined text-lg">chevron_left</span>
                  </button>
                  <input
                    aria-label="Data do diário"
                    type="date"
                    value={diarioDate}
                    onChange={e => setDiarioDate(e.target.value)}
                    className="min-h-[44px] rounded-xl border border-white/20 bg-white px-3 py-2 text-sm font-bold text-gray-700 outline-none focus:ring-2 focus:ring-amber-200"
                  />
                  <button
                    onClick={() => {
                      const next = format(addDays(parseISO(diarioDate), 1), 'yyyy-MM-dd');
                      const today = format(new Date(), 'yyyy-MM-dd');
                      if (next <= today) setDiarioDate(next);
                    }}
                    disabled={isToday}
                    className="flex min-h-[44px] items-center justify-center rounded-xl border border-white/20 bg-white/10 px-3 py-2 text-sm font-bold text-white backdrop-blur-sm hover:bg-white/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    title="Próximo dia"
                  >
                    <span className="material-symbols-outlined text-lg">chevron_right</span>
                  </button>
                </div>

                {/* Quick presets */}
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setDiarioDate(format(new Date(), 'yyyy-MM-dd'))}
                    className={`min-h-[44px] rounded-xl px-4 py-2 text-xs font-bold transition-colors ${isToday ? 'bg-white text-amber-700 shadow-sm' : 'border border-white/20 bg-white/10 text-white hover:bg-white/20'}`}
                  >
                    Hoje
                  </button>
                  <button
                    onClick={() => setDiarioDate(format(subDays(new Date(), 1), 'yyyy-MM-dd'))}
                    className="min-h-[44px] rounded-xl border border-white/20 bg-white/10 px-4 py-2 text-xs font-bold text-white hover:bg-white/20 transition-colors"
                  >
                    Ontem
                  </button>
                </div>
              </div>
            </div>

            {/* Stats strip */}
            <div className="grid grid-cols-3 gap-px border-t border-amber-400/40 bg-amber-400/40">
              <div className="flex flex-col justify-center bg-white px-4 py-3 text-center">
                <p className="text-[10px] font-bold text-gray-500 uppercase">Total</p>
                <p className="text-2xl font-black text-gray-800">{diarioRecords.length}</p>
              </div>
              <div className="flex flex-col justify-center bg-amber-50 px-4 py-3 text-center">
                <p className="text-[10px] font-bold text-gray-500 uppercase">Faltas</p>
                <p className="text-2xl font-black text-amber-600">{diarioFaltas}</p>
              </div>
              <div className="flex flex-col justify-center bg-teal-50 px-4 py-3 text-center">
                <p className="text-[10px] font-bold text-gray-500 uppercase">Abonos</p>
                <p className="text-2xl font-black text-teal-600">{diarioAbonos}</p>
              </div>
            </div>
          </div>

          {/* ── Records for Selected Date ──────────────────────────────── */}
          <div className="rounded-2xl border border-gray-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-800/80 backdrop-blur p-5 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <h4 className="text-sm font-extrabold text-gray-800 dark:text-white flex items-center gap-2">
                <span className="material-symbols-outlined text-amber-500">event_note</span>
                Registros de {format(parseISO(diarioDate), 'dd/MM/yyyy')}
              </h4>
              <span className="text-xs font-bold px-3 py-1 rounded-full bg-gray-100 dark:bg-zinc-700 text-gray-600 dark:text-gray-300">
                {diarioRecords.length} registro{diarioRecords.length !== 1 ? 's' : ''}
              </span>
            </div>

            {diarioRecords.length === 0 ? (
              <div className="text-center py-10 text-gray-400 dark:text-gray-500">
                <span className="material-symbols-outlined text-5xl text-gray-200 dark:text-zinc-600 mb-3 block">event_available</span>
                <p className="text-sm font-bold text-gray-500 dark:text-gray-400">Nenhum registro nesta data</p>
                <p className="text-xs mt-1">Os lançamentos são feitos exclusivamente na aba Diário.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm border-collapse">
                  <thead className="bg-[#1F4E79] dark:bg-indigo-900 text-white">
                    <tr>
                      <th className="px-4 py-2.5 border border-gray-300/20 font-bold">Aluno</th>
                      <th className="px-4 py-2.5 border border-gray-300/20 font-bold">Turma</th>
                      <th className="px-4 py-2.5 border border-gray-300/20 font-bold text-center">Tipo</th>
                      <th className="px-4 py-2.5 border border-gray-300/20 font-bold">Motivo</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diarioRecords.map(r => (
                      <tr key={r.id} className="border-b border-gray-200 dark:border-zinc-700 hover:bg-gray-50 dark:hover:bg-zinc-800 transition-colors">
                        <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 dark:text-gray-300">
                          <div className="flex items-center gap-2">
                            <div className="w-7 h-7 rounded-full bg-gray-200 dark:bg-zinc-700 flex items-center justify-center shrink-0">
                              {r.students?.photo_url ? (
                                <img src={r.students.photo_url} alt="" className="w-full h-full object-cover rounded-full" />
                              ) : (
                                <span className="text-[9px] font-bold text-gray-500 dark:text-gray-400">{getStudentInitials(r.students?.full_name || '')}</span>
                              )}
                            </div>
                            <span className="font-medium truncate max-w-[200px]">{r.students?.full_name || '—'}</span>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 text-xs text-gray-500 dark:text-gray-400">{r.students?.grade || '—'}</td>
                        <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 text-center">
                          <span className={`inline-block text-[10px] font-bold px-2.5 py-1 rounded-full ${r.type === 'ABONO' ? 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400' : 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'}`}>
                            {r.type === 'ABONO' ? 'Abono' : 'Falta'}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 text-xs text-gray-600 dark:text-gray-400 max-w-[250px] truncate">{r.reason || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* ── Historical Summary Table ──────────────────────────────── */}
          <div className="rounded-2xl border border-gray-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-800/80 backdrop-blur p-5 shadow-sm">
            <h4 className="text-sm font-extrabold text-gray-800 dark:text-white flex items-center gap-2 mb-4">
              <span className="material-symbols-outlined text-indigo-500">calendar_month</span>
              Resumo por Data
            </h4>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm border-collapse">
                <thead className="bg-[#1F4E79] dark:bg-indigo-900 text-white">
                  <tr>
                    <th className="px-4 py-2 border border-gray-300/20">Data</th>
                    <th className="px-4 py-2 border border-gray-300/20 text-center">Faltas</th>
                    <th className="px-4 py-2 border border-gray-300/20 text-center">Abonos</th>
                    <th className="px-4 py-2 border border-gray-300/20 text-center">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(filteredAbsences.reduce((acc, rec) => {
                    const d = format(parseISO(rec.date), 'yyyy-MM-dd');
                    if (!acc[d]) acc[d] = { faltas: 0, abonos: 0 };
                    if (rec.type === 'FALTA_JUSTIFICADA') acc[d].faltas += 1;
                    else if (rec.type === 'ABONO') acc[d].abonos += 1;
                    return acc;
                  }, {} as Record<string, { faltas: number; abonos: number }>))
                  .sort(([a], [b]) => b.localeCompare(a))
                  .map(([date, counts]) => (
                    <tr
                      key={date}
                      onClick={() => setDiarioDate(date)}
                      className={`border-b border-gray-200 dark:border-zinc-700 cursor-pointer transition-colors ${diarioDate === date ? 'bg-amber-50 dark:bg-amber-900/20 ring-1 ring-amber-300' : 'hover:bg-gray-50 dark:hover:bg-zinc-800'}`}
                    >
                      <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 font-medium dark:text-gray-300">
                        <div className="flex items-center gap-2">
                          {diarioDate === date && <span className="material-symbols-outlined text-amber-500 text-sm">arrow_right</span>}
                          {format(parseISO(date), 'dd/MM/yyyy')}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 text-center text-amber-600 font-bold">{counts.faltas}</td>
                      <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 text-center text-teal-600 font-bold">{counts.abonos}</td>
                      <td className="px-4 py-2.5 border border-gray-200/50 dark:border-zinc-700 text-center font-bold text-gray-700 dark:text-gray-300">{counts.faltas + counts.abonos}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        );
      })()}

      {/* ── PAINEL DE FREQUÊNCIA ───────────────────────────────────────────── */}
      {activeTab === 'frequencia' && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-red-200 bg-white p-5 shadow-sm dark:border-red-900/50 dark:bg-zinc-800">
            <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.2em] text-red-600">Acompanhamento do ano letivo</p>
                <h3 className="mt-2 text-xl font-extrabold text-gray-900 dark:text-white">Painel de frequência por turma</h3>
                <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">Use os boletins para acompanhar a frequência oficial e investigar os alunos em alerta.</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">
                  Início
                  <input type="date" value={frequencyStartDate} onChange={e => setFrequencyStartDate(e.target.value)} className="rounded-lg border border-red-200 bg-white px-2 py-1 text-xs text-gray-700" />
                </label>
                <label className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">
                  Fim
                  <input type="date" value={frequencyEndDate} onChange={e => setFrequencyEndDate(e.target.value)} className="rounded-lg border border-red-200 bg-white px-2 py-1 text-xs text-gray-700" />
                </label>
                <select value={frequencyGrade} onChange={e => setFrequencyGrade(e.target.value)} className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">
                  <option value="ALL">Todas as turmas</option>
                  {frequencyGrades.map(grade => <option key={grade} value={grade}>{grade}</option>)}
                </select>
              </div>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
              <label className="rounded-xl border border-gray-200 p-3 dark:border-zinc-700">
                <span className="block text-xs font-bold uppercase text-gray-500">Limite mínimo</span>
                <div className="mt-1 flex items-center gap-2">
                  <input type="number" min="0" max="100" value={frequencyThreshold} onChange={e => setFrequencyThreshold(Math.min(100, Math.max(0, Number(e.target.value))))} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-lg font-black text-red-700" />
                  <span className="font-black text-gray-500">%</span>
                </div>
              </label>
              <label className="rounded-xl border border-gray-200 p-3 dark:border-zinc-700">
                <span className="block text-xs font-bold uppercase text-gray-500">Pesquisar aluno</span>
                <input type="search" value={frequencySearch} onChange={e => setFrequencySearch(e.target.value)} placeholder="Nome ou matrícula" className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
              </label>
              <div className="flex flex-col justify-center rounded-xl border border-red-200 bg-red-50 p-3">
                <span className="text-xs font-bold uppercase text-red-700">Abaixo de {frequencyThreshold}%</span>
                <span className="mt-1 text-3xl font-black text-red-700">{frequencyBelowThresholdRows.length}</span>
              </div>
              <div className="flex flex-col justify-center rounded-xl border border-gray-200 bg-gray-50 p-3 dark:border-zinc-700 dark:bg-zinc-900">
                <span className="text-xs font-bold uppercase text-gray-600 dark:text-gray-300">Alunos analisados</span>
                <span className="mt-1 text-3xl font-black text-gray-800 dark:text-white">{frequencyRows.length}</span>
              </div>
              <div className="flex flex-col justify-center rounded-xl border border-amber-200 bg-amber-50 p-3">
                <span className="text-xs font-bold uppercase text-amber-800">Sem dados confiáveis</span>
                <span className="mt-1 text-3xl font-black text-amber-800">{frequencyRows.filter(row => row.frequency === null).length}</span>
              </div>
            </div>

            {frequencyCalendarError && <p role="status" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">{frequencyCalendarError}</p>}
            {!frequencyBulletinRows.length && !frequencyCalendarError && (
              <p className="mt-3 rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-900">
                Sem boletim importado, a frequência é apenas uma estimativa com base nas faltas lançadas e nos dias úteis do período. Confirme no boletim antes de concluir a situação do estudante.
              </p>
            )}

            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end">
              <label className="flex-1 text-xs font-bold text-gray-600 dark:text-gray-300">
                Histórico compartilhado de boletins
                <select
                  value={selectedFrequencyImportId}
                  onChange={event => handleSelectFrequencyImport(event.target.value)}
                  disabled={frequencyHistoryLoading}
                  className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2.5 text-sm font-semibold text-gray-800 disabled:opacity-60 dark:border-zinc-600 dark:bg-zinc-900 dark:text-gray-100"
                >
                  <option value="">Usar estimativa do sistema</option>
                  {frequencyImportBatches.map(batch => (
                    <option key={batch.id} value={batch.id}>
                      {batch.grade || 'Todas as turmas'} · {format(parseISO(batch.period_start_date), 'dd/MM/yyyy')} a {format(parseISO(batch.period_end_date), 'dd/MM/yyyy')} · {format(parseISO(batch.created_at), 'dd/MM/yyyy HH:mm')} · {batch.file_name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={handleRefreshFrequencyHistory}
                disabled={frequencyHistoryLoading}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-bold text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-zinc-600 dark:text-gray-200"
              >
                <span className="material-symbols-outlined text-lg">refresh</span>
                Atualizar histórico
              </button>
            </div>
            {frequencyHistoryLoading && <p role="status" className="mt-2 text-xs font-semibold text-gray-500">Carregando histórico compartilhado...</p>}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <label className={`inline-flex items-center gap-2 rounded-xl bg-red-600 px-4 py-2.5 text-sm font-bold text-white ${frequencySaving || frequencyImportProcessing ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-red-700'}`}>
                <span className="material-symbols-outlined text-lg">upload_file</span>
                Importar boletim da turma
                <input
                  type="file"
                  accept=".pdf,application/pdf,.csv,.xlsx,.xls"
                  disabled={frequencySaving || frequencyImportProcessing}
                  className="hidden"
                  onChange={e => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    if (file) void handleFrequencyBulletinImport(file);
                  }}
                />
              </label>
              <span className="text-xs text-gray-500 dark:text-gray-400">PDF SIGEduc, CSV ou Excel</span>
              {frequencyUploadFileName && !selectedFrequencyImportId && frequencyBulletinRows.length > 0 && (
                <button
                  type="button"
                  onClick={handleSaveFrequencyBulletin}
                  disabled={frequencySaving}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-lg">save</span>
                  {frequencySaving ? 'Salvando...' : 'Salvar no histórico compartilhado'}
                </button>
              )}
              <button type="button" onClick={downloadFrequencyTemplate} className="inline-flex items-center gap-2 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-bold text-gray-700 hover:bg-gray-50 dark:border-zinc-600 dark:text-gray-200">
                <span className="material-symbols-outlined text-lg">download</span>
                Baixar modelo
              </button>
              {frequencyBulletinRows.length > 0 && (
                <button type="button" onClick={() => { setFrequencyBulletinRows([]); setSelectedFrequencyImportId(''); setFrequencyUploadFileName(''); setFrequencyImportMessage(''); }} className="rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-bold text-gray-600 hover:bg-gray-50 dark:border-zinc-600 dark:text-gray-300">
                  Usar dados do sistema
                </button>
              )}
            </div>
            {frequencyImportProcessing && (
              <p role="status" aria-live="polite" className="mt-3 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-900">
                Lendo o boletim PDF{frequencyImportProgress.total > 0 ? ` — página ${frequencyImportProgress.current} de ${frequencyImportProgress.total}` : ''}. Aguarde...
              </p>
            )}
            {frequencyImportMessage && <p role="status" className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800">{frequencyImportMessage}</p>}
            {frequencyImportError && <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">{frequencyImportError}</p>}
          </div>

          <section className="overflow-hidden rounded-2xl border border-red-200 bg-white shadow-sm dark:border-red-900/50 dark:bg-zinc-800">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-red-100 bg-red-50 px-5 py-4 dark:border-red-900/50 dark:bg-red-950/30">
              <div>
                <p className="text-[10px] font-black uppercase tracking-[0.18em] text-red-700 dark:text-red-300">Situação solicitada</p>
                <h4 className="mt-1 text-lg font-extrabold text-gray-900 dark:text-white">Alunos abaixo de {frequencyThreshold}% de frequência</h4>
                <p className="mt-1 text-xs text-gray-600 dark:text-gray-300">
                  Todas as turmas · ordem alfabética · mostra o último boletim salvo de cada aluno, sem depender do boletim selecionado no histórico.
                </p>
              </div>
              <span className="rounded-xl border border-red-200 bg-white px-3 py-2 text-center dark:border-red-800 dark:bg-zinc-900">
                <span className="block text-2xl font-black text-red-700">{frequencyBelowThresholdRows.length}</span>
                <span className="block text-[9px] font-black uppercase text-red-700">Alunos</span>
              </span>
            </div>
            {frequencyBelowThresholdRows.length === 0 ? (
              <p className="px-5 py-6 text-sm font-semibold text-gray-500 dark:text-gray-400">
                Nenhum aluno está abaixo do limite selecionado.
              </p>
            ) : (
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-left text-sm">
                  <thead className="sticky top-0 bg-gray-50 dark:bg-zinc-900">
                    <tr>
                      <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300">Aluno</th>
                      <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300">Turma</th>
                      <th className="px-4 py-3 text-center font-bold text-gray-600 dark:text-gray-300">Faltas</th>
                      <th className="px-4 py-3 text-center font-bold text-gray-600 dark:text-gray-300">Frequência</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-zinc-700">
                    {frequencyBelowThresholdRows.map(row => (
                      <tr key={row.studentId || `${row.enrollmentId}-${row.studentName}`} className="bg-red-50/50 dark:bg-red-950/20">
                        <td className="px-4 py-3">
                          <div className="font-bold text-gray-800 dark:text-gray-100">{row.studentName}</div>
                          <div className="mt-0.5 text-xs text-gray-500">{row.enrollmentId || 'Sem matrícula'}</div>
                        </td>
                        <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{row.grade || 'Sem turma'}</td>
                        <td className="px-4 py-3 text-center font-black text-amber-700">{row.absences}</td>
                        <td className="px-4 py-3 text-center">
                          <span className="rounded-full bg-red-100 px-3 py-1 font-black text-red-700">{row.frequency?.toFixed(1)}%</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="overflow-hidden rounded-2xl border border-rose-200 bg-white shadow-sm dark:border-rose-900/50 dark:bg-zinc-800">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rose-100 bg-gradient-to-r from-rose-50 via-red-50 to-orange-50 px-5 py-5 dark:border-rose-900/50 dark:from-rose-950/40 dark:via-red-950/30 dark:to-orange-950/20">
              <div>
                <p className="text-[10px] font-black uppercase tracking-[0.18em] text-rose-700 dark:text-rose-300">Acompanhamento preventivo</p>
                <h4 className="mt-1 text-lg font-extrabold text-gray-900 dark:text-white">Alunos no limite de faltas</h4>
                <p className="mt-1 text-xs text-gray-600 dark:text-gray-300">
                  Limite máximo: {MAX_ALLOWED_ABSENCES} faltas. O painel lista alunos que atingiram ou ultrapassaram esse total no período selecionado.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="rounded-xl border border-rose-200 bg-white/80 px-3 py-2 text-center dark:border-rose-800 dark:bg-zinc-900/70">
                  <span className="block text-2xl font-black text-rose-700 dark:text-rose-300">{frequencyRiskRows.length}</span>
                  <span className="block text-[9px] font-black uppercase tracking-wide text-rose-700 dark:text-rose-300">No limite ou acima</span>
                </span>
                <span className="rounded-xl border border-red-200 bg-red-100/80 px-3 py-2 text-center dark:border-red-900 dark:bg-red-950/50">
                  <span className="block text-2xl font-black text-red-800 dark:text-red-300">
                    {frequencyRiskRows.filter(row => row.absences > MAX_ALLOWED_ABSENCES).length}
                  </span>
                  <span className="block text-[9px] font-black uppercase tracking-wide text-red-800 dark:text-red-300">Acima de {MAX_ALLOWED_ABSENCES}</span>
                </span>
              </div>
            </div>
            {frequencyRiskRows.length === 0 ? (
              <div className="flex items-center gap-3 px-5 py-7">
                <span className="material-symbols-outlined flex h-11 w-11 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">task_alt</span>
                <div>
                  <p className="font-bold text-emerald-800 dark:text-emerald-300">Nenhum aluno atingiu o limite de {MAX_ALLOWED_ABSENCES} faltas</p>
                  <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">Não há alunos no limite ou acima dele com os filtros selecionados.</p>
                </div>
              </div>
            ) : (
              <div className="grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-3">
                {frequencyRiskRows.map(row => {
                  const overLimit = row.absences > MAX_ALLOWED_ABSENCES;
                  const cardColors = overLimit
                    ? 'border-red-300 bg-gradient-to-br from-red-50 to-rose-100 dark:border-red-900 dark:from-red-950/50 dark:to-rose-950/30'
                    : 'border-amber-300 bg-gradient-to-br from-amber-50 to-orange-50 dark:border-amber-900 dark:from-amber-950/40 dark:to-orange-950/20';
                  const badgeColors = overLimit
                    ? 'bg-red-700 text-white dark:bg-red-600'
                    : 'bg-amber-500 text-amber-950 dark:bg-amber-400 dark:text-amber-950';

                  return (
                    <article key={row.studentId || `${row.enrollmentId}-${row.studentName}`} className={`rounded-2xl border p-4 shadow-sm ${cardColors}`}>
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h5 className="truncate font-extrabold text-gray-900 dark:text-white">{row.studentName}</h5>
                          <p className="mt-1 truncate text-xs text-gray-600 dark:text-gray-300">
                            {row.grade || 'Sem turma'} · {row.enrollmentId || 'Sem matrícula'}
                          </p>
                        </div>
                        <span className={`shrink-0 rounded-full px-2.5 py-1 text-[9px] font-black uppercase tracking-wide ${badgeColors}`}>
                          {overLimit ? 'Acima do limite' : 'No limite'}
                        </span>
                      </div>

                      <div className="mt-4 flex items-end justify-between gap-3">
                        <div>
                          <p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Faltas acumuladas</p>
                          <p className={`mt-0.5 text-3xl font-black ${overLimit ? 'text-red-800 dark:text-red-300' : 'text-amber-800 dark:text-amber-300'}`}>
                            {row.absences}
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Limite máximo</p>
                          <p className="mt-1 text-lg font-extrabold text-gray-700 dark:text-gray-200">{MAX_ALLOWED_ABSENCES}</p>
                        </div>
                      </div>

                      <div className="mt-3 h-2 overflow-hidden rounded-full bg-white/80 dark:bg-black/30">
                        <div
                          className={`h-full rounded-full ${overLimit ? 'bg-red-600' : 'bg-amber-500'}`}
                          style={{ width: `${Math.min(100, (row.absences / MAX_ALLOWED_ABSENCES) * 100)}%` }}
                        />
                      </div>

                      <div className="mt-4 grid grid-cols-3 divide-x divide-black/10 rounded-xl bg-white/70 py-2 text-center dark:divide-white/10 dark:bg-black/20">
                        <div>
                          <p className="text-[9px] font-bold uppercase text-gray-500 dark:text-gray-400">Faltas</p>
                          <p className="mt-0.5 font-black text-gray-800 dark:text-gray-100">{row.absences}</p>
                        </div>
                        <div>
                          <p className="text-[9px] font-bold uppercase text-gray-500 dark:text-gray-400">Limite</p>
                          <p className="mt-0.5 font-black text-gray-800 dark:text-gray-100">{row.maximumAbsences}</p>
                        </div>
                        <div>
                          <p className="text-[9px] font-bold uppercase text-gray-500 dark:text-gray-400">Excedente</p>
                          <p className={`mt-0.5 font-black ${row.excessAbsences > 0 ? 'text-red-700 dark:text-red-300' : 'text-gray-800 dark:text-gray-100'}`}>
                            {row.excessAbsences}
                          </p>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <section className="overflow-hidden rounded-2xl border border-indigo-200 bg-white text-gray-900 shadow-sm dark:border-indigo-800 dark:bg-zinc-900 dark:text-gray-100 print:hidden">
            <header className="border-b border-indigo-200 bg-indigo-50 px-5 py-5 dark:border-indigo-900 dark:bg-indigo-950">
              <p className="text-[10px] font-black uppercase tracking-[0.18em] text-indigo-800 dark:text-indigo-200">Relatório de recuperação</p>
              <h4 className="mt-1 text-xl font-black text-gray-950 dark:text-white">Monte a relação por turma</h4>
              <p className="mt-1 max-w-3xl text-sm text-gray-700 dark:text-indigo-100">
                Cada prova tem sua própria turma, matéria, professor, data e lista de alunos. A lista usa somente alunos cadastrados no sistema.
              </p>
            </header>

            <div className="grid gap-4 border-b border-gray-200 bg-gray-50 p-4 dark:border-zinc-700 dark:bg-zinc-900 sm:p-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <div className="rounded-xl border-2 border-gray-200 bg-white p-4 dark:border-zinc-700 dark:bg-zinc-950">
                <h5 className="font-extrabold text-gray-950 dark:text-white">Salvar para continuar depois</h5>
                <p className="mt-1 text-xs text-gray-700 dark:text-gray-300">
                  Relações salvas no banco ficam disponíveis para os administradores autorizados em qualquer dispositivo.
                </p>
                <label className="mt-3 block text-xs font-bold text-gray-800 dark:text-gray-100">
                  Nome da relação
                  <input
                    type="text"
                    value={recoveryRelationTitle}
                    onChange={event => {
                      setRecoveryRelationTitle(event.target.value);
                      setRecoveryRelationsError('');
                      setRecoveryRelationsMessage('');
                    }}
                    placeholder="Ex.: Recuperação final — 1º trimestre"
                    className="mt-1 block w-full rounded-xl border-2 border-gray-300 bg-white px-3 py-3 text-sm font-medium text-gray-950 outline-none placeholder:text-gray-500 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-zinc-600 dark:bg-zinc-900 dark:text-white dark:placeholder:text-gray-400 dark:focus:ring-indigo-900"
                  />
                </label>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSaveRecoveryRelation()}
                    disabled={recoveryRelationsSaving || !recoveryRelationTitle.trim() || !recoveryExamEntriesComplete}
                    className="inline-flex items-center gap-2 rounded-lg bg-indigo-700 px-4 py-2.5 text-xs font-black text-white hover:bg-indigo-800 disabled:cursor-not-allowed disabled:bg-gray-400 dark:disabled:bg-zinc-700"
                  >
                    <span className="material-symbols-outlined text-base">{recoveryRelationsSaving ? 'sync' : 'save'}</span>
                    {recoveryRelationsSaving ? 'Salvando...' : recoveryCurrentRelationId ? 'Atualizar relação salva' : 'Salvar relação'}
                  </button>
                  {recoveryCurrentRelationId && (
                    <button
                      type="button"
                      onClick={() => void handleSaveRecoveryRelation(true)}
                      disabled={recoveryRelationsSaving || !recoveryRelationTitle.trim() || !recoveryExamEntriesComplete}
                      className="rounded-lg border-2 border-indigo-300 bg-white px-4 py-2.5 text-xs font-bold text-indigo-800 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-indigo-800 dark:bg-zinc-900 dark:text-indigo-200 dark:hover:bg-indigo-950"
                    >
                      Salvar como nova
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      if (recoveryExamEntries.length > 0 && !window.confirm('Iniciar uma relação nova? As alterações não salvas desta relação serão descartadas.')) return;
                      setRecoveryCurrentRelationId(null);
                      setRecoveryRelationTitle('');
                      setRecoveryExamEntries([]);
                      setRecoveryGradeNames({});
                      setRecoveryStudentSearchByEntry({});
                      setRecoveryReportReady(false);
                      setRecoveryRelationsError('');
                      setRecoveryRelationsMessage('');
                    }}
                    disabled={recoveryRelationsSaving}
                    className="rounded-lg border-2 border-gray-300 bg-white px-4 py-2.5 text-xs font-bold text-gray-800 hover:bg-gray-100 disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-gray-100 dark:hover:bg-zinc-800"
                  >
                    Nova relação
                  </button>
                </div>
                {recoveryRelationsError && (
                  <p role="alert" className="mt-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
                    {recoveryRelationsError}
                  </p>
                )}
                {recoveryRelationsMessage && (
                  <p role="status" className="mt-3 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
                    {recoveryRelationsMessage}
                  </p>
                )}
              </div>

              <div className="rounded-xl border-2 border-gray-200 bg-white p-4 dark:border-zinc-700 dark:bg-zinc-950">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h5 className="font-extrabold text-gray-950 dark:text-white">Registros por turma</h5>
                    <span className="rounded-full bg-indigo-100 px-2.5 py-1 text-xs font-black text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
                      {visibleRecoverySavedGrades.length} de {recoverySavedRelationsByGrade.length} turmas
                    </span>
                  </div>
                  {recoverySavedRelations.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={recoveryPrintRelations.length > 0}
                        onClick={() => setRecoverySelectedSavedRelationIds(previous =>
                          recoverySavedRelations.every(relation => previous.includes(relation.id))
                            ? []
                            : recoverySavedRelations.map(relation => relation.id)
                        )}
                        className="rounded-lg border border-indigo-300 bg-white px-3 py-2 text-xs font-bold text-indigo-800 hover:bg-indigo-50 disabled:opacity-50 dark:border-indigo-800 dark:bg-zinc-900 dark:text-indigo-200 dark:hover:bg-indigo-950"
                      >
                        {recoverySavedRelations.every(relation => recoverySelectedSavedRelationIds.includes(relation.id))
                          ? 'Desmarcar todas'
                          : 'Selecionar todas'}
                      </button>
                      {recoverySelectedSavedRelationIds.length > 0 && (
                        <button
                          type="button"
                          disabled={recoveryPrintRelations.length > 0}
                          onClick={() => handlePrintSavedRecoveryRelations(recoverySavedRelations.filter(relation =>
                            recoverySelectedSavedRelationIds.includes(relation.id)
                          ))}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-2 text-xs font-black text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-gray-400 dark:disabled:bg-zinc-700"
                        >
                          <span className="material-symbols-outlined text-base">print</span>
                          Imprimir selecionadas ({recoverySavedRelations.filter(relation => recoverySelectedSavedRelationIds.includes(relation.id)).length})
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {!recoveryRelationsLoading && recoverySavedRelations.length > 0 && (
                  <label className="relative mt-3 block">
                    <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-lg text-gray-500 dark:text-gray-400">search</span>
                    <input
                      type="search"
                      value={recoverySavedSearch}
                      onChange={event => {
                        setRecoverySavedSearch(event.target.value);
                        if (event.target.value.trim()) setRecoverySavedGradeOpen(null);
                      }}
                      placeholder="Buscar turma, relação, matéria, professor ou aluno"
                      aria-label="Buscar nos registros salvos"
                      className="block w-full rounded-xl border-2 border-gray-300 bg-white py-3 pl-10 pr-10 text-sm font-medium text-gray-950 outline-none placeholder:text-gray-500 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-zinc-600 dark:bg-zinc-900 dark:text-white dark:placeholder:text-gray-400 dark:focus:ring-indigo-900"
                    />
                    {recoverySavedSearch && (
                      <button
                        type="button"
                        aria-label="Limpar busca"
                        onClick={() => setRecoverySavedSearch('')}
                        className="material-symbols-outlined absolute right-3 top-1/2 -translate-y-1/2 rounded-full p-1 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-zinc-800"
                      >
                        close
                      </button>
                    )}
                  </label>
                )}
                {recoveryRelationsLoading ? (
                  <p className="mt-3 text-sm text-gray-700 dark:text-gray-300">Carregando registros...</p>
                ) : recoverySavedRelations.length === 0 ? (
                  <p className="mt-3 text-sm text-gray-700 dark:text-gray-300">As turmas com relações salvas aparecerão aqui.</p>
                ) : visibleRecoverySavedGrades.length === 0 ? (
                  <p className="mt-3 rounded-lg bg-gray-50 px-3 py-5 text-center text-sm font-semibold text-gray-700 dark:bg-zinc-900 dark:text-gray-300">
                    Nenhum registro corresponde à busca.
                  </p>
                ) : (
                  <div className="mt-3 space-y-2">
                    {visibleRecoverySavedGrades.map(group => {
                      const expanded = Boolean(recoverySavedSearch.trim()) || recoverySavedGradeOpen === group.grade;
                      const groupRelationIds = group.relations.map(item => item.relation.id);
                      const selectedInGroup = groupRelationIds.filter(id => recoverySelectedSavedRelationIds.includes(id)).length;
                      const allGroupRelationsSelected = selectedInGroup === groupRelationIds.length;
                      return (
                        <section key={group.grade} className="overflow-hidden rounded-xl border-2 border-gray-200 dark:border-zinc-700">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            disabled={Boolean(recoverySavedSearch.trim())}
                            onClick={() => setRecoverySavedGradeOpen(expanded ? null : group.grade)}
                            className="flex w-full items-center justify-between gap-3 bg-gray-50 px-4 py-3 text-left hover:bg-indigo-50 disabled:cursor-default dark:bg-zinc-900 dark:hover:bg-indigo-950/50"
                          >
                            <span className="flex min-w-0 items-center gap-3">
                              <span className="material-symbols-outlined text-indigo-700 dark:text-indigo-300">
                                {expanded ? 'folder_open' : 'folder'}
                              </span>
                              <span className="min-w-0">
                                <span className="block truncate text-sm font-black uppercase text-gray-950 dark:text-white">{group.displayGrade}</span>
                                <span className="mt-0.5 block text-xs text-gray-700 dark:text-gray-300">
                                  {group.relationCount} registro(s) · {group.examCount} prova(s)
                                  {selectedInGroup > 0 ? ` · ${selectedInGroup} selecionado(s)` : ''}
                                </span>
                              </span>
                            </span>
                            <span className="material-symbols-outlined text-gray-600 dark:text-gray-300">
                              {expanded ? 'expand_less' : 'expand_more'}
                            </span>
                          </button>

                          {expanded && (
                            <div className="space-y-2 border-t border-gray-200 bg-white p-3 dark:border-zinc-700 dark:bg-zinc-950">
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-indigo-50 px-3 py-2 dark:bg-indigo-950/50">
                                <span className="text-xs font-semibold text-indigo-950 dark:text-indigo-100">
                                  {group.examCount} prova(s) cadastrada(s) nesta turma
                                </span>
                                <button
                                  type="button"
                                  disabled={recoveryPrintRelations.length > 0}
                                  onClick={() => setRecoverySelectedSavedRelationIds(previous => allGroupRelationsSelected
                                    ? previous.filter(id => !groupRelationIds.includes(id))
                                    : [...new Set([...previous, ...groupRelationIds])]
                                  )}
                                  className="rounded-lg border border-indigo-300 bg-white px-3 py-1.5 text-[11px] font-bold text-indigo-800 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800 dark:bg-zinc-900 dark:text-indigo-200 dark:hover:bg-indigo-950"
                                >
                                  {allGroupRelationsSelected ? 'Desmarcar relações da turma' : 'Selecionar relações da turma'}
                                </button>
                              </div>
                              {group.relations.map(({ relation, entries, studentCount }) => (
                                <article
                                  key={`${group.grade}-${relation.id}`}
                                  className={`rounded-lg border p-3 ${recoveryCurrentRelationId === relation.id ? 'border-indigo-400 bg-indigo-50/60 dark:border-indigo-700 dark:bg-indigo-950/40' : 'border-gray-200 bg-gray-50 dark:border-zinc-700 dark:bg-zinc-900'}`}
                                >
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                                      <input
                                        type="checkbox"
                                        aria-label={`Selecionar ${relation.title} para impressão em lote`}
                                        checked={recoverySelectedSavedRelationIds.includes(relation.id)}
                                        disabled={recoveryPrintRelations.length > 0}
                                        onChange={event => setRecoverySelectedSavedRelationIds(previous =>
                                          event.target.checked
                                            ? [...new Set([...previous, relation.id])]
                                            : previous.filter(id => id !== relation.id)
                                        )}
                                        className="mt-0.5 h-4 w-4 shrink-0 rounded border-2 border-gray-400 text-indigo-700 focus:ring-indigo-600 dark:border-gray-500"
                                      />
                                      <span className="min-w-0">
                                        <span className="block break-words text-sm font-extrabold text-gray-950 dark:text-white">{relation.title}</span>
                                        <span className="mt-0.5 block text-[11px] text-gray-700 dark:text-gray-300">
                                          {entries.length} prova(s) nesta turma · {studentCount} aluno(s)
                                        </span>
                                      </span>
                                    </label>
                                    <div className="flex shrink-0 gap-1.5">
                                      <button
                                        type="button"
                                        disabled={recoveryPrintRelations.length > 0}
                                        onClick={() => handlePrintSavedRecoveryRelations([relation])}
                                        title="Imprimir esta relação salva"
                                        aria-label={`Imprimir ${relation.title}`}
                                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-50"
                                      >
                                        <span className="material-symbols-outlined text-lg">print</span>
                                      </button>
                                      <button
                                        type="button"
                                        disabled={recoveryRelationsSaving}
                                        onClick={() => handleOpenSavedRecoveryRelation(relation)}
                                        className="rounded-lg bg-indigo-700 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-800 disabled:opacity-50"
                                      >
                                        {recoveryCurrentRelationId === relation.id ? 'Editando' : 'Abrir'}
                                      </button>
                                      <details className="relative">
                                        <summary className="flex h-9 cursor-pointer list-none items-center rounded-lg border border-gray-300 bg-white px-3 text-xs font-bold text-gray-800 hover:bg-gray-100 dark:border-zinc-600 dark:bg-zinc-950 dark:text-gray-100 dark:hover:bg-zinc-800">
                                          Mais
                                        </summary>
                                        <div className="absolute right-0 z-10 mt-1 min-w-36 rounded-lg border border-gray-200 bg-white p-1 shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                                          <button
                                            type="button"
                                            disabled={recoveryRelationsSaving}
                                            onClick={() => void handleDeleteSavedRecoveryRelation(relation)}
                                            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-xs font-bold text-red-800 hover:bg-red-50 disabled:opacity-50 dark:text-red-200 dark:hover:bg-red-950"
                                          >
                                            <span className="material-symbols-outlined text-base">delete</span>
                                            Excluir relação
                                          </button>
                                        </div>
                                      </details>
                                    </div>
                                  </div>

                                  <details className="mt-3 rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-950">
                                    <summary className="cursor-pointer rounded-lg px-3 py-2 text-xs font-bold text-indigo-800 hover:bg-indigo-50 dark:text-indigo-200 dark:hover:bg-indigo-950/50">
                                      Ver matérias, professores, datas e alunos
                                    </summary>
                                    <div className="grid gap-2 border-t border-gray-200 p-3 sm:grid-cols-2 dark:border-zinc-700">
                                      {entries.map(entry => {
                                        const students = allStudents
                                          .filter(student => entry.studentIds.includes(student.id))
                                          .sort((a, b) => a.full_name.localeCompare(b.full_name, 'pt-BR'));
                                        return (
                                          <div key={entry.id} className="rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-zinc-700 dark:bg-zinc-900">
                                            <div className="flex flex-wrap items-center justify-between gap-1">
                                              <span className="text-xs font-black text-gray-950 dark:text-white">{entry.subject || 'Matéria sem nome'}</span>
                                              <span className="text-[11px] font-bold text-indigo-800 dark:text-indigo-200">
                                                {entry.examDate ? format(parseISO(entry.examDate), 'dd/MM/yyyy') : 'Sem data'}
                                              </span>
                                            </div>
                                            <p className="mt-1 text-[11px] text-gray-700 dark:text-gray-300">
                                              Professor(a): {entry.teacher || 'Não informado'}
                                            </p>
                                            <p className="mt-2 border-t border-gray-200 pt-2 text-[11px] leading-relaxed text-gray-800 dark:border-zinc-700 dark:text-gray-200">
                                              {students.length > 0
                                                ? students.map(student => student.full_name).join(' · ')
                                                : `${entry.studentIds.length} aluno(s) selecionado(s)`}
                                            </p>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </details>
                                </article>
                              ))}
                            </div>
                          )}
                        </section>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {allStudents.length === 0 ? (
              <p className="p-6 text-sm font-semibold text-gray-700 dark:text-gray-200">
                {frequencyHistoryLoading ? 'Carregando alunos do sistema...' : 'Não há alunos cadastrados no sistema.'}
              </p>
            ) : (
              <div className="space-y-4 p-4 sm:p-6">
                <datalist id="recovery-subject-suggestions">
                  {recoverySubjects.map(subject => <option key={subject} value={subject} />)}
                </datalist>
                {recoveryExamEntries.length === 0 && (
                  <div className="rounded-xl border-2 border-dashed border-gray-300 bg-gray-50 px-5 py-8 text-center dark:border-zinc-600 dark:bg-zinc-800">
                    <span className="material-symbols-outlined text-4xl text-indigo-700 dark:text-indigo-300">event_note</span>
                    <h5 className="mt-2 font-extrabold text-gray-900 dark:text-white">Nenhuma prova adicionada</h5>
                    <p className="mt-1 text-sm text-gray-700 dark:text-gray-300">Comece adicionando uma matéria para montar a primeira lista de recuperação.</p>
                  </div>
                )}

                {recoveryExamEntries.map((entry, index) => {
                  const classStudents = allStudents
                    .filter(student => (student.grade.trim() || 'Sem turma') === entry.grade)
                    .sort((a, b) => a.full_name.localeCompare(b.full_name, 'pt-BR'));
                  const search = normalizeText(recoveryStudentSearchByEntry[entry.id] || '');
                  const visibleStudents = classStudents.filter(student =>
                    !search
                    || normalizeText(student.full_name).includes(search)
                    || normalizeText(student.enrollment_id).includes(search)
                  );
                  const visibleStudentIds = visibleStudents.map(student => student.id);
                  const allVisibleSelected = visibleStudentIds.length > 0
                    && visibleStudentIds.every(studentId => entry.studentIds.includes(studentId));
                  const displayedGrade = recoveryGradeNames[entry.grade]?.trim() || entry.grade;

                  return (
                    <article key={entry.id} className="overflow-hidden rounded-2xl border-2 border-gray-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-950">
                      <div className="flex items-center justify-between gap-3 border-b border-gray-200 bg-gray-50 px-4 py-3 dark:border-zinc-700 dark:bg-zinc-900">
                        <div className="flex items-center gap-3">
                          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-700 text-sm font-black text-white">{index + 1}</span>
                          <div>
                            <h5 className="font-extrabold text-gray-950 dark:text-white">Prova / matéria</h5>
                            <p className="text-xs text-gray-700 dark:text-gray-300">
                              {entry.studentIds.length} aluno(s) · {displayedGrade || 'Escolha uma turma'}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          aria-label={`Remover prova ${index + 1}`}
                          onClick={() => {
                            setRecoveryReportReady(false);
                            setRecoveryExamEntries(previous => previous.filter(item => item.id !== entry.id));
                            setRecoveryStudentSearchByEntry(previous => {
                              const next = { ...previous };
                              delete next[entry.id];
                              return next;
                            });
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-red-300 bg-white px-3 py-2 text-xs font-bold text-red-700 hover:bg-red-50 dark:border-red-800 dark:bg-zinc-900 dark:text-red-300 dark:hover:bg-red-950"
                        >
                          <span className="material-symbols-outlined text-base">delete</span>
                          Remover
                        </button>
                      </div>

                      <div className="grid gap-4 p-4 lg:grid-cols-2">
                        <div className="space-y-3">
                          <label className="block text-xs font-extrabold text-gray-800 dark:text-gray-100">
                            1. Turma
                            <select
                              value={entry.grade}
                              onChange={event => updateRecoveryExamEntry(entry.id, { grade: event.target.value, studentIds: [] })}
                              className="mt-1.5 block w-full rounded-xl border-2 border-gray-300 bg-white px-3 py-3 text-sm font-bold text-gray-950 outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-zinc-600 dark:bg-zinc-900 dark:text-white dark:focus:ring-indigo-900"
                            >
                              <option value="">Selecione a turma</option>
                              {recoveryStudentGrades.map(grade => <option key={grade} value={grade}>{grade}</option>)}
                            </select>
                          </label>
                          {entry.grade && (
                            <label className="block text-xs font-extrabold text-gray-800 dark:text-gray-100">
                              Nome alternativo da turma no relatório <span className="font-medium text-gray-600 dark:text-gray-400">(opcional)</span>
                              <input
                                type="text"
                                value={recoveryGradeNames[entry.grade] || ''}
                                onChange={event => {
                                  setRecoveryReportReady(false);
                                  setRecoveryGradeNames(previous => ({ ...previous, [entry.grade]: event.target.value }));
                                }}
                                placeholder="Ex.: 1º ANO TÉCNICO"
                                className="mt-1.5 block w-full rounded-xl border-2 border-gray-300 bg-white px-3 py-3 text-sm font-semibold text-gray-950 outline-none placeholder:text-gray-500 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-zinc-600 dark:bg-zinc-900 dark:text-white dark:placeholder:text-gray-400 dark:focus:ring-indigo-900"
                              />
                            </label>
                          )}
                          <div className="block text-xs font-extrabold text-gray-800 dark:text-gray-100">
                            <div className="flex items-center justify-between gap-2">
                              <span>2. Matéria</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setRecoveryNewSubject(entry.subject);
                                  setRecoveryAddingSubjectEntryId(previous =>
                                    previous === entry.id ? null : entry.id,
                                  );
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-white px-2.5 py-1.5 text-[11px] font-black text-indigo-800 hover:bg-indigo-50 dark:border-indigo-800 dark:bg-zinc-900 dark:text-indigo-200 dark:hover:bg-indigo-950"
                              >
                                <span className="material-symbols-outlined text-sm">add</span>
                                Adicionar matéria
                              </button>
                            </div>
                            {recoveryAddingSubjectEntryId === entry.id ? (
                              <div className="mt-1.5 flex gap-2">
                                <input
                                  type="text"
                                  value={recoveryNewSubject}
                                  onChange={event => setRecoveryNewSubject(event.target.value)}
                                  onKeyDown={event => {
                                    if (event.key === 'Enter') {
                                      event.preventDefault();
                                      addRecoveryCustomSubject(entry.id);
                                    }
                                  }}
                                  placeholder="Nome da nova matéria"
                                  autoFocus
                                  className="min-w-0 flex-1 rounded-xl border-2 border-indigo-400 bg-white px-3 py-3 text-sm font-semibold text-gray-950 outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-indigo-700 dark:bg-zinc-900 dark:text-white dark:focus:ring-indigo-900"
                                />
                                <button
                                  type="button"
                                  disabled={!recoveryNewSubject.trim()}
                                  onClick={() => addRecoveryCustomSubject(entry.id)}
                                  className="rounded-xl bg-indigo-700 px-3 py-2 text-xs font-black text-white hover:bg-indigo-800 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  Salvar
                                </button>
                              </div>
                            ) : (
                              <input
                                type="text"
                                list="recovery-subject-suggestions"
                                value={entry.subject}
                                onChange={event => updateRecoveryExamEntry(entry.id, { subject: event.target.value })}
                                placeholder="Digite ou selecione a matéria"
                                className="mt-1.5 block w-full rounded-xl border-2 border-gray-300 bg-white px-3 py-3 text-sm font-semibold text-gray-950 outline-none placeholder:text-gray-500 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-zinc-600 dark:bg-zinc-900 dark:text-white dark:placeholder:text-gray-400 dark:focus:ring-indigo-900"
                              />
                            )}
                            {recoveryAddingSubjectEntryId === entry.id && (
                              <button
                                type="button"
                                onClick={() => {
                                  setRecoveryAddingSubjectEntryId(null);
                                  setRecoveryNewSubject('');
                                }}
                                className="mt-1 text-xs font-bold text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white"
                              >
                                Cancelar
                              </button>
                            )}
                          </div>
                          <div className="grid gap-3 sm:grid-cols-2">
                            <label className="block text-xs font-extrabold text-gray-800 dark:text-gray-100">
                              3. Professor(a)
                              <input
                                type="text"
                                value={entry.teacher}
                                onChange={event => updateRecoveryExamEntry(entry.id, { teacher: event.target.value })}
                                placeholder="Nome do professor"
                                className="mt-1.5 block w-full rounded-xl border-2 border-gray-300 bg-white px-3 py-3 text-sm font-semibold text-gray-950 outline-none placeholder:text-gray-500 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-zinc-600 dark:bg-zinc-900 dark:text-white dark:placeholder:text-gray-400 dark:focus:ring-indigo-900"
                              />
                            </label>
                            <label className="block text-xs font-extrabold text-gray-800 dark:text-gray-100">
                              4. Data da prova
                              <input
                                type="date"
                                value={entry.examDate}
                                onChange={event => updateRecoveryExamEntry(entry.id, { examDate: event.target.value })}
                                className="mt-1.5 block w-full rounded-xl border-2 border-gray-300 bg-white px-3 py-3 text-sm font-semibold text-gray-950 outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 dark:border-zinc-600 dark:bg-zinc-900 dark:text-white dark:focus:ring-indigo-900"
                              />
                            </label>
                          </div>
                        </div>

                        <div className="rounded-xl border-2 border-gray-200 bg-gray-50 p-3 dark:border-zinc-700 dark:bg-zinc-900">
                          <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                            <div>
                              <h6 className="text-sm font-black text-gray-950 dark:text-white">5. Alunos da turma</h6>
                              <p className="text-xs text-gray-700 dark:text-gray-300">
                                {entry.grade ? `${classStudents.length} aluno(s) no cadastro` : 'Escolha a turma primeiro'}
                                {' · '}{entry.studentIds.length} selecionado(s)
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={!entry.grade || visibleStudents.length === 0}
                              onClick={() => updateRecoveryExamEntry(entry.id, {
                                studentIds: allVisibleSelected
                                  ? entry.studentIds.filter(studentId => !visibleStudentIds.includes(studentId))
                                  : [...new Set([...entry.studentIds, ...visibleStudentIds])],
                              })}
                              className="rounded-lg border-2 border-indigo-300 bg-white px-3 py-2 text-xs font-extrabold text-indigo-800 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-indigo-800 dark:bg-zinc-950 dark:text-indigo-200 dark:hover:bg-indigo-950"
                            >
                              {allVisibleSelected ? 'Desmarcar exibidos' : 'Selecionar exibidos'}
                            </button>
                          </div>
                          <input
                            type="search"
                            value={recoveryStudentSearchByEntry[entry.id] || ''}
                            onChange={event => setRecoveryStudentSearchByEntry(previous => ({ ...previous, [entry.id]: event.target.value }))}
                            disabled={!entry.grade}
                            placeholder="Filtrar por nome ou matrícula"
                            className="mb-2 block w-full rounded-lg border-2 border-gray-300 bg-white px-3 py-2.5 text-sm font-medium text-gray-950 outline-none placeholder:text-gray-500 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-200 disabled:bg-gray-100 dark:border-zinc-600 dark:bg-zinc-950 dark:text-white dark:placeholder:text-gray-400 dark:disabled:bg-zinc-800 dark:focus:ring-indigo-900"
                          />
                          <div className="max-h-64 overflow-y-auto rounded-lg border-2 border-gray-300 bg-white dark:border-zinc-600 dark:bg-zinc-950">
                            {!entry.grade ? (
                              <p className="p-5 text-center text-sm font-semibold text-gray-700 dark:text-gray-300">Selecione uma turma para listar os alunos.</p>
                            ) : visibleStudents.length === 0 ? (
                              <p className="p-5 text-center text-sm font-semibold text-gray-700 dark:text-gray-300">Nenhum aluno corresponde à busca nesta turma.</p>
                            ) : visibleStudents.map(student => {
                              const checked = entry.studentIds.includes(student.id);
                              return (
                                <label key={student.id} className={`flex cursor-pointer items-center gap-3 border-b border-gray-200 px-3 py-3 last:border-b-0 dark:border-zinc-800 ${checked ? 'bg-indigo-50 dark:bg-indigo-950/60' : 'hover:bg-gray-50 dark:hover:bg-zinc-900'}`}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={event => updateRecoveryExamEntry(entry.id, {
                                      studentIds: event.target.checked
                                        ? [...entry.studentIds, student.id]
                                        : entry.studentIds.filter(studentId => studentId !== student.id),
                                    })}
                                    className="h-5 w-5 shrink-0 rounded border-2 border-gray-400 text-indigo-700 focus:ring-indigo-600 dark:border-gray-500"
                                  />
                                  <span className="min-w-0">
                                    <span className="block truncate text-sm font-bold text-gray-950 dark:text-white">{student.full_name}</span>
                                    <span className="block text-xs font-medium text-gray-700 dark:text-gray-300">Matrícula: {student.enrollment_id || 'não informada'}</span>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}

                <div className="flex flex-col justify-between gap-3 rounded-xl border border-gray-200 bg-gray-50 p-4 dark:border-zinc-700 dark:bg-zinc-900 sm:flex-row sm:items-center">
                  <div>
                    <p className="font-extrabold text-gray-950 dark:text-white">
                      {recoveryExamEntries.length} prova(s) · {recoveryReportRows.length} inclusão(ões) de aluno
                    </p>
                    <p className="text-xs text-gray-700 dark:text-gray-300">Cada prova pode ter sua própria turma e sua própria lista de alunos.</p>
                  </div>
                  <button
                    type="button"
                    onClick={addRecoveryExamEntry}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-700 px-5 py-3 text-sm font-black text-white shadow-sm hover:bg-indigo-800 focus:outline-none focus:ring-4 focus:ring-indigo-300 dark:focus:ring-indigo-900"
                  >
                    <span className="material-symbols-outlined">add</span>
                    Adicionar matéria / prova
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-3 border-t border-gray-200 pt-4 dark:border-zinc-700">
                  {recoveryReportReady && (
                    <button
                      type="button"
                      onClick={() => {
                        const now = new Date().toISOString();
                        handlePrintSavedRecoveryRelations([{
                          id: recoveryCurrentRelationId || 'current-recovery-relation',
                          title: recoveryRelationTitle.trim() || 'Relação de alunos para recuperação',
                          entries: recoveryExamEntries,
                          gradeNames: recoveryGradeNames,
                          createdAt: now,
                          updatedAt: now,
                        }]);
                      }}
                      className="inline-flex items-center gap-2 rounded-xl bg-emerald-700 px-5 py-3 text-sm font-bold text-white hover:bg-emerald-800"
                    >
                      <span className="material-symbols-outlined text-lg">print</span>
                      Imprimir / salvar PDF
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setRecoveryReportReady(true)}
                    disabled={!recoveryExamEntriesComplete}
                    className="inline-flex items-center gap-2 rounded-xl bg-indigo-700 px-5 py-3 text-sm font-black text-white hover:bg-indigo-800 disabled:cursor-not-allowed disabled:bg-gray-400 dark:disabled:bg-zinc-700"
                  >
                    <span className="material-symbols-outlined text-lg">description</span>
                    Gerar relação para impressão
                  </button>
                </div>
                {recoveryExamEntries.length > 0 && !recoveryExamEntriesComplete && (
                  <p className="text-right text-xs font-semibold text-amber-800 dark:text-amber-300">
                    Complete turma, matéria, professor, data e selecione ao menos um aluno em cada prova.
                  </p>
                )}
              </div>
            )}
          </section>

          {recoveryPrintRelations.length > 0 && (
            createPortal(<div className="saved-recovery-print-root report-printable hidden">
              {(() => {
                const rows = recoveryPrintRelations.flatMap(relation =>
                  relation.entries.flatMap(entry => {
                    const grade = relation.gradeNames[entry.grade]?.trim() || entry.grade || 'Sem turma';
                    return allStudents
                      .filter(student => entry.studentIds.includes(student.id))
                      .map(student => ({
                        student,
                        grade,
                        subject: entry.subject,
                        teacher: entry.teacher,
                        examDate: entry.examDate,
                      }));
                  })
                );
                const uniqueRows = [...new Map(rows.map(row => [
                  `${row.student.id}::${normalizeText(row.grade)}::${normalizeText(row.subject)}::${normalizeText(row.teacher)}::${row.examDate}`,
                  row,
                ])).values()].sort((a, b) =>
                  a.grade.localeCompare(b.grade, 'pt-BR')
                  || a.student.full_name.localeCompare(b.student.full_name, 'pt-BR')
                  || a.subject.localeCompare(b.subject, 'pt-BR')
                  || a.examDate.localeCompare(b.examDate)
                );
                const rowsByGrade = new Map<string, typeof uniqueRows>();
                uniqueRows.forEach(row => rowsByGrade.set(row.grade, [...(rowsByGrade.get(row.grade) || []), row]));
                const studentCount = new Set(uniqueRows.map(row => row.student.id)).size;
                const relationTitles = recoveryPrintRelations.map(relation => relation.title);
                return (
                  <section key={recoveryPrintRelations.map(relation => relation.id).join('-')} className="recovery-batch-document mx-auto w-full max-w-4xl bg-white p-8 text-gray-900 print:max-w-none print:p-0">
                    <header className="mb-6 border-b-2 border-gray-800 pb-4">
                      <div className="flex items-center gap-4">
                        <img src="/ceti-logo.png" alt="Logotipo do Colégio Estadual de Tempo Integral de Nova Itarana" className="h-16 w-16 shrink-0 object-contain" />
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-bold uppercase tracking-widest text-gray-600">Secretaria da Educação • Bahia</p>
                          <h2 className="mt-1 text-base font-black uppercase leading-tight">Colégio Estadual de Tempo Integral de Nova Itarana</h2>
                          <p className="mt-1 text-sm font-bold uppercase">Relação de alunos para provas de recuperação</p>
                        </div>
                      </div>
                      <p className="mt-3 text-right text-xs text-gray-600">
                        {relationTitles.length === 1 ? relationTitles[0] : `${relationTitles.length} relações selecionadas`}
                        {' · '}Emitido em {format(new Date(), 'dd/MM/yyyy')} · {studentCount} aluno(s)
                      </p>
                      {relationTitles.length > 1 && (
                        <p className="mt-1 text-right text-[10px] text-gray-600">{relationTitles.join(' · ')}</p>
                      )}
                    </header>

                    <div className="space-y-6">
                      {[...rowsByGrade.entries()].map(([grade, gradeRows]) => (
                        <section key={grade} className="recovery-batch-class border border-gray-300">
                          <h3 className="recovery-batch-class-title border-b border-gray-300 bg-gray-100 px-4 py-3 text-base font-black uppercase">
                            Turma: {grade}
                          </h3>
                          <table className="recovery-batch-table w-full border-collapse text-sm">
                            <thead>
                              <tr className="bg-gray-50">
                                <th className="w-12 border-r border-gray-300 px-3 py-2 text-center">Nº</th>
                                <th className="border-r border-gray-300 px-3 py-2 text-left">Aluno</th>
                                <th className="border-r border-gray-300 px-3 py-2 text-left">Matéria</th>
                                <th className="border-r border-gray-300 px-3 py-2 text-left">Professor(a)</th>
                                <th className="whitespace-nowrap px-3 py-2 text-left">Data da prova</th>
                              </tr>
                            </thead>
                            <tbody>
                              {gradeRows.map((row, index) => (
                                <tr key={`${row.student.id}-${row.subject}-${row.teacher}-${row.examDate}`} className="break-inside-avoid">
                                  <td className="border-r border-t border-gray-300 px-3 py-2 text-center">{index + 1}</td>
                                  <td className="border-r border-t border-gray-300 px-3 py-2 font-bold uppercase">
                                    {row.student.full_name}
                                    {row.student.enrollment_id && <span className="mt-0.5 block text-xs font-normal normal-case text-gray-600">Matrícula: {row.student.enrollment_id}</span>}
                                  </td>
                                  <td className="border-r border-t border-gray-300 px-3 py-2">{row.subject}</td>
                                  <td className="border-r border-t border-gray-300 px-3 py-2">{row.teacher}</td>
                                  <td className="whitespace-nowrap border-t border-gray-300 px-3 py-2">
                                    {row.examDate ? format(parseISO(row.examDate), 'dd/MM/yyyy') : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </section>
                      ))}
                    </div>
                  </section>
                );
              })()}
            </div>, document.body)
          )}

          {recoveryReportReady && recoveryReportRows.length > 0 && (
            <section className="report-printable mx-auto w-full max-w-4xl rounded-2xl border border-gray-200 bg-white p-8 text-gray-900 shadow-sm dark:border-zinc-700 dark:bg-white print:max-w-none print:rounded-none print:border-0 print:p-0 print:shadow-none">
              <header className="mb-6 border-b-2 border-gray-800 pb-4">
                <div className="flex items-center gap-4">
                  <img src="/ceti-logo.png" alt="Logotipo do Colégio Estadual de Tempo Integral de Nova Itarana" className="h-16 w-16 shrink-0 object-contain" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold uppercase tracking-widest text-gray-600">Secretaria da Educação • Bahia</p>
                    <h2 className="mt-1 text-base font-black uppercase leading-tight">Colégio Estadual de Tempo Integral de Nova Itarana</h2>
                    <p className="mt-1 text-sm font-bold uppercase">Relação de alunos para prova de recuperação</p>
                  </div>
                </div>
                <p className="mt-3 text-right text-xs text-gray-600">
                  Emitido em {format(new Date(), 'dd/MM/yyyy')} · {recoveryReportStudents.length} aluno(s)
                </p>
              </header>

              <div className="space-y-7">
                {recoveryReportGroups.map(classGroup => (
                  <section key={classGroup.grade} className="break-inside-avoid border border-gray-300">
                    <h3 className="border-b border-gray-300 bg-gray-100 px-4 py-3 text-base font-black uppercase">
                      Turma: {classGroup.grade}
                    </h3>
                    <table className="w-full border-collapse text-sm">
                      <thead>
                        <tr className="bg-gray-50">
                          <th className="w-12 border-r border-gray-300 px-3 py-2 text-center">Nº</th>
                          <th className="border-r border-gray-300 px-3 py-2 text-left">Aluno</th>
                          <th className="border-r border-gray-300 px-3 py-2 text-left">Matéria</th>
                          <th className="border-r border-gray-300 px-3 py-2 text-left">Professor(a)</th>
                          <th className="whitespace-nowrap px-3 py-2 text-left">Data da prova</th>
                        </tr>
                      </thead>
                      <tbody>
                        {classGroup.rows.map((row, index) => (
                          <tr key={`${row.studentId}-${row.subject}-${row.teacher}-${row.examDate}`} className="break-inside-avoid">
                            <td className="border-r border-t border-gray-300 px-3 py-2 text-center">{index + 1}</td>
                            <td className="border-r border-t border-gray-300 px-3 py-2 font-bold uppercase">
                              {row.name}
                              {row.enrollmentId && <span className="mt-0.5 block text-xs font-normal normal-case text-gray-600">Matrícula: {row.enrollmentId}</span>}
                            </td>
                            <td className="border-r border-t border-gray-300 px-3 py-2">{row.subject}</td>
                            <td className="border-r border-t border-gray-300 px-3 py-2">{row.teacher}</td>
                            <td className="whitespace-nowrap border-t border-gray-300 px-3 py-2">{format(parseISO(row.examDate), 'dd/MM/yyyy')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </section>
                ))}
              </div>

              <footer className="mt-12 grid grid-cols-2 gap-10 text-center text-xs">
                <div className="border-t border-gray-500 pt-2">Professor(a)</div>
                <div className="border-t border-gray-500 pt-2">Coordenação</div>
              </footer>
            </section>
          )}

          <div className="overflow-x-auto rounded-2xl border border-gray-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-800">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 dark:bg-zinc-900">
                <tr>
                  <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300">Aluno</th>
                  <th className="px-4 py-3 font-bold text-gray-600 dark:text-gray-300">Turma</th>
                  <th className="px-4 py-3 text-center font-bold text-gray-600 dark:text-gray-300">Dias letivos</th>
                  <th className="px-4 py-3 text-center font-bold text-gray-600 dark:text-gray-300">Faltas</th>
                  <th className="px-4 py-3 text-center font-bold text-gray-600 dark:text-gray-300">Frequência</th>
                  <th className="px-4 py-3 text-center font-bold text-gray-600 dark:text-gray-300">Situação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-zinc-700">
                {frequencyRows.length === 0 ? (
                  <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-500">Nenhum aluno encontrado para os filtros selecionados.</td></tr>
                ) : frequencyRows.map(row => {
                  const hasFrequency = row.frequency !== null;
                  const belowThreshold = hasFrequency && row.frequency < frequencyThreshold;
                  const confirmed = row.source === 'BOLETIM';
                  return (
                    <tr key={row.studentId || `${row.enrollmentId}-${row.studentName}`} className={belowThreshold ? 'bg-red-50/70 dark:bg-red-950/20' : ''}>
                      <td className="px-4 py-3">
                        <div className="font-bold text-gray-800 dark:text-gray-100">{row.studentName}</div>
                        <div className="mt-0.5 text-xs text-gray-500">{row.enrollmentId || 'Sem matrícula'} · {row.source === 'BOLETIM' ? 'Boletim' : 'Sistema'}</div>
                      </td>
                      <td className="px-4 py-3 text-gray-700 dark:text-gray-300">{row.grade || 'Sem turma'}</td>
                      <td className="px-4 py-3 text-center font-bold text-gray-700 dark:text-gray-300">{row.schoolDays || '—'}</td>
                      <td className="px-4 py-3 text-center font-bold text-amber-700">{row.absences}</td>
                      <td className="px-4 py-3 text-center">
                        <span className={`rounded-full px-3 py-1 text-sm font-black ${!hasFrequency ? 'bg-gray-100 text-gray-600' : belowThreshold ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>{hasFrequency ? `${row.frequency.toFixed(1)}%` : '—'}</span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`rounded-full px-3 py-1 text-xs font-black ${
                          !hasFrequency ? 'bg-gray-200 text-gray-700' :
                          belowThreshold ? (confirmed ? 'bg-red-600 text-white' : 'bg-amber-500 text-white') :
                          confirmed ? 'bg-emerald-600 text-white' : 'bg-blue-100 text-blue-800'
                        }`}>
                          {!hasFrequency ? 'Importe o boletim' :
                            belowThreshold ? (confirmed ? `Abaixo de ${frequencyThreshold}% no boletim` : 'Alerta: confirmar no boletim') :
                            confirmed ? 'Regular pelo boletim' : 'Estimativa; confirmar'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── RELATÓRIOS ───────────────────────────────────────────────────── */}
      {activeTab === 'relatorios' && (
        <div id="absences-executive-report" ref={reportRef} className="report-printable space-y-6">
          <div className="hidden items-center gap-4 border-b-2 border-gray-900 pb-4 print:flex">
            <img src="/ceti-logo.png" alt="Brasão do CETI" className="h-16 w-16 object-contain" />
            <div className="flex-1 text-center"><p className="text-[10px] font-bold uppercase text-gray-600">Secretaria da Educação • CETI Nova Itarana</p><h2 className="mt-1 text-lg font-black uppercase text-gray-950">Relatório de faltas e abonos</h2></div>
            <p className="text-right text-[10px] text-gray-600">Emissão<br />{format(new Date(), 'dd/MM/yyyy')}</p>
          </div>
          <div className="rounded-2xl border border-gray-200 bg-white/80 p-5 shadow-sm backdrop-blur-sm print:rounded-none print:border-0 print:p-0 print:shadow-none">
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
              <div>
                <p className="text-[10px] md:text-xs font-bold uppercase tracking-[0.2em] text-violet-700 dark:text-violet-300">Relatórios</p>
                <h3 className="mt-2 text-xl font-extrabold text-gray-900 dark:text-white">Resumo executivo</h3>
              </div>
              <div className="flex flex-wrap items-center gap-2 print:hidden">
                <label className="flex items-center gap-2 rounded-xl border border-violet-200 bg-violet-50 px-3 py-2 text-xs font-bold text-violet-700">
                  De
                  <input type="date" value={reportStartDate} onChange={e => setReportStartDate(e.target.value)} className="rounded-lg border border-violet-200 bg-white px-2 py-1 text-xs font-medium text-gray-700 outline-none" />
                </label>
                <label className="flex items-center gap-2 rounded-xl border border-violet-200 bg-violet-50 px-3 py-2 text-xs font-bold text-violet-700">
                  Até
                  <input type="date" value={reportEndDate} onChange={e => setReportEndDate(e.target.value)} className="rounded-lg border border-violet-200 bg-white px-2 py-1 text-xs font-medium text-gray-700 outline-none" />
                </label>
                <select value={reportGradeFilter} onChange={e => setReportGradeFilter(e.target.value)} className="rounded-xl border border-violet-200 bg-violet-50 px-3 py-2 text-xs font-bold text-violet-700 outline-none">
                  <option value="ALL">Todas as turmas</option>
                  {allGrades.map(grade => (
                    <option key={grade} value={grade}>{grade}</option>
                  ))}
                </select>
                <button onClick={handleExportReportPDF} data-html2canvas-ignore="true" className="inline-flex items-center gap-2 bg-red-500 hover:bg-red-600 text-white px-4 py-2.5 rounded-xl font-bold text-sm transition-colors shadow-sm">
                  <span className="material-symbols-outlined text-lg">picture_as_pdf</span>
                  Imprimir / Salvar PDF
                </button>
              </div>
            </div>
            <p className="mt-3 hidden text-xs font-semibold text-gray-700 print:block">Período: {reportStartDate ? format(parseISO(reportStartDate), 'dd/MM/yyyy') : 'Início não informado'} a {reportEndDate ? format(parseISO(reportEndDate), 'dd/MM/yyyy') : 'Data atual'} · Turma: {reportGradeFilter === 'ALL' ? 'Todas' : reportGradeFilter}</p>
          </div>

          {schoolCalendarError && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 print:hidden">{schoolCalendarError}</p>}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-7">
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-amber-700">Faltas</p>
              <p className="mt-3 text-3xl font-black text-amber-700">{reportFilteredAbsences.filter(a => a.type === 'FALTA_JUSTIFICADA').length}</p>
            </div>
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-emerald-700">Abonos</p>
              <p className="mt-3 text-3xl font-black text-emerald-700">{reportFilteredAbsences.filter(a => a.type === 'ABONO').length}</p>
            </div>
            <div className="rounded-2xl border border-yellow-200 bg-yellow-50 p-4 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-yellow-700">Pendentes</p>
              <p className="mt-3 text-3xl font-black text-yellow-700">{reportFilteredAbsences.filter(a => !a.sigeduc_synced).length}</p>
            </div>
            <div className="rounded-2xl border border-violet-200 bg-violet-50 p-4 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-violet-700">Reincidentes</p>
              <p className="mt-3 text-3xl font-black text-violet-700">{new Set(reportFilteredAbsences.filter(a => a.student_id).map(a => a.student_id)).size}</p>
            </div>
            <div className="rounded-2xl border border-fuchsia-200 bg-fuchsia-50 p-4 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-fuchsia-700">Intermitentes</p>
              <p className="mt-3 text-3xl font-black text-fuchsia-700">{reportFilteredAbsences.filter(a => a.is_intermittent).length}</p>
            </div>
            <div className="rounded-2xl border border-sky-200 bg-sky-50 p-4 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.2em] text-sky-700">Acompanhamentos ativos</p>
              <p className="mt-3 text-3xl font-black text-sky-700">{reportFilteredAbsences.filter(a => a.is_intermittent && a.is_intermittent_active !== false).length}</p>
              <p className="mt-1 text-[11px] text-sky-700/70">{reportFilteredAbsences.filter(a => a.is_intermittent && a.is_intermittent_active === false).length} baixados</p>
            </div>
            <div className="rounded-2xl border border-gray-200 bg-gray-50 p-4 shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[0.16em] text-gray-600">Dias letivos estimados</p>
              <p className="mt-3 text-3xl font-black text-gray-800">{schoolCalendarLoading ? '…' : reportSchoolDays ?? '—'}</p>
              <p className="mt-1 text-[11px] text-gray-600">Seg–sex, descontando calendário</p>
            </div>
          </div>

          <div className="grid xl:grid-cols-2 gap-6">
            <div className="rounded-2xl border border-gray-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-800/80 p-5 shadow-sm">
              <h4 className="text-lg font-bold text-gray-900 dark:text-white mb-4">Distribuição por turma</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 dark:border-zinc-700 bg-gray-50 dark:bg-zinc-900/50">
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300">Turma</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Faltas</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Abonos</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Intermitentes</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reportByGrade.length === 0 ? (
                      <tr><td colSpan={5} className="px-3 py-4 text-center text-gray-500 dark:text-gray-400">Sem registros no período.</td></tr>
                    ) : (
                      reportByGrade.map(item => (
                        <tr key={item.grade} className="border-b border-gray-100 dark:border-zinc-700">
                          <td className="px-3 py-2 font-medium text-gray-700 dark:text-gray-200">{item.grade}</td>
                          <td className="px-3 py-2 text-center text-amber-600 font-bold">{item.faltas}</td>
                          <td className="px-3 py-2 text-center text-emerald-600 font-bold">{item.abonos}</td>
                          <td className="px-3 py-2 text-center text-fuchsia-600 font-bold">{item.intermitentes}</td>
                          <td className="px-3 py-2 text-center font-bold text-gray-700 dark:text-gray-200">{item.total}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="rounded-2xl border border-gray-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-800/80 p-5 shadow-sm">
              <h4 className="text-lg font-bold text-gray-900 dark:text-white mb-4">Top alunos</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 dark:border-zinc-700 bg-gray-50 dark:bg-zinc-900/50">
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300">Aluno</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Faltas</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Abonos</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Intermitentes</th>
                      <th className="px-3 py-2 font-bold text-gray-600 dark:text-gray-300 text-center">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reportByStudent.length === 0 ? (
                      <tr><td colSpan={5} className="px-3 py-4 text-center text-gray-500 dark:text-gray-400">Sem registros no período.</td></tr>
                    ) : (
                      reportByStudent.map(item => (
                        <tr key={item.student} className="border-b border-gray-100 dark:border-zinc-700">
                          <td className="px-3 py-2">
                            <div className="font-medium text-gray-700 dark:text-gray-200">{item.student}</div>
                            <div className="text-[11px] text-gray-500 dark:text-gray-400">{item.grade}</div>
                          </td>
                          <td className="px-3 py-2 text-center text-amber-600 font-bold">{item.faltas}</td>
                          <td className="px-3 py-2 text-center text-emerald-600 font-bold">{item.abonos}</td>
                          <td className="px-3 py-2 text-center text-fuchsia-600 font-bold">{item.intermitentes}</td>
                          <td className="px-3 py-2 text-center font-bold text-gray-700 dark:text-gray-200">{item.total}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── PLANILHA ─────────────────────────────────────────────────── */}
      {activeTab === 'planilha' && (
        <div className="w-full">
           <div className="mb-5 overflow-hidden rounded-2xl border border-emerald-700 bg-[#064e3b] shadow-lg shadow-emerald-900/10">
            <div className="flex flex-col gap-4 p-4 text-white md:p-5 lg:flex-row lg:items-center lg:justify-between">
               <div>
                <p className="mb-1 text-[10px] font-bold uppercase tracking-[0.22em] text-emerald-200">Controle de frequência</p>
                <h3 className="font-headline text-xl font-extrabold tracking-tight md:text-2xl">Diário de faltas e abonos</h3>
                <p className="mt-1 text-xs text-emerald-100/80">Selecione um aluno, marque o status e grave todos os lançamentos de uma vez.</p>
                 <p className="mt-2 text-xs font-bold text-white/90">
                   {planilhaDaysCount > 0
                     ? `${draftTotalCount} aluno(s) x ${planilhaDaysCount} dia(s) = ${draftTotalCount * planilhaDaysCount} lançamento(s) previsto(s)`
                     : 'Selecione um intervalo válido de datas.'}
                 </p>
               </div>
               
              <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto">
                <label className="flex min-h-[48px] items-center rounded-xl border border-white/20 bg-white px-3 py-2 text-xs font-bold text-gray-700 shadow-sm">
                    Data inicial:
                    <input aria-label="Data inicial do diário" type="date" value={planilhaStartDate} onChange={e => setPlanilhaStartDate(e.target.value)} className="ml-2 min-h-[36px] border border-gray-200 rounded-md bg-white px-2 py-1 text-gray-700 text-xs font-medium outline-none focus:border-emerald-400"/>
                  </label>
                  <label className="flex min-h-[48px] items-center rounded-xl border border-white/20 bg-white px-3 py-2 text-xs font-bold text-gray-700 shadow-sm">
                    Data final:
                    <input aria-label="Data final do diário" type="date" value={planilhaEndDate} onChange={e => setPlanilhaEndDate(e.target.value)} className="ml-2 min-h-[36px] border border-gray-200 rounded-md bg-white px-2 py-1 text-gray-700 text-xs font-medium outline-none focus:border-emerald-400"/>
                  </label>
                  <label className="flex min-h-[48px] items-center rounded-xl border border-white/20 bg-white px-3 py-2 text-xs font-bold text-gray-700 shadow-sm">
                    Turma:
                    <select aria-label="Turma do diário" value={planilhaGrade} onChange={e => setPlanilhaGrade(e.target.value)} className="ml-2 min-h-[36px] border border-gray-200 rounded-md bg-white px-2 py-1 text-gray-700 text-xs font-medium outline-none focus:border-emerald-400 cursor-pointer">
                      {allGrades.map(g => <option key={g} value={g}>{g}</option>)}
                    </select>
                  </label>
               </div>
            </div>
            
            <div className="grid grid-cols-2 gap-px border-t border-emerald-200 bg-emerald-200 sm:grid-cols-4">
              <div className="flex flex-col justify-center bg-white px-4 py-3 text-center">
                  <p className="text-[10px] font-bold text-gray-500 uppercase">Total Alunos</p>
                  <p className="text-2xl font-black text-[#00A859]">{planilhaStudents.length}</p>
               </div>
               <div className="flex flex-col justify-center bg-amber-50 px-4 py-3 text-center">
                  <p className="text-[10px] font-bold text-gray-500 uppercase">Faltas Marcadas</p>
                  <p className="text-2xl font-black text-amber-600">{draftFaltasCount}</p>
               </div>
               <div className="flex flex-col justify-center bg-teal-50 px-4 py-3 text-center">
                  <p className="text-[10px] font-bold text-gray-500 uppercase">Abonos Marcados</p>
                  <p className="text-2xl font-black text-teal-600">{draftAbonosCount}</p>
               </div>
               <div className="flex flex-col justify-center gap-1 bg-gray-100 px-4 py-3">
                  <button onClick={handleBatchSavePlanilha} disabled={draftTotalCount === 0 || isSavingPlanilha} className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-lg bg-[#00A859] px-4 py-2 text-xs font-bold text-white shadow-sm transition-colors hover:bg-[#00703C] disabled:opacity-50">
                    <span className="material-symbols-outlined text-base">save</span>
                    {isSavingPlanilha ? 'Gravando...' : 'Gravar Dados'}
                  </button>
                  <button onClick={() => setDraftRecords({})} disabled={draftTotalCount === 0} className="min-h-[30px] rounded-lg border border-red-200 bg-white px-4 py-1 text-[10px] font-bold text-red-600 hover:bg-red-50 disabled:opacity-50">
                    Limpar
                  </button>
               </div>
            </div>
          </div>

          <div className="mb-3 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm md:p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-extrabold text-gray-800">Encontrar aluno</h4>
                <p className="text-xs text-gray-500">Digite um nome para buscar em todas as turmas.</p>
              </div>
              <span className="material-symbols-outlined rounded-full bg-emerald-100 p-2 text-emerald-700">manage_search</span>
            </div>
            <div className="flex flex-col gap-2 md:flex-row md:items-center">
            <div className="relative flex-1">
              <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-lg">search</span>
              <label htmlFor="diario-pesquisa" className="sr-only">Pesquisar aluno</label>
              <input
                id="diario-pesquisa"
                type="search"
                value={planilhaSearch}
                onChange={e => setPlanilhaSearch(e.target.value)}
                placeholder="Pesquisar aluno por nome..."
                className="w-full rounded-lg border-2 border-emerald-500 bg-emerald-50 py-3 pl-10 pr-11 text-sm font-semibold text-emerald-950 outline-none placeholder:text-emerald-700/70 focus:border-emerald-700 focus:ring-2 focus:ring-emerald-200"
              />
              {planilhaSearch && <button type="button" onClick={() => setPlanilhaSearch('')} aria-label="Limpar pesquisa" className="material-symbols-outlined absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-emerald-700 hover:bg-emerald-200">close</button>}
            </div>
          </div>

          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1 text-xs font-semibold text-gray-600 dark:text-gray-300">
            <span>{planilhaSearch ? `${planilhaStudents.length} aluno(s) encontrados em todas as turmas` : `${planilhaStudents.length} aluno(s) na turma selecionada`}</span>
            {draftTotalCount > 0 && <span className="rounded-full bg-amber-100 px-3 py-1 text-amber-800">{draftTotalCount} lançamento(s) aguardando gravação</span>}
          </div>
        </div>

          <div className="bg-white dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 overflow-x-auto shadow-sm rounded-b-xl">
            <table className="w-full text-left border-collapse min-w-[800px] text-sm font-sans">
              <thead className="sticky top-0 z-10">
                <tr className="bg-[#00A859] text-white">
                  <th className="border border-gray-400 px-2 py-2 font-bold text-center w-8">Nº</th>
                  <th className="border border-gray-400 px-2 py-2 font-bold w-20">RM</th>
                  <th className="border border-gray-400 px-2 py-2 font-bold w-[30%]">ALUNO</th>
                  <th className="border border-gray-400 px-2 py-2 font-bold w-28">TURMA</th>
                  <th className="border border-gray-400 px-2 py-2 font-bold w-40 text-center">STATUS</th>
                  <th className="border border-gray-400 px-2 py-2 font-bold w-36 text-center">ACOMPANHAMENTO</th>
                  <th className="border border-gray-400 px-2 py-2 font-bold w-48">AUTORIZADO POR</th>
                  <th className="border border-gray-400 px-2 py-2 font-bold">MOTIVO / OBSERVAÇÕES</th>
                </tr>
              </thead>
              <tbody>
                {planilhaStudents.length === 0 ? (
                  <tr><td colSpan={8} className="text-center py-8 text-gray-500 dark:text-gray-400 border border-gray-300 dark:border-zinc-700">Nenhum aluno encontrado para esta turma.</td></tr>
                ) : (
                  planilhaStudents.map((student, index) => {
                    const draft = getDraft(student.id);
                    const hasStatus = !!draft;
                    return (
                      <tr key={student.id} className={`hover:bg-[#E6F4EA] dark:hover:bg-zinc-700 transition-colors ${index % 2 === 0 ? 'bg-white dark:bg-zinc-800' : 'bg-gray-50 dark:bg-zinc-900'}`}>
                        <td className="border border-gray-300 dark:border-zinc-700 px-2 py-1.5 text-center text-gray-500 dark:text-gray-400 font-medium">{index + 1}</td>
                        <td className="border border-gray-300 dark:border-zinc-700 px-2 py-2 text-gray-600 dark:text-gray-400 font-mono text-xs">{student.enrollment_id}</td>
                        <td className={`border border-gray-300 dark:border-zinc-700 px-2 py-1.5 font-bold ${hasStatus ? 'text-[#00A859]' : 'text-gray-800 dark:text-gray-200'}`}>
                          <div className="flex items-center gap-2 min-w-[200px]">
                            <div className="w-9 h-9 rounded-full overflow-hidden border border-gray-200 bg-gray-100 dark:border-zinc-600 dark:bg-zinc-700 shrink-0 flex items-center justify-center">
                              {student.photo_url ? (
                                <img src={student.photo_url} alt={student.full_name} className="w-full h-full object-cover" />
                              ) : (
                                <span className="text-[9px] font-bold text-gray-600 dark:text-gray-200">{getStudentInitials(student.full_name)}</span>
                              )}
                            </div>
                            <span className="truncate">{student.full_name}</span>
                          </div>
                        </td>
                        <td className="border border-gray-300 dark:border-zinc-700 px-2 py-2 text-gray-600 dark:text-gray-300 text-xs font-semibold">{student.grade || 'Sem turma'}</td>
                        <td className="border border-gray-300 dark:border-zinc-700 p-0 relative bg-white dark:bg-zinc-800">
                          <select aria-label={`Status de ${student.full_name}`} value={draft?.type || ''} onChange={(e) => handleDraftTypeChange(student.id, e.target.value)} className={`w-full h-full min-h-[46px] px-2 py-2 border-none outline-none text-sm font-bold cursor-pointer transition-colors ${draft?.type === 'FALTA_JUSTIFICADA' ? 'bg-amber-100 text-amber-800' : draft?.type === 'ABONO' ? 'bg-teal-100 text-teal-800' : 'bg-transparent text-gray-600 dark:text-gray-300'} focus:ring-2 focus:ring-inset focus:ring-[#00A859]`}>
                            <option value="">-- Selecione --</option>
                            <option value="FALTA_JUSTIFICADA">Falta Justificada</option>
                            <option value="ABONO">Abono</option>
                          </select>
                        </td>
                        <td className={`border border-gray-300 dark:border-zinc-700 p-0 transition-colors ${!hasStatus ? 'bg-gray-100 dark:bg-zinc-900' : 'bg-white dark:bg-zinc-800'}`}>
                          <select aria-label={`Acompanhamento de ${student.full_name}`} value={draft ? (draft.isIntermittent ? 'INTERMITENTE' : 'NORMAL') : ''} onChange={e => handleDraftIntermittentChange(student.id, e.target.value)} disabled={!hasStatus} className={`w-full h-full min-h-[46px] px-2 py-2 border-none outline-none text-xs font-bold cursor-pointer transition-colors ${draft?.isIntermittent ? 'bg-violet-100 text-violet-800' : 'bg-transparent text-gray-600 dark:text-gray-300'} focus:ring-2 focus:ring-inset focus:ring-[#00A859]`}>
                            <option value="">-- Selecione --</option>
                            <option value="NORMAL">Normal</option>
                            <option value="INTERMITENTE">Intermitente</option>
                          </select>
                        </td>
                        <td className={`border border-gray-300 dark:border-zinc-700 p-0 transition-colors ${!hasStatus ? 'bg-gray-100 dark:bg-zinc-900' : 'bg-white dark:bg-zinc-800'}`}>
                          <input aria-label={`Autorizado por para ${student.full_name}`} type="text" value={draft?.authorizedBy || ''} onChange={e => handleDraftAuthorizedByChange(student.id, e.target.value)} disabled={!hasStatus} placeholder={hasStatus ? 'Nome de quem autorizou' : ''} className="w-full h-full min-h-[46px] px-2 py-2 border-none outline-none text-sm bg-transparent dark:text-white disabled:opacity-50 focus:bg-white dark:focus:bg-zinc-800 focus:ring-2 focus:ring-inset focus:ring-[#00A859]"/>
                        </td>
                        <td className={`border border-gray-300 dark:border-zinc-700 p-0 transition-colors ${!hasStatus ? 'bg-gray-100 dark:bg-zinc-900' : 'bg-white dark:bg-zinc-800'}`}>
                          <input aria-label={`Observações para ${student.full_name}`} type="text" value={draft?.reason || ''} onChange={e => handleDraftReasonChange(student.id, e.target.value)} disabled={!hasStatus} placeholder={hasStatus ? 'Observações...' : ''} className="w-full h-full min-h-[46px] px-2 py-2 border-none outline-none text-sm bg-transparent dark:text-white disabled:opacity-50 focus:bg-white dark:focus:bg-zinc-800 focus:ring-2 focus:ring-inset focus:ring-[#00A859]"/>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <style>{`@media print {
        @page { size: A4 portrait; margin: 14mm; }
        @page recovery-relations { size: A4 landscape; margin: 10mm; }
        html, body { background: #fff !important; }
        body * { visibility: hidden !important; }
        .report-printable, .report-printable * { visibility: visible !important; }
        .report-printable { position: absolute !important; inset: 0 auto auto 0 !important; width: 100% !important; color: #111827 !important; background: #fff !important; }
        body.recovery-relations-batch-print #root { display: none !important; }
        body.recovery-relations-batch-print .report-printable:not(.saved-recovery-print-root) { display: none !important; visibility: hidden !important; }
        body.recovery-relations-batch-print .saved-recovery-print-root,
        body.recovery-relations-batch-print .saved-recovery-print-root * { visibility: visible !important; }
        body.recovery-relations-batch-print .saved-recovery-print-root { display: block !important; position: static !important; inset: auto !important; width: 100% !important; overflow: visible !important; }
        .saved-recovery-print-root .recovery-batch-document { page: recovery-relations; position: static !important; inset: auto !important; width: 100% !important; max-width: none !important; margin: 0 !important; padding: 0 !important; }
        .saved-recovery-print-root .recovery-batch-class { break-inside: auto !important; page-break-inside: auto !important; margin-bottom: 6mm !important; }
        .saved-recovery-print-root .recovery-batch-class-title { break-after: avoid-page !important; page-break-after: avoid !important; padding: 3mm 4mm !important; background: #e5e7eb !important; }
        .report-printable table { width: 100% !important; border-collapse: collapse !important; }
        .saved-recovery-print-root .recovery-batch-table { table-layout: fixed !important; font-size: 9.5pt !important; }
        .saved-recovery-print-root .recovery-batch-table thead { display: table-header-group !important; }
        .saved-recovery-print-root .recovery-batch-table tr { break-inside: avoid !important; page-break-inside: avoid !important; }
        .saved-recovery-print-root .recovery-batch-table th,
        .saved-recovery-print-root .recovery-batch-table td { border: 1px solid #9ca3af !important; padding: 2.2mm 2.5mm !important; vertical-align: top !important; overflow-wrap: anywhere !important; }
        .saved-recovery-print-root .recovery-batch-table th { background: #e5e7eb !important; color: #111827 !important; font-size: 8pt !important; text-transform: uppercase !important; letter-spacing: 0.03em !important; }
        .saved-recovery-print-root .recovery-batch-table tbody tr:nth-child(even) { background: #f3f4f6 !important; }
        .report-printable th, .report-printable td { border-bottom: 1px solid #d1d5db !important; }
        .absences-report-root { min-height: 0 !important; padding: 0 !important; }
        * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
      }`}</style>
    </div>
  );
};
