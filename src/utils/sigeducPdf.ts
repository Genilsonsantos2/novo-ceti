import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

export interface SigeducStudent {
  nome: string;
  matricula: string;
  nascimento: string;
  anoPeriodo: string;
  turma: string;
  chamada: string;
  ofertaEnsino: string;
  serie: string;
  turno: string;
  situacao: string;
  diasLetivos: number | null;
  cargaHoraria: number | null;
  aulasDadas: number | null;
  faltasGlobais: number | null;
  frequencia: number | null;
  pagina: number;
  nomeArquivo: string;
}

export interface SigeducComponentRow {
  matricula: string;
  nomeAluno: string;
  componente: string;
  unidade1: number | null;
  unidade2: number | null;
  unidade3: number | null;
  recuperacaoFinal: number | null;
  mediaFinal: number | null;
  faltas: number | null;
  situacaoComponente: string;
}

export interface SigeducExtraction {
  student: SigeducStudent;
  components: SigeducComponentRow[];
}

const decimalNumber = (value?: string): number | null => {
  if (!value || value === '-' || value.trim() === '') return null;
  const parsed = Number(value.replace(',', '.').replace('%', '').trim());
  return Number.isFinite(parsed) ? parsed : null;
};

const integerNumber = (value?: string): number | null => {
  if (!value || value === '-' || value.trim() === '') return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const normalizeName = (value: string) =>
  value.replace(/\s+/g, ' ').replace(/-\s+/g, '-').replace(/\s+-/g, '-').trim();

const itemText = (items: any[]) =>
  items
    .filter((item) => typeof item?.str === 'string')
    .sort((a, b) => a.transform[4] - b.transform[4])
    .map((item) => item.str)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

const getItemAfterLabel = (items: any[], label: string): string => {
  const index = items.findIndex((item) => String(item?.str || '').includes(label));
  if (index < 0) return '';
  for (let cursor = index + 1; cursor < items.length; cursor += 1) {
    const value = String(items[cursor]?.str || '').trim();
    if (value) return value;
  }
  return '';
};

const getTextLines = (items: any[]) => {
  const sorted = [...items]
    .filter((item) => typeof item?.str === 'string' && item.str.trim())
    .sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]);

  const clusters: any[][] = [];
  for (const item of sorted) {
    const y = item.transform[5];
    const last = clusters[clusters.length - 1];
    if (!last || Math.abs(y - last[0].transform[5]) > 4) clusters.push([item]);
    else last.push(item);
  }

  return clusters
    .map((cluster) => itemText(cluster))
    .filter(Boolean);
};

const parseComponentCluster = (cluster: any[]) => {
  const nameItems = cluster.filter((item) => item.transform[4] < 300);
  const name = normalizeName(itemText(nameItems));
  if (!name) return null;

  const values: Record<string, string> = {};
  for (const item of cluster) {
    const x = item.transform[4];
    const value = String(item.str || '').trim();
    if (!value || x < 300) continue;

    if (x >= 300 && x < 360) values.u1 = value;
    else if (x >= 360 && x < 400) values.u2 = value;
    else if (x >= 400 && x < 440) values.u3 = value;
    else if (x >= 440 && x < 480) values.rec = value;
    else if (x >= 480 && x < 510) values.media = value;
    else if (x >= 510 && x < 540) values.faltas = value;
    else values.situacao = value;
  }

  return {
    componente: name,
    unidade1: decimalNumber(values.u1),
    unidade2: decimalNumber(values.u2),
    unidade3: decimalNumber(values.u3),
    recuperacaoFinal: decimalNumber(values.rec),
    mediaFinal: decimalNumber(values.media),
    faltas: integerNumber(values.faltas),
    situacaoComponente: values.situacao || '',
  };
};

