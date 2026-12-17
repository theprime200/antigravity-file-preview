import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod/v4';
import type { FileFilterMode, FilePreviewPreferences } from '../server/file-filter.js';

interface AntigravitySidecarGlobal {
  conversationId?: string;
  fetch?: typeof fetch;
  agent?: {
    sendMessage?: (message: string, convId?: string) => Promise<unknown>;
    startConversation?: (message: string, title?: string) => Promise<unknown>;
    getConversationMetadata?: (convId?: string) => Promise<unknown>;
  };
  ui?: {
    toggleAuxPane?: (opts: { tabType: string; uri: string }) => Promise<unknown> | void;
    toggleConversation?: (conversationId: string, options?: Record<string, unknown>) => void;
    addArtifactComment?: (opts: {
      uri?: string;
      comment?: string;
      selection?: string;
      pageTitle?: string;
    }) => void;
  };
}

declare global {
  interface Window {
    sidecar?: AntigravitySidecarGlobal;
  }
}

export interface ToolBridgeCallbacks {
  onToolInput?: (args: Record<string, unknown>) => void;
  onToolResult?: (structuredContent: Record<string, unknown>) => void;
  onToolCancelled?: () => void;
  onContextChanged?: (ctx: McpUiHostContext) => void;
}

export function parseNormalizedSearchParams(): URLSearchParams {
  const raw = window.location.search || '';
  if (!raw) return new URLSearchParams();
  const normalized = '?' + raw.slice(1).replace(/\?/g, '&');
  return new URLSearchParams(normalized);
}

export class McpAppBridge {
  private app: App | null = null;
  private mode: 'none' | 'mcp' | 'sidecar' = 'none';
  private connected = false;
  private hostCaps: McpUiHostCapabilities | undefined;
  private hostCtx: McpUiHostContext | undefined;
  private boundConversationId: string | null = null;

  setConversationId(id: string | null): void {
    this.boundConversationId = id && id.trim() ? id.trim() : null;
  }

  getConversationId(): string | null {
    if (this.mode === 'sidecar') {
      const live =
        window.sidecar?.conversationId ||
        parseNormalizedSearchParams().get('conversationId') ||
        this.boundConversationId;
      return live && live.trim() ? live.trim() : null;
    }
    return this.boundConversationId;
  }

  getSidecarToken(): string {
    return parseNormalizedSearchParams().get('token')?.trim() || '';
  }

  isSidecarMode(): boolean {
    return this.mode === 'sidecar';
  }

  isStandaloneWindow(): boolean {
    return parseNormalizedSearchParams().get('standalone') === '1';
  }

  getStandaloneWindowId(): string {
    return parseNormalizedSearchParams().get('windowId')?.trim() || '';
  }

  canPopOut(): boolean {
    return this.connected && this.mode === 'sidecar' && !this.isStandaloneWindow();
  }

