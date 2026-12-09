import './styles.css';
import {
  DEFAULT_FILE_FILTER_MODE,
  filterConversationFiles,
  normalizeFilterMode,
  summarizeFileCategories,
  type DeliverableSubFilter,
  type FileCategoryCounts,
  type FileFilterMode,
  type FilePreviewPreferences,
} from '../server/file-filter.js';
import type { GeneratedFileRecord, PaneCommand } from '../server/session-types.js';
import type { FilePreviewPayload } from '../server/types.js';
import { mountInlineCardsSurface, type InlineCardItem } from './inline-cards.js';
import { McpAppBridge, parseNormalizedSearchParams } from './mcp-bridge.js';
import { mountFileTab, type RenderableTab } from './renderers/dispatch.js';
import { createSelectionAskController, type SelectionAskController } from './selection-ask.js';
import { createSideQaPanel, type SideQaPanelController } from './side-qa-panel.js';
import {
  escapeHtml,
  formatBytes,
  formatTime,
  iconForKind,
  KIND_COLOR,
  KIND_LABEL,
} from './utils.js';
import type { TabViewState } from './view-state.js';

const bridge = new McpAppBridge();
const rootEl = document.getElementById('app')!;

let surfaceMode: 'unknown' | 'pane' | 'inline' = 'unknown';
let inlineController: ReturnType<typeof mountInlineCardsSurface> | null = null;

// Strictly per-conversation pane state (ZERO cross-conversation globals)
let currentConvId: string | null = null;
let tabs: RenderableTab[] = [];
let activeTabId: string | null = null;
let generatedFiles: GeneratedFileRecord[] = [];
let filterQuery = '';
let fileFilterMode: FileFilterMode = loadInitialFilterMode();
let deliverableSubFilter: DeliverableSubFilter = 'all';
let lastLocalFilterChangeAt = 0;
let sidebarOpen = window.innerWidth >= 960;
let wordWrap = false;
let fontSize = 12.5;
let autoWatch = true;
let autoFollowNew = true;
let lastHandledCommandId: string | null = null;
let lastKnownTopGeneratedKey: string | null = null;
let lastLoadedUrlFile: string | null = null;

let activeViewCleanup: (() => void) | null = null;
let activeFocusFind: (() => void) | null = null;
let activeGetViewState: (() => TabViewState | undefined) | null = null;
let activeRenderedTabId: string | null = null;
const savedViewStatesByPath = new Map<string, TabViewState>();
let openRequestSeq = 0;
let refreshingPath: string | null = null;
let selectionAsk: SelectionAskController | null = null;
let sideQa: SideQaPanelController | null = null;
let sideQaMeta = { open: false, pending: false, count: 0 };
let watchTimer: number | null = null;
let pollTimer: number | null = null;
let toastTimer: number | null = null;
let loadingMessage: string | null = null;
let paneDomReady = false;
let standaloneWasActive = false;
let poppedOutOriginPath: string | null = null;
let lastSyncedStandaloneClosedAt = 0;
let standaloneCloseNotified = false;
let pollInFlight = false;

// Pane DOM refs
let elBtnSidebar!: HTMLButtonElement;
let elBtnSidebarCount!: HTMLElement;
let elSidebarBackdrop!: HTMLElement;
let elTabsBar!: HTMLElement;
let elBtnHome!: HTMLButtonElement;
let elBtnPopout: HTMLButtonElement | null = null;
let elBtnDockBack: HTMLButtonElement | null = null;
let elBtnThemeToggle: HTMLButtonElement | null = null;
let elFileHeaderPath!: HTMLElement;
let elKindBadge!: HTMLElement;
let elToolbarActions!: HTMLElement;
let elSidebar!: HTMLElement;
let elGenCountPill!: HTMLElement;
let elSidebarFilterBar!: HTMLElement;
let elSidebarSubFilterBar!: HTMLElement;
let elSidebarFilter!: HTMLInputElement;
let elBtnAutoFollow!: HTMLButtonElement;
let elBtnClearGen!: HTMLButtonElement;
let elFileList!: HTMLElement;
let elSubbar!: HTMLElement;
let elContentHost!: HTMLElement;
let elStatusLeft!: HTMLElement;
let elStatusRight!: HTMLElement;
let elToast!: HTMLElement;

const FOLDER_REVEAL_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 4.2A1.3 1.3 0 0 1 3.1 2.9h2.7l1.3 1.3h5.8a1.3 1.3 0 0 1 1.3 1.3v6.2a1.3 1.3 0 0 1-1.3 1.3H3.1a1.3 1.3 0 0 1-1.3-1.3V4.2Z"/></svg>`;

async function revealInExplorerWithToast(filePath: string, fileName?: string): Promise<void> {
  if (!bridge.isConnected()) {
    showToast('当前视图未连接到本地插件服务');
    return;
  }
  const ok = await bridge.revealInFileManager(filePath);
  if (ok) {
    showToast(`已在文件资源管理器中定位 ${fileName || filePath.split(/[\\/]/).pop() || ''}`);
  } else {
    showToast('无法在文件资源管理器中显示该文件');
  }
}

function showToast(msg: string): void {
  if (!elToast) return;
  elToast.textContent = msg;
  elToast.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => elToast.classList.remove('show'), 2200);
}

function relativeTime(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  return formatTime(ms);
}

function shortConvTag(id: string | null): string {
  if (!id) return '未绑定对话';
  return `对话 #${id.slice(0, 8)}`;
}

function loadInitialFilterMode(): FileFilterMode {
  try {
    const raw = window.localStorage?.getItem('fp.fileFilterMode');
    if (raw) return normalizeFilterMode(raw);
  } catch {
    // ignore storage errors in sandboxed iframes
  }
  return DEFAULT_FILE_FILTER_MODE;
}

function saveLocalFilterMode(mode: FileFilterMode): void {
  try {
    window.localStorage?.setItem('fp.fileFilterMode', mode);
  } catch {
    // ignore
  }
}

function getScopedFiles(files: readonly GeneratedFileRecord[] = generatedFiles): GeneratedFileRecord[] {
  return filterConversationFiles(files, fileFilterMode, deliverableSubFilter, '');
}

function syncLastKnownTopKey(files: readonly GeneratedFileRecord[] = generatedFiles): void {
  const top = getScopedFiles(files)[0];
  lastKnownTopGeneratedKey = top ? `${top.path}:${top.recordedAt}` : '';
}

function setFileFilterMode(mode: FileFilterMode, persist = true): void {
  if (fileFilterMode === mode && deliverableSubFilter === 'all') return;
  fileFilterMode = mode;
  deliverableSubFilter = 'all';
  saveLocalFilterMode(mode);
  syncLastKnownTopKey(generatedFiles);
  if (persist) {
    lastLocalFilterChangeAt = Date.now();
    void bridge.saveFileFilterMode(mode);
  }
  renderSidebar();
  renderStatusBar();
  if (!getActiveTab()) renderHomeView();
}

function setDeliverableSubFilter(sub: DeliverableSubFilter): void {
  if (deliverableSubFilter === sub) return;
  deliverableSubFilter = sub;
  syncLastKnownTopKey(generatedFiles);
  renderSidebar();
  renderStatusBar();
  if (!getActiveTab()) renderHomeView();
}

function applyIncomingPreferences(prefs?: Partial<FilePreviewPreferences> | null): void {
  if (!prefs || typeof prefs.fileFilterMode !== 'string') return;
  if (Date.now() - lastLocalFilterChangeAt < 2500) return;
  const normalized = normalizeFilterMode(prefs.fileFilterMode);
  if (normalized === fileFilterMode) return;
  fileFilterMode = normalized;
  deliverableSubFilter = 'all';
  saveLocalFilterMode(normalized);
  syncLastKnownTopKey(generatedFiles);
  if (paneDomReady) {
    renderSidebar();
    renderStatusBar();
    if (!getActiveTab()) renderHomeView();
  }
}

function normalizePathKey(p: string): string {
  return p.trim().toLowerCase();
}

function captureActiveTabViewState(): TabViewState | undefined {
  if (!activeRenderedTabId) return undefined;
  const tab = tabs.find((t) => t.id === activeRenderedTabId);
  if (!tab) return undefined;
  let captured: TabViewState | undefined;
  if (activeGetViewState) {
    try {
      captured = activeGetViewState();
    } catch {
      // fallback below
    }
  }
  if (!captured && elContentHost) {
    const sc = elContentHost.querySelector<HTMLElement>('.fp-scroll-area');
    if (sc) {
      const maxT = Math.max(0, sc.scrollHeight - sc.clientHeight);
      captured = {
        ...(tab.viewState ?? {}),
        scrollTop: sc.scrollTop,
        scrollLeft: sc.scrollLeft,
        scrollRatio: maxT > 0 ? sc.scrollTop / maxT : 0,
      };
    }
  }
  if (captured) {
    tab.viewState = captured;
    savedViewStatesByPath.set(normalizePathKey(tab.path), captured);
  }
  return tab.viewState;
}

