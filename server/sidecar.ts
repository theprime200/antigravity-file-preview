import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { readPreviewBinarySlice } from './emf-helper.js';
import { normalizeFilterMode } from './file-filter.js';
import { readFileSlice, resolveInputPath } from './file-utils.js';
import {
  DEFAULT_BINARY_CHUNK,
  DEFAULT_HEX_SLICE,
  inspectFile,
  parseDocxFallbackHtml,
  querySpreadsheetPage,
  readArchiveEntry,
  readHexSlice,
} from './parsers.js';
import {
  readPdfAssetBase64,
  readRelativeImageAsset,
  saveConversationSnip,
} from './assets-helper.js';
import { ConversationStore } from './session-store.js';
import {
  SideQaManager,
  type SideQaModelTier,
  type SideQaProviderKind,
} from './side-qa.js';
import { resolveAppDataRoot } from './transcript-scanner.js';
import { openStandaloneAppWindow, revealFileInOs } from './window-launcher.js';

function resolveDataDir(): string {
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (process.env.FILE_PREVIEW_DATA_DIR) return process.env.FILE_PREVIEW_DATA_DIR;
  return join(resolveAppDataRoot(), 'plugin_data', 'file-preview');
}

function resolveSidecarAsset(filename: 'app.js' | 'app.css'): string {
  const candidates = [
    resolve(__dirname, 'assets', filename),
    resolve(__dirname, '../../dist/sidecar-ui', filename),
    resolve(__dirname, '../sidecar-ui', filename),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

function loadPreloadJs(): string {
  const candidates = [
    join(homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return readFileSync(p, 'utf8');
    } catch {
      // try next
    }
  }
  // Minimal self-contained fallback preload bridge if sidecar_sdk is not in standard path
  return `(function(){
    var rawSearch = window.location.search.replace(/\\?(?=[^?]*$)/, function(m, off){ return off === 0 ? '?' : '&'; });
    var p = new URLSearchParams(rawSearch);
    var token = p.get('token') || '';
    var conversationId = p.get('conversationId') || '';
    window.addEventListener('message', function(e){
      if (e.data && e.data.type === 'theme-change' && e.data.payload && e.data.payload.cssVariables) {
        var vars = e.data.payload.cssVariables;
        for (var k in vars) document.documentElement.style.setProperty(k, vars[k]);
      }
    });
    window.sidecar = {
      conversationId: conversationId,
      fetch: function(url, opts) {
        opts = opts || {};
        var h = new Headers(opts.headers || {});
        if (token) h.set('X-Sidecar-Token', token);
        return fetch(url, Object.assign({}, opts, { headers: h }));
      },
      ui: {
        toggleAuxPane: function(req){ window.parent.postMessage({ type: 'toggle-aux-pane', payload: req }, '*'); }
      }
    };
  })();`;
}

function readAssetFresh(filename: 'app.js' | 'app.css'): string {
  const filePath = resolveSidecarAsset(filename);
  if (!existsSync(filePath)) {
    throw new Error(`Sidecar asset not found: ${filePath}`);
  }
  return readFileSync(filePath, 'utf8');
}

function buildShellHtml(token: string, themeHint?: 'dark' | 'light'): string {
  const q = token ? `?token=${encodeURIComponent(token)}` : '';
  const themeAttr =
    themeHint === 'dark'
      ? ' data-theme="dark" class="dark"'
      : themeHint === 'light'
        ? ' data-theme="light"'
        : '';
  // Zero inline scripts or styles so strict sidecar CSP passes 100%,
  // and ?token= is attached to every subresource so cross-origin iframes never get 401.
  return `<!doctype html>
<html lang="zh-CN"${themeAttr}>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>文件预览</title>
    <script src="/preload.js${q}"></script>
    <link rel="stylesheet" href="/app.css${q}" />
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/app.js${q}"></script>
  </body>
</html>`;
}

/**
 * Parse incoming request URL safely, even if a caller concatenated a second '?'
 * (e.g. `/?file=overview.md?token=abc&conversationId=xyz`).
 */
function parseNormalizedUrl(rawReqUrl: string): URL {
  const firstQ = rawReqUrl.indexOf('?');
  let cleaned = rawReqUrl;
  if (firstQ >= 0) {
    const base = rawReqUrl.slice(0, firstQ);
    const query = rawReqUrl.slice(firstQ + 1).replace(/\?/g, '&');
    cleaned = `${base}?${query}`;
  }
  const u = new URL(cleaned, 'http://127.0.0.1');
  // Collapse accidental leading double slashes
  if (u.pathname.startsWith('//')) {
    u.pathname = u.pathname.replace(/^\/+/, '/');
  }
  return u;
}

function resolveBrainArtifactsDir(conversationId: string): string | undefined {
  if (!conversationId || !/^[a-zA-Z0-9._-]{6,128}$/.test(conversationId)) return undefined;
  const dir = join(resolveAppDataRoot(), 'brain', conversationId);
  return existsSync(dir) ? dir : undefined;
}

const dataDir = resolveDataDir();
const store = new ConversationStore(dataDir);
const qaManager = new SideQaManager(dataDir);
const preloadJs = loadPreloadJs();

interface StandaloneWindowState {
  active: boolean;
  windowId: string;
  filePath?: string;
  page?: number;
  openedAt: number;
  lastHeartbeat: number;
  recallRequestedAt?: number;
  closedAt?: number;
}

const standaloneWindows = new Map<string, StandaloneWindowState>();
const STANDALONE_HEARTBEAT_TTL_MS = 6500;

function getStandaloneState(convId: string): StandaloneWindowState | null {
  const st = standaloneWindows.get(convId);
  if (!st) return null;
  if (st.active && Date.now() - st.lastHeartbeat > STANDALONE_HEARTBEAT_TTL_MS) {
    st.active = false;
    st.closedAt = Date.now();
  }
  return st;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function validatePostToken(req: IncomingMessage, url: URL): boolean {
  const expected = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim();
  if (!expected) return true;
  const provided =
    String(req.headers['x-sidecar-token'] || '').trim() ||
    url.searchParams.get('token')?.trim() ||
    '';
  return provided === expected;
}

function readJsonBody(req: IncomingMessage, maxBytes = 6 * 1024 * 1024): Promise<Record<string, any>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectBody(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        rejectBody(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', rejectBody);
  });
}

function execAgentApi(args: string[], projectId?: string): Record<string, unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (projectId && projectId.trim()) {
    env.ANTIGRAVITY_PROJECT_ID = projectId.trim();
  } else {
    delete env.ANTIGRAVITY_PROJECT_ID;
  }
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const execArgs = exe ? ['agentapi', ...args] : args;
  const out = execFileSync(file, execArgs, {
    encoding: 'utf8',
    env,
    timeout: 15_000,
    windowsHide: true,
  });
  return out.trim() ? (JSON.parse(out) as Record<string, unknown>) : {};
}

async function resolveProjectIdForConversation(
  convId: string,
  providedProjectId?: string,
): Promise<string | undefined> {
  const norm = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    return !t || t === 'outside-of-project' ? undefined : t;
  };
  const explicit = norm(providedProjectId);
  if (explicit) return explicit;
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (addr && csrf) {
    try {
      const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ conversationId: convId }),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const json = (await res.json()) as any;
        const conv =
          json?.conversation && typeof json.conversation === 'object' ? json.conversation : json;
        // Note: if GetConversation succeeded and pid is empty or 'outside-of-project', the conversation is global
        return norm(conv?.metadata?.projectId);
      }
    } catch {
      // fall back to agentapi below
    }
  }
  try {
    const data = execAgentApi(['get-conversation-metadata', convId]) as any;
    const metaEvent = data?.response?.conversationMetadata || data?.response?.conversation_metadata;
    const meta = metaEvent?.metadata;
    const resolvedId = norm(meta?.projectId || meta?.project_id);
    if (resolvedId) return resolvedId;
  } catch {
    // fall back to process env
  }
  return norm(process.env.ANTIGRAVITY_PROJECT_ID);
}

