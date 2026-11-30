import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  closeSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  FileEntry,
  FileKind,
  PersistedState,
  RecentFile,
  RootLocation,
} from './types.js';

const IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.jfif',
]);

const AUDIO_EXTS = new Set([
  '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus', '.weba',
]);

const VIDEO_EXTS = new Set([
  '.mp4', '.webm', '.mov', '.m4v', '.ogv', '.mkv',
]);

const SPREADSHEET_EXTS = new Set([
  '.xlsx', '.xls', '.xlsm', '.xlsb', '.ods', '.csv', '.tsv',
]);

const ARCHIVE_EXTS = new Set(['.zip', '.jar', '.whl', '.epub', '.vsix']);

const CODE_LANG_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.pyw': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.cs': 'csharp',
  '.php': 'php',
  '.rb': 'ruby',
  '.swift': 'swift',
  '.r': 'r',
  '.m': 'matlab',
  '.lua': 'lua',
  '.pl': 'perl',
  '.sql': 'sql',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.bat': 'dos',
  '.cmd': 'dos',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.vue': 'xml',
  '.svelte': 'xml',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.proto': 'protobuf',
  '.dockerfile': 'dockerfile',
  '.tf': 'hcl',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
  '.toml': 'ini',
  '.env': 'bash',
  '.properties': 'properties',
  '.tex': 'latex',
  '.bib': 'bibtex',
  '.diff': 'diff',
  '.patch': 'diff',
  '.makefile': 'makefile',
  '.cmake': 'cmake',
  '.gradle': 'groovy',
  '.groovy': 'groovy',
  '.scala': 'scala',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.erl': 'erlang',
  '.hs': 'haskell',
  '.zig': 'zig',
  '.nim': 'nim',
  '.v': 'verilog',
  '.sv': 'verilog',
};

const SPECIAL_FILENAMES: Record<string, { kind: FileKind; language?: string }> = {
  dockerfile: { kind: 'code', language: 'dockerfile' },
  makefile: { kind: 'code', language: 'makefile' },
  gnumakefile: { kind: 'code', language: 'makefile' },
  cmakelists: { kind: 'code', language: 'cmake' },
  'cmakelists.txt': { kind: 'code', language: 'cmake' },
  '.gitignore': { kind: 'code', language: 'ini' },
  '.gitattributes': { kind: 'code', language: 'ini' },
  '.dockerignore': { kind: 'code', language: 'ini' },
  '.npmrc': { kind: 'code', language: 'ini' },
  '.editorconfig': { kind: 'code', language: 'ini' },
  '.env': { kind: 'code', language: 'bash' },
  '.env.local': { kind: 'code', language: 'bash' },
  '.env.example': { kind: 'code', language: 'bash' },
  license: { kind: 'text' },
  readme: { kind: 'markdown' },
  changelog: { kind: 'markdown' },
  'requirements.txt': { kind: 'text' },
};

const MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.weba': 'audio/webm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.ipynb': 'application/x-ipynb+json',
  '.txt': 'text/plain',
  '.log': 'text/plain',
};

export function detectFileKind(filePath: string): { kind: FileKind; language?: string; mimeType: string } {
  const name = basename(filePath);
  const lowerName = name.toLowerCase();
  const ext = extname(filePath).toLowerCase();
  const mimeType = MIME_MAP[ext] ?? 'application/octet-stream';

  if (SPECIAL_FILENAMES[lowerName]) {
    const sp = SPECIAL_FILENAMES[lowerName];
    return { kind: sp.kind, language: sp.language, mimeType: 'text/plain' };
  }
  if (lowerName.startsWith('.env.')) {
    return { kind: 'code', language: 'bash', mimeType: 'text/plain' };
  }

  if (ext === '.md' || ext === '.markdown' || ext === '.mdx') {
    return { kind: 'markdown', language: 'markdown', mimeType };
  }
  if (ext === '.pdf') return { kind: 'pdf', mimeType };
  if (ext === '.svg') return { kind: 'svg', language: 'xml', mimeType };
  if (IMAGE_EXTS.has(ext)) return { kind: 'image', mimeType };
  if (ext === '.docx') return { kind: 'docx', mimeType };
  if (SPREADSHEET_EXTS.has(ext)) return { kind: 'spreadsheet', mimeType };
  if (ext === '.pptx') return { kind: 'pptx', mimeType };
  if (ext === '.ipynb') return { kind: 'notebook', language: 'json', mimeType };
  if (ext === '.json' || ext === '.jsonc' || ext === '.jsonl' || ext === '.geojson') {
    return { kind: 'json', language: 'json', mimeType };
  }
  if (ext === '.yaml' || ext === '.yml') {
    return { kind: 'yaml', language: 'yaml', mimeType };
  }
  if (ext === '.xml' || ext === '.xsl' || ext === '.xsd' || ext === '.plist' || ext === '.csproj' || ext === '.pom') {
    return { kind: 'xml', language: 'xml', mimeType };
  }
  if (ext === '.html' || ext === '.htm' || ext === '.xhtml') {
    return { kind: 'html', language: 'xml', mimeType };
  }
  if (AUDIO_EXTS.has(ext)) return { kind: 'audio', mimeType };
  if (VIDEO_EXTS.has(ext)) return { kind: 'video', mimeType };
  if (ARCHIVE_EXTS.has(ext)) return { kind: 'archive', mimeType };
  if (CODE_LANG_MAP[ext]) {
    return { kind: 'code', language: CODE_LANG_MAP[ext], mimeType: 'text/plain' };
  }
  if (ext === '.txt' || ext === '.log' || ext === '.out' || ext === '.err' || ext === '.srt' || ext === '.vtt' || ext === '.nfo') {
    return { kind: 'text', mimeType: 'text/plain' };
  }

  return { kind: 'binary', mimeType };
}

