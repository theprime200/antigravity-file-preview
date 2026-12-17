import type {
  SideQaMessage,
  SideQaModelTier,
  SideQaProviderKind,
  SideQaPublicConfig,
  SideQaState,
} from '../server/side-qa.js';
import type { McpAppBridge } from './mcp-bridge.js';
import type { RenderableTab } from './renderers/dispatch.js';
import { renderMarkdownContent } from './renderers/markdown.js';
import type { SelectionCapture } from './selection-ask.js';
import { copyToClipboard, escapeHtml } from './utils.js';

export interface SideQaPanelOptions {
  viewportEl: HTMLElement;
  bridge: McpAppBridge;
  getActiveTab: () => RenderableTab | null;
  onToast: (msg: string) => void;
  onStateChange?: (meta: { open: boolean; pending: boolean; count: number }) => void;
}

export interface SideQaPanelController {
  isOpen: () => boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  attachCapture: (capture: SelectionCapture, autoFocus?: boolean) => void;
  onConversationChanged: () => void;
  destroy: () => void;
}

export function createSideQaPanel(options: SideQaPanelOptions): SideQaPanelController {
  const { viewportEl, bridge, getActiveTab, onToast, onStateChange } = options;

  let open = false;
  let dockMode: 'bottom' | 'right' = window.innerWidth >= 1020 ? 'right' : 'bottom';
  let drawerHeight = Math.min(340, Math.max(230, Math.round(window.innerHeight * 0.4)));
  let drawerWidth = Math.min(400, Math.max(300, Math.round(window.innerWidth * 0.38)));
  let state: SideQaState = {
    mainConversationId: '',
    qaConversationId: null,
    model: 'flash',
    provider: 'antigravity',
    messages: [],
    updatedAt: 0,
  };
  let providerCfg: SideQaPublicConfig = {
    provider: 'antigravity',
    baseUrl: '',
    modelName: '',
    hasApiKey: false,
  };
  let settingsOpen = false;
  let pendingCapture: (SelectionCapture & { filePath?: string; fileName?: string; attachImage: boolean }) | null = null;
  let sending = false;
  let pollTimer: number | null = null;
  let destroyed = false;
  let lastRenderedSig = '';

  const root = document.createElement('section');
  root.className = `fp-qa-drawer collapsed dock-${dockMode}`;
  if (dockMode === 'right') root.style.width = `${drawerWidth}px`;
  else root.style.height = `${drawerHeight}px`;
  root.innerHTML = `
    <div class="fp-qa-resizer" id="fp-qa-resizer" title="拖动调整问答面板大小"></div>
    <div class="fp-qa-header">
      <div class="fp-qa-title-group">
        <span class="fp-qa-title">✨ 侧边问答</span>
        <span class="fp-qa-scope-tag" id="fp-qa-scope-tag" title="临时问答：关闭侧边栏或关闭窗口后自动清空全部内容，不进项目列表">关闭自动清空</span>
      </div>
      <div class="fp-qa-head-actions">
        <div class="fp-seg fp-qa-model-seg" id="fp-qa-model-seg" title="选择 Antigravity 问答模型档位">
          <button type="button" data-model="flash_lite">极速</button>
          <button type="button" data-model="flash" class="active">Flash</button>
          <button type="button" data-model="pro">Pro</button>
        </div>
        <button type="button" class="fp-icon-btn" id="fp-qa-settings-btn" title="配置侧边问答引擎（可切换纯内存直连 API / 本地 Ollama 实现完全零痕迹）">⚙</button>
        <button type="button" class="fp-icon-btn" id="fp-qa-dock" title="切换右侧分栏 / 底部抽屉布局">◫</button>
        <button type="button" class="fp-icon-btn" id="fp-qa-reset" title="立即清空侧边问答内容">清空</button>
        <button type="button" class="fp-icon-btn" id="fp-qa-close" title="关闭并自动清空侧边聊天内容">×</button>
      </div>
    </div>
    <div class="fp-qa-settings" id="fp-qa-settings" style="display:none">
      <div class="fp-qa-set-row">
        <label>问答引擎</label>
        <select id="fp-qa-set-provider">
          <option value="antigravity">Antigravity 隐身免配置（隐藏且关闭即删）</option>
          <option value="openai_compat">直连 OpenAI 兼容 / 本地 Ollama</option>
          <option value="gemini">直连 Gemini API</option>
        </select>
      </div>
      <div class="fp-qa-set-direct" id="fp-qa-set-direct" style="display:none">
        <div class="fp-qa-set-row">
          <label>接口地址</label>
          <input id="fp-qa-set-url" type="text" placeholder="如 http://127.0.0.1:11434/v1 或 https://api.deepseek.com/v1" />
        </div>
        <div class="fp-qa-set-row">
          <label>模型名称</label>
          <input id="fp-qa-set-model" type="text" placeholder="如 gemini-2.5-flash / deepseek-chat / qwen2.5:7b" />
        </div>
        <div class="fp-qa-set-row">
          <label>API Key</label>
          <input id="fp-qa-set-key" type="password" placeholder="本地 Ollama 可留空；留空则保持已保存 Key 不变" />
        </div>
      </div>
      <div class="fp-qa-set-foot">
        <span class="fp-qa-set-tip" id="fp-qa-set-tip">直连引擎纯内存运行，完全不会在左侧任何列表留下会话记录。</span>
        <button type="button" class="fp-icon-btn primary" id="fp-qa-set-save" style="height:24px">保存设置</button>
      </div>
    </div>
    <div class="fp-qa-messages" id="fp-qa-messages"></div>
    <div class="fp-qa-composer">
      <div class="fp-qa-attach" id="fp-qa-attach" style="display:none"></div>
      <div class="fp-qa-chips" id="fp-qa-chips" style="display:none">
        <button type="button" class="fp-ask-chip" data-q="请通俗详细地解释这部分内容的核心含义与原理。">解释原理</button>
        <button type="button" class="fp-ask-chip" data-q="请仔细核对这部分的参数、公式或表述是否存在错误或遗漏。">核对找错</button>
        <button type="button" class="fp-ask-chip" data-q="请提炼这部分内容的关键要点并结构化总结。">提炼要点</button>
        <button type="button" class="fp-ask-chip" data-q="请将这部分内容翻译成准确流畅的中文并解释术语。">翻译解读</button>
      </div>
      <div class="fp-qa-input-row">
        <textarea
          id="fp-qa-input"
          class="fp-qa-input"
          rows="2"
          placeholder="针对划选/框选内容或当前文件提问…（Enter 在侧边栏直接作答，Shift+Enter 换行）"
        ></textarea>
        <button type="button" class="fp-icon-btn primary fp-qa-send-btn" id="fp-qa-send">发送</button>
      </div>
    </div>
  `;

  viewportEl.appendChild(root);

  const elResizer = root.querySelector<HTMLElement>('#fp-qa-resizer')!;
  const elScopeTag = root.querySelector<HTMLElement>('#fp-qa-scope-tag')!;
  const elModelSeg = root.querySelector<HTMLElement>('#fp-qa-model-seg')!;
  const elSettingsBtn = root.querySelector<HTMLButtonElement>('#fp-qa-settings-btn')!;
  const elSettingsBox = root.querySelector<HTMLElement>('#fp-qa-settings')!;
  const elSetProvider = root.querySelector<HTMLSelectElement>('#fp-qa-set-provider')!;
  const elSetDirect = root.querySelector<HTMLElement>('#fp-qa-set-direct')!;
  const elSetUrl = root.querySelector<HTMLInputElement>('#fp-qa-set-url')!;
  const elSetModel = root.querySelector<HTMLInputElement>('#fp-qa-set-model')!;
  const elSetKey = root.querySelector<HTMLInputElement>('#fp-qa-set-key')!;
  const elSetTip = root.querySelector<HTMLElement>('#fp-qa-set-tip')!;
  const elSetSave = root.querySelector<HTMLButtonElement>('#fp-qa-set-save')!;
  const elDockBtn = root.querySelector<HTMLButtonElement>('#fp-qa-dock')!;
  const elResetBtn = root.querySelector<HTMLButtonElement>('#fp-qa-reset')!;
  const elCloseBtn = root.querySelector<HTMLButtonElement>('#fp-qa-close')!;
  const elMessages = root.querySelector<HTMLElement>('#fp-qa-messages')!;
  const elAttach = root.querySelector<HTMLElement>('#fp-qa-attach')!;
  const elChips = root.querySelector<HTMLElement>('#fp-qa-chips')!;
  const elInput = root.querySelector<HTMLTextAreaElement>('#fp-qa-input')!;
  const elSendBtn = root.querySelector<HTMLButtonElement>('#fp-qa-send')!;

  const hasPendingReply = () =>
    state.messages.some((m) => m.role === 'assistant' && m.status === 'pending');

  const emitMeta = () => {
    onStateChange?.({
      open,
      pending: hasPendingReply() || sending,
      count: state.messages.filter((m) => m.role === 'assistant').length,
    });
  };

  const stopPolling = () => {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const syncStateFromServer = async () => {
    if (destroyed || !bridge.canCallServerTools() || !bridge.getConversationId()) return;
    try {
      const next = await bridge.getSideQaState<SideQaState>();
      if (destroyed) return;
      if (next && Array.isArray(next.messages)) {
        state = next;
        renderModelSeg();
        renderMessages();
        emitMeta();
        if (!hasPendingReply()) {
          stopPolling();
        }
      }
    } catch {
      // ignore transient poll error
    }
  };

  const ensurePolling = () => {
    if (pollTimer || destroyed) return;
    pollTimer = window.setInterval(() => {
      if (!hasPendingReply()) {
        stopPolling();
        return;
      }
      void syncStateFromServer();
    }, 800);
  };

  const renderModelSeg = () => {
    elModelSeg.querySelectorAll<HTMLButtonElement>('button[data-model]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.model === state.model);
    });
  };

  const renderAttachment = () => {
    if (!pendingCapture) {
      elAttach.style.display = 'none';
      elAttach.innerHTML = '';
      elChips.style.display = 'none';
      return;
    }
    const c = pendingCapture;
    const loc = c.locationLabel
      ? `${c.fileName || '当前文件'} · ${c.locationLabel}`
      : c.fileName || '当前文件';

    elAttach.style.display = 'flex';
    elAttach.innerHTML = `
      ${c.imageDataUrl ? `<img class="fp-qa-attach-thumb" src="${c.imageDataUrl}" alt="选区截图" />` : ''}
      <div class="fp-qa-attach-body">
        <div class="fp-qa-attach-top">
          <span class="fp-qa-attach-loc">${c.kind === 'region' ? '✂ 框选区域' : '❝ 划选文字'} · ${escapeHtml(loc)}</span>
          <div style="display:inline-flex;align-items:center;gap:4px">
            <button type="button" class="fp-qa-mini-btn" id="fp-qa-copy-native" title="复制选区引用（含框选截图路径），可直接粘贴到 Antigravity 原生「+ 侧边提问」标签页">📋 复制给原生侧边提问</button>
            <button type="button" class="fp-qa-attach-clear" title="移除选中引用">×</button>
          </div>
        </div>
        ${
          c.text.trim()
            ? `<div class="fp-qa-attach-quote">${escapeHtml(c.text.trim().slice(0, 260))}${c.text.trim().length > 260 ? '…' : ''}</div>`
            : ''
        }
        ${
          c.imageDataUrl
            ? `<label class="fp-qa-attach-check"><input type="checkbox" ${c.attachImage ? 'checked' : ''} /><span>附带高清截图（${c.imageWidth ?? ''}×${c.imageHeight ?? ''}，AI 可直接看图）</span></label>`
            : ''
        }
      </div>
    `;
    elAttach.querySelector<HTMLButtonElement>('.fp-qa-attach-clear')!.onclick = () => {
      pendingCapture = null;
      renderAttachment();
    };
    const copyNativeBtn = elAttach.querySelector<HTMLButtonElement>('#fp-qa-copy-native');
    if (copyNativeBtn) {
      copyNativeBtn.onclick = async () => {
        if (!pendingCapture) return;
        const cap = pendingCapture;
        const tab = getActiveTab();
        const filePath = cap.filePath || tab?.path || '';
        const locPart = cap.locationLabel ? `（${cap.locationLabel}）` : '';
        let snipPath = '';
        if (cap.imageDataUrl && cap.attachImage && filePath && bridge.canCallServerTools()) {
          try {
            copyNativeBtn.disabled = true;
            copyNativeBtn.textContent = '保存截图中...';
            const saved = await bridge.saveVisualSnip(filePath, cap.imageDataUrl, cap.page);
            if (saved?.snipPath) snipPath = saved.snipPath;
          } catch {
            // fallback to text-only copy
          } finally {
            copyNativeBtn.disabled = false;
            copyNativeBtn.textContent = '📋 复制给原生侧边提问';
          }
        }
        const parts: string[] = [];
        parts.push(`针对文件 \`${filePath}\`${locPart} 中的框选/选中内容提问：`);
        if (snipPath) {
          parts.push(`选区高清截图：\`${snipPath}\`（请先调用 read_file 查看该选区画面）`);
        }
        if (cap.text.trim()) {
          parts.push(`摘录内容：\n\`\`\`\n${cap.text.trim()}\n\`\`\``);
        }
        parts.push(`我的问题：${elInput.value.trim()}`);
        await copyToClipboard(parts.join('\n\n'));
        onToast(
          snipPath
            ? '已保存选区截图并复制引用，切到右侧「+ 侧边提问」粘贴即可！'
            : '已复制选区引用，切到右侧「+ 侧边提问」粘贴即可！',
        );
      };
    }
    const cb = elAttach.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (cb) {
      cb.onchange = () => {
        if (pendingCapture) pendingCapture.attachImage = cb.checked;
      };
    }
    elChips.style.display = 'flex';
  };

  const renderMessages = (forceScroll = false) => {
    const sig = state.messages
      .map((m) => `${m.id}:${m.status}:${m.statusDetail || ''}:${m.text.length}:${m.error || ''}`)
      .join('|');
    if (sig === lastRenderedSig && !forceScroll) return;
    const wasNearBottom =
      elMessages.scrollHeight - elMessages.scrollTop - elMessages.clientHeight < 64;
    lastRenderedSig = sig;

    if (state.messages.length === 0) {
      elMessages.innerHTML = `
        <div class="fp-qa-empty">
          <div class="fp-qa-empty-title">在侧边栏直接针对文档提问</div>
          <div class="fp-qa-empty-sub">
            鼠标直接划选文字，或点击顶部 <strong>✂ 框选</strong>（<code>Alt+S</code>）拉取图表、公式与表格，AI 将在此独立作答，不会打扰左侧主对话。
          </div>
        </div>
      `;
      return;
    }

    elMessages.innerHTML = '';
    state.messages.forEach((msg, msgIdx) => {
      const wrap = document.createElement('div');
      wrap.className = `fp-qa-msg ${msg.role}`;

      if (msg.role === 'user') {
        const loc = msg.locationLabel
          ? `${msg.fileName || '文件'} · ${msg.locationLabel}`
          : msg.fileName || '';
        wrap.innerHTML = `
          ${loc ? `<div class="fp-qa-msg-meta">${escapeHtml(loc)}</div>` : ''}
          ${msg.snipThumb ? `<img class="fp-qa-msg-thumb" src="${msg.snipThumb}" alt="框选截图" />` : ''}
          ${msg.quote ? `<div class="fp-qa-msg-quote">${escapeHtml(msg.quote.slice(0, 220))}${msg.quote.length > 220 ? '…' : ''}</div>` : ''}
          <div class="fp-qa-msg-text">${escapeHtml(msg.text)}</div>
        `;
      } else {
        if (msg.status === 'pending') {
          const thinkingRow = document.createElement('div');
          thinkingRow.className = 'fp-qa-thinking';

          const mainPart = document.createElement('div');
          mainPart.className = 'fp-qa-thinking-main';
          const spinner = document.createElement('span');
          spinner.className = 'fp-qa-spinner';
          const statusSpan = document.createElement('span');
          statusSpan.textContent = msg.statusDetail || '正在思考中...';
          mainPart.append(spinner, statusSpan);

          const stopBtn = document.createElement('button');
          stopBtn.type = 'button';
          stopBtn.className = 'fp-qa-mini-btn fp-qa-stop-btn';
          stopBtn.title = '立即停止本次侧边问答（保留已有问答记录）';
          stopBtn.textContent = '■ 停止';
          stopBtn.onclick = () => {
            if (stopBtn.disabled) return;
            stopBtn.disabled = true;
            stopBtn.textContent = '停止中…';
            void cancelPendingQuestion();
          };

          thinkingRow.append(mainPart, stopBtn);
          wrap.appendChild(thinkingRow);
        } else if (msg.status === 'error') {
          const errDiv = document.createElement('div');
          errDiv.className = 'fp-qa-error';
          errDiv.textContent = msg.error || '回答失败，请稍后重试';
          wrap.appendChild(errDiv);

          const foot = document.createElement('div');
          foot.className = 'fp-qa-msg-actions';
          const prevUser = msgIdx > 0 && state.messages[msgIdx - 1]?.role === 'user'
            ? state.messages[msgIdx - 1]
            : null;
          if (prevUser) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'fp-qa-mini-btn';
            retryBtn.textContent = '↻ 重试本题';
            retryBtn.onclick = () => {
              void retryUserMessage(prevUser);
            };
            foot.appendChild(retryBtn);
          }
          const newTopicBtn = document.createElement('button');
          newTopicBtn.type = 'button';
          newTopicBtn.className = 'fp-qa-mini-btn';
          newTopicBtn.textContent = '开启新话题';
          newTopicBtn.onclick = () => elResetBtn.click();
          foot.appendChild(newTopicBtn);
          wrap.appendChild(foot);
        } else {
          const rendered = renderMarkdownContent(msg.text || '').html;
          const body = document.createElement('div');
          body.className = 'fp-prose fp-qa-prose';
          body.innerHTML = rendered;
          body.addEventListener('click', (e) => {
            const a = (e.target as HTMLElement).closest('a');
            if (!a) return;
            const href = a.getAttribute('href') || '';
            if (/^https?:\/\//i.test(href)) {
              e.preventDefault();
              void bridge.openExternalLink(href);
            }
          });
          wrap.appendChild(body);

          const foot = document.createElement('div');
          foot.className = 'fp-qa-msg-actions';
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'fp-qa-mini-btn';
          copyBtn.textContent = '复制回答';
          copyBtn.onclick = async () => {
            await copyToClipboard(msg.text);
            onToast('已复制侧边回答');
          };
          foot.appendChild(copyBtn);

          const buildCitedText = (instruction?: string) => {
            const tab = getActiveTab();
            const header = tab
              ? `【来自侧边预览问答 · ${tab.name}】`
              : '【来自侧边预览问答】';
            const excerpt = msg.text.trim().slice(0, 2200);
            const quoted = excerpt
              .split('\n')
              .map((l) => `> ${l}`)
              .join('\n');
            const tail = instruction?.trim() ? `\n\n${instruction.trim()}` : '';
            return `${header}\n${quoted}${tail}`;
          };

          const copyQuoteBtn = document.createElement('button');
          copyQuoteBtn.type = 'button';
          copyQuoteBtn.className = 'fp-qa-mini-btn';
          copyQuoteBtn.title = '复制带文件来源的引用块，可在左侧主对话输入框按 Ctrl+V 粘贴后自行编辑';
          copyQuoteBtn.textContent = '📋 复制引用';
          copyQuoteBtn.onclick = async () => {
            await copyToClipboard(buildCitedText());
            onToast('已复制引用块，在左侧主对话按 Ctrl+V 即可粘贴');
          };
          foot.appendChild(copyQuoteBtn);

          let sendRow: HTMLElement | null = null;
          if (bridge.canSendMessage()) {
            const sendMainBtn = document.createElement('button');
            sendMainBtn.type = 'button';
            sendMainBtn.className = 'fp-qa-mini-btn';
            sendMainBtn.title = '直接将这条侧边问答结论与你的后续要求发送到左侧主对话继续处理';
            sendMainBtn.textContent = '📨 发到主对话';
            sendMainBtn.onclick = () => {
              if (!sendRow) return;
              const willShow = sendRow.style.display === 'none';
              sendRow.style.display = willShow ? 'flex' : 'none';
              if (willShow) {
                const inp = sendRow.querySelector<HTMLInputElement>('input');
                inp?.focus();
                inp?.select();
              }
            };
            foot.appendChild(sendMainBtn);

            sendRow = document.createElement('div');
            sendRow.className = 'fp-qa-send-main-row';
            sendRow.style.display = 'none';
            const noteInput = document.createElement('input');
            noteInput.type = 'text';
            noteInput.className = 'fp-qa-send-main-input';
            noteInput.value = '请参考这条侧边问答的分析结论继续处理。';
            noteInput.placeholder = '输入给左侧主对话的后续指令…';

            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'fp-qa-mini-btn primary';
            confirmBtn.textContent = '确认发送';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'fp-qa-mini-btn';
            cancelBtn.textContent = '取消';
            cancelBtn.onclick = () => {
              if (sendRow) sendRow.style.display = 'none';
            };

            const doSendMain = async () => {
              if (confirmBtn.disabled) return;
              confirmBtn.disabled = true;
              confirmBtn.textContent = '发送中…';
              try {
                await bridge.sendMessage(buildCitedText(noteInput.value));
                if (sendRow) sendRow.style.display = 'none';
                onToast('已直接发送到左侧主对话');
              } catch (err) {
                onToast(`发送到主对话失败：${err instanceof Error ? err.message : String(err)}`);
              } finally {
                confirmBtn.disabled = false;
                confirmBtn.textContent = '确认发送';
              }
            };

            confirmBtn.onclick = () => void doSendMain();
            noteInput.addEventListener('keydown', (e) => {
              if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                void doSendMain();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                if (sendRow) sendRow.style.display = 'none';
              }
            });

            sendRow.append(noteInput, confirmBtn, cancelBtn);
          }

          wrap.appendChild(foot);
          if (sendRow) wrap.appendChild(sendRow);
        }
      }

      elMessages.appendChild(wrap);
    });

    if (forceScroll || wasNearBottom) {
      requestAnimationFrame(() => {
        elMessages.scrollTop = elMessages.scrollHeight;
      });
    }
  };

  const cancelPendingQuestion = async () => {
    if (destroyed) return;
    if (!bridge.canCallServerTools() || !bridge.getConversationId()) return;
    stopPolling();
    try {
      const nextState = await bridge.cancelSideQa<SideQaState>();
      if (destroyed) return;
      state = nextState;
      lastRenderedSig = '';
      renderMessages();
      emitMeta();
      onToast('已停止本次侧边问答');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '停止失败');
    }
  };

  const retryUserMessage = async (prevUser: SideQaMessage) => {
    if (sending || destroyed) return;
    if (!bridge.canCallServerTools() || !bridge.getConversationId()) return;
    sending = true;
    elSendBtn.disabled = true;
    elSendBtn.textContent = '重试中';
    emitMeta();
    try {
      const nextState = await bridge.askSideQa<SideQaState>({
        question: prevUser.text,
        filePath: prevUser.filePath,
        fileName: prevUser.fileName,
        locationLabel: prevUser.locationLabel,
        quote: prevUser.quote,
        base64Png: prevUser.snipThumb,
        model: state.model,
      });
      if (destroyed) return;
      state = nextState;
      lastRenderedSig = '';
      renderMessages(true);
      emitMeta();
      if (hasPendingReply()) ensurePolling();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重试失败');
    } finally {
      sending = false;
      elSendBtn.disabled = false;
      elSendBtn.textContent = '发送';
      emitMeta();
    }
  };

  const submitQuestion = async (overrideQuestion?: string) => {
    if (sending || destroyed) return;
    if (!bridge.canCallServerTools() || !bridge.getConversationId()) {
      onToast('当前视图未绑定具体对话，无法发起侧边问答');
      return;
    }

    const q = (overrideQuestion ?? elInput.value).trim();
    if (!q && !pendingCapture) {
      elInput.focus();
      return;
    }
    const finalQuestion = q || '请详细解释并分析这部分内容。';
    const tab = getActiveTab();
    const cap = pendingCapture;

    sending = true;
    elSendBtn.disabled = true;
    elSendBtn.textContent = '提问中';
    elInput.value = '';
    pendingCapture = null;
    renderAttachment();
    emitMeta();

    try {
      const nextState = await bridge.askSideQa<SideQaState>({
        question: finalQuestion,
        filePath: cap?.filePath || tab?.path,
        fileName: cap?.fileName || tab?.name,
        locationLabel: cap?.locationLabel,
        page: cap?.page,
        quote: cap?.text?.trim() || undefined,
        base64Png: cap?.imageDataUrl && cap.attachImage ? cap.imageDataUrl : undefined,
        model: state.model,
      });
      if (destroyed) return;
      state = nextState;
      lastRenderedSig = '';
      renderMessages(true);
      emitMeta();
      if (hasPendingReply()) {
        ensurePolling();
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '侧边提问发送失败');
    } finally {
      sending = false;
      elSendBtn.disabled = false;
      elSendBtn.textContent = '发送';
      emitMeta();
    }
  };

  const applyDockLayout = () => {
    root.classList.toggle('dock-right', dockMode === 'right');
    root.classList.toggle('dock-bottom', dockMode === 'bottom');
    viewportEl.classList.toggle('qa-dock-right', open && dockMode === 'right');
    if (dockMode === 'right') {
      root.style.height = '';
      root.style.width = `${drawerWidth}px`;
      elDockBtn.title = '切换为底部抽屉布局';
    } else {
      root.style.width = '';
      root.style.height = `${drawerHeight}px`;
      elDockBtn.title = '切换为右侧并排分栏布局';
    }
  };

  const renderProviderUi = () => {
    const isDirect = providerCfg.provider !== 'antigravity';
    elModelSeg.style.display = isDirect ? 'none' : 'inline-flex';
    elScopeTag.textContent = isDirect ? '纯内存 · 关闭清空' : '关闭自动清空';
    elSetProvider.value = providerCfg.provider;
    elSetDirect.style.display = isDirect ? 'flex' : 'none';
    elSetUrl.value =
      providerCfg.baseUrl ||
      (providerCfg.provider === 'gemini'
        ? 'https://generativelanguage.googleapis.com/v1beta'
        : 'http://127.0.0.1:11434/v1');
    elSetModel.value =
      providerCfg.modelName ||
      (providerCfg.provider === 'gemini' ? 'gemini-2.5-flash' : 'deepseek-chat');
    elSetKey.placeholder = providerCfg.hasApiKey
      ? '已保存 Key（留空则保持不变）'
      : '本地 Ollama 可留空；云端 API 请填入 Key';
    elSetTip.textContent = isDirect
      ? '当前为纯内存直连模式：零左侧会话痕迹，支持多模态看图，关闭自动清空。'
      : '隐身免配置模式：自动隐藏不出现在项目/会话列表，关闭侧边栏或预览窗口后自动永久删除。';
  };

  const loadProviderConfig = async () => {
    if (!bridge.canCallServerTools()) return;
    try {
      const cfg = await bridge.getSideQaConfig<SideQaPublicConfig>();
      if (cfg && cfg.provider) {
        providerCfg = cfg;
        state.provider = cfg.provider;
        renderProviderUi();
      }
    } catch {
      // ignore
    }
  };

  const clearChatEphemeral = (notifyToast = false) => {
    stopPolling();
    const hadContent = state.messages.length > 0 || pendingCapture !== null;
    pendingCapture = null;
    lastRenderedSig = '';
    state = {
      mainConversationId: bridge.getConversationId() || '',
      qaConversationId: null,
      model: state.model,
      provider: providerCfg.provider,
      messages: [],
      updatedAt: Date.now(),
    };
    renderAttachment();
    renderMessages();
    emitMeta();
    if (bridge.canCallServerTools() && bridge.getConversationId()) {
      void bridge.resetSideQa(state.model).catch(() => {});
    }
    if (notifyToast && hadContent) {
      onToast('已关闭侧边问答并自动清空聊天内容');
    }
  };

  const setOpen = (next: boolean) => {
    if (open === next) return;
    open = next;
    root.classList.toggle('collapsed', !open);
    applyDockLayout();
    if (!open) {
      settingsOpen = false;
      elSettingsBox.style.display = 'none';
      elSettingsBtn.classList.remove('active');
      // Ephemeral lifecycle: closing the side Q&A panel automatically wipes all side chat content!
      clearChatEphemeral(true);
      return;
    }
    emitMeta();
    void loadProviderConfig();
    requestAnimationFrame(() => {
      elMessages.scrollTop = elMessages.scrollHeight;
      elInput.focus();
    });
  };

  elSettingsBtn.onclick = () => {
    settingsOpen = !settingsOpen;
    elSettingsBox.style.display = settingsOpen ? 'flex' : 'none';
    elSettingsBtn.classList.toggle('active', settingsOpen);
    if (settingsOpen) void loadProviderConfig();
  };

  elSetProvider.onchange = () => {
    const p = elSetProvider.value as SideQaProviderKind;
    elSetDirect.style.display = p !== 'antigravity' ? 'flex' : 'none';
    if (p === 'gemini' && (!elSetUrl.value || elSetUrl.value.includes('11434'))) {
      elSetUrl.value = 'https://generativelanguage.googleapis.com/v1beta';
      elSetModel.value = 'gemini-2.5-flash';
    } else if (p === 'openai_compat' && elSetUrl.value.includes('googleapis')) {
      elSetUrl.value = 'http://127.0.0.1:11434/v1';
      elSetModel.value = 'deepseek-chat';
    }
  };

  elSetSave.onclick = async () => {
    if (!bridge.canCallServerTools()) return;
    try {
      const saved = await bridge.saveSideQaConfig<SideQaPublicConfig>({
        provider: elSetProvider.value as SideQaProviderKind,
        baseUrl: elSetUrl.value.trim(),
        modelName: elSetModel.value.trim(),
        apiKey: elSetKey.value.trim() || undefined,
      });
      providerCfg = saved;
      state.provider = saved.provider;
      elSetKey.value = '';
      renderProviderUi();
      settingsOpen = false;
      elSettingsBox.style.display = 'none';
      elSettingsBtn.classList.remove('active');
      onToast(
        saved.provider === 'antigravity'
          ? '已切换为 Antigravity 免配置引擎（脱离项目列表）'
          : '已启用纯内存直连引擎（零左侧会话痕迹）',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存设置失败');
    }
  };

  // Auto-clear ephemeral side chat when the entire right side-pane window/tab is closed!
  const onWindowClose = () => {
    bridge.resetSideQaOnUnload();
  };
  window.addEventListener('pagehide', onWindowClose);
  window.addEventListener('beforeunload', onWindowClose);

  elDockBtn.onclick = () => {
    dockMode = dockMode === 'right' ? 'bottom' : 'right';
    applyDockLayout();
  };

  // Drag-to-resize splitter (supports both bottom-height and right-width docking!)
  let resizing = false;
  let startPos = 0;
  let startSize = drawerHeight;
  elResizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    resizing = true;
    startPos = dockMode === 'right' ? e.clientX : e.clientY;
    const rect = root.getBoundingClientRect();
    startSize = dockMode === 'right' ? rect.width || drawerWidth : rect.height || drawerHeight;
    elResizer.setPointerCapture(e.pointerId);
    document.body.style.userSelect = 'none';
  });
  elResizer.addEventListener('pointermove', (e) => {
    if (!resizing) return;
    const vpRect = viewportEl.getBoundingClientRect();
    if (dockMode === 'right') {
      const maxW = Math.max(280, Math.round(vpRect.width * 0.65));
      drawerWidth = Math.min(maxW, Math.max(240, Math.round(startSize + (startPos - e.clientX))));
      root.style.width = `${drawerWidth}px`;
    } else {
      const maxH = Math.max(240, Math.round(vpRect.height * 0.76));
      drawerHeight = Math.min(maxH, Math.max(185, Math.round(startSize + (startPos - e.clientY))));
      root.style.height = `${drawerHeight}px`;
    }
  });
  const endResize = (e: PointerEvent) => {
    if (!resizing) return;
    resizing = false;
    try {
      elResizer.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    document.body.style.userSelect = '';
  };
  elResizer.addEventListener('pointerup', endResize);
  elResizer.addEventListener('pointercancel', endResize);

  // Header & composer events
  elModelSeg.querySelectorAll<HTMLButtonElement>('button[data-model]').forEach((btn) => {
    btn.onclick = () => {
      const tier = btn.dataset.model as SideQaModelTier;
      if (!tier) return;
      state.model = tier;
      renderModelSeg();
      onToast(
        tier === 'pro'
          ? '侧边问答已切换至 Pro 深度模式（新话题生效）'
          : tier === 'flash_lite'
            ? '侧边问答已切换至极速模式（新话题生效）'
            : '侧边问答已切换至 Flash 均衡模式',
      );
    };
  });

  elResetBtn.onclick = () => {
    clearChatEphemeral(false);
    onToast('已清空侧边问答内容');
  };

  elCloseBtn.onclick = () => setOpen(false);
  elSendBtn.onclick = () => void submitQuestion();

  elChips.querySelectorAll<HTMLButtonElement>('.fp-ask-chip').forEach((chip) => {
    chip.onclick = () => {
      const q = chip.dataset.q || '';
      if (q) void submitQuestion(q);
    };
  });

  elInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void submitQuestion();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  });

  renderMessages();

  return {
    isOpen: () => open,
    setOpen,
    toggle: () => setOpen(!open),
    attachCapture: (capture: SelectionCapture, autoFocus = true) => {
      const tab = getActiveTab();
      pendingCapture = {
        ...capture,
        filePath: tab?.path,
        fileName: tab?.name,
        attachImage: Boolean(capture.imageDataUrl),
      };
      renderAttachment();
      if (!open) setOpen(true);
      if (autoFocus) {
        requestAnimationFrame(() => elInput.focus());
      }
    },
    onConversationChanged: () => {
      if (open) {
        open = false;
        root.classList.add('collapsed');
        applyDockLayout();
      }
      clearChatEphemeral(false);
    },
    destroy: () => {
      destroyed = true;
      window.removeEventListener('pagehide', onWindowClose);
      window.removeEventListener('beforeunload', onWindowClose);
      bridge.resetSideQaOnUnload();
      stopPolling();
      root.remove();
    },
  };
}
