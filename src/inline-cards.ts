import type { FileKind, FilePreviewPayload } from '../server/types.js';
import type { McpAppBridge } from './mcp-bridge.js';
import { mountFileTab, type RenderableTab } from './renderers/dispatch.js';
import { escapeHtml, formatBytes, iconForKind, KIND_COLOR, KIND_LABEL } from './utils.js';

export interface InlineCardItem {
  path: string;
  fileUrl: string;
  name: string;
  dir: string;
  ext: string;
  kind: FileKind;
  language?: string;
  size: number;
  mtimeMs: number;
  exists: boolean;
}

export function mountInlineCardsSurface(
  rootEl: HTMLElement,
  bridge: McpAppBridge,
  data: {
    title: string;
    cards: InlineCardItem[];
    autoExpandFirst?: boolean;
  },
  showToast: (msg: string) => void,
): { update: (next: { title: string; cards: InlineCardItem[]; autoExpandFirst?: boolean }) => void } {
  document.documentElement.classList.add('fp-inline-mode');
  document.body.classList.add('fp-inline-mode');

  let cards = data.cards;
  let title = data.title;
  let activePath: string | null = null;
  let activeTab: RenderableTab | null = null;
  let tallDrawer = false;
  let wordWrap = true;
  let fontSize = 12.5;
  let cleanup: (() => void) | null = null;
  const tabCache = new Map<string, RenderableTab>();

  rootEl.innerHTML = `
    <div class="fp-inline-shell">
      <div class="fp-inline-header">
        <span class="fp-inline-title">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="var(--fp-accent)" stroke-width="1.6"><rect x="1.8" y="2" width="12.4" height="12" rx="2.2"/><path d="M6 2v12"/></svg>
          <span id="fp-inline-title-text"></span>
        </span>
        <span style="font-size:11px;color:var(--fp-text-muted)" id="fp-inline-hint">点击任意文件即时展开预览</span>
      </div>
      <div class="fp-inline-cards-grid" id="fp-inline-grid"></div>
      <div class="fp-inline-drawer" id="fp-inline-drawer" style="display:none">
        <div class="fp-inline-drawer-bar">
          <span class="fp-badge" id="fp-drawer-badge"></span>
          <span class="fp-inline-drawer-name" id="fp-drawer-name"></span>
          <button class="fp-icon-btn" id="fp-drawer-tall" title="切换预览高度">放大</button>
          <button class="fp-icon-btn" id="fp-drawer-reveal" title="在文件资源管理器中显示该文件">定位</button>
          <button class="fp-icon-btn" id="fp-drawer-pane" title="发送到右侧侧边大窗口">侧边大窗</button>
          <button class="fp-icon-btn" id="fp-drawer-ask" style="display:none" title="向 AI 询问当前文件">问 AI</button>
          <button class="fp-icon-btn" id="fp-drawer-close" title="收起预览">收起</button>
        </div>
        <div class="fp-subbar" id="fp-drawer-subbar" style="display:none"></div>
        <div id="fp-drawer-host" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden"></div>
      </div>
    </div>
    <div class="fp-toast" id="fp-inline-toast"></div>
  `;

  const elTitle = rootEl.querySelector<HTMLElement>('#fp-inline-title-text')!;
  const elGrid = rootEl.querySelector<HTMLElement>('#fp-inline-grid')!;
  const elDrawer = rootEl.querySelector<HTMLElement>('#fp-inline-drawer')!;
  const elBadge = rootEl.querySelector<HTMLElement>('#fp-drawer-badge')!;
  const elName = rootEl.querySelector<HTMLElement>('#fp-drawer-name')!;
  const elBtnTall = rootEl.querySelector<HTMLButtonElement>('#fp-drawer-tall')!;
  const elBtnReveal = rootEl.querySelector<HTMLButtonElement>('#fp-drawer-reveal')!;
  const elBtnPane = rootEl.querySelector<HTMLButtonElement>('#fp-drawer-pane')!;
  const elBtnAsk = rootEl.querySelector<HTMLButtonElement>('#fp-drawer-ask')!;
  const elBtnClose = rootEl.querySelector<HTMLButtonElement>('#fp-drawer-close')!;
  const elSubbar = rootEl.querySelector<HTMLElement>('#fp-drawer-subbar')!;
  const elHost = rootEl.querySelector<HTMLElement>('#fp-drawer-host')!;
  const elLocalToast = rootEl.querySelector<HTMLElement>('#fp-inline-toast')!;

  let localToastTimer: number | null = null;
  const toast = (msg: string) => {
    elLocalToast.textContent = msg;
    elLocalToast.classList.add('show');
    if (localToastTimer) window.clearTimeout(localToastTimer);
    localToastTimer = window.setTimeout(() => elLocalToast.classList.remove('show'), 2200);
    showToast(msg);
  };

  if (bridge.canSendMessage()) {
    elBtnAsk.style.display = 'inline-flex';
  }

  const disposeView = () => {
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // ignore
      }
      cleanup = null;
    }
  };

  const renderGrid = () => {
    elTitle.textContent = title;
    elGrid.innerHTML = '';

    for (const card of cards) {
      const isAct = card.path === activePath;
      const btn = document.createElement('button');
      btn.className = `fp-file-card-chip ${isAct ? 'active' : ''} ${card.exists ? '' : 'missing'}`;
      btn.title = card.path;
      btn.innerHTML = `
        <span class="fp-file-row-icon" style="width:18px;height:18px">${iconForKind(card.kind)}</span>
        <div class="fp-chip-meta">
          <div class="fp-chip-name">${escapeHtml(card.name)}</div>
          <div class="fp-chip-sub">
            <span style="color:${KIND_COLOR[card.kind] || 'var(--fp-text-muted)'};font-weight:600">${KIND_LABEL[card.kind] || card.kind}</span>
            <span>${card.exists ? formatBytes(card.size) : '文件不存在'}</span>
          </div>
        </div>
        <span class="fp-chip-cta">${isAct ? '预览中' : '预览'}</span>
      `;
      if (card.exists) {
        btn.onclick = () => {
          if (activePath === card.path) {
            // Clicking active card collapses drawer cleanly
            activePath = null;
            activeTab = null;
            disposeView();
            elDrawer.style.display = 'none';
            renderGrid();
          } else {
            void openCard(card);
          }
        };
      }
      elGrid.appendChild(btn);
    }
  };

  const renderDrawerContent = async () => {
    disposeView();
    if (!activeTab) {
      elDrawer.style.display = 'none';
      return;
    }

    elDrawer.style.display = 'flex';
    elDrawer.classList.toggle('tall', tallDrawer);
    elBtnTall.textContent = tallDrawer ? '紧凑' : '放大';

    const t = activeTab;
    elBadge.textContent = KIND_LABEL[t.kind] || t.kind;
    elBadge.style.color = KIND_COLOR[t.kind] || 'var(--fp-text-secondary)';
    elName.textContent = t.name;
    elName.title = t.path;

    try {
      const res = await mountFileTab(t, {
        bridge,
        contentHost: elHost,
        subbar: elSubbar,
        wordWrap,
        fontSize,
        isStillActive: () => activeTab?.id === t.id,
        onRerender: () => void renderDrawerContent(),
        onToggleWrap: () => {
          wordWrap = !wordWrap;
          void renderDrawerContent();
        },
        onFontSizeChange: (sz) => {
          fontSize = sz;
          void renderDrawerContent();
        },
        onToast: toast,
      });
      cleanup = res.cleanup ?? null;
    } catch (err) {
      elSubbar.style.display = 'none';
      elHost.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  const openCard = async (card: InlineCardItem) => {
    activePath = card.path;
    renderGrid();

    const cached = tabCache.get(card.path);
    if (cached) {
      activeTab = cached;
      await renderDrawerContent();
      return;
    }

    elDrawer.style.display = 'flex';
    elDrawer.classList.toggle('tall', tallDrawer);
    elBadge.textContent = KIND_LABEL[card.kind] || card.kind;
    elName.textContent = card.name;
    elSubbar.style.display = 'none';
    elHost.innerHTML = `<div class="fp-center-state">正在加载 ${escapeHtml(card.name)}...</div>`;

    try {
      const res = await bridge.callTool<{ file?: FilePreviewPayload }>('app_inspect_file', {
        filePath: card.path,
      });
      if (activePath !== card.path || !res.file) return;
      const tab: RenderableTab = {
        id: `inline-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        path: res.file.path,
        name: res.file.name,
        kind: res.file.kind,
        payload: res.file,
        mdMode: 'rendered',
        treeMode: 'tree',
        htmlMode: 'rendered',
        svgSource: false,
        forceHex: false,
        showToc: false,
      };
      tabCache.set(card.path, tab);
      activeTab = tab;
      await renderDrawerContent();
    } catch (err) {
      elHost.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  elBtnTall.onclick = () => {
    tallDrawer = !tallDrawer;
    elDrawer.classList.toggle('tall', tallDrawer);
    elBtnTall.textContent = tallDrawer ? '紧凑' : '放大';
  };

  elBtnClose.onclick = () => {
    activePath = null;
    activeTab = null;
    disposeView();
    elDrawer.style.display = 'none';
    renderGrid();
  };

  elBtnReveal.onclick = async () => {
    if (!activeTab) return;
    const ok = await bridge.revealInFileManager(activeTab.path);
    toast(ok ? `已在文件资源管理器中定位 ${activeTab.name}` : '无法在文件资源管理器中显示该文件');
  };

  elBtnPane.onclick = async () => {
    if (!activeTab) return;
    try {
      const res = await bridge.callTool<{ paneAlive?: boolean }>('app_push_to_pane', {
        filePath: activeTab.path,
      });
      if (res.paneAlive) {
        toast('已同步到右侧侧边窗口');
      } else if (bridge.canSendMessage()) {
        await bridge.sendMessage(`请在右侧预览窗口打开：\`${activeTab.path}\``);
        toast('正在右侧打开侧边预览窗口...');
      } else {
        const ok = await bridge.openInNativeEditor(activeTab.payload.fileUrl);
        toast(ok ? '已在右侧打开' : '请点击右上角 + 打开「文件预览」侧边栏');
      }
    } catch {
      toast('同步到右侧窗口失败');
    }
  };

  elBtnAsk.onclick = async () => {
    if (!activeTab || !bridge.canSendMessage()) return;
    const sel = window.getSelection()?.toString().trim().slice(0, 1800) ?? '';
    const prompt = sel
      ? `请帮我解读 \`${activeTab.path}\` 中我选中的内容：\n\n\`\`\`\n${sel}\n\`\`\``
      : `请总结并分析文件 \`${activeTab.path}\` 的核心内容。`;
    await bridge.sendMessage(prompt);
    toast('已发送到对话');
  };

  renderGrid();
  if (data.autoExpandFirst && cards.length > 0 && cards[0].exists) {
    void openCard(cards[0]);
  }

  return {
    update(next) {
      title = next.title;
      cards = next.cards;
      renderGrid();
      if (next.autoExpandFirst && cards.length > 0 && cards[0].exists) {
        void openCard(cards[0]);
      }
    },
  };
}