export const extractSigeducPdf = async (
  file: File,
  onProgress?: (current: number, total: number) => void,
): Promise<SigeducExtraction[]> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const document = await pdfjsLib.getDocument({ data: bytes }).promise;
  const extractions: SigeducExtraction[] = [];

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    onProgress?.(pageNumber, document.numPages);
    const page = await document.getPage(pageNumber);
    const textContent = await page.getTextContent();
    const items = textContent.items as any[];
    const lines = getTextLines(items);

    const names = items.filter((item) => typeof item?.str === 'string');
    const matricula = getItemAfterLabel(names, 'Matrícula:');
    const nome = getItemAfterLabel(names, 'Nome Civil:');
    const chamada = getItemAfterLabel(names, 'Nº de Chamada:');
    const anoPeriodo = getItemAfterLabel(names, 'Ano/Período:');
    const turma = getItemAfterLabel(names, 'Turma:');
    const turno = getItemAfterLabel(names, 'Turno:');
    const birthMatch = names.find((item) =>
      item.transform[4] >= 480
      && item.transform[5] >= 640
      && item.transform[5] <= 720
      && /^\d{2}\/\d{2}\/\d{4}$/.test(item.str.trim())
    )?.str.trim();
    const ofertaEnsinoValue = names.find((item) =>
      item.str.includes('ENSINO MÉDIO EM TEMPO INTEGRAL')
    )?.str.trim() || '';
    const serie = normalizeName(itemText(names.filter((item) =>
      item.transform[4] >= 295
      && item.transform[4] < 443
      && item.transform[5] >= 610
      && item.transform[5] <= 690
      && (item.str.includes('SÉRIE') || item.str.includes('TRANSDISCIPLINAR'))
    )));

    const overallLine = lines.find((line) =>
      /\b(MATRICULADO|APV|RPV|MAT)\b/.test(line)
      && /\d{2,4}/.test(line)
      && /%/.test(line)
    );
    let situacao = 'MATRICULADO';
    let diasLetivos: number | null = null;
    let cargaHoraria: number | null = null;
    let aulasDadas: number | null = null;
    let faltasGlobais: number | null = null;
    let frequencia: number | null = null;

    if (overallLine) {
      const values = overallLine.match(/\d{2,4}(?:,\d+)?%?/g) || [];
      const numericValues = values
        .map((value) => decimalNumber(value))
        .filter((value): value is number => value !== null);
      situacao = overallLine.match(/(MATRICULADO|APV|RPV|MAT)/)?.[1] || 'MATRICULADO';
      if (numericValues.length >= 4) {
        diasLetivos = integerNumber(String(numericValues[0]));
        cargaHoraria = integerNumber(String(numericValues[1]));
        aulasDadas = integerNumber(String(numericValues[2]));
        faltasGlobais = integerNumber(String(numericValues[3]));
      }
      const percentMatch = overallLine.match(/(\d{1,3})(?:,(\d+))?%/);
      if (percentMatch) frequencia = decimalNumber(percentMatch[2] ? `${percentMatch[1]},${percentMatch[2]}` : percentMatch[1]);
    }

    if (!matricula && !nome) continue;

    const componentItems = items.filter((item) =>
      typeof item?.str === 'string'
      && item.str.trim()
      && item.transform[5] >= 320
      && item.transform[5] <= 620
    );
    const sortedComponentItems = [...componentItems].sort((a, b) =>
      b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]
    );

    const clusters: any[][] = [];
    for (const item of sortedComponentItems) {
      const y = item.transform[5];
      const last = clusters[clusters.length - 1];
      if (!last || Math.abs(y - last[0].transform[5]) > 10) clusters.push([item]);
      else last.push(item);
    }

    const components = clusters
      .filter((cluster) => cluster.some((item) =>
        item.transform[4] >= 540 && /^(MAT|APV|RPV|DF|TRA|RTCC|NOP)$/.test(item.str.trim())
      ))
      .map(parseComponentCluster)
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .map((row) => ({
        matricula,
        nomeAluno: nome,
        ...row,
      }));

    extractions.push({
      student: {
        nome,
        matricula,
        nascimento: birthMatch || '',
        anoPeriodo,
        turma,
        chamada,
        ofertaEnsino: ofertaEnsinoValue,
        serie,
        turno,
        situacao,
        diasLetivos,
        cargaHoraria,
        aulasDadas,
        faltasGlobais,
        frequencia,
        pagina: pageNumber,
        nomeArquivo: file.name,
      },
      components,
    });
  }

  return extractions;
};
