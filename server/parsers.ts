import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, posix } from 'node:path';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import YAML from 'yaml';
import { prepareOfficeBinaryForPreview } from './emf-helper.js';
import { detectFileKind, readFileSlice, sniffIsTextBuffer, toFileUri } from './file-utils.js';
import type {
  ArchiveEntry,
  CellMerge,
  FileKind,
  FilePreviewPayload,
  HexSlice,
  NotebookCell,
  NotebookOutput,
  PptxParagraph,
  PptxSlide,
  SheetSummary,
  SpreadsheetPayload,
} from './types.js';

export const DEFAULT_TEXT_CHUNK = 350 * 1024;
export const DEFAULT_BINARY_INLINE_MAX = 380 * 1024;
export const DEFAULT_BINARY_CHUNK = 450 * 1024;
export const DEFAULT_HEX_SLICE = 16 * 1024;
export const MAX_TRAJECTORY_SAFE_BYTES = 450 * 1024;

// ---------- Cached Spreadsheet Workbooks (with merged cells + column widths) ----------

interface CachedSheetData {
  headers: string[];
  rows: string[][];
  merges: CellMerge[];
  colWidths: number[];
}

interface CachedWorkbook {
  mtimeMs: number;
  sheets: SheetSummary[];
  dataBySheet: Map<string, CachedSheetData>;
}

const workbookCache = new Map<string, CachedWorkbook>();
const MAX_CACHED_WORKBOOKS = 6;

function normalizeCellValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString().replace('T', ' ').slice(0, 19);
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

function loadWorkbookCached(filePath: string): CachedWorkbook {
  const st = statSync(filePath);
  const existing = workbookCache.get(filePath);
  if (existing && existing.mtimeMs === st.mtimeMs) {
    return existing;
  }

  const ext = extname(filePath).toLowerCase();
  let wb: XLSX.WorkBook;
  if (ext === '.csv' || ext === '.tsv') {
    const rawBuf = readFileSync(filePath);
    let text = rawBuf.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    wb = XLSX.read(text, {
      type: 'string',
      FS: ext === '.tsv' ? '\t' : undefined,
      raw: false,
      cellDates: true,
    });
  } else {
    const buf = readFileSync(filePath);
    wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  }

  const sheets: SheetSummary[] = [];
  const dataBySheet = new Map<string, CachedSheetData>();

  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, {
      header: 1,
      defval: '',
      blankrows: true,
    });

    // Trim trailing completely empty rows
    while (
      aoa.length > 0 &&
      Array.isArray(aoa[aoa.length - 1]) &&
      aoa[aoa.length - 1].every((c) => normalizeCellValue(c).trim() === '')
    ) {
      aoa.pop();
    }

    let colCount = 0;
    for (const row of aoa) {
      if (Array.isArray(row) && row.length > colCount) {
        colCount = row.length;
      }
    }
    colCount = Math.min(colCount, 200);

    let headers: string[] = [];
    let bodyRows: string[][] = [];
    if (aoa.length > 0) {
      const firstRow = Array.isArray(aoa[0]) ? aoa[0] : [];
      headers = Array.from({ length: colCount }, (_, idx) => {
        const v = normalizeCellValue(firstRow[idx]).trim();
        return v || XLSX.utils.encode_col(idx);
      });
      bodyRows = aoa.slice(1).map((r) => {
        const arr = Array.isArray(r) ? r : [];
        return Array.from({ length: colCount }, (_, idx) => normalizeCellValue(arr[idx]));
      });
    }

    // Preserve Excel merged cells (shifted by -1 on r because row 0 is headers)
    const rawMerges = Array.isArray(ws['!merges']) ? ws['!merges'] : [];
    const merges: CellMerge[] = [];
    for (const m of rawMerges) {
      if (m.s.r >= 1 && m.e.c < colCount) {
        merges.push({
          s: { r: m.s.r - 1, c: m.s.c },
          e: { r: m.e.r - 1, c: m.e.c },
        });
      }
    }

    // Preserve Excel column widths if specified
    const rawCols = Array.isArray(ws['!cols']) ? ws['!cols'] : [];
    const colWidths = Array.from({ length: colCount }, (_, idx) => {
      const c = rawCols[idx];
      if (c && typeof c.wpx === 'number' && c.wpx > 30) return Math.min(Math.round(c.wpx), 420);
      if (c && typeof c.wch === 'number' && c.wch > 3) return Math.min(Math.round(c.wch * 8.5 + 16), 420);
      return 0;
    });

    sheets.push({ name: sheetName, rowCount: bodyRows.length, colCount });
    dataBySheet.set(sheetName, { headers, rows: bodyRows, merges, colWidths });
  }

  const cached: CachedWorkbook = { mtimeMs: st.mtimeMs, sheets, dataBySheet };
  if (workbookCache.size >= MAX_CACHED_WORKBOOKS) {
    const firstKey = workbookCache.keys().next().value;
    if (firstKey) workbookCache.delete(firstKey);
  }
  workbookCache.set(filePath, cached);
  return cached;
}

