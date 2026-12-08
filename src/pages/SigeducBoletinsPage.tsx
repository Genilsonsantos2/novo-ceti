import React, { useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { extractSigeducPdf } from '../utils/sigeducPdf';
import type {
  SigeducExtraction,
  SigeducStudent,
  SigeducComponentRow,
} from '../utils/sigeducPdf';

const blank = (value: number | null) => value ?? '';

export const SigeducBoletinsPage: React.FC = () => {
  const [extractions, setExtractions] = useState<SigeducExtraction[]>([]);
  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const [errors, setErrors] = useState<string[]>([]);

  const students = useMemo(
    () => extractions.map((item) => item.student),
    [extractions],
  );

  const componentRows = useMemo(
    () => extractions.flatMap((item) => item.components),
    [extractions],
  );

  const handleFiles = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []).filter((file) =>
      file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')
    );
    if (files.length === 0) return;

    setProcessing(true);
    setErrors([]);
    setExtractions([]);

    const all: SigeducExtraction[] = [];
    const nextErrors: string[] = [];

    for (const file of files) {
      try {
        setProgress({ current: 0, total: 1 });
        const result = await extractSigeducPdf(file, (current, total) => setProgress({ current, total }));
        all.push(...result);
        if (result.length === 0) nextErrors.push(`${file.name}: nenhum boletim reconhecido.`);
      } catch (error) {
        nextErrors.push(`${file.name}: ${error instanceof Error ? error.message : 'falha na leitura do PDF.'}`);
      }
    }

    setExtractions(all);
    setErrors(nextErrors);
    setProcessing(false);
  };

  const downloadXlsx = () => {
    const studentSheet = XLSX.utils.json_to_sheet(students.map((student: SigeducStudent) => ({
      'Nome': student.nome,
      'Matrícula': student.matricula,
      'Nascimento': student.nascimento,
      'Ano/Período': student.anoPeriodo,
      'Turma': student.turma,
      'Nº de chamada': student.chamada,
      'Oferta de ensino': student.ofertaEnsino,
      'Série': student.serie,
      'Turno': student.turno,
      'Situação': student.situacao,
      'Dias letivos': blank(student.diasLetivos),
      'Carga horária': blank(student.cargaHoraria),
      'Aulas dadas': blank(student.aulasDadas),
      'Faltas': blank(student.faltasGlobais),
      'Frequência (%)': blank(student.frequencia),
      'Página': student.pagina,
      'Arquivo': student.nomeArquivo,
    })));

    const componentSheet = XLSX.utils.json_to_sheet(componentRows.map((row: SigeducComponentRow) => ({
      'Matrícula': row.matricula,
      'Aluno': row.nomeAluno,
      'Componente': row.componente,
      '1ª Unidade': blank(row.unidade1),
      '2ª Unidade': blank(row.unidade2),
      '3ª Unidade': blank(row.unidade3),
      'Recuperação final': blank(row.recuperacaoFinal),
      'Média final': blank(row.mediaFinal),
      'Faltas': blank(row.faltas),
      'Situação': row.situacaoComponente,
    })));

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, studentSheet, 'Estudantes');
    XLSX.utils.book_append_sheet(workbook, componentSheet, 'Componentes');
    XLSX.writeFile(workbook, `boletins_sigeduc_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const downloadCsv = () => {
    const worksheet = XLSX.utils.json_to_sheet(componentRows.map((row: SigeducComponentRow) => ({
      matricula: row.matricula,
      nome: row.nomeAluno,
      componente: row.componente,
      unidade1: blank(row.unidade1),
      unidade2: blank(row.unidade2),
      unidade3: blank(row.unidade3),
      recuperacao_final: blank(row.recuperacaoFinal),
      media_final: blank(row.mediaFinal),
      faltas: blank(row.faltas),
      situacao: row.situacaoComponente,
    })));
    const csv = XLSX.utils.sheet_to_csv(worksheet);
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `boletins_sigeduc_componentes_${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <main className="min-h-screen px-4 py-6 md:px-10 md:py-8">
      <header className="mb-7">
        <p className="text-xs font-bold uppercase tracking-[0.2em] text-primary">Secretaria • Dados acadêmicos</p>
        <h1 className="mt-2 font-headline text-3xl font-extrabold text-on-surface">Boletins SIGEduc</h1>
        <p className="mt-1 text-sm text-on-surface-variant">Selecione um ou vários PDFs para extrair estudantes, notas, faltas e frequência.</p>
      </header>

      <section className="mb-5 rounded-2xl border border-gray-200 bg-white p-5">
        <label className="flex cursor-pointer flex-col items-center rounded-2xl border-2 border-dashed border-primary/30 bg-primary/5 px-5 py-9 text-center">
          <span className="material-symbols-outlined text-5xl text-primary">picture_as_pdf</span>
          <span className="mt-3 text-sm font-bold text-gray-900">Selecionar PDFs dos boletins</span>
          <span className="mt-1 text-xs text-gray-500">Arquivos do modelo SIGEduc • processamento local no navegador</span>
          <input
            type="file"
            accept="application/pdf,.pdf"
            multiple
            onChange={handleFiles}
            className="hidden"
            disabled={processing}
          />
        </label>

        {processing && (
          <p className="mt-4 text-center text-sm font-bold text-primary">
            Extraindo página {progress.current} de {progress.total}...
          </p>
        )}
      </section>

      {errors.length > 0 && (
        <section className="mb-5 rounded-xl border border-rose-200 bg-rose-50 p-4">
          {errors.map((error) => <p key={error} className="text-sm font-bold text-rose-800">{error}</p>)}
        </section>
      )}

      {students.length > 0 && (
        <>
          <section className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-gray-200 bg-white p-4"><p className="text-2xl font-black text-gray-900">{students.length}</p><p className="text-[10px] font-bold uppercase text-gray-500">Boletins extraídos</p></div>
            <div className="rounded-xl border border-gray-200 bg-white p-4"><p className="text-2xl font-black text-gray-900">{componentRows.length}</p><p className="text-[10px] font-bold uppercase text-gray-500">Linhas de componentes</p></div>
            <div className="rounded-xl border border-gray-200 bg-white p-4"><p className="text-2xl font-black text-gray-900">{students.filter((student) => student.frequencia !== null).length}</p><p className="text-[10px] font-bold uppercase text-gray-500">Frequências identificadas</p></div>
          </section>

          <div className="mb-5 flex flex-wrap gap-2">
            <button type="button" onClick={downloadXlsx} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-bold text-white">
              <span className="material-symbols-outlined">table_view</span>Baixar Excel
            </button>
            <button type="button" onClick={downloadCsv} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-primary/20 bg-white px-4 py-2.5 text-sm font-bold text-primary">
              <span className="material-symbols-outlined">download</span>Baixar CSV
            </button>
          </div>

          <section className="overflow-hidden rounded-2xl border border-gray-200 bg-white">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[850px] text-left text-sm">
                <thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500">
                  <tr><th className="px-4 py-3">Aluno</th><th className="px-4 py-3">Matrícula</th><th className="px-4 py-3">Turma</th><th className="px-4 py-3">Faltas</th><th className="px-4 py-3">Frequência</th><th className="px-4 py-3">Situação</th></tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {students.map((student) => (
                    <tr key={`${student.nomeArquivo}-${student.matricula}-${student.pagina}`}>
                      <td className="px-4 py-3 font-bold text-gray-900">{student.nome || 'Nome não identificado'}</td>
                      <td className="px-4 py-3 text-gray-600">{student.matricula || '—'}</td>
                      <td className="px-4 py-3 text-gray-600">{student.turma || '—'}</td>
                      <td className="px-4 py-3 text-gray-600">{student.faltasGlobais ?? '—'}</td>
                      <td className="px-4 py-3 text-gray-600">{student.frequencia === null ? '—' : `${student.frequencia.toFixed(1).replace('.', ',')}%`}</td>
                      <td className="px-4 py-3"><span className="rounded-full bg-emerald-100 px-2 py-1 text-[10px] font-black text-emerald-800">{student.situacao}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </main>
  );
};
