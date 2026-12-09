import { copyToClipboard, escapeHtml, formatBytes, highlightCode } from '../utils.js';
import { scheduleScrollRestore, type TabViewState } from '../view-state.js';

export interface CodeViewOptions {
  text: string;
  language?: string;
  wordWrap: boolean;
  fontSize: number;
  highlightLine?: number;
  initialState?: TabViewState;
  truncated?: boolean;
  totalBytes?: number;
  loadedBytes?: number;
  onToggleWrap: () => void;
  onFontSizeChange: (size: number) => void;
  onLoadMore?: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function renderCodeLinesInto(
  host: HTMLElement,
  text: string,
  language?: string,
  options?: { wordWrap?: boolean; fontSize?: number; highlightLine?: number; findQuery?: string },
): { matchCount: number; marks: HTMLElement[] } {
  const wrap = document.createElement('div');
  wrap.className = `fp-code-wrap ${options?.wordWrap ? 'wrapped' : ''}`;
  wrap.style.setProperty('--fp-code-size', `${options?.fontSize ?? 12.5}px`);

  // Limit full hljs highlight to 250 KB for smooth frame budget; larger falls back cleanly to plain lines
  const useHljs = text.length <= 250_000 && Boolean(language);
  const highlightedFull = useHljs ? highlightCode(text, language) : escapeHtml(text);
  const lines = highlightedFull.split('\n');

  const query = (options?.findQuery ?? '').trim();
  const table = document.createElement('table');
  table.className = 'fp-code-table';
  const tbody = document.createElement('tbody');

  const rawLines = text.split('\n');
  let regex: RegExp | null = null;
  if (query) {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    regex = new RegExp(escaped, 'gi');
  }

  for (let i = 0; i < lines.length; i++) {
    const tr = document.createElement('tr');
    tr.className = 'fp-code-row';
    if (options?.highlightLine && i + 1 === options.highlightLine) {
      tr.classList.add('highlight-line');
      tr.dataset.targetLine = 'true';
    }

    const tdLn = document.createElement('td');
    tdLn.className = 'fp-code-ln';
    tdLn.textContent = String(i + 1);

    const tdCode = document.createElement('td');
    tdCode.className = 'fp-code-cell';

    if (regex) {
      // Safe text-level highlighting when searching so HTML tags never get corrupted
      const plainLine = rawLines[i] ?? '';
      tdCode.innerHTML = escapeHtml(plainLine).replace(
        new RegExp(escapeHtml(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
        (m) => `<mark class="fp-find-mark">${m}</mark>`,
      );
    } else {
      tdCode.innerHTML = lines[i] || ' ';
    }

    tr.appendChild(tdLn);
    tr.appendChild(tdCode);
    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  wrap.appendChild(table);
  host.innerHTML = '';
  host.appendChild(wrap);

  const marks = Array.from(wrap.querySelectorAll<HTMLElement>('mark.fp-find-mark'));

  const targetRow = wrap.querySelector<HTMLElement>('tr[data-target-line="true"]');
  if (targetRow) {
    requestAnimationFrame(() => {
      targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }

  return { matchCount: marks.length, marks };
}

export function mountCodeView(
  container: HTMLElement,
  subbar: HTMLElement,
  options: CodeViewOptions,
): { focusFind: () => void; getViewState: () => TabViewState; destroy: () => void } {
  let findOpen = false;
  let findQuery = '';
  let marks: HTMLElement[] = [];
  let activeMarkIdx = -1;
  let destroyed = false;
  let cancelRestore: (() => void) | null = null;

  container.innerHTML = '';
  subbar.innerHTML = '';

  const wrapBtn = document.createElement('button');
  wrapBtn.className = `fp-icon-btn ${options.wordWrap ? 'active' : ''}`;
  wrapBtn.textContent = '自动换行';
  wrapBtn.onclick = options.onToggleWrap;

  const findBtn = document.createElement('button');
  findBtn.className = 'fp-icon-btn';
  findBtn.textContent = '查找 (Ctrl+F)';

  const decBtn = document.createElement('button');
  decBtn.className = 'fp-icon-btn';
  decBtn.textContent = 'A-';
  decBtn.title = '缩小字号';
  decBtn.onclick = () => options.onFontSizeChange(Math.max(10, options.fontSize - 1));

  const incBtn = document.createElement('button');
  incBtn.className = 'fp-icon-btn';
  incBtn.textContent = 'A+';
  incBtn.title = '放大字号';
  incBtn.onclick = () => options.onFontSizeChange(Math.min(20, options.fontSize + 1));

  const copyBtn = document.createElement('button');
  copyBtn.className = 'fp-icon-btn';
  copyBtn.textContent = '复制全文';
  copyBtn.onclick = async () => {
    await copyToClipboard(options.text);
    options.onToast('已复制文本内容');
  };

  subbar.append(wrapBtn, findBtn, decBtn, incBtn, copyBtn);

  // Find bar (collapsible)
  const findBar = document.createElement('div');
  findBar.className = 'fp-find-bar';
  findBar.style.display = 'none';
  const findInput = document.createElement('input');
  findInput.type = 'text';
  findInput.placeholder = '在当前文件中查找...';
  const matchInfo = document.createElement('span');
  matchInfo.style.fontSize = '11.5px';
  matchInfo.style.color = 'var(--fp-text-muted)';
  const prevBtn = document.createElement('button');
  prevBtn.className = 'fp-icon-btn';
  prevBtn.textContent = '↑';
  const nextBtn = document.createElement('button');
  nextBtn.className = 'fp-icon-btn';
  nextBtn.textContent = '↓';
  const closeFindBtn = document.createElement('button');
  closeFindBtn.className = 'fp-icon-btn';
  closeFindBtn.textContent = '×';
  findBar.append(findInput, matchInfo, prevBtn, nextBtn, closeFindBtn);
  container.appendChild(findBar);

  // Truncated banner if large file
  if (options.truncated && options.totalBytes) {
    const banner = document.createElement('div');
    banner.className = 'fp-banner';
    banner.innerHTML = `<span>文件较大（总计 ${formatBytes(options.totalBytes)}），当前已加载前 ${formatBytes(options.loadedBytes ?? options.text.length)}</span>`;
    if (options.onLoadMore) {
      const moreBtn = document.createElement('button');
      moreBtn.className = 'fp-icon-btn primary';
      moreBtn.textContent = '继续加载 350 KB';
      moreBtn.onclick = async () => {
        moreBtn.disabled = true;
        moreBtn.textContent = '加载中...';
        await options.onLoadMore?.();
      };
      banner.appendChild(moreBtn);
    }
    container.appendChild(banner);
  }

  const scrollArea = document.createElement('div');
  scrollArea.className = 'fp-scroll-area';
  container.appendChild(scrollArea);

  const highlightCurrent = () => {
    for (const m of marks) m.classList.remove('current');
    if (marks.length === 0) {
      matchInfo.textContent = findQuery ? '0 项匹配' : '';
      return;
    }
    if (activeMarkIdx < 0 || activeMarkIdx >= marks.length) activeMarkIdx = 0;
    const cur = marks[activeMarkIdx];
    cur.classList.add('current');
    cur.scrollIntoView({ behavior: 'smooth', block: 'center' });
    matchInfo.textContent = `${activeMarkIdx + 1} / ${marks.length}`;
  };

  const render = () => {
    const res = renderCodeLinesInto(scrollArea, options.text, options.language, {
      wordWrap: options.wordWrap,
      fontSize: options.fontSize,
      highlightLine: options.highlightLine,
      findQuery,
    });
    marks = res.marks;
    activeMarkIdx = marks.length > 0 ? 0 : -1;
    highlightCurrent();
  };

  render();

  if (
    !options.highlightLine &&
    options.initialState &&
    ((options.initialState.scrollTop ?? 0) > 0 || (options.initialState.scrollLeft ?? 0) > 0)
  ) {
    const st = options.initialState;
    cancelRestore = scheduleScrollRestore(
      scrollArea,
      () => {
        const maxT = Math.max(0, scrollArea.scrollHeight - scrollArea.clientHeight);
        scrollArea.scrollTop = Math.min(maxT, st.scrollTop ?? 0);
        scrollArea.scrollLeft = st.scrollLeft ?? 0;
      },
      () => destroyed,
      [60],
    );
  }

  const toggleFind = (show?: boolean) => {
    findOpen = show ?? !findOpen;
    findBar.style.display = findOpen ? 'flex' : 'none';
    findBtn.classList.toggle('active', findOpen);
    if (findOpen) {
      findInput.focus();
      findInput.select();
    } else if (findQuery) {
      findQuery = '';
      findInput.value = '';
      render();
    }
  };

  findBtn.onclick = () => toggleFind();
  closeFindBtn.onclick = () => toggleFind(false);

  let findTimer: number | undefined;
  findInput.addEventListener('input', () => {
    window.clearTimeout(findTimer);
    findTimer = window.setTimeout(() => {
      findQuery = findInput.value;
      render();
    }, 150);
  });
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (marks.length > 0) {
        activeMarkIdx = (activeMarkIdx + (e.shiftKey ? -1 : 1) + marks.length) % marks.length;
        highlightCurrent();
      }
    } else if (e.key === 'Escape') {
      toggleFind(false);
    }
  });
  prevBtn.onclick = () => {
    if (marks.length === 0) return;
    activeMarkIdx = (activeMarkIdx - 1 + marks.length) % marks.length;
    highlightCurrent();
  };
  nextBtn.onclick = () => {
    if (marks.length === 0) return;
    activeMarkIdx = (activeMarkIdx + 1) % marks.length;
    highlightCurrent();
  };

  return {
    focusFind: () => toggleFind(true),
    getViewState: () => {
      const maxT = Math.max(0, scrollArea.scrollHeight - scrollArea.clientHeight);
      return {
        scrollTop: scrollArea.scrollTop,
        scrollLeft: scrollArea.scrollLeft,
        scrollRatio: maxT > 0 ? scrollArea.scrollTop / maxT : 0,
      };
    },
    destroy: () => {
      destroyed = true;
      cancelRestore?.();
    },
  };
}
