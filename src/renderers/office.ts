import type { NotebookCell, PptxSlide, SpreadsheetPayload } from '../../server/types.js';
import { copyToClipboard, escapeHtml, highlightCode, sanitizeHtml } from '../utils.js';
import {
  captureTextAnchor,
  computeRestoredScrollTop,
  scheduleScrollRestore,
  type SpreadsheetViewState,
  type TabViewState,
} from '../view-state.js';
import { renderMarkdownContent } from './markdown.js';

// ---------- DOCX Renderer ----------

export function mountDocxView(
  container: HTMLElement,
  subbar: HTMLElement,
  html: string,
  warnings: string[] = [],
  onOpenLink?: (url: string) => void,
): void {
  subbar.innerHTML = '';
  container.innerHTML = '';

  const info = document.createElement('span');
  info.style.cssText = 'font-size:12px;color:var(--fp-text-secondary);';
  const plainText = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  info.textContent = `Word 文档预览 · 约 ${plainText.length.toLocaleString()} 字`;
  subbar.appendChild(info);

  const copyBtn = document.createElement('button');
  copyBtn.className = 'fp-icon-btn';
  copyBtn.style.marginLeft = 'auto';
  copyBtn.textContent = '复制纯文本';
  copyBtn.onclick = () => void copyToClipboard(plainText);
  subbar.appendChild(copyBtn);

  if (warnings.length > 0) {
    const banner = document.createElement('div');
    banner.className = 'fp-banner';
    banner.textContent = `转换提示：${warnings[0]}`;
    container.appendChild(banner);
  }

  const scroll = document.createElement('div');
  scroll.className = 'fp-scroll-area fp-paper-stage';

  const sheet = document.createElement('div');
  sheet.className = 'fp-paper-sheet';

  const prose = document.createElement('article');
  prose.className = 'fp-prose';
  prose.innerHTML = sanitizeHtml(html) || '<p style="color:var(--fp-text-muted)">（文档内容为空）</p>';
  prose.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest('a');
    if (a) {
      const href = a.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        e.preventDefault();
        onOpenLink?.(href);
      }
    }
  });

  sheet.appendChild(prose);
  scroll.appendChild(sheet);
  container.appendChild(scroll);
}

// ---------- Spreadsheet (XLSX / CSV / TSV) Renderer ----------

export interface SpreadsheetQueryParams {
  sheet: string;
  offset: number;
  limit: number;
  search: string;
  sortCol?: number;
  sortDir?: 'asc' | 'desc';
}

