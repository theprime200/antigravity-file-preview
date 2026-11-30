import type { FileKind, FilePreviewPayload } from '../server/types.js';

const EXT_KIND: Record<string, { kind: FileKind; lang?: string }> = {
  '.md': { kind: 'markdown', lang: 'markdown' },
  '.markdown': { kind: 'markdown', lang: 'markdown' },
  '.pdf': { kind: 'pdf' },
  '.svg': { kind: 'svg', lang: 'xml' },
  '.png': { kind: 'image' },
  '.jpg': { kind: 'image' },
  '.jpeg': { kind: 'image' },
  '.gif': { kind: 'image' },
  '.webp': { kind: 'image' },
  '.bmp': { kind: 'image' },
  '.ico': { kind: 'image' },
  '.avif': { kind: 'image' },
  '.mp3': { kind: 'audio' },
  '.wav': { kind: 'audio' },
  '.ogg': { kind: 'audio' },
  '.m4a': { kind: 'audio' },
  '.flac': { kind: 'audio' },
  '.mp4': { kind: 'video' },
  '.webm': { kind: 'video' },
  '.mov': { kind: 'video' },
  '.html': { kind: 'html', lang: 'xml' },
  '.htm': { kind: 'html', lang: 'xml' },
  '.json': { kind: 'json', lang: 'json' },
  '.jsonl': { kind: 'json', lang: 'json' },
  '.xml': { kind: 'xml', lang: 'xml' },
  '.yaml': { kind: 'yaml', lang: 'yaml' },
  '.yml': { kind: 'yaml', lang: 'yaml' },
  '.csv': { kind: 'spreadsheet' },
  '.tsv': { kind: 'spreadsheet' },
  '.ts': { kind: 'code', lang: 'typescript' },
  '.tsx': { kind: 'code', lang: 'typescript' },
  '.js': { kind: 'code', lang: 'javascript' },
  '.jsx': { kind: 'code', lang: 'javascript' },
  '.py': { kind: 'code', lang: 'python' },
  '.go': { kind: 'code', lang: 'go' },
  '.rs': { kind: 'code', lang: 'rust' },
  '.java': { kind: 'code', lang: 'java' },
  '.c': { kind: 'code', lang: 'c' },
  '.cpp': { kind: 'code', lang: 'cpp' },
  '.cs': { kind: 'code', lang: 'csharp' },
  '.css': { kind: 'code', lang: 'css' },
  '.scss': { kind: 'code', lang: 'scss' },
  '.sql': { kind: 'code', lang: 'sql' },
  '.sh': { kind: 'code', lang: 'bash' },
  '.ps1': { kind: 'code', lang: 'powershell' },
  '.txt': { kind: 'text' },
  '.log': { kind: 'text' },
};

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function parseSimpleCsv(text: string, sep: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export async function readDroppedFile(file: File): Promise<{
  payload: FilePreviewPayload;
  rawBytes?: Uint8Array;
}> {
  const dot = file.name.lastIndexOf('.');
  const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  const detected = EXT_KIND[ext] ?? { kind: 'binary' as FileKind };
  let kind: FileKind = detected.kind;
  const buf = new Uint8Array(await file.arrayBuffer());

  if (kind === 'binary') {
    // Quick text sniff
    let hasNull = false;
    for (let i = 0; i < Math.min(buf.length, 4096); i++) {
      if (buf[i] === 0) {
        hasNull = true;
        break;
      }
    }
    if (!hasNull) kind = 'text';
  }

  const base: FilePreviewPayload = {
    path: `[本地拖入] ${file.name}`,
    fileUrl: '',
    name: file.name,
    dir: '',
    ext,
    kind,
    language: detected.lang,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
    mtimeMs: file.lastModified,
  };

  if (kind === 'pdf' || kind === 'image' || kind === 'audio' || kind === 'video') {
    return { payload: base, rawBytes: buf };
  }

  if (kind === 'binary') {
    const slice = buf.subarray(0, 16 * 1024);
    base.hexSlice = {
      offset: 0,
      totalSize: buf.length,
      length: slice.length,
      bytesBase64: uint8ToBase64(slice),
    };
    return { payload: base, rawBytes: buf };
  }

  const text = new TextDecoder('utf-8').decode(buf.subarray(0, 500 * 1024));
  base.text = text;
  base.lineCount = text.split('\n').length;
  base.encoding = 'UTF-8';

  if (kind === 'spreadsheet' && (ext === '.csv' || ext === '.tsv')) {
    const parsed = parseSimpleCsv(text, ext === '.tsv' ? '\t' : ',');
    const headers = parsed[0] ?? [];
    const body = parsed.slice(1);
    base.spreadsheet = {
      sheets: [{ name: file.name, rowCount: body.length, colCount: headers.length }],
      activeSheet: file.name,
      headers,
      rows: body.slice(0, 200),
      totalFilteredRows: body.length,
      totalRows: body.length,
      offset: 0,
      limit: 200,
    };
  } else if (kind === 'json') {
    try {
      base.structuredData = JSON.parse(text);
    } catch {
      // keep raw
    }
  }

  return { payload: base, rawBytes: buf };
}