export function querySpreadsheetPage(
  filePath: string,
  options?: {
    sheet?: string;
    offset?: number;
    limit?: number;
    search?: string;
    sortCol?: number;
    sortDir?: 'asc' | 'desc';
  },
): SpreadsheetPayload {
  const cached = loadWorkbookCached(filePath);
  const activeSheet =
    (options?.sheet && cached.dataBySheet.has(options.sheet) ? options.sheet : cached.sheets[0]?.name) ?? '';
  const sheetData = cached.dataBySheet.get(activeSheet) ?? {
    headers: [],
    rows: [],
    merges: [],
    colWidths: [],
  };

  const search = (options?.search ?? '').trim().toLowerCase();
  const hasSort =
    typeof options?.sortCol === 'number' &&
    options.sortCol >= 0 &&
    options.sortCol < sheetData.headers.length;

  let filtered = sheetData.rows;
  if (search) {
    filtered = sheetData.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(search)));
  }

  let sorted = filtered;
  if (hasSort) {
    const col = options!.sortCol!;
    const dir = options?.sortDir === 'desc' ? -1 : 1;
    sorted = [...filtered].sort((a, b) => {
      const va = a[col] ?? '';
      const vb = b[col] ?? '';
      const na = Number(va.replace(/,/g, ''));
      const nb = Number(vb.replace(/,/g, ''));
      if (va !== '' && vb !== '' && !Number.isNaN(na) && !Number.isNaN(nb)) {
        return (na - nb) * dir;
      }
      return va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' }) * dir;
    });
  }

  const offset = Math.max(0, options?.offset ?? 0);
  const limit = Math.min(Math.max(1, options?.limit ?? 200), 500);
  const pageRows = sorted.slice(offset, offset + limit);

  // Only include cell merges when displaying natural (unfiltered, unsorted) order
  let pageMerges: CellMerge[] | undefined;
  if (!search && !hasSort && sheetData.merges.length > 0) {
    const endRow = offset + pageRows.length - 1;
    pageMerges = sheetData.merges
      .filter((m) => m.e.r >= offset && m.s.r <= endRow)
      .map((m) => ({
        s: { r: Math.max(m.s.r, offset) - offset, c: m.s.c },
        e: { r: Math.min(m.e.r, endRow) - offset, c: m.e.c },
      }));
  }

  return {
    sheets: cached.sheets,
    activeSheet,
    headers: sheetData.headers,
    rows: pageRows,
    merges: pageMerges,
    colWidths: sheetData.colWidths,
    totalFilteredRows: sorted.length,
    totalRows: sheetData.rows.length,
    offset,
    limit,
  };
}

// ---------- Fallback DOCX HTML Parser (used only if docx-preview fails on exotic files) ----------

export async function parseDocxFallbackHtml(filePath: string): Promise<{ html: string; warnings: string[] }> {
  const result = await mammoth.convertToHtml({ path: filePath });
  const warnings = result.messages
    .filter((m) => m.type === 'warning' || m.type === 'error')
    .map((m) => m.message)
    .slice(0, 10);
  return { html: result.value, warnings };
}

// ---------- Fallback / Speaker-Notes PPTX XML Parser ----------

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function parseXmlRels(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /<Relationship\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const tag = m[0];
    const idMatch = /\bId="([^"]+)"/.exec(tag);
    const targetMatch = /\bTarget="([^"]+)"/.exec(tag);
    if (idMatch && targetMatch) {
      map.set(idMatch[1], targetMatch[1]);
    }
  }
  return map;
}