  getCurrentTheme(): 'dark' | 'light' {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  setManualTheme(theme: 'dark' | 'light'): void {
    this.manualThemeOverride = theme;
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', theme === 'dark');
    applyDocumentTheme(theme);
  }

  private manualThemeOverride: 'dark' | 'light' | null = null;

  private detectSidecarMode(): boolean {
    if (typeof window.sidecar !== 'undefined') return true;
    // Served directly from local sidecar HTTP server (e.g. http://localhost:<port>/?file=...)
    if (
      (window.location.protocol === 'http:' || window.location.protocol === 'https:') &&
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  }

  private syncSidecarTheme(): void {
    const urlTheme = parseNormalizedSearchParams().get('theme');
    if (urlTheme === 'dark' || urlTheme === 'light') {
      this.manualThemeOverride = urlTheme;
    }

    const applyFromRootBg = () => {
      if (this.manualThemeOverride) {
        const t = this.manualThemeOverride;
        document.documentElement.dataset.theme = t;
        document.documentElement.classList.toggle('dark', t === 'dark');
        applyDocumentTheme(t);
        return;
      }
      const bgVar = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
      if (!bgVar) {
        const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
        const theme = dark ? 'dark' : 'light';
        document.documentElement.dataset.theme = theme;
        document.documentElement.classList.toggle('dark', theme === 'dark');
        applyDocumentTheme(theme);
        return;
      }
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background)';
      document.documentElement.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      const nums = (c.match(/[\d.]+/g) || []).map(Number);
      if (nums.length < 3) return;
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const theme = lum < 0.5 ? 'dark' : 'light';
      document.documentElement.dataset.theme = theme;
      document.documentElement.classList.toggle('dark', theme === 'dark');
      applyDocumentTheme(theme);
    };

    window.addEventListener('message', (event) => {
      if (event.data?.type === 'theme-change' && event.data?.payload?.cssVariables) {
        this.manualThemeOverride = null;
        for (const [k, v] of Object.entries(event.data.payload.cssVariables as Record<string, string>)) {
          document.documentElement.style.setProperty(k, v);
        }
        applyFromRootBg();
      }
    });

    applyFromRootBg();
    const obs = new MutationObserver(() => {
      if (!this.manualThemeOverride) applyFromRootBg();
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
  }

  async connect(callbacks: ToolBridgeCallbacks): Promise<{ connected: boolean; mode: 'none' | 'mcp' | 'sidecar' }> {
    // 1. Sidecar UI Plugin mode (opened via sidecar:// link or aux pane)
    if (this.detectSidecarMode()) {
      this.mode = 'sidecar';
      this.connected = true;
      this.syncSidecarTheme();
      const conv = this.getConversationId();
      if (conv) this.boundConversationId = conv;
      return { connected: true, mode: 'sidecar' };
    }

    // 2. Standalone non-iframe browser fallback
    const isFramed = window.self !== window.top;
    if (!isFramed) {
      this.applyFallbackTheme();
      return { connected: false, mode: 'none' };
    }

    // 3. MCP App iframe mode
    const app = new App({ name: 'File Preview Studio', version: '2.8.5' }, {});
    this.app = app;
    this.mode = 'mcp';

    app.ontoolinput = (params) => {
      callbacks.onToolInput?.((params?.arguments ?? {}) as Record<string, unknown>);
    };
    app.ontoolresult = (result) => {
      const sc = (result as { structuredContent?: Record<string, unknown> })?.structuredContent;
      if (sc && typeof sc === 'object') callbacks.onToolResult?.(sc);
    };
    app.ontoolcancelled = () => {
      callbacks.onToolCancelled?.();
    };
    app.onhostcontextchanged = (ctx) => {
      this.applyHostContext(ctx);
      callbacks.onContextChanged?.(ctx);
    };

    await app.connect();
    this.connected = true;
    this.hostCaps = app.getHostCapabilities();
    const initialCtx = app.getHostContext();
    if (initialCtx) {
      this.applyHostContext(initialCtx);
      callbacks.onContextChanged?.(initialCtx);
    } else {
      this.applyFallbackTheme();
    }

    return { connected: true, mode: 'mcp' };
  }

  private applyFallbackTheme(): void {
    const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    applyDocumentTheme(dark ? 'dark' : 'light');
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }

  private applyHostContext(ctx: McpUiHostContext): void {
    this.hostCtx = { ...this.hostCtx, ...ctx };
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.dataset.theme = ctx.theme;
    }
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  }

  isConnected(): boolean {
    return this.connected;
  }

  canCallServerTools(): boolean {
    return this.connected && (this.mode === 'sidecar' || Boolean(this.app));
  }

  canSendMessage(): boolean {
    if (this.mode === 'sidecar') {
      return Boolean(this.connected && this.getConversationId());
    }
    return Boolean(this.mode === 'mcp' && this.connected && this.app && this.hostCaps?.message);
  }

  canUpdateModelContext(): boolean {
    if (this.mode === 'sidecar') {
      return Boolean(this.connected && (window.sidecar?.ui?.addArtifactComment || window.parent !== window));
    }
    return Boolean(this.mode === 'mcp' && this.connected && this.app && this.hostCaps?.updateModelContext);
  }

  canOpenLinks(): boolean {
    return Boolean(
      this.mode === 'sidecar' || (this.mode === 'mcp' && this.connected && this.app && this.hostCaps?.openLinks),
    );
  }

  private async callSidecarApi<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const convId = this.getConversationId();
    const tok = this.getSidecarToken();
    const q = new URLSearchParams();
    if (convId) q.set('conversationId', convId);
    if (tok) q.set('token', tok);

    const routeMap: Record<string, string> = {
      app_poll_updates: '/api/poll',
      app_clear_generated: '/api/clear',
      app_inspect_file: '/api/inspect',
      app_read_chunk: '/api/chunk',
      app_read_spreadsheet_page: '/api/sheet',
      app_read_archive_entry: '/api/archive-entry',
      app_read_hex_slice: '/api/hex',
      app_stat_file: '/api/stat',
      app_read_pdf_asset: '/api/pdf-asset',
      app_read_relative_asset: '/api/relative-asset',
      app_docx_fallback_html: '/api/docx-fallback',
      app_qa_state: '/api/qa-state',
      app_qa_config: '/api/qa-config',
    };

    const route = routeMap[name];
    if (!route) {
      throw new Error(`Unsupported sidecar route for tool: ${name}`);
    }

    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null || k === 'conversationId' || k === 'token') continue;
      q.set(k, String(v));
    }