export function mountSpreadsheetView(
  container: HTMLElement,
  subbar: HTMLElement,
  initial: SpreadsheetPayload,
  onQuery: (params: SpreadsheetQueryParams) => Promise<SpreadsheetPayload>,
  onToast: (msg: string) => void,
  initialState?: SpreadsheetViewState,
): { getViewState: () => SpreadsheetViewState; destroy: () => void } {
  let state: SpreadsheetPayload = initial;
  let search = initialState?.search ?? '';
  let sortCol: number | undefined = initialState?.sortCol;
  let sortDir: 'asc' | 'desc' = initialState?.sortDir ?? 'asc';
  let loading = false;
  let destroyed = false;
  let cancelRestore: (() => void) | null = null;

  subbar.innerHTML = '';
  container.innerHTML = '';

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.value = search;
  searchInput.placeholder = '筛选行内容...';
  searchInput.style.cssText =
    'width:190px;max-width:42vw;height:25px;padding:0 8px;border:1px solid var(--fp-border);border-radius:6px;background:var(--fp-bg);color:var(--fp-text);font-size:12px;outline:none;';

  const pageMeta = document.createElement('span');
  pageMeta.style.cssText = 'font-size:11.5px;color:var(--fp-text-secondary);font-variant-numeric:tabular-nums;';

  const prevBtn = document.createElement('button');
  prevBtn.className = 'fp-icon-btn';
  prevBtn.textContent = '上一页';

  const nextBtn = document.createElement('button');
  nextBtn.className = 'fp-icon-btn';
  nextBtn.textContent = '下一页';

  subbar.append(searchInput, pageMeta, prevBtn, nextBtn);

  const root = document.createElement('div');
  root.className = 'fp-sheet-root';

  const inspector = document.createElement('div');
  inspector.className = 'fp-cell-inspector';
  const cellRef = document.createElement('span');
  cellRef.className = 'fp-cell-ref';
  cellRef.textContent = 'A1';
  const cellVal = document.createElement('span');
  cellVal.className = 'fp-cell-val';
  cellVal.textContent = '点击任意单元格查看完整内容';
  const copyCellBtn = document.createElement('button');
  copyCellBtn.className = 'fp-icon-btn';
  copyCellBtn.textContent = '复制';
  let currentCellText = '';
  copyCellBtn.onclick = async () => {
    if (!currentCellText) return;
    await copyToClipboard(currentCellText);
    onToast('已复制单元格内容');
  };
  inspector.append(cellRef, cellVal, copyCellBtn);

  const scrollArea = document.createElement('div');
  scrollArea.className = 'fp-scroll-area';

  const tabsBar = document.createElement('div');
  tabsBar.className = 'fp-sheet-tabs';

  root.append(inspector, scrollArea, tabsBar);
  container.appendChild(root);

  const colLetter = (idx: number) => {
    let s = '';
    let n = idx + 1;
    while (n > 0) {
      const rem = (n - 1) % 26;
      s = String.fromCharCode(65 + rem) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  };

  const fetchPage = async (next: Partial<SpreadsheetQueryParams>) => {
    if (loading) return;
    loading = true;
    try {
      state = await onQuery({
        sheet: next.sheet ?? state.activeSheet,
        offset: next.offset ?? state.offset,
        limit: next.limit ?? state.limit,
        search: next.search ?? search,
        sortCol: 'sortCol' in next ? next.sortCol : sortCol,
        sortDir: next.sortDir ?? sortDir,
      });
      renderGrid();
    } finally {
      loading = false;
    }
  };

  const renderGrid = () => {
    const start = state.totalFilteredRows === 0 ? 0 : state.offset + 1;
    const end = Math.min(state.offset + state.rows.length, state.totalFilteredRows);
    pageMeta.textContent = `显示 ${start}–${end} / ${state.totalFilteredRows.toLocaleString()} 行（共 ${state.headers.length} 列）`;
    prevBtn.disabled = state.offset <= 0;
    nextBtn.disabled = state.offset + state.rows.length >= state.totalFilteredRows;

    const table = document.createElement('table');
    table.className = 'fp-grid-table';

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    const thNum = document.createElement('th');
    thNum.className = 'fp-grid-rownum';
    thNum.textContent = '#';
    headRow.appendChild(thNum);

    state.headers.forEach((h, colIdx) => {
      const th = document.createElement('th');
      const arrow = sortCol === colIdx ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '';
      th.textContent = `${h}${arrow}`;
      th.title = `点击按「${h}」排序`;
      const colW = state.colWidths?.[colIdx];
      if (colW && colW > 0) {
        th.style.minWidth = `${Math.min(340, Math.max(64, colW))}px`;
      }
      th.onclick = () => {
        if (sortCol === colIdx) {
          sortDir = sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          sortCol = colIdx;
          sortDir = 'asc';
        }
        void fetchPage({ offset: 0, sortCol, sortDir });
      };
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    let selectedTd: HTMLTableCellElement | null = null;

    // Build merge span lookup map for natural (unfiltered/unsorted) Excel views
    const mergeMaster = new Map<string, { rowSpan: number; colSpan: number }>();
    const mergeCovered = new Set<string>();
    if (!search && sortCol === undefined && Array.isArray(state.merges)) {
      for (const m of state.merges) {
        const rs = Math.max(1, m.e.r - m.s.r + 1);
        const cs = Math.max(1, m.e.c - m.s.c + 1);
        if (rs === 1 && cs === 1) continue;
        mergeMaster.set(`${m.s.r}:${m.s.c}`, { rowSpan: rs, colSpan: cs });
        for (let rr = m.s.r; rr <= m.e.r; rr++) {
          for (let cc = m.s.c; cc <= m.e.c; cc++) {
            if (rr === m.s.r && cc === m.s.c) continue;
            mergeCovered.add(`${rr}:${cc}`);
          }
        }
      }
    }

    if (state.rows.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = Math.max(1, state.headers.length + 1);
      td.style.cssText = 'text-align:center;padding:28px;color:var(--fp-text-muted);';
      td.textContent = search ? '没有匹配筛选条件的行' : '当前工作表为空';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      state.rows.forEach((row, rIdx) => {
        const tr = document.createElement('tr');
        const tdNum = document.createElement('td');
        tdNum.className = 'fp-grid-rownum';
        const displayRowNum = state.offset + rIdx + 2;
        tdNum.textContent = String(displayRowNum);
        tr.appendChild(tdNum);

        row.forEach((val, cIdx) => {
          const cellKey = `${rIdx}:${cIdx}`;
          if (mergeCovered.has(cellKey)) return;

          const td = document.createElement('td');
          const span = mergeMaster.get(cellKey);
          if (span) {
            if (span.rowSpan > 1) td.rowSpan = span.rowSpan;
            if (span.colSpan > 1) td.colSpan = span.colSpan;
            td.classList.add('fp-merged-cell');
          }
          td.textContent = val;
          td.title = val;
          td.onclick = () => {
            selectedTd?.classList.remove('selected-cell');
            td.classList.add('selected-cell');
            selectedTd = td;
            cellRef.textContent = `${colLetter(cIdx)}${displayRowNum}`;
            cellVal.textContent = val || '（空）';
            currentCellText = val;
          };
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }

    table.appendChild(tbody);
    scrollArea.innerHTML = '';
    scrollArea.appendChild(table);

    // Sheet tabs
    tabsBar.innerHTML = '';
    for (const s of state.sheets) {
      const btn = document.createElement('button');
      btn.className = `fp-sheet-tab ${s.name === state.activeSheet ? 'active' : ''}`;
      btn.textContent = `${s.name} (${s.rowCount})`;
      btn.onclick = () => {
        if (s.name === state.activeSheet) return;
        sortCol = undefined;
        void fetchPage({ sheet: s.name, offset: 0, sortCol: undefined });
      };
      tabsBar.appendChild(btn);
    }
  };

  let searchTimer: number | undefined;
  searchInput.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      search = searchInput.value;
      void fetchPage({ offset: 0, search });
    }, 200);
  });

  prevBtn.onclick = () => void fetchPage({ offset: Math.max(0, state.offset - state.limit) });
  nextBtn.onclick = () => void fetchPage({ offset: state.offset + state.limit });

  const restoreScrollNow = (top: number, left: number) => {
    if (top <= 0 && left <= 0) return;
    cancelRestore?.();
    cancelRestore = scheduleScrollRestore(
      scrollArea,
      () => {
        const maxT = Math.max(0, scrollArea.scrollHeight - scrollArea.clientHeight);
        const maxL = Math.max(0, scrollArea.scrollWidth - scrollArea.clientWidth);
        scrollArea.scrollTop = Math.min(maxT, top);
        scrollArea.scrollLeft = Math.min(maxL, left);
      },
      () => destroyed,
      [60, 180],
    );
  };

  renderGrid();

  // Restore active sheet / search / sort / page / scroll position seamlessly after refresh
  if (initialState) {
    const targetSheetExists = initial.sheets.some((s) => s.name === initialState.sheet);
    const targetSheet = targetSheetExists ? initialState.sheet : initial.activeSheet;
    const needsServerRestore =
      targetSheet !== state.activeSheet ||
      (initialState.offset > 0 && initialState.offset !== state.offset) ||
      Boolean(initialState.search) ||
      initialState.sortCol !== undefined;

    if (needsServerRestore) {
      void fetchPage({
        sheet: targetSheet,
        offset: initialState.offset,
        search: initialState.search,
        sortCol: initialState.sortCol,
        sortDir: initialState.sortDir,
      }).then(() => {
        if (!destroyed) {
          restoreScrollNow(initialState.scrollTop, initialState.scrollLeft);
        }
      });
    } else {
      restoreScrollNow(initialState.scrollTop, initialState.scrollLeft);
    }
  }

  return {
    getViewState: () => ({
      sheet: state.activeSheet,
      offset: state.offset,
      search,
      sortCol,
      sortDir,
      scrollTop: scrollArea.scrollTop,
      scrollLeft: scrollArea.scrollLeft,
    }),
    destroy: () => {
      destroyed = true;
      cancelRestore?.();
    },
  };
}

// ---------- PowerPoint (PPTX) Slide Deck Renderer ----------

export function mountPptxView(
  container: HTMLElement,
  subbar: HTMLElement,
  slides: PptxSlide[],
  initialSlide = 1,
  options?: {
    initialScrollTop?: number;
    onSlideChange?: (idx: number) => void;
  },
): { destroy: () => void; getCurrentIndex: () => number; getScrollTop: () => number } {
  subbar.innerHTML = '';
  container.innerHTML = '';

  if (slides.length === 0) {
    container.innerHTML = `<div class="fp-center-state">未能从该 PPTX 中解析出幻灯片内容</div>`;
    return { destroy: () => {}, getCurrentIndex: () => 0, getScrollTop: () => 0 };
  }

  let currentIdx = Math.min(Math.max(0, initialSlide - 1), slides.length - 1);

  const prevBtn = document.createElement('button');
  prevBtn.className = 'fp-icon-btn';
  prevBtn.textContent = '← 上一页';

  const counter = document.createElement('span');
  counter.style.cssText = 'font-size:12px;font-variant-numeric:tabular-nums;color:var(--fp-text-secondary);';

  const nextBtn = document.createElement('button');
  nextBtn.className = 'fp-icon-btn';
  nextBtn.textContent = '下一页 →';

  subbar.append(prevBtn, counter, nextBtn);

  const scroll = document.createElement('div');
  scroll.className = 'fp-scroll-area fp-pptx-stage';

  const filmstrip = document.createElement('div');
  filmstrip.className = 'fp-slide-filmstrip';

  container.append(scroll, filmstrip);

  const renderSlide = () => {
    options?.onSlideChange?.(currentIdx);
    const s = slides[currentIdx];
    counter.textContent = `第 ${currentIdx + 1} / ${slides.length} 页`;
    prevBtn.disabled = currentIdx <= 0;
    nextBtn.disabled = currentIdx >= slides.length - 1;

    scroll.innerHTML = '';
    const card = document.createElement('section');
    card.className = 'fp-slide-card';

    const header = document.createElement('div');
    header.className = 'fp-slide-header';
    header.innerHTML = `<h2 class="fp-slide-title">${escapeHtml(s.title)}</h2><span class="fp-badge">Slide ${s.index}</span>`;
    card.appendChild(header);

    if (s.paragraphs.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'fp-slide-bullets';
      for (const p of s.paragraphs) {
        const li = document.createElement('li');
        li.style.paddingLeft = `${p.level * 18}px`;
        if (p.bold) li.style.fontWeight = '600';
        li.textContent = `${p.isBullet ? '• ' : ''}${p.text}`;
        ul.appendChild(li);
      }
      card.appendChild(ul);
    }

    for (const tbl of s.tables) {
      const wrap = document.createElement('div');
      wrap.className = 'fp-prose';
      wrap.style.padding = '0';
      const rowsHtml = tbl
        .map(
          (r, ri) =>
            `<tr>${r
              .map((c) => (ri === 0 ? `<th>${escapeHtml(c)}</th>` : `<td>${escapeHtml(c)}</td>`))
              .join('')}</tr>`,
        )
        .join('');
      wrap.innerHTML = `<table>${rowsHtml}</table>`;
      card.appendChild(wrap);
    }

    if (s.images.length > 0) {
      const imgs = document.createElement('div');
      imgs.className = 'fp-slide-images';
      for (const im of s.images) {
        const img = document.createElement('img');
        img.src = im.dataUri;
        img.alt = im.name;
        imgs.appendChild(img);
      }
      card.appendChild(imgs);
    }

    scroll.appendChild(card);

    if (s.notes) {
      const notes = document.createElement('div');
      notes.className = 'fp-slide-notes';
      notes.innerHTML = `<div style="font-weight:600;margin-bottom:4px;color:var(--fp-text)">演讲者备注</div><div style="white-space:pre-wrap">${escapeHtml(s.notes)}</div>`;
      scroll.appendChild(notes);
    }

    filmstrip.innerHTML = '';
    slides.forEach((sl, idx) => {
      const thumb = document.createElement('button');
      thumb.className = `fp-slide-thumb ${idx === currentIdx ? 'active' : ''}`;
      thumb.textContent = `${idx + 1}. ${sl.title}`;
      thumb.title = sl.title;
      thumb.onclick = () => {
        currentIdx = idx;
        renderSlide();
      };
      filmstrip.appendChild(thumb);
    });
  };

  prevBtn.onclick = () => {
    if (currentIdx > 0) {
      currentIdx--;
      renderSlide();
    }
  };
  nextBtn.onclick = () => {
    if (currentIdx < slides.length - 1) {
      currentIdx++;
      renderSlide();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (document.activeElement?.tagName === 'INPUT') return;
    if (e.key === 'ArrowLeft' && currentIdx > 0) {
      currentIdx--;
      renderSlide();
    } else if (e.key === 'ArrowRight' && currentIdx < slides.length - 1) {
      currentIdx++;
      renderSlide();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  renderSlide();
  if (options?.initialScrollTop && options.initialScrollTop > 0) {
    scroll.scrollTop = options.initialScrollTop;
    requestAnimationFrame(() => {
      scroll.scrollTop = options.initialScrollTop ?? 0;
    });
  }
  return {
    destroy: () => window.removeEventListener('keydown', onKeyDown),
    getCurrentIndex: () => currentIdx,
    getScrollTop: () => scroll.scrollTop,
  };
}

// ---------- Jupyter Notebook (.ipynb) Renderer ----------

export function mountNotebookView(
  container: HTMLElement,
  subbar: HTMLElement,
  notebook: { language: string; kernelName: string; cells: NotebookCell[] },
  onOpenLink?: (url: string) => void,
  initialState?: TabViewState,
): { getViewState: () => TabViewState; destroy: () => void } {
  subbar.innerHTML = '';
  container.innerHTML = '';

  const info = document.createElement('span');
  info.style.cssText = 'font-size:12px;color:var(--fp-text-secondary);';
  info.textContent = `Jupyter Notebook · 内核：${notebook.kernelName} · 共 ${notebook.cells.length} 个单元格`;
  subbar.appendChild(info);

  const scroll = document.createElement('div');
  scroll.className = 'fp-scroll-area';
  const wrap = document.createElement('div');
  wrap.className = 'fp-nb-wrap';

  for (const cell of notebook.cells) {
    const card = document.createElement('div');
    card.className = `fp-nb-cell ${cell.cellType === 'markdown' ? 'markdown-cell' : ''}`;

    if (cell.cellType === 'markdown') {
      const prose = document.createElement('div');
      prose.className = 'fp-prose';
      prose.style.padding = '4px 6px';
      prose.innerHTML = renderMarkdownContent(cell.source).html;
      prose.addEventListener('click', (e) => {
        const a = (e.target as HTMLElement).closest('a');
        if (a) {
          const href = a.getAttribute('href') || '';
          if (/^https?:\/\//i.test(href)) {
            e.preventDefault();
            onOpenLink?.(href);
          }
        }
      });
      card.appendChild(prose);
    } else {
      const head = document.createElement('div');
      head.className = 'fp-nb-cell-head';
      const label =
        cell.cellType === 'code'
          ? `In [${cell.executionCount ?? ' '}]`
          : `Raw #${cell.index}`;
      head.innerHTML = `<span>${escapeHtml(label)}</span><span>${escapeHtml(notebook.language)}</span>`;
      card.appendChild(head);

      const pre = document.createElement('pre');
      pre.style.cssText = 'margin:0;padding:10px 14px;overflow-x:auto;font-family:var(--fp-font-mono);font-size:12.5px;line-height:1.55;';
      pre.innerHTML = `<code>${highlightCode(cell.source, notebook.language)}</code>`;
      card.appendChild(pre);

      for (const out of cell.outputs) {
        const outEl = document.createElement('div');
        outEl.className = `fp-nb-output ${out.type === 'error' ? 'err' : ''}`;
        if (out.type === 'image') {
          outEl.innerHTML = `<img src="${out.content}" style="max-width:100%;height:auto;border-radius:4px" />`;
        } else if (out.type === 'svg') {
          outEl.innerHTML = sanitizeHtml(out.content);
        } else if (out.type === 'html') {
          outEl.innerHTML = sanitizeHtml(out.content);
        } else {
          outEl.innerHTML = `<pre>${escapeHtml(out.content)}</pre>`;
        }
        card.appendChild(outEl);
      }
    }

    wrap.appendChild(card);
  }

  scroll.appendChild(wrap);
  container.appendChild(scroll);

  let destroyed = false;
  let cancelRestore: (() => void) | null = null;
  if (initialState && ((initialState.scrollTop ?? 0) > 0 || Boolean(initialState.anchorText))) {
    cancelRestore = scheduleScrollRestore(
      scroll,
      () => {
        scroll.scrollTop = computeRestoredScrollTop(scroll, wrap, initialState);
        scroll.scrollLeft = initialState.scrollLeft ?? 0;
      },
      () => destroyed,
      [80, 240],
    );
  }

  return {
    getViewState: () => {
      const maxScroll = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      return {
        scrollTop: scroll.scrollTop,
        scrollLeft: scroll.scrollLeft,
        scrollRatio: maxScroll > 0 ? scroll.scrollTop / maxScroll : 0,
        ...captureTextAnchor(scroll, wrap),
      };
    },
    destroy: () => {
      destroyed = true;
      cancelRestore?.();
    },
  };
}