function extractParagraphsFromXml(xml: string): PptxParagraph[] {
  const paragraphs: PptxParagraph[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const body = pm[1];
    const texts: string[] = [];
    const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(body)) !== null) {
      texts.push(decodeXmlEntities(tm[1]));
    }
    const joined = texts.join('').trim();
    if (!joined) continue;
    const lvlMatch = /\blvl="(\d+)"/.exec(body);
    const level = lvlMatch ? parseInt(lvlMatch[1], 10) : 0;
    const isBullet = /<a:buChar\b|<a:buAutoNum\b/.test(body) || level > 0;
    const bold = /\bb="1"/.test(body);
    paragraphs.push({ text: joined, level, isBullet, bold });
  }
  return paragraphs;
}

function extractTablesFromSlideXml(xml: string): string[][][] {
  const tables: string[][][] = [];
  const tblRe = /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g;
  let tm: RegExpExecArray | null;
  while ((tm = tblRe.exec(xml)) !== null) {
    const rows: string[][] = [];
    const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g;
    let trm: RegExpExecArray | null;
    while ((trm = trRe.exec(tm[1])) !== null) {
      const cells: string[] = [];
      const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g;
      let tcm: RegExpExecArray | null;
      while ((tcm = tcRe.exec(trm[1])) !== null) {
        const ps = extractParagraphsFromXml(tcm[1]);
        cells.push(ps.map((p) => p.text).join('\n'));
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length > 0) tables.push(rows);
  }
  return tables;
}

function resolveOpcZipTarget(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/').trim();
  if (cleaned.startsWith('/')) {
    return posix.normalize(cleaned).replace(/^\/+/, '');
  }
  return posix.normalize(posix.join(baseDir, cleaned)).replace(/^\/+/, '');
}

export async function parsePptxMetadata(filePath: string): Promise<PptxSlide[]> {
  const buf = readFileSync(filePath);
  const zip = await JSZip.loadAsync(buf);

  let slidePaths: string[] = [];
  const presXml = await zip.file('ppt/presentation.xml')?.async('string');
  const presRelsXml = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  if (presXml && presRelsXml) {
    const rels = parseXmlRels(presRelsXml);
    const sldIdRe = /<p:sldId\b[^>]*r:id="([^"]+)"/g;
    let sm: RegExpExecArray | null;
    while ((sm = sldIdRe.exec(presXml)) !== null) {
      const target = rels.get(sm[1]);
      if (target) {
        slidePaths.push(resolveOpcZipTarget('ppt', target));
      }
    }
  }

  if (slidePaths.length === 0) {
    slidePaths = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = parseInt(a.match(/slide(\d+)/i)?.[1] ?? '0', 10);
        const nb = parseInt(b.match(/slide(\d+)/i)?.[1] ?? '0', 10);
        return na - nb;
      });
  }

  const slides: PptxSlide[] = [];
  for (let i = 0; i < Math.min(slidePaths.length, 80); i++) {
    const slidePath = slidePaths[i];
    const xml = await zip.file(slidePath)?.async('string');
    if (!xml) continue;

    const xmlWithoutTables = xml.replace(/<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>/g, '');
    const tables = extractTablesFromSlideXml(xml);
    const paragraphs = extractParagraphsFromXml(xmlWithoutTables);

    let title = `Slide ${i + 1}`;
    const titleShapeMatch = /<p:sp\b[^>]*>[\s\S]*?<p:ph[^>]*type="(?:title|ctrTitle)"[\s\S]*?<\/p:sp>/.exec(xml);
    if (titleShapeMatch) {
      const titlePs = extractParagraphsFromXml(titleShapeMatch[0]);
      if (titlePs.length > 0) title = titlePs.map((p) => p.text).join(' ');
    } else if (paragraphs.length > 0 && paragraphs[0].text.length <= 120) {
      title = paragraphs[0].text;
    }

    const bodyParagraphs =
      paragraphs.length > 0 && paragraphs[0].text === title ? paragraphs.slice(1) : paragraphs;

    let notes = '';
    const slideName = posix.basename(slidePath);
    const slideRelsXml = await zip.file(`ppt/slides/_rels/${slideName}.rels`)?.async('string');
    if (slideRelsXml) {
      const rels = parseXmlRels(slideRelsXml);
      for (const target of rels.values()) {
        const resolvedTarget = resolveOpcZipTarget('ppt/slides', target);
        if (/notesSlide\d+\.xml$/i.test(resolvedTarget)) {
          const notesXml = await zip.file(resolvedTarget)?.async('string');
          if (notesXml) {
            notes = extractParagraphsFromXml(notesXml)
              .filter((p) => !/^\d+$/.test(p.text))
              .map((p) => p.text)
              .join('\n');
          }
        }
      }
    }

    slides.push({
      index: i + 1,
      title,
      paragraphs: bodyParagraphs,
      tables,
      images: [],
      notes,
    });
  }

  return slides;
}

