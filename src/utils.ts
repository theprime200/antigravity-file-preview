import hljs from 'highlight.js/lib/common';
import powershell from 'highlight.js/lib/languages/powershell';
import latex from 'highlight.js/lib/languages/latex';
import type { FileKind } from '../server/types.js';

hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('latex', latex);

export { hljs };

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTime(ms: number): string {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export const KIND_COLOR: Record<FileKind | 'dir', string> = {
  dir: '#eab308',
  markdown: '#6366f1',
  pdf: '#ef4444',
  image: '#f59e0b',
  svg: '#f97316',
  docx: '#2563eb',
  spreadsheet: '#10b981',
  pptx: '#ea580c',
  notebook: '#f97316',
  json: '#06b6d4',
  yaml: '#8b5cf6',
  xml: '#0284c7',
  html: '#e11d48',
  audio: '#a855f7',
  video: '#ec4899',
  archive: '#78716c',
  code: '#3b82f6',
  text: '#64748b',
  binary: '#94a3b8',
};

export const KIND_LABEL: Record<FileKind | 'dir', string> = {
  dir: 'DIR',
  markdown: 'MD',
  pdf: 'PDF',
  image: 'IMG',
  svg: 'SVG',
  docx: 'DOCX',
  spreadsheet: 'SHEET',
  pptx: 'PPTX',
  notebook: 'IPYNB',
  json: 'JSON',
  yaml: 'YAML',
  xml: 'XML',
  html: 'HTML',
  audio: 'AUDIO',
  video: 'VIDEO',
  archive: 'ZIP',
  code: 'CODE',
  text: 'TXT',
  binary: 'BIN',
};

export function iconForKind(kind: FileKind | 'dir'): string {
  const color = KIND_COLOR[kind] || '#64748b';
  if (kind === 'dir') {
    return `<svg viewBox="0 0 16 16" fill="none" stroke="${color}" stroke-width="1.4"><path d="M1.5 3.5A1.5 1.5 0 0 1 3 2h2.8l1.4 1.5H13A1.5 1.5 0 0 1 14.5 5v7A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12V3.5Z" fill="${color}" fill-opacity="0.18"/></svg>`;
  }
  return `<svg viewBox="0 0 16 16" fill="none" stroke="${color}" stroke-width="1.4"><path d="M3.5 1.8h6.2l2.8 2.8v9.6a.8.8 0 0 1-.8.8H3.5a.8.8 0 0 1-.8-.8V2.6a.8.8 0 0 1 .8-.8Z" fill="${color}" fill-opacity="0.12"/><path d="M9.5 1.8v2.8h2.8"/></svg>`;
}

/**
 * DOM-based HTML sanitizer suitable for Markdown, DOCX, Notebook outputs, and HTML Shadow DOM preview.
 */
export function sanitizeHtml(html: string, options?: { allowStyleTag?: boolean }): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const blockedTags = new Set([
    'script', 'iframe', 'object', 'embed', 'applet', 'form', 'base', 'meta', 'link', 'noscript',
  ]);
  if (!options?.allowStyleTag) {
    blockedTags.add('style');
  }

  const walk = (root: ParentNode) => {
    const children = Array.from(root.children);
    for (const el of children) {
      const tag = el.tagName.toLowerCase();
      if (blockedTags.has(tag)) {
        el.remove();
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (name.startsWith('on') || name === 'srcdoc') {
          el.removeAttribute(attr.name);
        } else if (
          (name === 'href' || name === 'src' || name === 'xlink:href') &&
          /^(?:javascript|vbscript|data:text\/html)/i.test(val)
        ) {
          el.removeAttribute(attr.name);
        }
      }
      walk(el);
    }
  };

  walk(doc.body);
  if (options?.allowStyleTag) {
    const styles = Array.from(doc.head.querySelectorAll('style'))
      .map((s) => `<style>${s.textContent ?? ''}</style>`)
      .join('\n');
    return styles + doc.body.innerHTML;
  }
  return doc.body.innerHTML;
}

export function highlightCode(code: string, language?: string): string {
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    return escapeHtml(code);
  } catch {
    return escapeHtml(code);
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}