/**
 * Inspect first bytes of an unknown extension file to decide whether it is
 * readable UTF-8 text or genuinely binary.
 */
export function sniffIsTextBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  const sampleLen = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b === 0) return false; // Null byte is strong binary signal
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) {
      suspicious++;
    }
  }
  return suspicious / sampleLen < 0.05;
}

export function resolveInputPath(rawPath: string, fallbackBaseDir?: string): string {
  let cleaned = rawPath.trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (cleaned.startsWith('file://')) {
    try {
      const u = new URL(cleaned);
      let p = decodeURIComponent(u.pathname);
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
        p = p.slice(1);
      }
      cleaned = p;
    } catch {
      // keep raw
    }
  }
  if (cleaned === '~' || cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    cleaned = join(homedir(), cleaned.slice(1));
  }
  if (isAbsolute(cleaned)) {
    return resolve(cleaned);
  }
  return resolve(fallbackBaseDir || process.cwd(), cleaned);
}

export function toFileUri(absPath: string): string {
  try {
    return pathToFileURL(absPath).href;
  } catch {
    return `file:///${absPath.replace(/\\/g, '/')}`;
  }
}

export function readFileSlice(filePath: string, offset: number, length: number): { buffer: Buffer; totalSize: number } {
  const st = statSync(filePath);
  const safeOffset = Math.max(0, Math.min(offset, st.size));
  const safeLen = Math.max(0, Math.min(length, st.size - safeOffset));
  const buffer = Buffer.alloc(safeLen);
  if (safeLen > 0) {
    const fd = openSync(filePath, 'r');
    try {
      readSync(fd, buffer, 0, safeLen, safeOffset);
    } finally {
      closeSync(fd);
    }
  }
  return { buffer, totalSize: st.size };
}

export function listDirectoryEntries(
  dirPath: string,
  options?: { showHidden?: boolean; filter?: string; maxEntries?: number },
): { dirPath: string; parentPath: string | null; entries: FileEntry[]; totalCount: number; truncated: boolean } {
  const resolved = resolve(dirPath);
  const showHidden = options?.showHidden ?? false;
  const filter = (options?.filter ?? '').trim().toLowerCase();
  const maxEntries = Math.min(options?.maxEntries ?? 400, 1000);

  const rawEntries = readdirSync(resolved, { withFileTypes: true });
  const items: FileEntry[] = [];

  for (const dirent of rawEntries) {
    if (!showHidden && dirent.name.startsWith('.')) continue;
    if (filter && !dirent.name.toLowerCase().includes(filter)) continue;
    const fullPath = join(resolved, dirent.name);
    let isDir = dirent.isDirectory();
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = statSync(fullPath);
      isDir = st.isDirectory();
      size = isDir ? 0 : st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    const ext = isDir ? '' : extname(dirent.name).toLowerCase();
    const kind = isDir ? 'dir' : detectFileKind(fullPath).kind;
    items.push({ name: dirent.name, path: fullPath, isDir, size, mtimeMs, ext, kind });
  }

  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  const parent = dirname(resolved);
  const parentPath = parent !== resolved ? parent : null;
  const truncated = items.length > maxEntries;
  return {
    dirPath: resolved,
    parentPath,
    entries: truncated ? items.slice(0, maxEntries) : items,
    totalCount: items.length,
    truncated,
  };
}

const SKIP_SEARCH_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'target', '.cache', '.idea', '.vs',
]);

