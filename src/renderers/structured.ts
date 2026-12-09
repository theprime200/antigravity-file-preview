import type { ArchiveEntry, FileKind, HexSlice } from '../../server/types.js';
import { base64ToUint8Array } from '../mcp-bridge.js';
import {
  copyToClipboard,
  escapeHtml,
  formatBytes,
  iconForKind,
  sanitizeHtml,
} from '../utils.js';
import {
  scheduleScrollRestore,
  type ArchiveViewState,
  type TabViewState,
  type TreeViewState,
} from '../view-state.js';
import { renderCodeLinesInto } from './code.js';
import { renderMarkdownContent } from './markdown.js';

// ---------- JSON / YAML Interactive Tree View ----------

export function mountTreeView(
  container: HTMLElement,
  subbar: HTMLElement,
  options: {
    data: unknown;
    rawText: string;
    language: string;
    mode: 'tree' | 'source';
    initialState?: TabViewState;
    onModeChange: (m: 'tree' | 'source') => void;
    renderSourceInto: (el: HTMLElement) => void;
    onToast: (msg: string) => void;
  },
): { getViewState: () => TabViewState; destroy: () => void } {
  let destroyed = false;
  let cancelRestore: (() => void) | null = null;
  subbar.innerHTML = '';
  container.innerHTML = '';

  const seg = document.createElement('div');
  seg.className = 'fp-seg';
  const bTree = document.createElement('button');
  bTree.textContent = '结构树';
  if (options.mode === 'tree') bTree.className = 'active';
  bTree.onclick = () => options.onModeChange('tree');
  const bSrc = document.createElement('button');
  bSrc.textContent = '源码';
  if (options.mode === 'source') bSrc.className = 'active';
  bSrc.onclick = () => options.onModeChange('source');
  seg.append(bTree, bSrc);
  subbar.appendChild(seg);

  if (options.mode === 'source') {
    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll-area';
    container.appendChild(scroll);
    options.renderSourceInto(scroll);
    if (options.initialState && ((options.initialState.scrollTop ?? 0) > 0 || (options.initialState.scrollLeft ?? 0) > 0)) {
      const st = options.initialState;
      cancelRestore = scheduleScrollRestore(
        scroll,
        () => {
          scroll.scrollTop = st.scrollTop ?? 0;
          scroll.scrollLeft = st.scrollLeft ?? 0;
        },
        () => destroyed,
        [60],
      );
    }
    return {
      getViewState: () => ({
        scrollTop: scroll.scrollTop,
        scrollLeft: scroll.scrollLeft,
        tree: options.initialState?.tree,
      }),
      destroy: () => {
        destroyed = true;
        cancelRestore?.();
      },
    };
  }

  let defaultDepth = options.initialState?.tree?.defaultDepth ?? 2;
  let filterText = options.initialState?.tree?.filterText ?? '';

  const filterInput = document.createElement('input');
  filterInput.type = 'text';
  filterInput.value = filterText;
  filterInput.placeholder = '过滤键名或值...';
  filterInput.style.cssText =
    'width:170px;height:24px;padding:0 8px;border:1px solid var(--fp-border);border-radius:6px;background:var(--fp-bg);color:var(--fp-text);font-size:12px;outline:none;';

  const expandBtn = document.createElement('button');
  expandBtn.className = 'fp-icon-btn';
  expandBtn.textContent = '全部展开';
  const collapseBtn = document.createElement('button');
  collapseBtn.className = 'fp-icon-btn';
  collapseBtn.textContent = '收起';

  subbar.append(filterInput, expandBtn, collapseBtn);

  const scroll = document.createElement('div');
  scroll.className = 'fp-scroll-area';
  const wrap = document.createElement('div');
  wrap.className = 'fp-tree-wrap';
  scroll.appendChild(wrap);
  container.appendChild(scroll);

  const matchesFilter = (key: string, val: unknown, q: string): boolean => {
    if (!q) return true;
    if (key.toLowerCase().includes(q)) return true;
    if (val === null || val === undefined) return 'null'.includes(q);
    if (typeof val !== 'object') return String(val).toLowerCase().includes(q);
    if (Array.isArray(val)) return val.some((item, i) => matchesFilter(String(i), item, q));
    return Object.entries(val as Record<string, unknown>).some(([k, v]) => matchesFilter(k, v, q));
  };

  const renderNode = (
    key: string | null,
    val: unknown,
    path: string,
    depth: number,
  ): HTMLElement => {
    const item = document.createElement('div');
    const isObj = val !== null && typeof val === 'object';

    if (!isObj) {
      const row = document.createElement('div');
      row.className = 'fp-tree-row';
      const spacer = document.createElement('span');
      spacer.className = 'fp-tree-toggle';
      row.appendChild(spacer);

      if (key !== null) {
        const kSpan = document.createElement('span');
        kSpan.className = 'fp-tree-key';
        kSpan.textContent = `${key}: `;
        kSpan.title = `点击复制路径 ${path}`;
        kSpan.onclick = async () => {
          await copyToClipboard(path);
          options.onToast(`已复制路径：${path}`);
        };
        row.appendChild(kSpan);
      }

      const vSpan = document.createElement('span');
      if (val === null || val === undefined) {
        vSpan.className = 'fp-tree-null';
        vSpan.textContent = 'null';
      } else if (typeof val === 'string') {
        vSpan.className = 'fp-tree-str';
        vSpan.textContent = JSON.stringify(val.length > 260 ? `${val.slice(0, 260)}…` : val);
      } else if (typeof val === 'number') {
        vSpan.className = 'fp-tree-num';
        vSpan.textContent = String(val);
      } else if (typeof val === 'boolean') {
        vSpan.className = 'fp-tree-bool';
        vSpan.textContent = String(val);
      }
      vSpan.style.cursor = 'pointer';
      vSpan.title = '点击复制值';
      vSpan.onclick = async () => {
        await copyToClipboard(typeof val === 'string' ? val : String(val));
        options.onToast('已复制值');
      };
      row.appendChild(vSpan);
      item.appendChild(row);
      return item;
    }

    const isArr = Array.isArray(val);
    const entries = isArr
      ? (val as unknown[]).map((v, i) => [String(i), v] as const)
      : Object.entries(val as Record<string, unknown>);

    let expanded = depth < defaultDepth || Boolean(filterText);

    const row = document.createElement('div');
    row.className = 'fp-tree-row';
    const toggle = document.createElement('span');
    toggle.className = 'fp-tree-toggle';
    toggle.textContent = expanded ? '▾' : '▸';
    row.appendChild(toggle);

    if (key !== null) {
      const kSpan = document.createElement('span');
      kSpan.className = 'fp-tree-key';
      kSpan.textContent = `${key}: `;
      kSpan.title = `点击复制路径 ${path}`;
      kSpan.onclick = async (e) => {
        e.stopPropagation();
        await copyToClipboard(path);
        options.onToast(`已复制路径：${path}`);
      };
      row.appendChild(kSpan);
    }

    const meta = document.createElement('span');
    meta.className = 'fp-tree-meta';
    meta.textContent = isArr ? `Array(${entries.length})` : `Object{${entries.length}}`;
    row.appendChild(meta);

    const childrenEl = document.createElement('div');
    childrenEl.className = 'fp-tree-node';

    const renderChildren = () => {
      childrenEl.innerHTML = '';
      if (!expanded) {
        childrenEl.style.display = 'none';
        return;
      }
      childrenEl.style.display = 'block';
      const q = filterText.trim().toLowerCase();
      let rendered = 0;
      for (const [ck, cv] of entries) {
        if (q && !matchesFilter(ck, cv, q)) continue;
        if (rendered >= 300) {
          const more = document.createElement('div');
          more.className = 'fp-tree-meta';
          more.textContent = `… 还有 ${entries.length - rendered} 项未展开`;
          childrenEl.appendChild(more);
          break;
        }
        const childPath = isArr ? `${path}[${ck}]` : path === '$' ? `$.${ck}` : `${path}.${ck}`;
        childrenEl.appendChild(renderNode(ck, cv, childPath, depth + 1));
        rendered++;
      }
    };

    const toggleExpand = () => {
      expanded = !expanded;
      toggle.textContent = expanded ? '▾' : '▸';
      renderChildren();
    };
    toggle.onclick = toggleExpand;
    meta.style.cursor = 'pointer';
    meta.onclick = toggleExpand;

    renderChildren();
    item.append(row, childrenEl);
    return item;
  };

  const rebuild = () => {
    wrap.innerHTML = '';
    wrap.appendChild(renderNode(null, options.data, '$', 0));
  };

  expandBtn.onclick = () => {
    defaultDepth = 10;
    rebuild();
  };
  collapseBtn.onclick = () => {
    defaultDepth = 1;
    rebuild();
  };
  let timer: number | undefined;
  filterInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      filterText = filterInput.value;
      rebuild();
    }, 180);
  });

  rebuild();
  const initTree = options.initialState?.tree;
  if (initTree && (initTree.scrollTop > 0 || initTree.scrollLeft > 0)) {
    cancelRestore = scheduleScrollRestore(
      scroll,
      () => {
        scroll.scrollTop = initTree.scrollTop;
        scroll.scrollLeft = initTree.scrollLeft;
      },
      () => destroyed,
      [60],
    );
  }
  return {
    getViewState: (): TabViewState => {
      const tree: TreeViewState = {
        defaultDepth,
        filterText,
        scrollTop: scroll.scrollTop,
        scrollLeft: scroll.scrollLeft,
      };
      return {
        scrollTop: scroll.scrollTop,
        scrollLeft: scroll.scrollLeft,
        tree,
      };
    },
    destroy: () => {
      destroyed = true;
      cancelRestore?.();
    },
  };
}

