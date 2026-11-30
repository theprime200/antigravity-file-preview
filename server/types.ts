export type FileKind =
  | 'markdown'
  | 'pdf'
  | 'image'
  | 'svg'
  | 'docx'
  | 'spreadsheet'
  | 'pptx'
  | 'notebook'
  | 'json'
  | 'yaml'
  | 'xml'
  | 'html'
  | 'audio'
  | 'video'
  | 'archive'
  | 'code'
  | 'text'
  | 'binary';

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
  ext: string;
  kind: FileKind | 'dir';
}

export interface RootLocation {
  label: string;
  path: string;
  icon: 'workspace' | 'home' | 'desktop' | 'documents' | 'downloads' | 'drive' | 'folder';
}

export interface RecentFile {
  path: string;
  name: string;
  kind: FileKind;
  openedAt: number;
}

export interface UserPreferences {
  sidebarOpen?: boolean;
  wordWrap?: boolean;
  fontSize?: number;
  autoWatch?: boolean;
  markdownView?: 'rendered' | 'source' | 'split';
}

export interface PersistedState {
  recentFiles: RecentFile[];
  pinnedDirs: string[];
  lastDir?: string;
  preferences: UserPreferences;
}

export interface SheetSummary {
  name: string;
  rowCount: number;
  colCount: number;
}

export interface CellMerge {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

export interface SpreadsheetPayload {
  sheets: SheetSummary[];
  activeSheet: string;
  headers: string[];
  rows: string[][];
  merges?: CellMerge[];
  colWidths?: number[];
  totalFilteredRows: number;
  totalRows: number;
  offset: number;
  limit: number;
  delimiter?: string;
}

export interface PptxParagraph {
  text: string;
  level: number;
  isBullet: boolean;
  bold?: boolean;
}

export interface PptxSlide {
  index: number;
  title: string;
  paragraphs: PptxParagraph[];
  tables: string[][][];
  images: Array<{ name: string; dataUri: string }>;
  notes: string;
}

export interface NotebookOutput {
  type: 'stream' | 'html' | 'image' | 'svg' | 'text' | 'error';
  name?: string;
  content: string;
  mimeType?: string;
}

export interface NotebookCell {
  index: number;
  cellType: 'markdown' | 'code' | 'raw';
  executionCount: number | null;
  source: string;
  outputs: NotebookOutput[];
}

export interface ArchiveEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  compressedSize: number;
  kind: FileKind | 'dir';
}

export interface HexSlice {
  offset: number;
  totalSize: number;
  bytesBase64: string;
  length: number;
}

export interface FilePreviewPayload {
  path: string;
  fileUrl: string;
  name: string;
  dir: string;
  ext: string;
  kind: FileKind;
  language?: string;
  mimeType: string;
  size: number;
  mtimeMs: number;
  lineCount?: number;
  encoding?: string;
  /** When true, UI should call app_inspect_file or app_read_chunk to load full payload */
  needsFetch?: boolean;
  /** Initial requested view overrides from tool arguments */
  initialMode?: 'auto' | 'rendered' | 'source' | 'hex';
  initialLine?: number;
  initialPage?: number;
  initialSheet?: string;
  /** Text/code/markdown/json/yaml/xml/html/svg content */
  text?: string;
  textTruncated?: boolean;
  textBytesLoaded?: number;
  /** Parsed structured data for tree view (json/yaml) */
  structuredData?: unknown;
  /** Inline base64 for small binary assets (images/pdf/audio/video <= 512KB) */
  base64?: string;
  /** Recommended chunk size for streaming larger binaries */
  chunkSize?: number;
  /** Rendered HTML for docx */
  docxHtml?: string;
  docxWarnings?: string[];
  /** Spreadsheet payload */
  spreadsheet?: SpreadsheetPayload;
  /** PPTX slides */
  pptxSlides?: PptxSlide[];
  /** Jupyter notebook cells */
  notebook?: {
    language: string;
    kernelName: string;
    cells: NotebookCell[];
  };
  /** Archive listing */
  archive?: {
    entries: ArchiveEntry[];
    totalEntries: number;
    truncated: boolean;
  };
  /** Hex slice for binary files */
  hexSlice?: HexSlice;
  /** Error message if parsing failed softly */
  warning?: string;
}