function resetConversationState(nextConvId: string | null): void {
  for (const t of tabs) {
    if (t.blobUrl) URL.revokeObjectURL(t.blobUrl);
  }
  tabs = [];
  activeTabId = null;
  activeRenderedTabId = null;
  activeGetViewState = null;
  savedViewStatesByPath.clear();
  refreshingPath = null;
  openRequestSeq++;
  generatedFiles = [];
  filterQuery = '';
  deliverableSubFilter = 'all';
  lastHandledCommandId = null;
  lastKnownTopGeneratedKey = null;
  currentConvId = nextConvId;
  bridge.setConversationId(nextConvId);
  if (elSidebarFilter) elSidebarFilter.value = '';
  sideQa?.onConversationChanged();
}

function ensurePaneDom(): void {
  if (paneDomReady) return;
  paneDomReady = true;
  document.documentElement.classList.remove('fp-inline-mode');
  document.body.classList.remove('fp-inline-mode');

  const isStandalone = bridge.isStandaloneWindow();
  const canPopout = bridge.canPopOut();

  rootEl.innerHTML = `
    <header class="fp-tabbar">
      <button class="fp-icon-btn" id="btn-sidebar" title="切换本对话文件列表 (Ctrl+B)">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.8" y="2.2" width="12.4" height="11.6" rx="2"/><path d="M5.8 2.2v11.6"/></svg>
        <span class="fp-count-pill" id="btn-sidebar-count">0</span>
      </button>
      <div class="fp-tabs-scroll" id="tabs-bar"></div>
      <div class="fp-tabbar-right">
        ${
          canPopout
            ? `<button class="fp-icon-btn fp-popout-btn" id="btn-popout" title="弹出为独立桌面窗口（可拖到副屏，实时同步本对话新文件，Alt+P）"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5 8 8"/><path d="M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3"/></svg><span>独立窗口</span></button>`
            : ''
        }
        ${
          isStandalone
            ? `<button class="fp-icon-btn fp-popout-btn" id="btn-dock-back" title="关闭独立窗口并自动切回 Antigravity 侧边栏继续显示"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6.5 13.5h-4v-4"/><path d="M2.5 13.5 8 8"/><path d="M3.5 6.8V3.5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H9.2"/></svg><span>回到主窗口</span></button><button class="fp-icon-btn" id="btn-theme-toggle" title="切换深色 / 浅色外观">${bridge.getCurrentTheme() === 'dark' ? '☀' : '🌙'}</button>`
            : ''
        }
        <button class="fp-icon-btn" id="btn-home" title="本对话文件总览">⌂</button>
      </div>
    </header>

    <div class="fp-toolbar">
      <div class="fp-path-form" style="cursor:default">
        <span class="fp-path-input" id="file-header-path" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fp-text-secondary)"></span>
      </div>
      <span class="fp-badge" id="kind-badge" style="display:none"></span>
      <div class="fp-toolbar-actions" id="toolbar-actions"></div>
    </div>

    <div class="fp-body">
      <div class="fp-sidebar-backdrop" id="sidebar-backdrop"></div>
      <aside class="fp-sidebar" id="sidebar">
        <div class="fp-sidebar-header">
          <div style="display:flex;align-items:center;justify-content:space-between;padding:2px 2px 4px">
            <span style="font-size:12px;font-weight:600;color:var(--fp-text);display:inline-flex;align-items:center;gap:6px">
              <span>本对话文件</span>
              <span class="fp-count-pill" id="gen-count-pill">0</span>
            </span>
            <div style="display:inline-flex;gap:2px">
              <button class="fp-icon-btn active" id="btn-autofollow" style="height:22px;font-size:11px;padding:0 6px" title="本对话生成新成品文件时自动预览（遵循当前筛选模式）">跟随</button>
              <button class="fp-icon-btn" id="btn-clear-gen" style="height:22px;font-size:11px;padding:0 6px" title="清空当前对话的文件列表">清空</button>
            </div>
          </div>
          <div class="fp-filter-bar" id="sidebar-filter-bar"></div>
          <div class="fp-subfilter-bar" id="sidebar-subfilter-bar" style="display:none"></div>
          <div class="fp-sidebar-search">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.6"/><path d="m10.5 10.5 3.2 3.2"/></svg>
            <input id="sidebar-filter" type="text" placeholder="筛选交付成品..." />
          </div>
        </div>
        <div class="fp-file-list" id="file-list"></div>
      </aside>

      <main class="fp-viewport" id="viewport">
        <div class="fp-viewport-main" id="viewport-main">
          <div class="fp-subbar" id="subbar" style="display:none"></div>
          <div id="content-host" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;position:relative"></div>
        </div>
      </main>
    </div>

    <footer class="fp-statusbar">
      <div class="fp-status-group" id="status-left"></div>
      <div class="fp-status-group" id="status-right"></div>
    </footer>

    <div class="fp-toast" id="toast"></div>
  `;

  elBtnSidebar = document.getElementById('btn-sidebar') as HTMLButtonElement;
  elBtnSidebarCount = document.getElementById('btn-sidebar-count')!;
  elSidebarBackdrop = document.getElementById('sidebar-backdrop')!;
  elTabsBar = document.getElementById('tabs-bar')!;
  elBtnHome = document.getElementById('btn-home') as HTMLButtonElement;
  elBtnPopout = document.getElementById('btn-popout') as HTMLButtonElement | null;
  elBtnDockBack = document.getElementById('btn-dock-back') as HTMLButtonElement | null;
  elBtnThemeToggle = document.getElementById('btn-theme-toggle') as HTMLButtonElement | null;
  elFileHeaderPath = document.getElementById('file-header-path')!;
  elKindBadge = document.getElementById('kind-badge')!;
  elToolbarActions = document.getElementById('toolbar-actions')!;
  elSidebar = document.getElementById('sidebar')!;
  elGenCountPill = document.getElementById('gen-count-pill')!;
  elSidebarFilterBar = document.getElementById('sidebar-filter-bar')!;
  elSidebarSubFilterBar = document.getElementById('sidebar-subfilter-bar')!;
  elSidebarFilter = document.getElementById('sidebar-filter') as HTMLInputElement;
  elBtnAutoFollow = document.getElementById('btn-autofollow') as HTMLButtonElement;
  elBtnClearGen = document.getElementById('btn-clear-gen') as HTMLButtonElement;
  elFileList = document.getElementById('file-list')!;
  elSubbar = document.getElementById('subbar')!;
  elContentHost = document.getElementById('content-host')!;
  elStatusLeft = document.getElementById('status-left')!;
  elStatusRight = document.getElementById('status-right')!;
  elToast = document.getElementById('toast')!;
  const viewportEl = document.getElementById('viewport')!;

  sideQa = createSideQaPanel({
    viewportEl,
    bridge,
    getActiveTab,
    onToast: showToast,
    onStateChange: (meta) => {
      sideQaMeta = meta;
      renderToolbar();
    },
  });

  selectionAsk = createSelectionAskController({
    rootEl,
    viewportEl,
    contentHost: elContentHost,
    bridge,
    getActiveTab,
    onCaptureForSideQa: (capture) => {
      sideQa?.attachCapture(capture, true);
    },
    onToast: showToast,
    onBoxModeChanged: () => renderToolbar(),
  });

  bindPaneEvents();
}

function getActiveTab(): RenderableTab | null {
  return tabs.find((t) => t.id === activeTabId) ?? null;
}

// ---------- Sidebar Rendering (Strictly Current Conversation Only) ----------

const DELIVERABLE_SUB_META: Array<{
  key: Exclude<DeliverableSubFilter, 'all'>;
  label: string;
  color: string;
}> = [
  { key: 'pptx', label: 'PPT', color: KIND_COLOR.pptx },
  { key: 'docx', label: 'Word', color: KIND_COLOR.docx },
  { key: 'spreadsheet', label: 'Excel', color: KIND_COLOR.spreadsheet },
  { key: 'pdf', label: 'PDF', color: KIND_COLOR.pdf },
];

function renderFilterControls(
  modeHost: HTMLElement,
  subHost: HTMLElement,
  counts: FileCategoryCounts,
  variant: 'sidebar' | 'home',
): void {
  const modeItems: Array<{
    mode: FileFilterMode;
    label: string;
    count: number;
    title: string;
  }> = [
    {
      mode: 'deliverables',
      label: variant === 'home' ? '交付成品' : '成品',
      count: counts.deliverables,
      title: '仅显示交付成品（PPTX / Word / Excel / PDF），自动隐藏 .py / .cmd / .md 等过程文件',
    },
    {
      mode: 'media',
      label: variant === 'home' ? '媒体 / 网页' : '媒体',
      count: counts.media,
      title: '显示图片 / SVG / HTML / 音视频 / ZIP',
    },
    {
      mode: 'all',
      label: variant === 'home' ? '全部文件' : '全部',
      count: counts.all,
      title: '显示本对话全部文件（含 .py / .cmd / .md 等过程文件）',
    },
  ];

  modeHost.innerHTML = '';
  for (const item of modeItems) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `fp-filter-chip ${fileFilterMode === item.mode ? 'active' : ''}${item.count === 0 && fileFilterMode !== item.mode ? ' is-empty' : ''}`;
    btn.title = item.title;
    btn.innerHTML = `<span>${item.label}</span><span class="fp-filter-chip-count">${item.count}</span>`;
    btn.onclick = () => setFileFilterMode(item.mode, true);
    modeHost.appendChild(btn);
  }

  if (fileFilterMode === 'deliverables') {
    if (deliverableSubFilter !== 'all' && counts.byDeliverableType[deliverableSubFilter] === 0) {
      deliverableSubFilter = 'all';
    }
    const present = DELIVERABLE_SUB_META.filter((m) => counts.byDeliverableType[m.key] > 0);
    if (present.length >= 2) {
      subHost.style.display = 'flex';
      subHost.innerHTML = '';

      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = `fp-subfilter-chip ${deliverableSubFilter === 'all' ? 'active' : ''}`;
      allBtn.textContent = '全部成品';
      allBtn.onclick = () => setDeliverableSubFilter('all');
      subHost.appendChild(allBtn);

      for (const m of present) {
        const subBtn = document.createElement('button');
        subBtn.type = 'button';
        subBtn.className = `fp-subfilter-chip ${deliverableSubFilter === m.key ? 'active' : ''}`;
        subBtn.innerHTML = `<span class="fp-subfilter-dot" style="background:${m.color}"></span><span>${m.label}</span><span class="fp-subfilter-num">${counts.byDeliverableType[m.key]}</span>`;
        subBtn.onclick = () => setDeliverableSubFilter(m.key);
        subHost.appendChild(subBtn);
      }
      return;
    }
  }

  subHost.style.display = 'none';
  subHost.innerHTML = '';
}

function renderSidebar(): void {
  if (!paneDomReady) return;
  elSidebar.classList.toggle('collapsed', !sidebarOpen);
  elSidebarBackdrop.classList.toggle('visible', sidebarOpen);
  elBtnSidebar.classList.toggle('active', sidebarOpen);
  elBtnAutoFollow.classList.toggle('active', autoFollowNew);

  const counts = summarizeFileCategories(generatedFiles);
  renderFilterControls(elSidebarFilterBar, elSidebarSubFilterBar, counts, 'sidebar');

  const scoped = getScopedFiles(generatedFiles);
  const visible = filterConversationFiles(generatedFiles, fileFilterMode, deliverableSubFilter, filterQuery);
  const hiddenCount = Math.max(0, counts.all - scoped.length);

  elGenCountPill.textContent = String(scoped.length);
  elBtnSidebarCount.textContent = String(scoped.length);
  elBtnSidebar.title =
    fileFilterMode === 'deliverables'
      ? `切换本对话文件列表 (Ctrl+B) · 当前显示 ${scoped.length} 个交付成品${hiddenCount > 0 ? `（已隐藏 ${hiddenCount} 个过程/其他文件）` : ''}`
      : `切换本对话文件列表 (Ctrl+B) · 当前显示 ${scoped.length} / ${counts.all} 个文件`;

  if (elSidebarFilter) {
    elSidebarFilter.placeholder =
      fileFilterMode === 'deliverables'
        ? '筛选交付成品...'
        : fileFilterMode === 'media'
          ? '筛选媒体/网页...'
          : '筛选全部本对话文件...';
  }

  const activePath = getActiveTab()?.path;
  elFileList.innerHTML = '';

  if (!currentConvId) {
    elFileList.innerHTML = `
      <div style="padding:22px 12px;text-align:center;color:var(--fp-text-muted);font-size:12px;line-height:1.65">
        未绑定具体对话。请在对话中打开文件预览，仅显示对应对话的文件。
      </div>
    `;
    return;
  }

  if (visible.length === 0) {
    if (counts.all === 0) {
      elFileList.innerHTML = `
        <div class="fp-empty-filter-state">
          <div class="fp-empty-filter-title">当前对话尚未生成文件</div>
          <div class="fp-empty-filter-sub">本对话生成 PPTX、Word、Excel、PDF 等成品文件后会实时出现在这里。</div>
        </div>
      `;
      return;
    }

    if (filterQuery.trim()) {
      elFileList.innerHTML = `
        <div class="fp-empty-filter-state">
          <div class="fp-empty-filter-title">没有匹配的文件</div>
          <div class="fp-empty-filter-sub">请尝试修改搜索关键词或切换上方筛选分类。</div>
        </div>
      `;
      return;
    }

    const emptyWrap = document.createElement('div');
    emptyWrap.className = 'fp-empty-filter-state';
    if (fileFilterMode === 'deliverables') {
      emptyWrap.innerHTML = `
        <div class="fp-empty-filter-title">暂无交付成品文件</div>
        <div class="fp-empty-filter-sub">默认仅展示 PPTX / Word / Excel / PDF。<br/>已自动隐藏 ${counts.all} 个过程/其他文件（.py / .cmd / .md 等）。</div>
      `;
    } else {
      emptyWrap.innerHTML = `
        <div class="fp-empty-filter-title">暂无媒体 / 网页文件</div>
        <div class="fp-empty-filter-sub">当前对话共有 ${counts.all} 个其他类型文件。</div>
      `;
    }
    const showAllBtn = document.createElement('button');
    showAllBtn.type = 'button';
    showAllBtn.className = 'fp-empty-filter-btn';
    showAllBtn.textContent = `查看全部 ${counts.all} 个文件`;
    showAllBtn.onclick = () => setFileFilterMode('all', true);
    emptyWrap.appendChild(showAllBtn);
    elFileList.appendChild(emptyWrap);
    return;
  }

  for (const gf of visible) {
    const row = document.createElement('div');
    row.className = `fp-gen-row ${gf.path === activePath ? 'active' : ''}`;
    row.title = gf.path;
    const actionLabel = gf.action === 'updated' ? '已更新' : gf.action === 'created' ? '新生成' : '本对话';
    const actionCls = gf.action === 'updated' ? 'updated' : gf.action === 'created' ? 'created' : '';
    row.innerHTML = `
      <span class="fp-file-row-icon" style="width:16px;height:16px">${iconForKind(gf.kind)}</span>
      <div class="fp-gen-info">
        <div class="fp-gen-name">${escapeHtml(gf.name)}</div>
        <div class="fp-gen-sub">
          <span class="fp-action-tag ${actionCls}">${actionLabel}</span>
          <span>${formatBytes(gf.size)}</span>
          <span>· ${relativeTime(gf.recordedAt)}</span>
        </div>
      </div>
    `;
    if (bridge.isConnected()) {
      const revealBtn = document.createElement('button');
      revealBtn.type = 'button';
      revealBtn.className = 'fp-row-reveal-btn';
      revealBtn.title = '在文件资源管理器中显示';
      revealBtn.innerHTML = FOLDER_REVEAL_SVG;
      revealBtn.onclick = (e) => {
        e.stopPropagation();
        void revealInExplorerWithToast(gf.path, gf.name);
      };
      row.appendChild(revealBtn);
    }
    row.onclick = () => {
      void openConversationFile(gf.path, { forceReload: true });
      if (window.innerWidth < 960) {
        sidebarOpen = false;
        renderSidebar();
      }
    };
    elFileList.appendChild(row);
  }

  if (fileFilterMode === 'deliverables' && !filterQuery.trim() && hiddenCount > 0) {
    const hintBtn = document.createElement('button');
    hintBtn.type = 'button';
    hintBtn.className = 'fp-hidden-files-hint';
    hintBtn.textContent = `已隐藏 ${hiddenCount} 个过程/其他文件 · 查看全部`;
    hintBtn.onclick = () => setFileFilterMode('all', true);
    elFileList.appendChild(hintBtn);
  }
}

// ---------- Tabs, Toolbar & Status ----------

function renderTabs(): void {
  if (!paneDomReady) return;
  elTabsBar.innerHTML = '';
  for (const tab of tabs) {
    const btn = document.createElement('div');
    btn.className = `fp-tab ${tab.id === activeTabId ? 'active' : ''}`;
    btn.title = tab.path;
    btn.innerHTML = `
      <span class="fp-tab-dot" style="background:${KIND_COLOR[tab.kind] || '#64748b'}"></span>
      <span class="fp-tab-title">${escapeHtml(tab.name)}</span>
      <button class="fp-tab-close" title="关闭标签页">×</button>
    `;
    btn.onclick = (e) => {
      if ((e.target as HTMLElement).closest('.fp-tab-close')) {
        e.stopPropagation();
        closeTab(tab.id);
        return;
      }
      activeTabId = tab.id;
      void renderAll();
    };
    elTabsBar.appendChild(btn);
  }
}

function closeTab(id: string): void {
  if (id === activeRenderedTabId) {
    captureActiveTabViewState();
  }
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const [removed] = tabs.splice(idx, 1);
  if (removed.blobUrl) URL.revokeObjectURL(removed.blobUrl);
  if (activeTabId === id) {
    activeTabId = tabs[idx]?.id ?? tabs[idx - 1]?.id ?? null;
  }
  void renderAll();
}

function getSelectedPreviewText(): string {
  return (window.getSelection()?.toString().trim() ?? '').slice(0, 2000);
}

function buildContextSummary(tab: RenderableTab): string {
  const p = tab.payload;
  const selected = getSelectedPreviewText();
  const lines = [
    `当前预览文件：${p.path}`,
    `类型：${p.kind}，大小：${formatBytes(p.size)}${p.lineCount ? `，行数：${p.lineCount}` : ''}`,
  ];
  if (selected) {
    lines.push(`用户选中内容：\n\`\`\`\n${selected}\n\`\`\``);
  } else if (p.text) {
    lines.push(`内容节选：\n\`\`\`\n${p.text.slice(0, 1500)}\n\`\`\``);
  }
  return lines.join('\n');
}