// ---------- HTML Safe Shadow DOM Preview ----------

export function mountHtmlView(
  container: HTMLElement,
  subbar: HTMLElement,
  options: {
    htmlText: string;
    mode: 'rendered' | 'source';
    initialState?: TabViewState;
    onModeChange: (m: 'rendered' | 'source') => void;
    renderSourceInto: (el: HTMLElement) => void;
  },
): { getViewState: () => TabViewState; destroy: () => void } {
  let destroyed = false;
  let cancelRestore: (() => void) | null = null;
  subbar.innerHTML = '';
  container.innerHTML = '';

  const seg = document.createElement('div');
  seg.className = 'fp-seg';
  const b1 = document.createElement('button');
  b1.textContent = '页面预览';
  if (options.mode === 'rendered') b1.className = 'active';
  b1.onclick = () => options.onModeChange('rendered');
  const b2 = document.createElement('button');
  b2.textContent = 'HTML 源码';
  if (options.mode === 'source') b2.className = 'active';
  b2.onclick = () => options.onModeChange('source');
  seg.append(b1, b2);
  subbar.appendChild(seg);

  if (options.mode === 'source') {
    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll-area';
    container.appendChild(scroll);
    options.renderSourceInto(scroll);
    if (options.initialState && ((options.initialState.scrollTop ?? 0) > 0 || (options.initialState.scrollLeft ?? 0) > 0)) {
      const st = options.initialState;
      cancelRestore = scheduleScrollRestore(
        scroll,
        () => {
          scroll.scrollTop = st.scrollTop ?? 0;
          scroll.scrollLeft = st.scrollLeft ?? 0;
        },
        () => destroyed,
        [60],
      );
    }
    return {
      getViewState: () => ({ scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft }),
      destroy: () => {
        destroyed = true;
        cancelRestore?.();
      },
    };
  }

  const hasScripts = /<script\b/i.test(options.htmlText);
  if (hasScripts) {
    const note = document.createElement('span');
    note.style.cssText = 'font-size:11.5px;color:var(--fp-text-muted);margin-left:auto;';
    note.textContent = '安全沙箱模式（已禁用内联脚本，保留样式与排版）';
    subbar.appendChild(note);
  }

  const scroll = document.createElement('div');
  scroll.className = 'fp-scroll-area';
  scroll.style.background = '#ffffff';
  scroll.style.color = '#111827';

  const host = document.createElement('div');
  host.style.minHeight = '100%';
  const shadow = host.attachShadow({ mode: 'open' });
  const sanitized = sanitizeHtml(options.htmlText, { allowStyleTag: true });
  shadow.innerHTML = `<style>:host{display:block;padding:16px;font-family:system-ui,-apple-system,sans-serif;color:#111827;background:#ffffff;line-height:1.55;}</style>${sanitized}`;

  scroll.appendChild(host);
  container.appendChild(scroll);

  if (options.initialState && ((options.initialState.scrollTop ?? 0) > 0 || (options.initialState.scrollLeft ?? 0) > 0)) {
    const st = options.initialState;
    cancelRestore = scheduleScrollRestore(
      scroll,
      () => {
        const maxT = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
        scroll.scrollTop = Math.min(maxT, st.scrollTop ?? 0);
        scroll.scrollLeft = st.scrollLeft ?? 0;
      },
      () => destroyed,
      [80, 240],
    );
  }
  return {
    getViewState: () => ({ scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft }),
    destroy: () => {
      destroyed = true;
      cancelRestore?.();
    },
  };
}