// ---------- Jupyter Notebook (.ipynb) Parser ----------

function joinSource(src: unknown): string {
  if (Array.isArray(src)) return src.map(String).join('');
  if (typeof src === 'string') return src;
  return '';
}

function parseNotebook(rawText: string): {
  language: string;
  kernelName: string;
  cells: NotebookCell[];
} {
  const nb = JSON.parse(rawText);
  const language = nb?.metadata?.language_info?.name || 'python';
  const kernelName = nb?.metadata?.kernelspec?.display_name || language;
  const rawCells: any[] = Array.isArray(nb?.cells) ? nb.cells.slice(0, 300) : [];

  const cells: NotebookCell[] = rawCells.map((cell, idx) => {
    const cellType =
      cell?.cell_type === 'markdown' ? 'markdown' : cell?.cell_type === 'code' ? 'code' : 'raw';
    const outputs: NotebookOutput[] = [];
    if (Array.isArray(cell?.outputs)) {
      for (const out of cell.outputs.slice(0, 20)) {
        if (out.output_type === 'stream') {
          outputs.push({
            type: 'stream',
            name: out.name || 'stdout',
            content: joinSource(out.text).slice(0, 30_000),
          });
        } else if (out.output_type === 'error') {
          const tb = Array.isArray(out.traceback)
            ? out.traceback.join('\n').replace(/\x1b\[[0-9;]*m/g, '')
            : `${out.ename ?? 'Error'}: ${out.evalue ?? ''}`;
          outputs.push({ type: 'error', content: tb.slice(0, 20_000) });
        } else if (out.data && typeof out.data === 'object') {
          if (out.data['image/png']) {
            const b64 = joinSource(out.data['image/png']).replace(/\s+/g, '');
            if (b64.length < 600_000) {
              outputs.push({ type: 'image', mimeType: 'image/png', content: `data:image/png;base64,${b64}` });
            }
          } else if (out.data['image/jpeg']) {
            const b64 = joinSource(out.data['image/jpeg']).replace(/\s+/g, '');
            if (b64.length < 600_000) {
              outputs.push({ type: 'image', mimeType: 'image/jpeg', content: `data:image/jpeg;base64,${b64}` });
            }
          } else if (out.data['image/svg+xml']) {
            outputs.push({ type: 'svg', content: joinSource(out.data['image/svg+xml']).slice(0, 150_000) });
          } else if (out.data['text/html']) {
            outputs.push({ type: 'html', content: joinSource(out.data['text/html']).slice(0, 80_000) });
          } else if (out.data['text/plain']) {
            outputs.push({ type: 'text', content: joinSource(out.data['text/plain']).slice(0, 30_000) });
          }
        }
      }
    }
    return {
      index: idx + 1,
      cellType,
      executionCount: typeof cell?.execution_count === 'number' ? cell.execution_count : null,
      source: joinSource(cell?.source),
      outputs,
    };
  });

  return { language, kernelName, cells };
}

// ---------- ZIP / Archive Parser ----------

async function parseArchive(filePath: string): Promise<{
  entries: ArchiveEntry[];
  totalEntries: number;
  truncated: boolean;
}> {
  const buf = readFileSync(filePath);
  const zip = await JSZip.loadAsync(buf);
  const allEntries: ArchiveEntry[] = [];

  for (const [entryPath, obj] of Object.entries(zip.files)) {
    const internalData = (obj as any)._data || {};
    const isDir = obj.dir;
    const cleanName = entryPath.replace(/\/$/, '').split('/').pop() || entryPath;
    allEntries.push({
      path: entryPath,
      name: cleanName,
      isDir,
      size: typeof internalData.uncompressedSize === 'number' ? internalData.uncompressedSize : 0,
      compressedSize: typeof internalData.compressedSize === 'number' ? internalData.compressedSize : 0,
      kind: isDir ? 'dir' : detectFileKind(entryPath).kind,
    });
  }

  allEntries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
  const maxEntries = 500;
  return {
    entries: allEntries.slice(0, maxEntries),
    totalEntries: allEntries.length,
    truncated: allEntries.length > maxEntries,
  };
}

export async function readArchiveEntry(
  archivePath: string,
  entryPath: string,
): Promise<{
  entryPath: string;
  name: string;
  kind: FileKind;
  language?: string;
  mimeType: string;
  size: number;
  text?: string;
  base64?: string;
  warning?: string;
}> {
  const buf = readFileSync(archivePath);
  const zip = await JSZip.loadAsync(buf);
  const file = zip.file(entryPath);
  if (!file) throw new Error(`Archive entry not found: ${entryPath}`);

  const contentBuf = await file.async('nodebuffer');
  const detected = detectFileKind(entryPath);
  let kind = detected.kind;
  if (kind === 'binary' && sniffIsTextBuffer(contentBuf)) kind = 'text';

  if (kind === 'image' || kind === 'pdf' || kind === 'audio' || kind === 'video') {
    if (contentBuf.length > 2 * 1024 * 1024) {
      return {
        entryPath,
        name: posix.basename(entryPath),
        kind,
        language: detected.language,
        mimeType: detected.mimeType,
        size: contentBuf.length,
        warning: '压缩包内该二进制文件超过 2 MB，请先解压后再预览。',
      };
    }
    return {
      entryPath,
      name: posix.basename(entryPath),
      kind,
      language: detected.language,
      mimeType: detected.mimeType,
      size: contentBuf.length,
      base64: contentBuf.toString('base64'),
    };
  }

  const slice = contentBuf.subarray(0, DEFAULT_TEXT_CHUNK);
  return {
    entryPath,
    name: posix.basename(entryPath),
    kind,
    language: detected.language,
    mimeType: detected.mimeType,
    size: contentBuf.length,
    text: slice.toString('utf8'),
    warning: contentBuf.length > DEFAULT_TEXT_CHUNK ? '内容已截断显示前 350 KB' : undefined,
  };
}

// ---------- Hex Slice ----------

export function readHexSlice(filePath: string, offset = 0, length = DEFAULT_HEX_SLICE): HexSlice {
  const safeLen = Math.min(Math.max(1, length), 64 * 1024);
  const { buffer, totalSize } = readFileSlice(filePath, offset, safeLen);
  return {
    offset,
    totalSize,
    bytesBase64: buffer.toString('base64'),
    length: buffer.length,
  };
}

// ---------- Unified File Inspection ----------

export async function inspectFile(
  filePath: string,
  options?: {
    forTrajectory?: boolean;
    mode?: 'auto' | 'rendered' | 'source' | 'hex';
    line?: number;
    page?: number;
    sheet?: string;
  },
): Promise<FilePreviewPayload> {
  const st = statSync(filePath);
  const name = basename(filePath);
  const ext = extname(filePath).toLowerCase();
  const detected = detectFileKind(filePath);
  let kind: FileKind = detected.kind;
  const mimeType = detected.mimeType;

  if (kind === 'binary') {
    const { buffer } = readFileSlice(filePath, 0, 8192);
    if (sniffIsTextBuffer(buffer)) kind = 'text';
  }

  const base: FilePreviewPayload = {
    path: filePath,
    fileUrl: toFileUri(filePath),
    name,
    dir: dirname(filePath),
    ext,
    kind,
    language: detected.language,
    mimeType,
    size: st.size,
    mtimeMs: st.mtimeMs,
    initialMode: options?.mode ?? 'auto',
    initialLine: options?.line,
    initialPage: options?.page,
    initialSheet: options?.sheet,
  };

  if (options?.mode === 'hex') {
    base.hexSlice = readHexSlice(filePath, 0, DEFAULT_HEX_SLICE);
    return base;
  }

  const isTrajectory = options?.forTrajectory ?? false;

  try {
    // High-fidelity binary-streamed Office & Media formats:
    // - PDF -> pdfjs-dist (with CJK cmaps + TextLayer)
    // - DOCX -> docx-preview (full A4 page layout, covers, merged cells, headers/footers)
    // - PPTX -> pptx-preview (real slide canvas + fallback XML slides/notes)
    // - Images / Audio / Video
    if (
      kind === 'pdf' ||
      kind === 'docx' ||
      kind === 'pptx' ||
      kind === 'image' ||
      kind === 'audio' ||
      kind === 'video'
    ) {
      base.chunkSize = DEFAULT_BINARY_CHUNK;
      const inlineCap = isTrajectory ? 220 * 1024 : DEFAULT_BINARY_INLINE_MAX;
      const preparedOffice =
        !isTrajectory && (kind === 'pptx' || kind === 'docx')
          ? await prepareOfficeBinaryForPreview(filePath)
          : null;
      if (preparedOffice) {
        if (preparedOffice.length <= inlineCap) {
          base.base64 = preparedOffice.toString('base64');
        } else {
          base.needsFetch = true;
        }
      } else if (st.size <= inlineCap) {
        const buf = readFileSync(filePath);
        base.base64 = buf.toString('base64');
      } else {
        base.needsFetch = true;
      }
      // Attach compact PPTX slide outlines & speaker notes for fallback / notes panel
      if (kind === 'pptx' && !isTrajectory) {
        try {
          base.pptxSlides = await parsePptxMetadata(filePath);
        } catch {
          // ignore metadata fallback error
        }
      }
      return base;
    }

    if (kind === 'spreadsheet') {
      if (isTrajectory && st.size > 1_500_000) {
        return { ...base, needsFetch: true };
      }
      const sp = querySpreadsheetPage(filePath, {
        sheet: options?.sheet,
        offset: 0,
        limit: isTrajectory ? 120 : 200,
      });
      if (isTrajectory && Buffer.byteLength(JSON.stringify(sp), 'utf8') > MAX_TRAJECTORY_SAFE_BYTES) {
        return { ...base, needsFetch: true };
      }
      base.spreadsheet = sp;
      return base;
    }

    if (kind === 'archive') {
      if (isTrajectory && st.size > 5 * 1024 * 1024) {
        return { ...base, needsFetch: true };
      }
      base.archive = await parseArchive(filePath);
      return base;
    }

    if (kind === 'notebook') {
      if (isTrajectory && st.size > 300 * 1024) {
        return { ...base, needsFetch: true };
      }
      const rawText = readFileSync(filePath, 'utf8');
      const nb = parseNotebook(rawText);
      if (isTrajectory && Buffer.byteLength(JSON.stringify(nb), 'utf8') > MAX_TRAJECTORY_SAFE_BYTES) {
        return { ...base, needsFetch: true };
      }
      base.notebook = nb;
      base.lineCount = rawText.split('\n').length;
      return base;
    }

    if (kind === 'binary') {
      base.hexSlice = readHexSlice(filePath, 0, DEFAULT_HEX_SLICE);
      return base;
    }

    // Text-based formats: markdown, code, text, json, yaml, xml, html, svg
    const maxBytes = isTrajectory ? 220 * 1024 : DEFAULT_TEXT_CHUNK;
    const { buffer } = readFileSlice(filePath, 0, maxBytes);
    let text = buffer.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    base.text = text;
    base.textBytesLoaded = buffer.length;
    base.textTruncated = st.size > buffer.length;
    base.encoding = 'UTF-8';
    base.lineCount = text.length === 0 ? 0 : text.split('\n').length;

    if (!base.textTruncated && st.size <= 200 * 1024) {
      if (kind === 'json') {
        try {
          if (ext === '.jsonl') {
            base.structuredData = text
              .split(/\r?\n/)
              .filter((l: string) => l.trim())
              .slice(0, 500)
              .map((l: string) => JSON.parse(l));
          } else {
            base.structuredData = JSON.parse(text);
          }
        } catch {
          // fallback to code
        }
      } else if (kind === 'yaml') {
        try {
          base.structuredData = YAML.parse(text);
        } catch {
          // fallback to code
        }
      }
    }

    return base;
  } catch (err) {
    base.warning = err instanceof Error ? err.message : String(err);
    return base;
  }
}