export function searchFilesRecursive(
  rootDir: string,
  query: string,
  maxResults = 60,
  maxDepth = 5,
): FileEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const results: FileEntry[] = [];
  const resolvedRoot = resolve(rootDir);

  function walk(currentDir: string, depth: number): void {
    if (depth > maxDepth || results.length >= maxResults) return;
    let dirents;
    try {
      dirents = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (results.length >= maxResults) break;
      if (d.name.startsWith('.') && d.name !== '.env') continue;
      if (d.isDirectory() && SKIP_SEARCH_DIRS.has(d.name)) continue;
      const fullPath = join(currentDir, d.name);
      if (d.name.toLowerCase().includes(q)) {
        try {
          const st = statSync(fullPath);
          const isDir = st.isDirectory();
          results.push({
            name: d.name,
            path: fullPath,
            isDir,
            size: isDir ? 0 : st.size,
            mtimeMs: st.mtimeMs,
            ext: isDir ? '' : extname(d.name).toLowerCase(),
            kind: isDir ? 'dir' : detectFileKind(fullPath).kind,
          });
        } catch {
          // ignore unreadable entry
        }
      }
      if (d.isDirectory()) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(resolvedRoot, 0);
  return results;
}

export function discoverRoots(workspaceDirs: string[], lastDir?: string): RootLocation[] {
  const roots: RootLocation[] = [];
  const seen = new Set<string>();

  const add = (label: string, p: string, icon: RootLocation['icon']) => {
    try {
      const normalized = resolve(p);
      const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      if (seen.has(key) || !existsSync(normalized)) return;
      if (!statSync(normalized).isDirectory()) return;
      seen.add(key);
      roots.push({ label, path: normalized, icon });
    } catch {
      // ignore inaccessible root
    }
  };

  for (const ws of workspaceDirs) {
    add(`工作区 · ${basename(ws) || ws}`, ws, 'workspace');
  }
  if (lastDir) {
    add(`上次目录 · ${basename(lastDir) || lastDir}`, lastDir, 'folder');
  }
  const cwd = process.cwd();
  add(`当前目录 · ${basename(cwd) || cwd}`, cwd, 'workspace');

  const home = homedir();
  add('主目录', home, 'home');
  add('桌面', join(home, 'Desktop'), 'desktop');
  add('文档', join(home, 'Documents'), 'documents');
  add('下载', join(home, 'Downloads'), 'downloads');

  if (process.platform === 'win32') {
    for (const letter of ['C', 'D', 'E', 'F', 'G', 'H']) {
      const drive = `${letter}:\\`;
      if (existsSync(drive)) {
        add(`本地磁盘 (${letter}:)`, drive, 'drive');
      }
    }
  } else {
    add('根目录 (/)', '/', 'drive');
  }

  return roots;
}

export class StateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.filePath = join(dataDir, 'state.json');
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
        return {
          recentFiles: Array.isArray(parsed.recentFiles) ? parsed.recentFiles.slice(0, 30) : [],
          pinnedDirs: Array.isArray(parsed.pinnedDirs) ? parsed.pinnedDirs.slice(0, 12) : [],
          lastDir: typeof parsed.lastDir === 'string' ? parsed.lastDir : undefined,
          preferences: typeof parsed.preferences === 'object' && parsed.preferences ? parsed.preferences : {},
        };
      }
    } catch {
      // ignore corrupted state file
    }
    return { recentFiles: [], pinnedDirs: [], preferences: {} };
  }

  private persist(): void {
    try {
      writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      // best-effort persistence
    }
  }

  getState(): PersistedState {
    // Filter out recent files that no longer exist
    this.state.recentFiles = this.state.recentFiles.filter((f) => {
      try {
        return existsSync(f.path);
      } catch {
        return false;
      }
    });
    return this.state;
  }

  recordRecent(filePath: string, kind: FileKind): void {
    const normalized = resolve(filePath);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const entry: RecentFile = {
      path: normalized,
      name: basename(normalized),
      kind,
      openedAt: Date.now(),
    };
    this.state.recentFiles = [
      entry,
      ...this.state.recentFiles.filter((f) => (process.platform === 'win32' ? f.path.toLowerCase() : f.path) !== key),
    ].slice(0, 25);
    this.state.lastDir = dirname(normalized);
    this.persist();
  }

  updatePreferences(partial: Partial<PersistedState['preferences']>): PersistedState {
    this.state.preferences = { ...this.state.preferences, ...partial };
    this.persist();
    return this.state;
  }

  setLastDir(dirPath: string): void {
    this.state.lastDir = resolve(dirPath);
    this.persist();
  }
}