// ---------- ZIP Archive Explorer ----------

export function mountArchiveView(
  container: HTMLElement,
  subbar: HTMLElement,
  archive: { entries: ArchiveEntry[]; totalEntries: number; truncated: boolean },
  onOpenEntry: (entryPath: string) => Promise<{
    entryPath: string;
    name: string;
    kind: FileKind;
    language?: string;
    mimeType: string;
    size: number;
    text?: string;
    base64?: string;
    warning?: string;
  }>,
  initialState?: ArchiveViewState,
): { getViewState: () => ArchiveViewState } {
  subbar.innerHTML = '';
  container.innerHTML = '';

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.value = initialState?.search ?? '';
  searchInput.placeholder = '过滤压缩包内文件...';
  searchInput.style.cssText =
    'width:190px;height:24px;padding:0 8px;border:1px solid var(--fp-border);border-radius:6px;background:var(--fp-bg);color:var(--fp-text);font-size:12px;outline:none;';

  const stats = document.createElement('span');
  stats.style.cssText = 'font-size:11.5px;color:var(--fp-text-muted);';
  stats.textContent = `共 ${archive.totalEntries} 项${archive.truncated ? '（仅显示前 500 项）' : ''}`;

  subbar.append(searchInput, stats);

  const split = document.createElement('div');
  split.className = 'fp-archive-split';

  const listEl = document.createElement('div');
  listEl.className = 'fp-archive-list';

  const previewEl = document.createElement('div');
  previewEl.className = 'fp-archive-preview';
  previewEl.innerHTML = `<div class="fp-center-state">点击左侧压缩包内的文件即可直接预览</div>`;

  split.append(listEl, previewEl);
  container.appendChild(split);

  let selectedPath = initialState?.selectedPath ?? '';

  const openEntryByPath = async (entryPath: string, name: string, restorePreviewTop = 0) => {
    selectedPath = entryPath;
    renderList(searchInput.value);
    previewEl.innerHTML = `<div class="fp-center-state">正在解压预览 ${escapeHtml(name)}...</div>`;
    try {
      const res = await onOpenEntry(entryPath);
      previewEl.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'fp-subbar';
      head.innerHTML = `<strong style="font-size:12px">${escapeHtml(res.entryPath)}</strong><span class="fp-badge">${escapeHtml(res.kind)}</span><span style="font-size:11px;color:var(--fp-text-muted);margin-left:auto">${formatBytes(res.size)}</span>`;
      previewEl.appendChild(head);

      if (res.warning) {
        const b = document.createElement('div');
        b.className = 'fp-banner';
        b.textContent = res.warning;
        previewEl.appendChild(b);
      }

      const body = document.createElement('div');
      body.className = 'fp-scroll-area';
      previewEl.appendChild(body);

      if (res.kind === 'image' && res.base64) {
        body.style.cssText = 'display:flex;align-items:center;justify-content:center;padding:16px;background:var(--fp-stage-bg);';
        body.innerHTML = `<img src="data:${res.mimeType};base64,${res.base64}" style="max-width:100%;max-height:100%;border-radius:6px" />`;
      } else if (res.kind === 'markdown' && res.text !== undefined) {
        const prose = document.createElement('article');
        prose.className = 'fp-prose';
        prose.innerHTML = renderMarkdownContent(res.text).html;
        body.appendChild(prose);
      } else if (res.text !== undefined) {
        renderCodeLinesInto(body, res.text, res.language, { wordWrap: true, fontSize: 12 });
      } else {
        body.innerHTML = `<div class="fp-center-state">此压缩包内文件暂不支持直接渲染</div>`;
      }
      if (restorePreviewTop > 0) {
        body.scrollTop = restorePreviewTop;
        requestAnimationFrame(() => {
          body.scrollTop = restorePreviewTop;
        });
      }
    } catch (err) {
      previewEl.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  const renderList = (query = '') => {
    const q = query.trim().toLowerCase();
    listEl.innerHTML = '';
    const filtered = q
      ? archive.entries.filter((e) => e.path.toLowerCase().includes(q))
      : archive.entries;

    for (const entry of filtered) {
      const row = document.createElement('div');
      row.className = `fp-file-row ${entry.path === selectedPath ? 'active' : ''}`;
      row.innerHTML = `
        <span class="fp-file-row-icon">${iconForKind(entry.kind)}</span>
        <span class="fp-file-row-name" title="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</span>
        <span class="fp-file-row-meta">${entry.isDir ? '' : formatBytes(entry.size)}</span>
      `;
      if (!entry.isDir) {
        row.onclick = () => void openEntryByPath(entry.path, entry.name);
      }
      listEl.appendChild(row);
    }
  };

  searchInput.addEventListener('input', () => renderList(searchInput.value));
  renderList(searchInput.value);
  if (initialState?.listScrollTop && initialState.listScrollTop > 0) {
    listEl.scrollTop = initialState.listScrollTop;
  }
  if (selectedPath) {
    const match = archive.entries.find((e) => !e.isDir && e.path === selectedPath);
    if (match) {
      void openEntryByPath(match.path, match.name, initialState?.previewScrollTop ?? 0);
    }
  }
  return {
    getViewState: () => ({
      selectedPath,
      search: searchInput.value,
      listScrollTop: listEl.scrollTop,
      previewScrollTop: previewEl.querySelector<HTMLElement>('.fp-scroll-area')?.scrollTop ?? 0,
    }),
  };
}

// ---------- Hex + ASCII Binary Inspector ----------

export function mountHexView(
  container: HTMLElement,
  subbar: HTMLElement,
  initial: HexSlice,
  onLoadSlice?: (offset: number) => Promise<HexSlice>,
  initialState?: TabViewState,
): { getViewState: () => TabViewState } {
  let slice = initial;
  subbar.innerHTML = '';
  container.innerHTML = '';

  const info = document.createElement('span');
  info.style.cssText = 'font-size:12px;color:var(--fp-text-secondary);font-variant-numeric:tabular-nums;';
  const prevBtn = document.createElement('button');
  prevBtn.className = 'fp-icon-btn';
  prevBtn.textContent = '上 16 KB';
  const nextBtn = document.createElement('button');
  nextBtn.className = 'fp-icon-btn';
  nextBtn.textContent = '下 16 KB';

  subbar.append(info);
  if (onLoadSlice) subbar.append(prevBtn, nextBtn);

  const scroll = document.createElement('div');
  scroll.className = 'fp-scroll-area';
  const wrap = document.createElement('div');
  wrap.className = 'fp-hex-wrap';
  scroll.appendChild(wrap);
  container.appendChild(scroll);

  const render = () => {
    const bytes = base64ToUint8Array(slice.bytesBase64);
    info.textContent = `十六进制检查器 · 偏移 0x${slice.offset.toString(16).toUpperCase().padStart(8, '0')} (${formatBytes(slice.offset)} – ${formatBytes(slice.offset + bytes.length)} / ${formatBytes(slice.totalSize)})`;
    prevBtn.disabled = slice.offset <= 0;
    nextBtn.disabled = slice.offset + bytes.length >= slice.totalSize;

    const lines: string[] = [];
    for (let i = 0; i < bytes.length; i += 16) {
      const addr = (slice.offset + i).toString(16).padStart(8, '0').toUpperCase();
      const hexParts: string[] = [];
      let ascii = '';
      for (let j = 0; j < 16; j++) {
        if (i + j < bytes.length) {
          const b = bytes[i + j];
          hexParts.push(b.toString(16).padStart(2, '0').toUpperCase());
          ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
        } else {
          hexParts.push('  ');
          ascii += ' ';
        }
        if (j === 7) hexParts.push('');
      }
      lines.push(
        `<div class="fp-hex-row"><span class="fp-hex-off">${addr}</span><span class="fp-hex-bytes">${hexParts.join(' ')}</span><span class="fp-hex-ascii">${escapeHtml(ascii)}</span></div>`,
      );
    }
    wrap.innerHTML = lines.join('') || '<div class="fp-center-state">空文件 (0 B)</div>';
  };

  prevBtn.onclick = async () => {
    if (!onLoadSlice) return;
    slice = await onLoadSlice(Math.max(0, slice.offset - 16 * 1024));
    render();
    scroll.scrollTop = 0;
  };
  nextBtn.onclick = async () => {
    if (!onLoadSlice) return;
    slice = await onLoadSlice(slice.offset + 16 * 1024);
    render();
    scroll.scrollTop = 0;
  };

  render();
  if (initialState?.scrollTop && initialState.scrollTop > 0) {
    scroll.scrollTop = initialState.scrollTop;
    requestAnimationFrame(() => {
      scroll.scrollTop = initialState.scrollTop ?? 0;
    });
  }
  return {
    getViewState: () => ({
      hexOffset: slice.offset,
      scrollTop: scroll.scrollTop,
      scrollLeft: scroll.scrollLeft,
    }),
  };
}