function getConversationId(url: URL, req: IncomingMessage): string | null {
  const fromQuery = url.searchParams.get('conversationId')?.trim() || '';
  const fromHeader = String(req.headers['x-antigravity-conversation-id'] || '').trim();
  const fromEnv = (process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const id = fromQuery || fromHeader || fromEnv || '';
  return id || null;
}

function resolveConversationFileParam(conversationId: string, fileParam: string): string | null {
  const trimmed = fileParam.trim();
  if (!trimmed) return null;

  const files = store.getFiles(conversationId, 200);
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));

  try {
    const abs = resolveInputPath(trimmed);
    const key = norm(abs);
    const exact = files.find((f) => norm(f.path) === key);
    if (exact) return exact.path;

    const artDir = resolveBrainArtifactsDir(conversationId);
    if (artDir && store.hasFile(conversationId, abs, artDir) && existsSync(abs) && !statSync(abs).isDirectory()) {
      return abs;
    }
  } catch {
    // fallback to basename match
  }

  const normSlash = trimmed.replace(/\\/g, '/').toLowerCase();
  const suffixMatch = files.find((f) => f.path.replace(/\\/g, '/').toLowerCase().endsWith('/' + normSlash));
  if (suffixMatch) return suffixMatch.path;

  const baseLower = basename(trimmed).toLowerCase();
  const nameMatch = files.find((f) => f.name.toLowerCase() === baseLower);
  if (nameMatch) return nameMatch.path;

  return null;
}

