import type { GeneratedFileRecord } from './session-types.js';
import type { FileKind } from './types.js';

export type FileFilterMode = 'deliverables' | 'media' | 'all';
export type DeliverableSubFilter = 'all' | 'pptx' | 'docx' | 'spreadsheet' | 'pdf';
export type FileCategory = 'deliverables' | 'media' | 'process';

export interface FilePreviewPreferences {
  fileFilterMode: FileFilterMode;
}

export const DEFAULT_FILE_FILTER_MODE: FileFilterMode = 'deliverables';

const DELIVERABLE_PPTX_EXTS = new Set(['.pptx', '.ppt', '.ppsx', '.odp', '.key']);
const DELIVERABLE_DOCX_EXTS = new Set(['.docx', '.doc', '.rtf', '.odt', '.wps']);
const DELIVERABLE_SHEET_EXTS = new Set(['.xlsx', '.xls', '.xlsm', '.xlsb', '.ods', '.csv', '.tsv']);
const DELIVERABLE_PDF_EXTS = new Set(['.pdf']);

const MEDIA_KINDS = new Set<FileKind>(['image', 'svg', 'html', 'audio', 'video', 'archive']);

const TEMP_EXTS = new Set(['.tmp', '.bak', '.swp', '.swo', '.lock', '.pid', '.pyc', '.pyo', '.crdownload', '.part']);

export function normalizeFilterMode(raw: unknown): FileFilterMode {
  if (raw === 'deliverables' || raw === 'media' || raw === 'all') {
    return raw;
  }
  return DEFAULT_FILE_FILTER_MODE;
}

export function extractExtLower(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot).toLowerCase() : '';
}

/**
 * Filter out transient OS / Microsoft Office lock files (e.g. `~$汇报.pptx`, `~$手册.docx`, `.tmp`).
 */
export function isTransientTempFile(fileName: string): boolean {
  const trimmed = fileName.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('~$')) return true;
  if (trimmed.startsWith('.~lock.')) return true;
  if (trimmed.endsWith('~')) return true;
  const ext = extractExtLower(trimmed);
  if (TEMP_EXTS.has(ext)) return true;
  return false;
}

export function getDeliverableSubType(file: {
  name: string;
  kind: FileKind;
}): Exclude<DeliverableSubFilter, 'all'> | null {
  const ext = extractExtLower(file.name);
  if (file.kind === 'pptx' || DELIVERABLE_PPTX_EXTS.has(ext)) return 'pptx';
  if (file.kind === 'docx' || DELIVERABLE_DOCX_EXTS.has(ext)) return 'docx';
  if (file.kind === 'spreadsheet' || DELIVERABLE_SHEET_EXTS.has(ext)) return 'spreadsheet';
  if (file.kind === 'pdf' || DELIVERABLE_PDF_EXTS.has(ext)) return 'pdf';
  return null;
}

/**
 * Classify a conversation file into:
 * - `deliverables`: Final deliverable Office/PDF documents (PPTX/PPT, Word DOCX/DOC, Excel/CSV, PDF)
 * - `media`: Visual / web / packaged outputs (PNG/JPG/SVG, HTML, audio/video, ZIP/EPUB)
 * - `process`: Intermediate scripts, command files, markdown drafts, configs & logs (.py, .cmd, .bat, .ps1, .md, .json, .txt, etc.)
 */
export function classifyFileCategory(file: { name: string; kind: FileKind }): FileCategory {
  if (getDeliverableSubType(file) !== null) return 'deliverables';
  if (MEDIA_KINDS.has(file.kind)) return 'media';
  return 'process';
}

export function isDeliverableFile(file: { name: string; kind: FileKind }): boolean {
  return classifyFileCategory(file) === 'deliverables';
}

export interface FileCategoryCounts {
  all: number;
  deliverables: number;
  media: number;
  process: number;
  byDeliverableType: Record<Exclude<DeliverableSubFilter, 'all'>, number>;
}

export function summarizeFileCategories(files: readonly GeneratedFileRecord[]): FileCategoryCounts {
  const byDeliverableType: Record<Exclude<DeliverableSubFilter, 'all'>, number> = {
    pptx: 0,
    docx: 0,
    spreadsheet: 0,
    pdf: 0,
  };
  let deliverables = 0;
  let media = 0;
  let process = 0;

  for (const f of files) {
    if (isTransientTempFile(f.name)) continue;
    const sub = getDeliverableSubType(f);
    if (sub) {
      deliverables++;
      byDeliverableType[sub]++;
    } else if (MEDIA_KINDS.has(f.kind)) {
      media++;
    } else {
      process++;
    }
  }

  return {
    all: deliverables + media + process,
    deliverables,
    media,
    process,
    byDeliverableType,
  };
}

export function filterConversationFiles(
  files: readonly GeneratedFileRecord[],
  mode: FileFilterMode,
  subType: DeliverableSubFilter = 'all',
  query = '',
): GeneratedFileRecord[] {
  const q = query.trim().toLowerCase();
  const out: GeneratedFileRecord[] = [];
  for (const f of files) {
    if (isTransientTempFile(f.name)) continue;
    if (mode === 'deliverables') {
      const sub = getDeliverableSubType(f);
      if (!sub) continue;
      if (subType !== 'all' && sub !== subType) continue;
    } else if (mode === 'media') {
      if (classifyFileCategory(f) !== 'media') continue;
    }
    if (q) {
      const hay = `${f.name} ${f.kind}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(f);
  }
  return out;
}