    const headers: Record<string, string> = {};
    if (tok) headers['X-Sidecar-Token'] = tok;
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fetcher(`${route}?${q.toString()}`, { method: 'GET', headers });
    const text = await res.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`API ${route} 返回非 JSON (${res.status})`);
    }
    if (!res.ok) {
      throw new Error(json?.error || `HTTP ${res.status}`);
    }
    return json as T;
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (!this.connected) {
      throw new Error('未连接到 Antigravity 插件宿主');
    }

    if (this.mode === 'sidecar') {
      return this.callSidecarApi<T>(name, args);
    }

    if (!this.app) {
      throw new Error('未连接到 MCP App 宿主');
    }
    const mergedArgs =
      this.boundConversationId && !('conversationId' in args)
        ? { ...args, conversationId: this.boundConversationId }
        : args;
    const res = await this.app.callServerTool({ name, arguments: mergedArgs });
    if (res.isError) {
      const errText =
        res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text ||
        '工具执行失败';
      throw new Error(errText);
    }
    const sc = (res as { structuredContent?: T }).structuredContent;
    if (sc !== undefined) return sc;
    return {} as T;
  }

  async fetchBinaryBytes(
    filePath: string,
    totalSize: number,
    chunkSize = 450 * 1024,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalLoaded = 0;

    let expectedSize = totalSize;
    while (offset < expectedSize || (expectedSize === 0 && offset === 0)) {
      const res = await this.callTool<{
        offset: number;
        length: number;
        totalSize: number;
        hasMore: boolean;
        data: string;
      }>('app_read_chunk', {
        filePath,
        offset,
        length: chunkSize,
        encoding: 'base64',
      });

      if (res.totalSize && res.totalSize > expectedSize) {
        expectedSize = res.totalSize;
      }
      const bin = base64ToUint8Array(res.data);
      chunks.push(bin);
      totalLoaded += bin.length;
      offset += res.length;
      onProgress?.(totalLoaded, res.totalSize || expectedSize);

      if (!res.hasMore || res.length === 0) break;
    }

    const out = new Uint8Array(totalLoaded);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }

  private pdfAssetCache = new Map<string, Uint8Array>();

  async fetchPdfAssetBytes(kind: 'cmap' | 'font', name: string): Promise<Uint8Array> {
    const key = `${kind}:${name}`;
    const cached = this.pdfAssetCache.get(key);
    if (cached) return new Uint8Array(cached);
    const res = await this.callTool<{ data: string }>('app_read_pdf_asset', { kind, name });
    const bytes = base64ToUint8Array(res.data);
    this.pdfAssetCache.set(key, bytes);
    return new Uint8Array(bytes);
  }

  private async postSidecarJson<T>(pathname: string, body: Record<string, unknown>): Promise<T> {
    const convId = this.getConversationId();
    const tok = this.getSidecarToken();
    const q = new URLSearchParams();
    if (convId) q.set('conversationId', convId);
    if (tok) q.set('token', tok);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (tok) headers['X-Sidecar-Token'] = tok;
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fetcher(`${pathname}?${q.toString()}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ conversationId: convId, ...body }),
    });
    const text = await res.text();
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(parsed?.error || text || `HTTP ${res.status}`);
    }
    return parsed as T;
  }

  async getSideQaState<T = Record<string, unknown>>(): Promise<T> {
    return this.callTool<T>('app_qa_state');
  }

  async askSideQa<T = Record<string, unknown>>(payload: {
    question: string;
    filePath?: string;
    fileName?: string;
    locationLabel?: string;
    page?: number;
    quote?: string;
    base64Png?: string;
    model?: 'flash' | 'pro' | 'flash_lite';
  }): Promise<T> {
    if (!this.connected) throw new Error('未连接到 Antigravity 插件宿主');
    if (this.mode === 'sidecar') {
      return this.postSidecarJson<T>('/api/qa-ask', payload);
    }
    return this.callTool<T>('app_qa_ask', payload);
  }

  async resetSideQa<T = Record<string, unknown>>(model?: 'flash' | 'pro' | 'flash_lite'): Promise<T> {
    if (!this.connected) throw new Error('未连接到 Antigravity 插件宿主');
    if (this.mode === 'sidecar') {
      return this.postSidecarJson<T>('/api/qa-reset', model ? { model } : {});
    }
    return this.callTool<T>('app_qa_reset', model ? { model } : {});
  }

  async cancelSideQa<T = Record<string, unknown>>(): Promise<T> {
    if (!this.connected) throw new Error('未连接到 Antigravity 插件宿主');
    if (this.mode === 'sidecar') {
      return this.postSidecarJson<T>('/api/qa-cancel', {});
    }
    return this.callTool<T>('app_qa_cancel', {});
  }

  /**
   * Fire-and-forget keepalive clear when the user closes the side preview window/tab.
   */
  resetSideQaOnUnload(): void {
    if (!this.connected) return;
    const convId = this.getConversationId();
    if (!convId) return;
    if (this.mode === 'sidecar') {
      const tok = this.getSidecarToken();
      const q = new URLSearchParams();
      q.set('conversationId', convId);
      if (tok) q.set('token', tok);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tok) headers['X-Sidecar-Token'] = tok;
      try {
        void fetch(`/api/qa-reset?${q.toString()}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ conversationId: convId }),
          keepalive: true,
        });
      } catch {
        // ignore unload errors
      }
      return;
    }
    if (this.app) {
      void this.callTool('app_qa_reset', {}).catch(() => {});
    }
  }

  async getSideQaConfig<T = Record<string, unknown>>(): Promise<T> {
    if (!this.connected) throw new Error('未连接到 Antigravity 插件宿主');
    if (this.mode === 'sidecar') {
      return this.callSidecarApi<T>('app_qa_config', {});
    }
    return this.callTool<T>('app_qa_config', { action: 'get' });
  }

  async saveSideQaConfig<T = Record<string, unknown>>(cfg: {
    provider: 'antigravity' | 'openai_compat' | 'gemini';
    baseUrl?: string;
    modelName?: string;
    apiKey?: string;
    clearApiKey?: boolean;
  }): Promise<T> {
    if (!this.connected) throw new Error('未连接到 Antigravity 插件宿主');
    if (this.mode === 'sidecar') {
      return this.postSidecarJson<T>('/api/qa-config', cfg);
    }
    return this.callTool<T>('app_qa_config', { action: 'save', ...cfg });
  }

  async saveVisualSnip(
    sourceFile: string,
    base64Png: string,
    page?: number,
  ): Promise<{ snipPath: string; fileUrl: string; size: number } | null> {
    if (!this.connected) return null;
    if (this.mode === 'sidecar') {
      const convId = this.getConversationId();
      const tok = this.getSidecarToken();
      if (!convId) return null;
      const q = new URLSearchParams();
      q.set('conversationId', convId);
      if (tok) q.set('token', tok);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tok) headers['X-Sidecar-Token'] = tok;
      const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const res = await fetcher(`/api/save-snip?${q.toString()}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversationId: convId, sourceFile, base64Png, page }),
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(errText || `保存选区截图失败 (${res.status})`);
      }
      return (await res.json()) as { snipPath: string; fileUrl: string; size: number };
    }
    return this.callTool<{ snipPath: string; fileUrl: string; size: number }>('app_save_snip', {
      sourceFile,
      base64Png,
      page,
    });
  }

  async sendMessage(text: string): Promise<void> {
    if (!this.canSendMessage()) {
      throw new Error('当前视图不支持直接向对话发送消息');
    }
    if (this.mode === 'sidecar') {
      const convId = this.getConversationId();
      if (!convId) throw new Error('未识别当前对话 ID');
      const tok = this.getSidecarToken();
      const q = tok ? `?token=${encodeURIComponent(tok)}` : '';
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tok) headers['X-Sidecar-Token'] = tok;
      const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
      const res = await fetcher(`/_sidecar/send-message${q}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversationId: convId, message: text }),
      });
      if (!res.ok) {
        let msg = await res.text();
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.error) msg = String(parsed.error);
        } catch {
          // keep raw
        }
        throw new Error(msg || `发送失败 (${res.status})`);
      }
      return;
    }
    if (!this.app) return;
    await this.app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    });
  }

  async addArtifactComment(opts: {
    uri?: string;
    comment: string;
    selection?: string;
    pageTitle?: string;
  }): Promise<boolean> {
    if (this.mode === 'sidecar') {
      if (window.sidecar?.ui?.addArtifactComment) {
        window.sidecar.ui.addArtifactComment(opts);
        return true;
      }
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'add-artifact-comment', payload: opts }, '*');
        return true;
      }
      return false;
    }
    if (this.app && this.hostCaps?.updateModelContext) {
      const lines = [
        opts.pageTitle ? `引用文件：${opts.pageTitle}` : '',
        opts.uri ? `URI：${opts.uri}` : '',
        opts.selection ? `选中内容：\n\`\`\`\n${opts.selection}\n\`\`\`` : '',
        opts.comment ? `批注/问题：${opts.comment}` : '',
      ].filter(Boolean);
      await this.attachContext(lines.join('\n'));
      return true;
    }
    return false;
  }

  async attachContext(text: string): Promise<void> {
    if (this.mode === 'sidecar') {
      await this.addArtifactComment({ comment: text });
      return;
    }
    if (!this.app || !this.hostCaps?.updateModelContext) return;
    await this.app.updateModelContext({
      content: text ? [{ type: 'text', text }] : [],
    });
  }

  async openExternalLink(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) return;
    if (this.mode === 'sidecar') {
      window.open(url, '_blank', 'noopener');
      return;
    }
    if (!this.app || !this.canOpenLinks()) return;
    await this.app.openLink({ url });
  }

  async popOutWindow(opts?: {
    filePath?: string;
    page?: number;
    theme?: 'dark' | 'light';
    width?: number;
    height?: number;
  }): Promise<{ ok: boolean; method?: string; windowId?: string }> {
    if (!this.canPopOut()) {
      throw new Error('当前视图不支持打开独立窗口');
    }
    return this.postSidecarJson<{ ok: boolean; method?: string; windowId?: string }>('/api/popout', {
      filePath: opts?.filePath,
      page: opts?.page,
      theme: opts?.theme ?? this.getCurrentTheme(),
      width: opts?.width ?? 1280,
      height: opts?.height ?? 860,
    });
  }

  async notifyWindowState(
    payload: {
      action: 'heartbeat' | 'closed' | 'recall';
      filePath?: string;
      page?: number;
      windowId?: string;
    },
    keepalive = false,
  ): Promise<{ ok?: boolean; active?: boolean; recallWindow?: boolean; filePath?: string; page?: number } | null> {
    if (!this.connected || this.mode !== 'sidecar') return null;
    const convId = this.getConversationId();
    if (!convId) return null;
    const tok = this.getSidecarToken();
    const q = new URLSearchParams();
    q.set('conversationId', convId);
    if (tok) q.set('token', tok);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (tok) headers['X-Sidecar-Token'] = tok;
    const body = JSON.stringify({
      conversationId: convId,
      windowId: payload.windowId ?? this.getStandaloneWindowId(),
      ...payload,
    });

    if (keepalive) {
      try {
        void fetch(`/api/window-state?${q.toString()}`, {
          method: 'POST',
          headers,
          body,
          keepalive: true,
        });
      } catch {
        // ignore unload errors
      }
      return { ok: true };
    }

    try {
      return await this.postSidecarJson('/api/window-state', {
        windowId: payload.windowId ?? this.getStandaloneWindowId(),
        ...payload,
      });
    } catch {
      return null;
    }
  }

  async saveFileFilterMode(fileFilterMode: FileFilterMode): Promise<FilePreviewPreferences | null> {
    if (!this.connected) return null;
    try {
      if (this.mode === 'sidecar') {
        return await this.postSidecarJson<FilePreviewPreferences>('/api/preferences', { fileFilterMode });
      }
      return await this.callTool<FilePreviewPreferences>('app_set_preferences', { fileFilterMode });
    } catch {
      return null;
    }
  }

  async revealInFileManager(filePath: string): Promise<boolean> {
    if (!this.connected) return false;
    try {
      if (this.mode === 'sidecar') {
        const res = await this.postSidecarJson<{ ok?: boolean }>('/api/reveal-file', { filePath });
        return Boolean(res?.ok);
      }
      const res = await this.callTool<{ ok?: boolean }>('app_reveal_file', { filePath });
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  async openInNativeEditor(fileUri: string): Promise<boolean> {
    if (!this.connected) return false;
    if (this.mode === 'sidecar') {
      if (window.sidecar?.ui?.toggleAuxPane) {
        await window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: fileUri });
        return true;
      }
      return false;
    }
    if (!this.app) return false;
    try {
      const res = await this.app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: fileUri },
        } as unknown as Parameters<App['request']>[0],
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      return !res.isError;
    } catch {
      return false;
    }
  }
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