async function handleApi(url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const pathname = url.pathname;
  const convId = getConversationId(url, req);
  const artifactsDir = convId ? resolveBrainArtifactsDir(convId) : undefined;

  if (pathname === '/health' || pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, service: 'file-preview-sidecar' });
  }

  if (pathname === '/api/poll') {
    if (!convId) {
      return sendJson(res, 200, {
        conversationId: null,
        generatedFiles: [],
        paneCommand: null,
        paneAlive: false,
        standaloneState: null,
        recallWindow: false,
        preferences: store.getPreferences(),
      });
    }

    const isStandalonePoll = url.searchParams.get('standalone') === '1';
    const pollWinId = url.searchParams.get('windowId')?.trim() || '';
    const pollFile = url.searchParams.get('activeFile')?.trim() || '';
    const rawPollPage = Number(url.searchParams.get('activePage') || 0);
    const pollPage = Number.isFinite(rawPollPage) && rawPollPage > 0 ? Math.floor(rawPollPage) : undefined;

    let recallWindow = false;
    if (isStandalonePoll) {
      const existing = standaloneWindows.get(convId);
      if (existing && pollWinId && existing.windowId === pollWinId && existing.recallRequestedAt) {
        recallWindow = true;
      } else if (existing && pollWinId && existing.windowId !== pollWinId && existing.active) {
        // A newer standalone window superseded this one
        recallWindow = false;
      } else {
        const next: StandaloneWindowState = existing && (!pollWinId || existing.windowId === pollWinId)
          ? existing
          : {
              active: true,
              windowId: pollWinId || `win-${Date.now()}`,
              openedAt: Date.now(),
              lastHeartbeat: Date.now(),
            };
        if (!next.recallRequestedAt) {
          next.active = true;
          next.lastHeartbeat = Date.now();
          if (pollFile) next.filePath = pollFile;
          if (pollPage !== undefined) next.page = pollPage;
          standaloneWindows.set(convId, next);
        }
      }
    }

    store.recordPaneHeartbeat(convId);
    const st = getStandaloneState(convId);
    return sendJson(res, 200, {
      conversationId: convId,
      generatedFiles: store.getFiles(convId),
      paneCommand: store.readPaneCommand(convId),
      paneAlive: true,
      recallWindow,
      standaloneState: st
        ? {
            active: st.active,
            windowId: st.windowId,
            filePath: st.filePath,
            page: st.page,
            closedAt: st.closedAt,
          }
        : null,
      preferences: store.getPreferences(),
    });
  }

  if (pathname === '/api/preferences') {
    if (req.method === 'GET') {
      return sendJson(res, 200, store.getPreferences());
    }
    if (req.method === 'POST') {
      if (!validatePostToken(req, url)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      const body = await readJsonBody(req);
      const saved = store.setPreferences({
        fileFilterMode: normalizeFilterMode(body.fileFilterMode),
      });
      return sendJson(res, 200, saved);
    }
  }

  if (pathname === '/api/clear') {
    if (convId) store.clearFiles(convId);
    return sendJson(res, 200, { conversationId: convId, generatedFiles: [] });
  }

  if (pathname === '/api/inspect') {
    const rawFile = url.searchParams.get('file') || url.searchParams.get('filePath') || '';
    const mode = (url.searchParams.get('mode') || 'auto') as 'auto' | 'rendered' | 'source' | 'hex';
    const sheet = url.searchParams.get('sheet') || undefined;
    const rawPage = Number(url.searchParams.get('page') || 0);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : undefined;
    if (!convId) {
      return sendJson(res, 403, { error: '当前视图未绑定到具体对话，无法读取文件。' });
    }
    const resolved = resolveConversationFileParam(convId, rawFile);
    if (!resolved) {
      return sendJson(res, 403, {
        error: `文件「${basename(rawFile) || rawFile}」不属于当前对话，已阻止跨对话访问。`,
      });
    }
    const payload = await inspectFile(resolved, { forTrajectory: false, mode, sheet, page });
    return sendJson(res, 200, {
      conversationId: convId,
      file: payload,
      generatedFiles: store.getFiles(convId),
    });
  }

  if (pathname === '/api/popout' && req.method === 'POST') {
    if (!validatePostToken(req, url)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const body = await readJsonBody(req);
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    if (!targetConv) {
      return sendJson(res, 400, { error: '当前视图未绑定具体对话，无法打开独立窗口。' });
    }
    const rawFile = typeof body.filePath === 'string' ? body.filePath.trim() : '';
    let resolvedFile: string | null = null;
    if (rawFile) {
      resolvedFile = resolveConversationFileParam(targetConv, rawFile);
      if (!resolvedFile) {
        return sendJson(res, 403, { error: '该文件不属于当前对话，已阻止打开独立窗口。' });
      }
    }

    const windowId = `win-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const q = new URLSearchParams();
    const token =
      process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim() ||
      url.searchParams.get('token')?.trim() ||
      String(req.headers['x-sidecar-token'] || '').trim() ||
      '';
    if (token) q.set('token', token);
    q.set('conversationId', targetConv);
    q.set('standalone', '1');
    q.set('windowId', windowId);
    const theme = body.theme === 'light' || body.theme === 'dark' ? body.theme : 'dark';
    q.set('theme', theme);
    if (resolvedFile) q.set('file', resolvedFile);
    const pageNum = Number(body.page);
    const validPage = Number.isFinite(pageNum) && pageNum > 0 ? Math.floor(pageNum) : undefined;
    if (validPage) {
      q.set('page', String(validPage));
    }

    const targetUrl = `http://127.0.0.1:${actualListenPort}/?${q.toString()}`;
    const launched = openStandaloneAppWindow(targetUrl, {
      width: typeof body.width === 'number' ? body.width : 1280,
      height: typeof body.height === 'number' ? body.height : 860,
    });
    if (!launched.ok) {
      return sendJson(res, 500, { error: launched.error || '无法启动独立窗口' });
    }
    standaloneWindows.set(targetConv, {
      active: true,
      windowId,
      filePath: resolvedFile || undefined,
      page: validPage,
      openedAt: Date.now(),
      // Give initial launch a 12s grace window for browser startup before heartbeat TTL applies
      lastHeartbeat: Date.now() + 6000,
    });
    return sendJson(res, 200, { ok: true, method: launched.method, windowId });
  }

  if (pathname === '/api/window-state' && req.method === 'POST') {
    if (!validatePostToken(req, url)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const body = await readJsonBody(req);
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    if (!targetConv) return sendJson(res, 400, { error: 'missing conversationId' });

    const action = typeof body.action === 'string' ? body.action : '';
    const winId = typeof body.windowId === 'string' ? body.windowId.trim() : '';
    const rawFile = typeof body.filePath === 'string' ? body.filePath.trim() : '';
    const rawPage = Number(body.page);
    const validPage = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : undefined;
    const prev = standaloneWindows.get(targetConv);

    if (action === 'closed') {
      if (!prev || !winId || prev.windowId === winId) {
        standaloneWindows.set(targetConv, {
          active: false,
          windowId: winId || prev?.windowId || '',
          filePath: rawFile || prev?.filePath,
          page: validPage ?? prev?.page,
          openedAt: prev?.openedAt ?? Date.now(),
          lastHeartbeat: Date.now(),
          closedAt: Date.now(),
        });
      }
      return sendJson(res, 200, { ok: true, active: false });
    }

    if (action === 'recall') {
      if (prev) {
        prev.active = false;
        prev.recallRequestedAt = Date.now();
        prev.closedAt = Date.now();
      }
      return sendJson(res, 200, {
        ok: true,
        active: false,
        filePath: prev?.filePath,
        page: prev?.page,
      });
    }

    if (action === 'heartbeat') {
      if (prev && winId && prev.windowId === winId && prev.recallRequestedAt) {
        return sendJson(res, 200, { ok: true, recallWindow: true });
      }
      standaloneWindows.set(targetConv, {
        active: true,
        windowId: winId || prev?.windowId || `win-${Date.now()}`,
        filePath: rawFile || prev?.filePath,
        page: validPage ?? prev?.page,
        openedAt: prev?.openedAt ?? Date.now(),
        lastHeartbeat: Date.now(),
      });
      return sendJson(res, 200, { ok: true, recallWindow: false });
    }

    return sendJson(res, 400, { error: 'invalid window-state action' });
  }

  if (pathname === '/api/reveal-file' && req.method === 'POST') {
    if (!validatePostToken(req, url)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const body = await readJsonBody(req);
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    const rawFile = typeof body.filePath === 'string' ? body.filePath.trim() : '';
    if (!targetConv || !rawFile) {
      return sendJson(res, 400, { error: '缺少对话 ID 或文件路径' });
    }
    const resolved = resolveConversationFileParam(targetConv, rawFile);
    if (!resolved) {
      return sendJson(res, 403, { error: '该文件不属于当前对话' });
    }
    const result = revealFileInOs(resolved);
    if (!result.ok) {
      return sendJson(res, 500, { error: result.error || '无法在文件管理器中定位文件' });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/chunk') {
    const rawFile = url.searchParams.get('filePath') || '';
    if (!convId) return sendJson(res, 403, { error: '未绑定对话' });
    const resolved = resolveConversationFileParam(convId, rawFile);
    if (!resolved) return sendJson(res, 403, { error: '该文件不属于当前对话' });

    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0));
    const length = Math.min(Math.max(1, Number(url.searchParams.get('length') ?? DEFAULT_BINARY_CHUNK)), 512 * 1024);
    const encoding = url.searchParams.get('encoding') === 'utf8' ? 'utf8' : 'base64';
    const { buffer, totalSize } =
      (encoding === 'base64' ? await readPreviewBinarySlice(resolved, offset, length) : null) ??
      readFileSlice(resolved, offset, length);
    return sendJson(res, 200, {
      offset,
      length: buffer.length,
      totalSize,
      hasMore: offset + buffer.length < totalSize,
      data: encoding === 'utf8' ? buffer.toString('utf8') : buffer.toString('base64'),
    });
  }

  if (pathname === '/api/sheet') {
    const rawFile = url.searchParams.get('filePath') || '';
    if (!convId) return sendJson(res, 403, { error: '未绑定对话' });
    const resolved = resolveConversationFileParam(convId, rawFile);
    if (!resolved) return sendJson(res, 403, { error: '该文件不属于当前对话' });

    const sortColRaw = url.searchParams.get('sortCol');
    const page = querySpreadsheetPage(resolved, {
      sheet: url.searchParams.get('sheet') || undefined,
      offset: Number(url.searchParams.get('offset') ?? 0),
      limit: Number(url.searchParams.get('limit') ?? 200),
      search: url.searchParams.get('search') || undefined,
      sortCol: sortColRaw !== null && sortColRaw !== '' ? Number(sortColRaw) : undefined,
      sortDir: url.searchParams.get('sortDir') === 'desc' ? 'desc' : 'asc',
    });
    return sendJson(res, 200, { spreadsheet: page });
  }

  if (pathname === '/api/archive-entry') {
    const rawArchive = url.searchParams.get('archivePath') || '';
    const entryPath = url.searchParams.get('entryPath') || '';
    if (!convId) return sendJson(res, 403, { error: '未绑定对话' });
    const resolved = resolveConversationFileParam(convId, rawArchive);
    if (!resolved) return sendJson(res, 403, { error: '该压缩包不属于当前对话' });

    const entry = await readArchiveEntry(resolved, entryPath);
    return sendJson(res, 200, { entry });
  }

  if (pathname === '/api/hex') {
    const rawFile = url.searchParams.get('filePath') || '';
    if (!convId) return sendJson(res, 403, { error: '未绑定对话' });
    const resolved = resolveConversationFileParam(convId, rawFile);
    if (!resolved) return sendJson(res, 403, { error: '该文件不属于当前对话' });

    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0));
    const length = Math.min(Math.max(1, Number(url.searchParams.get('length') ?? DEFAULT_HEX_SLICE)), 64 * 1024);
    const hexSlice = readHexSlice(resolved, offset, length);
    return sendJson(res, 200, { hexSlice });
  }

  if (pathname === '/api/stat') {
    const rawFile = url.searchParams.get('filePath') || '';
    if (!convId) return sendJson(res, 200, { exists: false });
    const resolved = resolveConversationFileParam(convId, rawFile);
    if (!resolved || !store.hasFile(convId, resolved, artifactsDir) || !existsSync(resolved)) {
      return sendJson(res, 200, { exists: false });
    }
    const st = statSync(resolved);
    return sendJson(res, 200, {
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      isDir: st.isDirectory(),
    });
  }

  if (pathname === '/api/pdf-asset') {
    const kind = url.searchParams.get('kind') === 'font' ? 'font' : 'cmap';
    const name = url.searchParams.get('name') || '';
    const data = readPdfAssetBase64(__dirname, kind, name);
    if (!data) {
      return sendJson(res, 404, { error: `PDF asset not found: ${kind}/${name}` });
    }
    return sendJson(res, 200, { kind, name, data });
  }

  if (pathname === '/api/relative-asset') {
    const rawBase = url.searchParams.get('baseFile') || '';
    const relPath = url.searchParams.get('relPath') || '';
    if (!convId) return sendJson(res, 403, { error: '未绑定对话' });
    const resolved = resolveConversationFileParam(convId, rawBase);
    if (!resolved) return sendJson(res, 403, { error: '该文件不属于当前对话' });
    const img = readRelativeImageAsset(resolved, relPath);
    if (!img) return sendJson(res, 404, { error: `相对图片资源不可用：${relPath}` });
    return sendJson(res, 200, img);
  }

  if (pathname === '/api/docx-fallback') {
    const rawFile = url.searchParams.get('filePath') || '';
    if (!convId) return sendJson(res, 403, { error: '未绑定对话' });
    const resolved = resolveConversationFileParam(convId, rawFile);
    if (!resolved) return sendJson(res, 403, { error: '该文件不属于当前对话' });
    const fallback = await parseDocxFallbackHtml(resolved);
    return sendJson(res, 200, fallback);
  }

  if (pathname === '/api/save-snip' && req.method === 'POST') {
    if (!validatePostToken(req, url)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const body = await readJsonBody(req);
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    if (!targetConv) return sendJson(res, 403, { error: '未绑定对话，无法保存选区截图' });
    const rawSource = String(body.sourceFile || '');
    const resolved = resolveConversationFileParam(targetConv, rawSource);
    if (!resolved) return sendJson(res, 403, { error: '该文件不属于当前对话，已阻止保存选区截图' });
    const base64Png = String(body.base64Png || '');
    const page = typeof body.page === 'number' ? body.page : undefined;
    const saved = saveConversationSnip(targetConv, resolved, base64Png, page, resolveBrainArtifactsDir(targetConv));
    return sendJson(res, 200, saved);
  }

  // Standalone Side-Pane AI Q&A endpoints (strictly per-conversation isolated, NEVER pollutes main chat!)
  if (pathname === '/api/qa-state') {
    if (!convId) {
      return sendJson(res, 200, {
        mainConversationId: '',
        qaConversationId: null,
        model: 'flash',
        messages: [],
        updatedAt: Date.now(),
      });
    }
    return sendJson(res, 200, qaManager.getState(convId));
  }

  if (pathname === '/api/qa-ask' && req.method === 'POST') {
    if (!validatePostToken(req, url)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const body = await readJsonBody(req);
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    if (!targetConv) return sendJson(res, 403, { error: '未绑定对话，无法发起侧边问答' });

    let resolvedFile: string | undefined;
    if (typeof body.filePath === 'string' && body.filePath.trim()) {
      const resolved = resolveConversationFileParam(targetConv, body.filePath);
      if (!resolved) {
        return sendJson(res, 403, { error: '该文件不属于当前对话，已阻止跨对话提问' });
      }
      resolvedFile = resolved;
    }

    const model: SideQaModelTier =
      body.model === 'pro' || body.model === 'flash_lite' || body.model === 'flash'
        ? body.model
        : 'flash';

    const state = await qaManager.ask({
      mainConversationId: targetConv,
      question: String(body.question || ''),
      filePath: resolvedFile,
      fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
      locationLabel: typeof body.locationLabel === 'string' ? body.locationLabel : undefined,
      page: typeof body.page === 'number' ? body.page : undefined,
      quote: typeof body.quote === 'string' ? body.quote : undefined,
      base64Png: typeof body.base64Png === 'string' ? body.base64Png : undefined,
      model,
      artifactsDir: resolveBrainArtifactsDir(targetConv),
    });
    return sendJson(res, 200, state);
  }

  if (pathname === '/api/qa-reset' && req.method === 'POST') {
    if (!validatePostToken(req, url)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    let body: Record<string, any> = {};
    try {
      body = await readJsonBody(req);
    } catch {
      // Allow empty / sendBeacon close signals cleanly
    }
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    if (!targetConv) return sendJson(res, 403, { error: '未绑定对话' });
    const model: SideQaModelTier | undefined =
      body.model === 'pro' || body.model === 'flash_lite' || body.model === 'flash'
        ? body.model
        : undefined;
    return sendJson(res, 200, await qaManager.reset(targetConv, model));
  }

  if (pathname === '/api/qa-cancel' && req.method === 'POST') {
    if (!validatePostToken(req, url)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const body = await readJsonBody(req).catch(() => ({} as Record<string, any>));
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    if (!targetConv) return sendJson(res, 403, { error: '未绑定对话' });
    return sendJson(res, 200, await qaManager.cancel(targetConv));
  }

  if (pathname === '/api/qa-config') {
    if (req.method === 'GET') {
      return sendJson(res, 200, qaManager.getPublicConfig());
    }
    if (req.method === 'POST') {
      if (!validatePostToken(req, url)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      const body = await readJsonBody(req);
      const provider: SideQaProviderKind | undefined =
        body.provider === 'openai_compat' || body.provider === 'gemini' || body.provider === 'antigravity'
          ? body.provider
          : undefined;
      const saved = qaManager.saveProviderConfig({
        provider,
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        modelName: typeof body.modelName === 'string' ? body.modelName : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        clearApiKey: Boolean(body.clearApiKey),
      });
      return sendJson(res, 200, saved);
    }
  }

  // Official Antigravity Sidecar Agent API endpoints (matches sidecar_sdk/index.mjs)
  if (pathname === '/_sidecar/get-conversation-metadata' && req.method === 'POST') {
    if (!validatePostToken(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readJsonBody(req);
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    if (!targetConv) return sendJson(res, 400, { error: 'missing conversationId' });
    try {
      const result = execAgentApi(['get-conversation-metadata', targetConv]);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (pathname === '/_sidecar/send-message' && req.method === 'POST') {
    if (!validatePostToken(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readJsonBody(req);
    const targetConv = (typeof body.conversationId === 'string' && body.conversationId.trim()) || convId;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!targetConv || !message) {
      return sendJson(res, 400, { error: '缺少对话 ID 或提问内容' });
    }
    try {
      const projectId = await resolveProjectIdForConversation(targetConv, body.projectId);
      const args = ['send-message'];
      if (typeof body.title === 'string' && body.title.trim()) {
        args.push('--title', body.title.trim());
      }
      args.push(targetConv, message);
      const result = execAgentApi(args, projectId);
      if (result && typeof (result as any).error === 'string' && (result as any).error.trim()) {
        return sendJson(res, 500, { error: String((result as any).error) });
      }
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (pathname === '/_sidecar/new-conversation' && req.method === 'POST') {
    if (!validatePostToken(req, url)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readJsonBody(req);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) return sendJson(res, 400, { error: 'missing message' });
    try {
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'flash';
      const result = execAgentApi(['new-conversation', '--model', model, message], body.projectId);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (pathname.startsWith('/_sidecar/')) {
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 404, { error: `Not found: ${pathname}` });
}

const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0);
let actualListenPort = port;

const server = createServer(async (req, res) => {
  const rawUrl = req.url || '/';
  const safeLogUrl = rawUrl.replace(/token=[^&]+/gi, 'token=***');
  try {
    const url = parseNormalizedUrl(rawUrl);
    const p = url.pathname;

    if (p === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(preloadJs);
      return;
    }

    if (p === '/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(readAssetFresh('app.js'));
      return;
    }

    if (p === '/app.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(readAssetFresh('app.css'));
      return;
    }

    if (p.startsWith('/api/') || p.startsWith('/_sidecar/') || p === '/health' || p === '/healthz') {
      await handleApi(url, req, res);
      return;
    }

    // Serve clean external-asset HTML shell for '/' and any SPA / view route
    const token =
      url.searchParams.get('token') ||
      String(req.headers['x-sidecar-token'] || '') ||
      process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
      '';
    const rawTheme = url.searchParams.get('theme');
    const themeHint: 'dark' | 'light' | undefined =
      rawTheme === 'dark' || rawTheme === 'light' ? rawTheme : undefined;
    process.stderr.write(`[file-preview-sidecar] page ${req.method} ${safeLogUrl} (hasToken=${Boolean(token)})\n`);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(buildShellHtml(token, themeHint));
  } catch (err) {
    process.stderr.write(`[file-preview-sidecar] err ${safeLogUrl}: ${err instanceof Error ? err.message : String(err)}\n`);
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  actualListenPort = typeof addr === 'object' && addr ? addr.port : port;
  process.stderr.write(`[file-preview-sidecar] listening on http://127.0.0.1:${actualListenPort} (dataDir=${dataDir})\n`);
});