function renderToolbar(): void {
  if (!paneDomReady) return;
  const tab = getActiveTab();
  elFileHeaderPath.textContent = tab
    ? `${tab.name}  —  ${tab.path}`
    : `${shortConvTag(currentConvId)} · 仅显示当前对话内的文件`;
  elFileHeaderPath.title = tab ? tab.path : shortConvTag(currentConvId);

  if (tab) {
    elKindBadge.style.display = 'inline-flex';
    elKindBadge.textContent = KIND_LABEL[tab.kind] || tab.kind;
    elKindBadge.style.color = KIND_COLOR[tab.kind] || 'var(--fp-text-secondary)';
  } else {
    elKindBadge.style.display = 'none';
  }

  elToolbarActions.innerHTML = '';
  if (!tab) return;

  if (bridge.canCallServerTools() && tab.kind !== 'binary') {
    const hexBtn = document.createElement('button');
    hexBtn.className = `fp-icon-btn ${tab.forceHex ? 'active' : ''}`;
    hexBtn.textContent = 'HEX';
    hexBtn.title = '切换十六进制检查器';
    hexBtn.onclick = async () => {
      tab.forceHex = !tab.forceHex;
      if (tab.forceHex && !tab.payload.hexSlice) {
        try {
          const res = await bridge.callTool<{ hexSlice: FilePreviewPayload['hexSlice'] }>(
            'app_read_hex_slice',
            { filePath: tab.path, offset: 0 },
          );
          tab.payload.hexSlice = res.hexSlice;
        } catch (err) {
          showToast(err instanceof Error ? err.message : '读取十六进制失败');
          tab.forceHex = false;
        }
      }
      void renderViewport();
    };
    elToolbarActions.appendChild(hexBtn);
  }

  if (bridge.canCallServerTools()) {
    const watchBtn = document.createElement('button');
    watchBtn.className = `fp-icon-btn ${autoWatch ? 'active' : ''}`;
    watchBtn.title = autoWatch ? '自动监听已开启（文件改动自动刷新）' : '开启文件改动自动监听';
    watchBtn.textContent = '监听';
    watchBtn.onclick = () => {
      autoWatch = !autoWatch;
      renderToolbar();
      renderStatusBar();
      showToast(autoWatch ? '已开启实时监听' : '已暂停实时监听');
    };
    elToolbarActions.appendChild(watchBtn);

    const isRefreshingThis =
      refreshingPath !== null && normalizePathKey(refreshingPath) === normalizePathKey(tab.path);
    const refreshBtn = document.createElement('button');
    refreshBtn.className = `fp-icon-btn ${isRefreshingThis ? 'active' : ''}`;
    refreshBtn.disabled = isRefreshingThis;
    refreshBtn.title = '刷新当前文件并保持阅读位置 (Ctrl+R)';
    refreshBtn.textContent = isRefreshingThis ? '刷新中...' : '刷新';
    refreshBtn.onclick = () =>
      void openConversationFile(tab.path, { forceReload: true, manualRefresh: true });
    elToolbarActions.appendChild(refreshBtn);
  }

  // Region box-select snip -> pins directly into the Side-Pane Q&A Drawer (never pollutes main chat!)
  const snipBtn = document.createElement('button');
  snipBtn.className = `fp-icon-btn ${selectionAsk?.isBoxMode() ? 'active' : ''}`;
  snipBtn.id = 'btn-box-snip';
  snipBtn.title = '拖拽框选文件任意区域（图表/公式/表格/文字）在侧边栏向 AI 提问 (Alt+S)';
  snipBtn.textContent = selectionAsk?.isBoxMode() ? '✂ 框选中...' : '✂ 框选';
  snipBtn.onclick = () => selectionAsk?.toggleBoxMode();
  elToolbarActions.appendChild(snipBtn);

  if (bridge.canCallServerTools() && currentConvId) {
    const qaBtn = document.createElement('button');
    qaBtn.className = `fp-icon-btn ${sideQaMeta.open ? 'active' : 'primary'}`;
    qaBtn.id = 'btn-side-qa';
    qaBtn.title = '打开/收起侧边 AI 问答栏（独立后台对话，不占用主对话）';
    const badge = sideQaMeta.pending
      ? ' · 思考中'
      : sideQaMeta.count > 0
        ? ` (${sideQaMeta.count})`
        : '';
    qaBtn.textContent = `✨ 侧边问答${badge}`;
    qaBtn.onclick = () => {
      const cap = selectionAsk?.captureCurrentSelectionOrFile();
      if (cap) {
        sideQa?.attachCapture(cap, true);
      } else {
        sideQa?.toggle();
      }
    };
    elToolbarActions.appendChild(qaBtn);
  }

  if (bridge.isConnected() && tab.path) {
    const revealBtn = document.createElement('button');
    revealBtn.className = 'fp-icon-btn';
    revealBtn.id = 'btn-reveal-explorer';
    revealBtn.title = '在文件资源管理器中显示该文件 (Alt+E)';
    revealBtn.innerHTML = `${FOLDER_REVEAL_SVG}<span>定位</span>`;
    revealBtn.onclick = () => void revealInExplorerWithToast(tab.path, tab.name);
    elToolbarActions.appendChild(revealBtn);

    if (!bridge.isStandaloneWindow() && tab.payload.fileUrl) {
      const editBtn = document.createElement('button');
      editBtn.className = 'fp-icon-btn';
      editBtn.title = '在 Antigravity 原生文件视图中打开';
      editBtn.textContent = '打开';
      editBtn.onclick = async () => {
        const ok = await bridge.openInNativeEditor(tab.payload.fileUrl);
        if (!ok) showToast('当前视图不支持打开原生文件标签');
      };
      elToolbarActions.appendChild(editBtn);
    }
  }
}

