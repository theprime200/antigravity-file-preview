import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { toFileUri } from './file-utils.js';
import { resolveAppDataRoot } from './transcript-scanner.js';

const SAFE_ASSET_NAME = /^[a-zA-Z0-9._-]+$/;

const REL_IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

/**
 * Locate bundled pdfjs-dist cmaps / standard_fonts directories inside deployed plugin or dev node_modules.
 */
export function readPdfAssetBase64(
  baseDir: string,
  kind: 'cmap' | 'font',
  name: string,
): string | null {
  const clean = name.trim();
  if (!clean || !SAFE_ASSET_NAME.test(clean) || clean.includes('..')) return null;

  const sub = kind === 'cmap' ? 'cmaps' : 'standard_fonts';
  const candidates = [
    resolve(baseDir, 'pdfjs', sub, clean),
    resolve(baseDir, '../dist/pdfjs', sub, clean),
    resolve(baseDir, '../../dist/pdfjs', sub, clean),
    resolve(baseDir, '../../node_modules/pdfjs-dist', sub, clean),
  ];

  for (const p of candidates) {
    try {
      if (existsSync(p) && statSync(p).isFile()) {
        return readFileSync(p).toString('base64');
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Safely resolve a relative image referenced inside a conversation's Markdown file
 * (e.g. `![overview](./04_preview/sheet.png)`), restricted to image files under the same folder tree.
 */
export function readRelativeImageAsset(
  baseFilePath: string,
  relPath: string,
): { mimeType: string; base64: string } | null {
  let decoded = relPath.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw
  }
  decoded = decoded.split(/[?#]/)[0];
  if (!decoded || /^https?:|^data:|^blob:/i.test(decoded)) return null;

  const baseDir = resolve(dirname(baseFilePath));
  const candidate = resolve(baseDir, decoded);
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

  // Must remain within baseFile's directory or one parent level max (typical project docs/images layout)
  const allowedRoot = resolve(baseDir, '..');
  const candNorm = norm(candidate);
  const rootNorm = norm(allowedRoot);
  if (candNorm !== rootNorm && !candNorm.startsWith(rootNorm + (process.platform === 'win32' ? '\\' : '/'))) {
    return null;
  }

  const ext = extname(candidate).toLowerCase();
  const mimeType = REL_IMAGE_MIMES[ext];
  if (!mimeType) return null;

  try {
    if (!existsSync(candidate)) return null;
    const st = statSync(candidate);
    if (!st.isFile() || st.size > 6 * 1024 * 1024) return null;
    return {
      mimeType,
      base64: readFileSync(candidate).toString('base64'),
    };
  } catch {
    return null;
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SNIP_BYTES = 4 * 1024 * 1024;

/**
 * Save a visual region-selection PNG crop strictly inside the owning conversation's
 * own scratch directory (`<appData>/brain/<conversationId>/scratch/`) so the AI can
 * inspect charts/diagrams/formulas via `read_file` without polluting user workspaces
 * or leaking across conversations.
 */
export function saveConversationSnip(
  conversationId: string,
  sourceFilePath: string,
  base64Png: string,
  page?: number,
  artifactsDir?: string,
): { snipPath: string; fileUrl: string; size: number } {
  if (!conversationId || !/^[a-zA-Z0-9._-]{4,128}$/.test(conversationId)) {
    throw new Error('无效的对话 ID，无法保存选区截图');
  }
  const stripped = base64Png.replace(/^data:image\/png;base64,/i, '').trim();
  if (!stripped) {
    throw new Error('选区图像数据为空');
  }
  const buf = Buffer.from(stripped, 'base64');
  if (buf.length < 16 || buf.length > MAX_SNIP_BYTES) {
    throw new Error('选区图像大小超出限制（最大 4 MB）');
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('仅支持保存 PNG 格式选区截图');
  }

  const baseRoot =
    artifactsDir && artifactsDir.trim()
      ? resolve(artifactsDir.trim())
      : join(resolveAppDataRoot(), 'brain', conversationId);
  const scratchDir = join(baseRoot, 'scratch');
  mkdirSync(scratchDir, { recursive: true });

  const rawStem = basename(sourceFilePath, extname(sourceFilePath))
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_')
    .slice(0, 32) || 'selection';
  const pageTag = typeof page === 'number' && page > 0 ? `_p${Math.round(page)}` : '';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rand = Math.random().toString(36).slice(2, 6);
  const filename = `snip_${rawStem}${pageTag}_${stamp}_${rand}.png`;
  const snipPath = join(scratchDir, filename);

  writeFileSync(snipPath, buf);
  return {
    snipPath,
    fileUrl: toFileUri(snipPath),
    size: buf.length,
  };
}