function renderStatusBar(): void {
  if (!paneDomReady) return;
  const tab = getActiveTab();
  elStatusLeft.innerHTML = '';
  elStatusRight.innerHTML = '';

  const scopeBadge = `<span class="fp-status-item" title="严格按对话隔离，不会显示其他对话文件">🔒 ${escapeHtml(shortConvTag(currentConvId))}</span>`;

  if (!tab) {
    const counts = summarizeFileCategories(generatedFiles);
    const scoped = getScopedFiles(generatedFiles);
    const hiddenCount = Math.max(0, counts.all - scoped.length);
    const summaryLabel =
      fileFilterMode === 'deliverables'
        ? `${scoped.length} 个交付成品${hiddenCount > 0 ? `（已隐藏 ${hiddenCount} 个过程文件）` : ''}`
        : fileFilterMode === 'media'
          ? `${scoped.length} 个媒体/网页（共 ${counts.all} 个文件）`
          : `共 ${counts.all} 个本对话文件`;
    elStatusLeft.innerHTML = `${scopeBadge}<span class="fp-status-item">${escapeHtml(summaryLabel)}</span>`;
    elStatusRight.innerHTML = `<span class="fp-status-item">${fileFilterMode === 'deliverables' ? '仅看交付成品' : '仅限当前对话'}</span>`;
    return;
  }

  const p = tab.payload;
  const formatTag = p.language
    ? p.language.toUpperCase()
    : p.ext
      ? p.ext.replace(/^\./, '').toUpperCase()
      : KIND_LABEL[p.kind] || p.kind.toUpperCase();
  const leftParts = [
    formatBytes(p.size),
    p.lineCount ? `${p.lineCount.toLocaleString()} 行` : '',
    formatTag,
    p.mtimeMs ? `修改于 ${formatTime(p.mtimeMs)}` : '',
  ].filter(Boolean);

  elStatusLeft.innerHTML =
    scopeBadge + leftParts.map((x) => `<span class="fp-status-item">${escapeHtml(x)}</span>`).join('');

  elStatusRight.innerHTML = autoWatch
    ? `<span class="fp-status-item"><span class="fp-watch-dot"></span>实时监听</span>`
    : `<span class="fp-status-item">手动刷新</span>`;
}

// ---------- Main Viewport ----------

function cleanupActiveView(): void {
  captureActiveTabViewState();
  selectionAsk?.dismissAll();
  if (activeViewCleanup) {
    try {
      activeViewCleanup();
    } catch {
      // ignore
    }
    activeViewCleanup = null;
  }
  activeFocusFind = null;
  activeGetViewState = null;
  activeRenderedTabId = null;
}

function renderHomeView(): void {
  elSubbar.style.display = 'none';
  elContentHost.innerHTML = '';

  const scroll = document.createElement('div');
  scroll.className = 'fp-scroll-area';
  const home = document.createElement('div');
  home.className = 'fp-home';

  if (!currentConvId) {
    home.innerHTML = `
      <div class="fp-home-hero">
        <h1 class="fp-home-title">未绑定到具体对话</h1>
        <p class="fp-home-sub">本插件严格按对话隔离，只显示对应对话内生成或预览的文件，不会显示其他对话的历史文件。请在一个具体对话的右侧边栏打开「文件预览」，或直接点击对话内的文件卡片。</p>
      </div>
    `;
    scroll.appendChild(home);
    elContentHost.appendChild(scroll);
    return;
  }

  const counts = summarizeFileCategories(generatedFiles);
  const scoped = getScopedFiles(generatedFiles);
  const hiddenCount = Math.max(0, counts.all - scoped.length);
  const subDesc =
    fileFilterMode === 'deliverables'
      ? '默认仅展示交付成品（PPTX / Word / Excel / PDF），已自动隐藏 .py / .cmd / .md 等过程文件。'
      : fileFilterMode === 'media'
        ? '当前展示本对话的图表、图片、SVG、HTML、音视频与压缩包文件。'
        : '当前展示本对话的全部文件（含脚本、代码与 Markdown 过程文件）。';

  home.innerHTML = `
    <div class="fp-home-hero">
      <h1 class="fp-home-title">本对话文件预览</h1>
      <p class="fp-home-sub">当前已绑定 <strong>${escapeHtml(shortConvTag(currentConvId))}</strong> · ${subDesc}</p>
    </div>
  `;

  if (counts.all > 0) {
    const filterWrap = document.createElement('div');
    filterWrap.className = 'fp-home-filters';
    const homeModeBar = document.createElement('div');
    homeModeBar.className = 'fp-filter-bar fp-filter-bar-home';
    const homeSubBar = document.createElement('div');
    homeSubBar.className = 'fp-subfilter-bar';
    homeSubBar.style.display = 'none';
    filterWrap.appendChild(homeModeBar);
    filterWrap.appendChild(homeSubBar);
    home.appendChild(filterWrap);
    renderFilterControls(homeModeBar, homeSubBar, counts, 'home');
  }

  if (scoped.length > 0) {
    const secTitle = document.createElement('div');
    secTitle.style.cssText = 'font-size:12px;font-weight:600;color:var(--fp-text);margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;';
    const leftHead = document.createElement('span');
    leftHead.style.cssText = 'display:inline-flex;align-items:center;gap:6px;';
    leftHead.innerHTML = `<span>${fileFilterMode === 'deliverables' ? '交付成品 · 点击直接预览' : '点击直接预览'}</span><span class="fp-count-pill">${scoped.length}</span>`;
    secTitle.appendChild(leftHead);
    if (fileFilterMode === 'deliverables' && hiddenCount > 0) {
      const toggleAll = document.createElement('button');
      toggleAll.type = 'button';
      toggleAll.className = 'fp-inline-link-btn';
      toggleAll.textContent = `已过滤 ${hiddenCount} 个过程/其他文件 · 查看全部`;
      toggleAll.onclick = () => setFileFilterMode('all', true);
      secTitle.appendChild(toggleAll);
    }
    home.appendChild(secTitle);

    const grid = document.createElement('div');
    grid.className = 'fp-recent-list';
    for (const gf of scoped) {
      const card = document.createElement('div');
      card.className = 'fp-recent-card';
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      card.title = gf.path;
      card.innerHTML = `
        <span class="fp-file-row-icon" style="width:18px;height:18px">${iconForKind(gf.kind)}</span>
        <div class="fp-recent-info">
          <div class="fp-recent-name">${escapeHtml(gf.name)}</div>
          <div class="fp-recent-path">${KIND_LABEL[gf.kind] || gf.kind} · ${formatBytes(gf.size)} · ${relativeTime(gf.recordedAt)}</div>
        </div>
      `;
      if (bridge.isConnected()) {
        const revealBtn = document.createElement('button');
        revealBtn.type = 'button';
        revealBtn.className = 'fp-row-reveal-btn';
        revealBtn.title = '在文件资源管理器中显示';
        revealBtn.innerHTML = FOLDER_REVEAL_SVG;
        revealBtn.onclick = (e) => {
          e.stopPropagation();
          void revealInExplorerWithToast(gf.path, gf.name);
        };
        card.appendChild(revealBtn);
      }
      card.onclick = () => void openConversationFile(gf.path, { forceReload: true });
      card.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void openConversationFile(gf.path, { forceReload: true });
        }
      };
      grid.appendChild(card);
    }
    home.appendChild(grid);
  } else if (counts.all > 0) {
    const emptyBox = document.createElement('div');
    emptyBox.className = 'fp-dropzone-card';
    emptyBox.style.cursor = 'default';
    emptyBox.innerHTML = `
      <div style="font-weight:600;font-size:14px;margin-bottom:6px">${fileFilterMode === 'deliverables' ? '当前对话暂无交付成品文件' : '当前分类下暂无文件'}</div>
      <div style="font-size:12px;color:var(--fp-text-secondary);line-height:1.65;margin-bottom:12px">
        ${
          fileFilterMode === 'deliverables'
            ? `已自动隐藏本对话中的 <strong>${counts.all}</strong> 个过程/其他文件（如 .py / .cmd / .md / 代码配置），<br/>当 AI 生成 PPTX、Word、Excel 或 PDF 成品文件后会自动出现在这里。`
            : `本对话共有 ${counts.all} 个其他类型文件，可切换上方分类查看。`
        }
      </div>
    `;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fp-empty-filter-btn';
    btn.textContent = `查看全部 ${counts.all} 个文件`;
    btn.onclick = () => setFileFilterMode('all', true);
    emptyBox.appendChild(btn);
    home.appendChild(emptyBox);
  } else {
    const emptyBox = document.createElement('div');
    emptyBox.className = 'fp-dropzone-card';
    emptyBox.style.cursor = 'default';
    emptyBox.innerHTML = `
      <div style="font-weight:600;font-size:14px;margin-bottom:6px">当前对话暂未生成交付成品</div>
      <div style="font-size:12px;color:var(--fp-text-secondary);line-height:1.65">
        在本对话中让 AI 生成 PPTX、Word、Excel 或 PDF 等成品文件后，<br/>
        会自动出现在此处，一点即可预览；过程脚本（.py / .cmd / .md）默认自动过滤。
      </div>
      <div class="fp-format-grid">
        <span class="fp-format-pill">PPTX 演示</span>
        <span class="fp-format-pill">Word (.docx)</span>
        <span class="fp-format-pill">Excel / CSV</span>
        <span class="fp-format-pill">PDF 报告</span>
        <span class="fp-format-pill">图片 / SVG</span>
        <span class="fp-format-pill">HTML / ZIP</span>
      </div>
    `;
    home.appendChild(emptyBox);
  }

  scroll.appendChild(home);
  elContentHost.appendChild(scroll);
}

async function renderViewport(): Promise<void> {
  if (!paneDomReady) return;
  cleanupActiveView();

  if (loadingMessage) {
    elSubbar.style.display = 'none';
    elContentHost.innerHTML = `<div class="fp-center-state"><div>${escapeHtml(loadingMessage)}</div></div>`;
    return;
  }

  const tab = getActiveTab();
  if (!tab) {
    renderHomeView();
    return;
  }

  try {
    const res = await mountFileTab(tab, {
      bridge,
      contentHost: elContentHost,
      subbar: elSubbar,
      wordWrap,
      fontSize,
      isStillActive: () => getActiveTab()?.id === tab.id,
      onRerender: () => void renderViewport(),
      onToggleWrap: () => {
        wordWrap = !wordWrap;
        void renderViewport();
      },
      onFontSizeChange: (sz) => {
        fontSize = sz;
        void renderViewport();
      },
      onStatusChanged: () => renderStatusBar(),
      onToast: showToast,
      onAskSlide: (info) => {
        sideQa?.attachCapture(
          {
            kind: 'text',
            text: info.text.slice(0, 1800),
            locationLabel: `第 ${info.slideNumber}/${info.slideCount} 页 · ${info.title}`,
            page: info.slideNumber,
          },
          true,
        );
      },
    });
    activeViewCleanup = res.cleanup ?? null;
    activeFocusFind = res.focusFind ?? null;
    activeGetViewState = res.getViewState ?? null;
    activeRenderedTabId = tab.id;
  } catch (err) {
    elSubbar.style.display = 'none';
    elContentHost.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)"><div>预览渲染失败</div><div style="font-size:12px">${escapeHtml(err instanceof Error ? err.message : String(err))}</div></div>`;
  }
}

function syncWindowTitle(): void {
  const tab = getActiveTab();
  if (tab) {
    document.title = `${tab.name} — 文件预览`;
  } else if (currentConvId) {
    document.title = `文件预览 · ${shortConvTag(currentConvId)}`;
  } else {
    document.title = '文件预览';
  }
}

function detectCurrentPageForPopout(): number | undefined {
  if (activeGetViewState) {
    try {
      const st = activeGetViewState();
      if (st?.pptx && Number.isFinite(st.pptx.slideIndex)) {
        return st.pptx.slideIndex + 1;
      }
      if (st?.pdf && Number.isFinite(st.pdf.page) && st.pdf.page > 0) {
        return st.pdf.page;
      }
    } catch {
      // fallback to DOM query
    }
  }
  const pptxActive = elContentHost?.querySelector<HTMLElement>('.fp-pptx-active-card[data-slide]');
  if (pptxActive?.dataset.slide) {
    const n = Number(pptxActive.dataset.slide);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const pdfInput = elSubbar?.querySelector<HTMLInputElement>('input[type="number"]');
  if (pdfInput) {
    const n = Number(pdfInput.value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function notifyStandaloneClosedNow(): void {
  if (!bridge.isStandaloneWindow() || standaloneCloseNotified) return;
  standaloneCloseNotified = true;
  const tab = getActiveTab();
  void bridge.notifyWindowState(
    {
      action: 'closed',
      filePath: tab?.path,
      page: detectCurrentPageForPopout(),
    },
    true,
  );
}

async function handlePopOutWindow(): Promise<void> {
  if (!bridge.canPopOut()) return;
  if (!currentConvId) {
    showToast('当前视图未绑定具体对话，无法打开独立窗口');
    return;
  }
  const tab = getActiveTab();
  const filePath = tab?.path;
  const page = detectCurrentPageForPopout();
  if (elBtnPopout) elBtnPopout.disabled = true;
  try {
    await bridge.popOutWindow({
      filePath,
      page,
      theme: bridge.getCurrentTheme(),
    });
    standaloneWasActive = true;
    poppedOutOriginPath = filePath ?? null;
    showToast(
      tab
        ? `已在独立窗口打开 ${tab.name}（可点右上角 × 收起右侧栏）`
        : '已打开独立窗口（可点右上角 × 收起右侧栏）',
    );
  } catch (err) {
    showToast(`打开独立窗口失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (elBtnPopout) elBtnPopout.disabled = false;
  }
}

async function renderAll(): Promise<void> {
  if (!paneDomReady) return;
  syncWindowTitle();
  renderTabs();
  renderToolbar();
  renderSidebar();
  renderStatusBar();
  await renderViewport();
}

// ---------- Data Actions ----------

function upsertTabFromPayload(
  payload: FilePreviewPayload,
  prefetchedBytes?: Uint8Array,
): RenderableTab {
  const key = normalizePathKey(payload.path);
  const existing = tabs.find((t) => normalizePathKey(t.path) === key);
  if (existing) {
    if (existing.blobUrl) {
      URL.revokeObjectURL(existing.blobUrl);
      existing.blobUrl = undefined;
    }
    existing.path = payload.path;
    existing.name = payload.name;
    existing.kind = payload.kind;
    existing.payload = payload;
    existing.rawBytes = prefetchedBytes;
    if (!existing.viewState) {
      existing.viewState = savedViewStatesByPath.get(key);
    }
    if (payload.initialMode === 'source') {
      existing.mdMode = 'source';
      existing.treeMode = 'source';
      existing.htmlMode = 'source';
      existing.svgSource = true;
    } else if (payload.initialMode === 'hex') {
      existing.forceHex = true;
    }
    activeTabId = existing.id;
    return existing;
  }

  const tab: RenderableTab = {
    id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    path: payload.path,
    name: payload.name,
    kind: payload.kind,
    payload,
    rawBytes: prefetchedBytes,
    mdMode: payload.initialMode === 'source' ? 'source' : 'rendered',
    treeMode: payload.initialMode === 'source' ? 'source' : 'tree',
    htmlMode: payload.initialMode === 'source' ? 'source' : 'rendered',
    svgSource: payload.initialMode === 'source',
    forceHex: payload.initialMode === 'hex',
    showToc: false,
    viewState: savedViewStatesByPath.get(key),
  };
  tabs.push(tab);
  activeTabId = tab.id;
  return tab;
}

const BINARY_STREAM_KINDS = new Set(['pdf', 'docx', 'pptx', 'image', 'audio', 'video']);

async function openConversationFile(
  filePath: string,
  options?: { forceReload?: boolean; page?: number; manualRefresh?: boolean },
): Promise<void> {
  const trimmed = filePath.trim();
  if (!trimmed || !currentConvId) return;

  const targetKey = normalizePathKey(trimmed);
  const existingTab = tabs.find((t) => normalizePathKey(t.path) === targetKey);

  if (!options?.forceReload && existingTab) {
    activeTabId = existingTab.id;
    await renderAll();
    return;
  }

  if (!bridge.canCallServerTools()) return;

  const activeTab = getActiveTab();
  const isReloadingActiveTab = Boolean(
    options?.forceReload &&
      activeTab &&
      normalizePathKey(activeTab.path) === targetKey &&
      !loadingMessage,
  );

  // Snapshot live position BEFORE starting network I/O
  const preState = isReloadingActiveTab
    ? captureActiveTabViewState()
    : (existingTab?.viewState ?? savedViewStatesByPath.get(targetKey));

  const reqId = ++openRequestSeq;

  if (isReloadingActiveTab) {
    // Seamless zero-flash reload: keep the current document visible while fetching updated file
    refreshingPath = trimmed;
    renderToolbar();
  } else {
    loadingMessage = `正在加载 ${trimmed.split(/[\\/]/).pop() || trimmed}...`;
    await renderViewport();
  }

  try {
    const inspectArgs: Record<string, unknown> = {
      filePath: trimmed,
      ...(options?.page && options.page > 0 ? { page: options.page } : {}),
    };
    if (preState?.spreadsheet?.sheet) {
      inspectArgs.sheet = preState.spreadsheet.sheet;
    }

    const res = await bridge.callTool<{
      file?: FilePreviewPayload;
      generatedFiles?: GeneratedFileRecord[];
    }>('app_inspect_file', inspectArgs);

    if (reqId !== openRequestSeq) return;

    if (Array.isArray(res.generatedFiles)) generatedFiles = res.generatedFiles;
    if (!res.file) {
      loadingMessage = null;
      if (isReloadingActiveTab) {
        refreshingPath = null;
        renderToolbar();
      }
      return;
    }

    // For seamless active-tab refresh of binary formats (DOCX/PPTX/PDF/Image),
    // pre-stream the updated bytes in the background BEFORE tearing down the old DOM!
    let prefetchedBytes: Uint8Array | undefined;
    if (
      isReloadingActiveTab &&
      !res.file.base64 &&
      res.file.needsFetch &&
      BINARY_STREAM_KINDS.has(res.file.kind)
    ) {
      prefetchedBytes = await bridge.fetchBinaryBytes(
        res.file.path,
        res.file.size,
        res.file.chunkSize ?? 450 * 1024,
      );
      if (reqId !== openRequestSeq) return;
    }

    // Re-capture right before DOM swap in case the user scrolled while fetching in background!
    const latestState = isReloadingActiveTab ? (captureActiveTabViewState() ?? preState) : preState;

    loadingMessage = null;
    if (isReloadingActiveTab) refreshingPath = null;

    if (options?.page && options.page > 0) {
      res.file.initialPage = options.page;
    }

    const tab = upsertTabFromPayload(res.file, prefetchedBytes);
    if (latestState) {
      tab.viewState = latestState;
      savedViewStatesByPath.set(normalizePathKey(tab.path), latestState);
    }

    await renderAll();

    if (options?.manualRefresh && isReloadingActiveTab) {
      const posHint = latestState?.pptx
        ? `（保持第 ${latestState.pptx.slideIndex + 1} 页）`
        : latestState?.pdf
          ? `（保持第 ${latestState.pdf.page} 页）`
          : latestState?.spreadsheet?.sheet
            ? `（保持工作表 ${latestState.spreadsheet.sheet}）`
            : '（已保持当前阅读位置）';
      showToast(`已刷新 ${tab.name}${posHint}`);
    }
  } catch (err) {
    if (reqId !== openRequestSeq) return;
    loadingMessage = null;
    if (isReloadingActiveTab) {
      refreshingPath = null;
      renderToolbar();
    }
    showToast(err instanceof Error ? err.message : '无法打开文件');
    if (!isReloadingActiveTab) {
      await renderViewport();
    }
  }
}

// ---------- Per-Conversation Polling Loops ----------

async function pollUpdatesOnce(): Promise<void> {
  if (pollInFlight || surfaceMode !== 'pane' || !bridge.canCallServerTools()) {
    return;
  }
  pollInFlight = true;
  try {
    // In Sidecar mode (embedded pane only), detect live conversation switch or ?file= URL navigation
    if (bridge.isSidecarMode() && !bridge.isStandaloneWindow()) {
      const liveConv = bridge.getConversationId();
      const liveUrlFile = parseNormalizedSearchParams().get('file')?.trim() || '';
      if (liveConv !== currentConvId || (liveUrlFile && liveUrlFile !== lastLoadedUrlFile)) {
        standaloneWasActive = false;
        poppedOutOriginPath = null;
        await loadSidecarInitialView();
        return;
      }
    }

    if (!currentConvId) return;

    const pollArgs: Record<string, unknown> = { surface: 'pane' };
    if (bridge.isStandaloneWindow()) {
      pollArgs.standalone = '1';
      pollArgs.windowId = bridge.getStandaloneWindowId();
      const activeTab = getActiveTab();
      if (activeTab?.path) pollArgs.activeFile = activeTab.path;
      const curPage = detectCurrentPageForPopout();
      if (curPage) pollArgs.activePage = curPage;
    }

    const res = await bridge.callTool<{
      conversationId?: string | null;
      generatedFiles?: GeneratedFileRecord[];
      paneCommand?: PaneCommand | null;
      recallWindow?: boolean;
      standaloneState?: {
        active: boolean;
        windowId?: string;
        filePath?: string;
        page?: number;
        closedAt?: number;
      } | null;
      preferences?: Partial<FilePreviewPreferences> | null;
    }>('app_poll_updates', pollArgs);

    // Ignore stale response if conversation switched mid-flight
    if (res.conversationId && res.conversationId !== currentConvId) return;

    applyIncomingPreferences(res.preferences);

    // 1. Standalone window recalled cleanly
    if (bridge.isStandaloneWindow() && res.recallWindow) {
      standaloneCloseNotified = true;
      window.close();
      return;
    }

    // 2. Track standalone progress cleanly WITHOUT blanking the embedded pane:
    //    If standalone closes and the embedded pane is still on the original popped-out file (or Home),
    //    silently sync to the latest file & page the user read in the standalone window!
    if (!bridge.isStandaloneWindow() && res.standaloneState) {
      if (res.standaloneState.active) {
        standaloneWasActive = true;
      } else if (
        standaloneWasActive &&
        res.standaloneState.closedAt &&
        res.standaloneState.closedAt !== lastSyncedStandaloneClosedAt
      ) {
        standaloneWasActive = false;
        lastSyncedStandaloneClosedAt = res.standaloneState.closedAt;
        const curTabPath = getActiveTab()?.path ?? null;
        const shouldSyncBack = curTabPath === null || curTabPath === poppedOutOriginPath;
        poppedOutOriginPath = null;
        if (shouldSyncBack && res.standaloneState.filePath) {
          const sameFile = curTabPath === res.standaloneState.filePath;
          const samePage = sameFile && (!res.standaloneState.page || res.standaloneState.page === detectCurrentPageForPopout());
          if (!samePage) {
            await openConversationFile(res.standaloneState.filePath, {
              forceReload: true,
              page: res.standaloneState.page,
            });
            showToast('独立窗口已关闭，已同步至最新阅读位置');
          }
        }
      }
    }

    if (Array.isArray(res.generatedFiles)) {
      const prevSig = generatedFiles.map((f) => `${f.path}:${f.recordedAt}`).join('|');
      const nextSig = res.generatedFiles.map((f) => `${f.path}:${f.recordedAt}`).join('|');
      const scopedNext = getScopedFiles(res.generatedFiles);
      const top = scopedNext[0];
      const topKey = top ? `${top.path}:${top.recordedAt}` : null;

      if (prevSig !== nextSig) {
        generatedFiles = res.generatedFiles;
        renderSidebar();
        renderStatusBar();
        if (!getActiveTab()) renderHomeView();

        if (
          autoFollowNew &&
          top &&
          topKey &&
          lastKnownTopGeneratedKey !== null &&
          topKey !== lastKnownTopGeneratedKey &&
          Date.now() - top.recordedAt < 8000
        ) {
          lastKnownTopGeneratedKey = topKey;
          await openConversationFile(top.path, { forceReload: true });
          showToast(fileFilterMode === 'deliverables' ? `本对话新成品：${top.name}` : `本对话新文件：${top.name}`);
        } else if (lastKnownTopGeneratedKey === null) {
          lastKnownTopGeneratedKey = topKey ?? '';
        }
      }
    }

    const cmd = res.paneCommand;
    if (
      cmd &&
      cmd.id &&
      cmd.id !== lastHandledCommandId &&
      Date.now() - cmd.createdAt < 15_000
    ) {
      lastHandledCommandId = cmd.id;
      await openConversationFile(cmd.filePath, { forceReload: true });
      showToast(`已切换至 ${cmd.filePath.split(/[\\/]/).pop()}`);
    }
  } catch {
    // ignore transient poll error
  } finally {
    pollInFlight = false;
  }
}

function startPaneBackgroundLoops(): void {
  if (watchTimer) window.clearInterval(watchTimer);
  watchTimer = window.setInterval(async () => {
    if (
      surfaceMode !== 'pane' ||
      !autoWatch ||
      !currentConvId ||
      !bridge.canCallServerTools() ||
      document.hidden
    ) {
      return;
    }
    const tab = getActiveTab();
    if (!tab) return;
    if (refreshingPath && normalizePathKey(refreshingPath) === normalizePathKey(tab.path)) {
      return;
    }
    try {
      const st = await bridge.callTool<{ exists: boolean; mtimeMs?: number; size?: number }>(
        'app_stat_file',
        { filePath: tab.path },
      );
      if (
        st.exists &&
        typeof st.mtimeMs === 'number' &&
        (Math.abs(st.mtimeMs - tab.payload.mtimeMs) > 50 || st.size !== tab.payload.size)
      ) {
        await openConversationFile(tab.path, { forceReload: true });
        showToast('文件已更新，已无缝刷新并保持当前位置');
      }
    } catch {
      // ignore transient error
    }
  }, 2500);

  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => {
    if (document.hidden && !bridge.isStandaloneWindow()) return;
    void pollUpdatesOnce();
  }, 1100);
}

// ---------- Incoming Tool Notifications ----------

function handleToolResult(sc: Record<string, unknown>): void {
  const incomingConvId =
    typeof sc.conversationId === 'string' && sc.conversationId.trim()
      ? sc.conversationId.trim()
      : null;

  // Inline clickable file cards inside conversation stream
  if (sc.surface === 'inline' || sc.action === 'cards') {
    surfaceMode = 'inline';
    bridge.setConversationId(incomingConvId);
    const data = {
      title: String(sc.title || '本对话文件 · 点击直接预览'),
      cards: (Array.isArray(sc.cards) ? sc.cards : []) as InlineCardItem[],
      autoExpandFirst: Boolean(sc.autoExpandFirst),
    };
    if (inlineController) {
      inlineController.update(data);
    } else {
      inlineController = mountInlineCardsSurface(rootEl, bridge, data, () => {});
    }
    return;
  }

  // Side pane workbench (strictly bound to incomingConvId)
  surfaceMode = 'pane';
  ensurePaneDom();

  // If the conversation changed, completely wipe previous conversation's tabs & state
  if (incomingConvId !== currentConvId) {
    resetConversationState(incomingConvId);
  }
  startPaneBackgroundLoops();
  loadingMessage = null;

  if (sc.preferences && typeof sc.preferences === 'object') {
    applyIncomingPreferences(sc.preferences as Partial<FilePreviewPreferences>);
  }

  if (Array.isArray(sc.generatedFiles)) {
    generatedFiles = sc.generatedFiles as GeneratedFileRecord[];
    syncLastKnownTopKey(generatedFiles);
  }

  const action = sc.action;
  if (action === 'preview' && sc.file && typeof sc.file === 'object') {
    upsertTabFromPayload(sc.file as FilePreviewPayload);
    if (window.innerWidth < 960) sidebarOpen = false;
    void renderAll();
  } else if (action === 'error') {
    showToast(String(sc.error || '路径无法打开'));
    void renderAll();
  } else {
    if (tabs.length === 0) activeTabId = null;
    void renderAll();
  }
}

// ---------- Pane Event Wiring ----------

function bindPaneEvents(): void {
  elBtnSidebar.onclick = () => {
    sidebarOpen = !sidebarOpen;
    renderSidebar();
  };

  elSidebarBackdrop.onclick = () => {
    if (sidebarOpen) {
      sidebarOpen = false;
      renderSidebar();
    }
  };

  elBtnHome.onclick = () => {
    activeTabId = null;
    void renderAll();
  };

  if (elBtnPopout) {
    elBtnPopout.onclick = () => void handlePopOutWindow();
  }

  if (elBtnDockBack) {
    elBtnDockBack.onclick = () => {
      notifyStandaloneClosedNow();
      window.close();
    };
  }

  if (bridge.isStandaloneWindow()) {
    window.addEventListener('pagehide', notifyStandaloneClosedNow);
    window.addEventListener('beforeunload', notifyStandaloneClosedNow);
  } else {
    window.addEventListener('focus', () => {
      if (standaloneWasActive) void pollUpdatesOnce();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && standaloneWasActive) void pollUpdatesOnce();
    });
  }

  if (elBtnThemeToggle) {
    elBtnThemeToggle.onclick = () => {
      const next = bridge.getCurrentTheme() === 'dark' ? 'light' : 'dark';
      bridge.setManualTheme(next);
      if (elBtnThemeToggle) {
        elBtnThemeToggle.textContent = next === 'dark' ? '☀' : '🌙';
      }
    };
  }

  elBtnAutoFollow.onclick = () => {
    autoFollowNew = !autoFollowNew;
    renderSidebar();
    showToast(
      autoFollowNew
        ? fileFilterMode === 'deliverables'
          ? '已开启：生成新交付成品时自动预览'
          : '已开启：本对话生成新文件时自动预览'
        : '已关闭自动跟随',
    );
  };

  elBtnClearGen.onclick = async () => {
    if (!bridge.canCallServerTools() || !currentConvId) return;
    await bridge.callTool('app_clear_generated');
    generatedFiles = [];
    lastKnownTopGeneratedKey = null;
    renderSidebar();
    renderStatusBar();
    if (!getActiveTab()) renderHomeView();
    showToast('已清空当前对话的文件列表');
  };

  elSidebarFilter.addEventListener('input', () => {
    filterQuery = elSidebarFilter.value;
    renderSidebar();
  });

  window.addEventListener('keydown', (e) => {
    if (surfaceMode !== 'pane') return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'p' && bridge.canPopOut()) {
      e.preventDefault();
      void handlePopOutWindow();
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'e') {
      const tab = getActiveTab();
      if (tab && bridge.isConnected()) {
        e.preventDefault();
        void revealInExplorerWithToast(tab.path, tab.name);
      }
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 'b') {
      e.preventDefault();
      sidebarOpen = !sidebarOpen;
      renderSidebar();
    } else if (k === 'f' && activeFocusFind) {
      e.preventDefault();
      activeFocusFind();
    } else if (k === 'w' && activeTabId) {
      e.preventDefault();
      closeTab(activeTabId);
    } else if (k === 'r') {
      const tab = getActiveTab();
      if (tab) {
        e.preventDefault();
        void openConversationFile(tab.path, { forceReload: true, manualRefresh: true });
      }
    }
  });
}

// ---------- Bootstrap ----------

async function loadSidecarInitialView(): Promise<void> {
  surfaceMode = 'pane';
  ensurePaneDom();
  const convId = bridge.getConversationId();
  if (convId !== currentConvId) {
    resetConversationState(convId);
  }
  startPaneBackgroundLoops();

  const params = parseNormalizedSearchParams();
  const requestedFile = params.get('file')?.trim() || '';
  lastLoadedUrlFile = requestedFile || null;
  const requestedMode = params.get('mode')?.trim() as 'auto' | 'rendered' | 'source' | 'hex' | undefined;
  const requestedSheet = params.get('sheet')?.trim() || undefined;

  if (!convId) {
    await renderAll();
    return;
  }

  try {
    if (requestedFile) {
      loadingMessage = `正在打开 ${requestedFile.split(/[\\/]/).pop() || requestedFile}...`;
      await renderViewport();
      const res = await bridge.callTool<{
        conversationId?: string;
        file?: FilePreviewPayload;
        generatedFiles?: GeneratedFileRecord[];
      }>('app_inspect_file', {
        filePath: requestedFile,
        mode: requestedMode || 'auto',
        sheet: requestedSheet,
      });
      loadingMessage = null;
      if (Array.isArray(res.generatedFiles)) {
        generatedFiles = res.generatedFiles;
        syncLastKnownTopKey(generatedFiles);
      }
      if (res.file) {
        const lineParam = Number(params.get('line'));
        const pageParam = Number(params.get('page'));
        if (Number.isFinite(lineParam) && lineParam > 0) res.file.initialLine = lineParam;
        if (Number.isFinite(pageParam) && pageParam > 0) res.file.initialPage = pageParam;
        upsertTabFromPayload(res.file);
        if (window.innerWidth < 960) sidebarOpen = false;
      }
      await renderAll();
      return;
    }

    // No ?file= parameter -> load this conversation's file list,
    // and seamlessly resume the last file & page viewed in a recently closed standalone window!
    const poll = await bridge.callTool<{
      conversationId?: string | null;
      generatedFiles?: GeneratedFileRecord[];
      standaloneState?: {
        active: boolean;
        filePath?: string;
        page?: number;
        closedAt?: number;
      } | null;
      preferences?: Partial<FilePreviewPreferences> | null;
    }>('app_poll_updates', { surface: 'pane' });
    applyIncomingPreferences(poll.preferences);
    generatedFiles = Array.isArray(poll.generatedFiles) ? poll.generatedFiles : [];
    syncLastKnownTopKey(generatedFiles);

    const st = poll.standaloneState;
    if (
      !bridge.isStandaloneWindow() &&
      st &&
      !st.active &&
      st.filePath &&
      generatedFiles.some((f) => f.path.toLowerCase() === st.filePath!.toLowerCase())
    ) {
      lastSyncedStandaloneClosedAt = st.closedAt || Date.now();
      await openConversationFile(st.filePath, { forceReload: true, page: st.page });
      if (window.innerWidth < 960) sidebarOpen = false;
      showToast(`已续读上次独立窗口文档：${st.filePath.split(/[\\/]/).pop()}`);
      return;
    }

    await renderAll();
  } catch (err) {
    loadingMessage = null;
    showToast(err instanceof Error ? err.message : '无法预览该文件');
    await renderAll();
  }
}

async function bootstrap(): Promise<void> {
  let receivedInitialResult = false;

  const { connected, mode } = await bridge.connect({
    onToolInput: (args) => {
      if (Array.isArray(args.paths) && !('line' in args) && !('page' in args) && !('sheet' in args)) {
        return;
      }
      if (typeof args.path === 'string' && args.path.trim() && surfaceMode === 'pane') {
        loadingMessage = `正在打开 ${args.path}...`;
        void renderViewport();
      }
    },
    onToolResult: (sc) => {
      receivedInitialResult = true;
      handleToolResult(sc);
    },
    onToolCancelled: () => {
      loadingMessage = null;
      if (surfaceMode === 'pane') void renderAll();
    },
    onContextChanged: () => {
      // Theme variables applied automatically by McpAppBridge
    },
  });

  if (mode === 'sidecar') {
    await loadSidecarInitialView();
    // Handle dynamic sidecar URL changes if host navigates via pushState/popstate/hashchange
    window.addEventListener('popstate', () => void loadSidecarInitialView());
    window.addEventListener('hashchange', () => void loadSidecarInitialView());
    return;
  }

  if (connected) {
    window.setTimeout(async () => {
      if (receivedInitialResult || surfaceMode !== 'unknown') return;
      try {
        const res = await bridge.callTool<{
          conversationId?: string | null;
          generatedFiles?: GeneratedFileRecord[];
          preferences?: Partial<FilePreviewPreferences> | null;
        }>('app_poll_updates', { surface: 'pane' });
        handleToolResult({
          surface: 'pane',
          action: res.conversationId ? 'home' : 'unbound',
          conversationId: res.conversationId ?? null,
          generatedFiles: res.generatedFiles ?? [],
          preferences: res.preferences ?? null,
        });
      } catch {
        surfaceMode = 'pane';
        ensurePaneDom();
        await renderAll();
      }
    }, 280);
  } else {
    surfaceMode = 'pane';
    ensurePaneDom();
    await renderAll();
  }
}

void bootstrap();
