import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { saveConversationSnip } from './assets-helper.js';
import { resolveAppDataRoot } from './transcript-scanner.js';

export type SideQaModelTier = 'flash' | 'pro' | 'flash_lite';
export type SideQaProviderKind = 'antigravity' | 'openai_compat' | 'gemini';

export interface SideQaProviderConfig {
  provider: SideQaProviderKind;
  baseUrl?: string;
  modelName?: string;
  apiKey?: string;
}

export interface SideQaPublicConfig {
  provider: SideQaProviderKind;
  baseUrl: string;
  modelName: string;
  hasApiKey: boolean;
}

export interface SideQaMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  filePath?: string;
  fileName?: string;
  locationLabel?: string;
  quote?: string;
  snipPath?: string;
  snipThumb?: string;
  status?: 'pending' | 'done' | 'error';
  statusDetail?: string;
  error?: string;
  afterStepIndex?: number;
}

export interface SideQaState {
  mainConversationId: string;
  qaConversationId: string | null;
  model: SideQaModelTier;
  provider: SideQaProviderKind;
  messages: SideQaMessage[];
  updatedAt: number;
}

export interface SideQaAskRequest {
  mainConversationId: string;
  question: string;
  filePath?: string;
  fileName?: string;
  locationLabel?: string;
  page?: number;
  quote?: string;
  base64Png?: string;
  model?: SideQaModelTier;
  artifactsDir?: string;
}

const SIDE_QA_TAG = 'file-preview-side-qa';

const SYSTEM_RULES = [
  '你现在是 Antigravity「文件预览侧边问答助手」，在侧边栏中专门解答用户针对预览文件的划词与框选提问。',
  '请严格遵守以下规则：',
  '1. 仅作阅读分析与问答，严禁修改、创建或删除工作区中的任何文件，严禁执行有副作用的终端命令。',
  '2. 回答直接、准确、结构清晰，使用中文并合理使用 Markdown 列表、表格和 LaTeX 数学公式。',
  '3. 如果附带了选区截图（图像或截图路径），请先仔细查看画面中的图表、电路、公式或表格细节后再回答。',
].join('\n');

function sanitizeConvId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
}

function unwrapConversation(res: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!res || typeof res !== 'object') return null;
  if (res.conversation && typeof res.conversation === 'object') {
    return res.conversation as Record<string, any>;
  }
  if (typeof res.id === 'string' && res.id.trim()) {
    return res;
  }
  return null;
}

function normalizeProjectId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'outside-of-project') return undefined;
  return trimmed;
}

/**
 * Official Antigravity Connect HTTP+JSON ConversationService client
 * (documented in Antigravity's built-in `conversations` skill).
 */
async function callConversationService(
  method: 'CreateConversation' | 'GetConversation' | 'ListConversations' | 'UpdateConversation' | 'DeleteConversation',
  body: Record<string, unknown>,
): Promise<Record<string, any>> {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!addr || !csrf) {
    throw new Error('缺少 Antigravity 本地服务地址或 CSRF 令牌');
  }
  const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ConversationService.${method} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return text.trim() ? (JSON.parse(text) as Record<string, any>) : {};
}

async function resolveProjectIdForConv(convId: string): Promise<string | undefined> {
  try {
    const res = await callConversationService('GetConversation', { conversationId: convId });
    const conv = unwrapConversation(res);
    if (conv) {
      return normalizeProjectId(conv?.metadata?.projectId);
    }
  } catch {
    // fallback to process env
  }
  return normalizeProjectId(process.env.ANTIGRAVITY_PROJECT_ID);
}

async function archiveConversationQuietly(convId: string | null | undefined): Promise<boolean> {
  if (!convId || !convId.trim()) return false;
  try {
    await callConversationService('UpdateConversation', {
      conversationId: convId.trim(),
      annotations: { archived: true },
    });
    return true;
  } catch {
    return false;
  }
}

async function deleteConversationQuietly(convId: string | null | undefined): Promise<void> {
  if (!convId || !convId.trim()) return;
  try {
    await callConversationService('DeleteConversation', { conversationId: convId.trim() });
  } catch {
    // already deleted or LS unavailable
  }
}

function execAgentApiSendMessage(targetConvId: string, content: string, projectId?: string): Record<string, any> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (projectId && projectId.trim()) {
    env.ANTIGRAVITY_PROJECT_ID = projectId.trim();
  } else {
    delete env.ANTIGRAVITY_PROJECT_ID;
  }
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const execArgs = exe
    ? ['agentapi', 'send-message', targetConvId, content]
    : ['send-message', targetConvId, content];
  const out = execFileSync(file, execArgs, {
    encoding: 'utf8',
    env,
    timeout: 20_000,
    windowsHide: true,
  });
  return out.trim() ? (JSON.parse(out) as Record<string, any>) : {};
}

function getTranscriptPath(convId: string): string {
  return join(resolveAppDataRoot(), 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

async function isQaConversationAlive(qaConvId: string): Promise<boolean> {
  if (!qaConvId || !existsSync(getTranscriptPath(qaConvId))) return false;
  try {
    const res = await callConversationService('GetConversation', { conversationId: qaConvId });
    return Boolean(unwrapConversation(res)?.id);
  } catch {
    return false;
  }
}

function getLatestStepIndex(convId: string): number {
  const p = getTranscriptPath(convId);
  if (!existsSync(p)) return -1;
  try {
    const raw = readFileSync(p, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (typeof obj.step_index === 'number') return obj.step_index;
      } catch {
        continue;
      }
    }
    return -1;
  } catch {
    return -1;
  }
}

interface TranscriptReplyCheck {
  done: boolean;
  replyText?: string;
  error?: string;
  statusDetail?: string;
  transcriptExists: boolean;
  latestStepIndex: number;
  toolCallCount: number;
  lastActivityAt?: number;
}

function checkTranscriptReply(qaConvId: string, afterStepIndex: number): TranscriptReplyCheck {
  const p = getTranscriptPath(qaConvId);
  if (!existsSync(p)) {
    return {
      done: false,
      statusDetail: '正在启动临时侧边问答...',
      transcriptExists: false,
      latestStepIndex: afterStepIndex,
      toolCallCount: 0,
    };
  }
  let fileMtime: number | undefined;
  try {
    fileMtime = statSync(p).mtimeMs;
  } catch {
    fileMtime = undefined;
  }
  try {
    const raw = readFileSync(p, 'utf8');
    const lines = raw.split(/\r?\n/);
    let latestDetail = '正在思考中...';
    let finalReply: string | undefined;
    let errorMsg: string | undefined;
    let latestStepIndex = afterStepIndex;
    let toolCallCount = 0;
    let lastActivityAt = fileMtime;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: any;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const idx = typeof obj.step_index === 'number' ? obj.step_index : -1;
      if (idx <= afterStepIndex) continue;

      if (idx > latestStepIndex) {
        latestStepIndex = idx;
      }
      if (typeof obj.created_at === 'string') {
        const ts = Date.parse(obj.created_at);
        if (Number.isFinite(ts) && (!lastActivityAt || ts > lastActivityAt)) {
          lastActivityAt = ts;
        }
      }

      // Only treat top-level fatal error records as turn failures; individual tool
      // steps (`GENERIC` / tool result with `status === 'ERROR'`, e.g. a transient
      // `search_web` network EOF) are recoverable by the model on subsequent steps.
      if (obj.type === 'ERROR' || obj.type === 'ERROR_MESSAGE') {
        errorMsg =
          typeof obj.content === 'string' && obj.content.trim()
            ? obj.content.trim().slice(0, 240)
            : '后台问答执行出错';
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
        if (hasTools) {
          toolCallCount += 1;
          const toolNames = obj.tool_calls
            .map((tc: any) => String(tc?.name || tc?.function?.name || ''))
            .filter(Boolean);
          if (toolNames.some((n: string) => /search_web|web_search/i.test(n))) {
            latestDetail = `正在联网核查（第 ${toolCallCount} 步）...`;
          } else if (toolNames.some((n: string) => /read_file/i.test(n))) {
            latestDetail = `正在读取文件/选区截图（第 ${toolCallCount} 步）...`;
          } else if (toolNames.length > 0) {
            latestDetail = `正在调用工具 ${toolNames[0]}（第 ${toolCallCount} 步）...`;
          } else {
            latestDetail = `正在分析中（第 ${toolCallCount} 步）...`;
          }
          finalReply = undefined;
          errorMsg = undefined;
        } else if (
          obj.status === 'DONE' &&
          typeof obj.content === 'string' &&
          obj.content.trim().length > 0
        ) {
          finalReply = obj.content.trim();
          errorMsg = undefined;
        } else if (obj.thinking) {
          latestDetail =
            toolCallCount > 0
              ? `已完成 ${toolCallCount} 步检索/分析，正在整理回答...`
              : '正在深度推理...';
        }
      }
    }

    if (finalReply !== undefined) {
      return {
        done: true,
        replyText: finalReply,
        transcriptExists: true,
        latestStepIndex,
        toolCallCount,
        lastActivityAt,
      };
    }
    if (errorMsg) {
      return {
        done: false,
        error: errorMsg,
        transcriptExists: true,
        latestStepIndex,
        toolCallCount,
        lastActivityAt,
      };
    }
    return {
      done: false,
      statusDetail: latestDetail,
      transcriptExists: true,
      latestStepIndex,
      toolCallCount,
      lastActivityAt,
    };
  } catch {
    return {
      done: false,
      statusDetail: '正在读取回复...',
      transcriptExists: true,
      latestStepIndex: afterStepIndex,
      toolCallCount: 0,
      lastActivityAt: fileMtime,
    };
  }
}

function buildDirectUserText(msg: SideQaMessage): string {
  const parts: string[] = [];
  if (msg.filePath) {
    const loc = msg.locationLabel ? `（${msg.locationLabel}）` : '';
    parts.push(`当前预览文件：\`${msg.fileName || basename(msg.filePath)}\`${loc}`);
  }
  if (msg.quote) {
    parts.push(`选中/框选摘录：\n\`\`\`\n${msg.quote}\n\`\`\``);
  }
  parts.push(`提问：${msg.text}`);
  return parts.join('\n\n');
}

function createCombinedAbortSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onAbort);
      }
    },
  };
}

async function callDirectOpenAiCompat(
  cfg: SideQaProviderConfig,
  history: SideQaMessage[],
  latestUser: SideQaMessage,
  imageDataUrl?: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  const base = (cfg.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const model = (cfg.modelName || 'gpt-4o-mini').trim();

  const messages: any[] = [{ role: 'system', content: SYSTEM_RULES }];
  for (const m of history) {
    if (m.role === 'user') {
      messages.push({ role: 'user', content: buildDirectUserText(m) });
    } else if (m.role === 'assistant' && m.status === 'done' && m.text) {
      messages.push({ role: 'assistant', content: m.text });
    }
  }

  const latestText = buildDirectUserText(latestUser);
  if (imageDataUrl) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: latestText },
        { type: 'image_url', image_url: { url: imageDataUrl } },
      ],
    });
  } else {
    messages.push({ role: 'user', content: latestText });
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey?.trim()) {
    headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
  }

  const { signal, cleanup } = createCombinedAbortSignal(180_000, abortSignal);
  let res: Response;
  let raw: string;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, temperature: 0.3 }),
      signal,
    });
    raw = await res.text();
  } finally {
    cleanup();
  }
  if (!res.ok) {
    throw new Error(`直连模型接口返回 HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
  const json = JSON.parse(raw);
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const joined = content.map((p: any) => p?.text || '').join('').trim();
    if (joined) return joined;
  }
  throw new Error('模型接口未返回有效文本内容');
}

async function callDirectGemini(
  cfg: SideQaProviderConfig,
  history: SideQaMessage[],
  latestUser: SideQaMessage,
  imageDataUrl?: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  const apiKey = cfg.apiKey?.trim();
  if (!apiKey) {
    throw new Error('请先在侧边问答设置中填入 Gemini API Key');
  }
  const base = (cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const model = (cfg.modelName || 'gemini-2.5-flash').trim();
  const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents: any[] = [];
  for (const m of history) {
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: buildDirectUserText(m) }] });
    } else if (m.role === 'assistant' && m.status === 'done' && m.text) {
      contents.push({ role: 'model', parts: [{ text: m.text }] });
    }
  }

  const latestParts: any[] = [{ text: buildDirectUserText(latestUser) }];
  if (imageDataUrl) {
    const base64 = imageDataUrl.replace(/^data:image\/[^;]+;base64,/i, '').trim();
    if (base64) {
      latestParts.push({ inline_data: { mime_type: 'image/png', data: base64 } });
    }
  }
  contents.push({ role: 'user', parts: latestParts });

  const { signal, cleanup } = createCombinedAbortSignal(180_000, abortSignal);
  let res: Response;
  let raw: string;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_RULES }] },
        contents,
      }),
      signal,
    });
    raw = await res.text();
  } finally {
    cleanup();
  }
  if (!res.ok) {
    throw new Error(`Gemini API 返回 HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
  const json = JSON.parse(raw);
  const parts = json?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const text = parts.map((p: any) => p?.text || '').join('').trim();
    if (text) return text;
  }
  throw new Error('Gemini API 未返回有效回复');
}

const STARTUP_NO_TRANSCRIPT_MS = 30_000;
const STALL_NO_ACTIVITY_MS = 180_000;
const HARD_MAX_ELAPSED_MS = 600_000;

/**
 * Truly Ephemeral, Invisible, Auto-Deleting Side-Pane Q&A Manager.
 *
 * Uses Antigravity's official `product.v1.ConversationService` API:
 * - On ask: creates temporary conversation with tag `file-preview-side-qa`; archives after
 *   turn completion so it NEVER appears in `项目列表` OR `会话列表`!
 * - On close/clear/unload/switch: calls `DeleteConversation` to permanently remove the
 *   temporary conversation and unlinks all temporary `snip_*.png` files.
 * - On startup: sweeps any orphaned `file-preview-side-qa` conversations left over from crashes.
 * - Also supports direct OpenAI-compatible / Ollama / Gemini APIs for pure in-memory Q&A.
 */
export class SideQaManager {
  private readonly dataDir: string;
  private readonly conversationsRoot: string;
  private readonly configPath: string;
  private readonly sessions = new Map<string, SideQaState>();
  private readonly sessionProjectIds = new Map<string, string | undefined>();
  private readonly sessionQaModels = new Map<string, SideQaModelTier>();
  private readonly sessionSnipFiles = new Map<string, Set<string>>();
  private readonly archivedQaIds = new Set<string>();
  private readonly archiveInFlight = new Map<string, Promise<void>>();
  private readonly runStateProbes = new Map<string, { lastAt: number; idleCount: number; inFlight: boolean }>();
  private readonly msgProgress = new Map<string, { lastStepIndex: number; lastActivityAt: number; lastRunningAt: number }>();
  private readonly directAborts = new Map<string, AbortController>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.conversationsRoot = join(dataDir, 'conversations');
    this.configPath = join(dataDir, 'qa-provider.json');
    mkdirSync(this.conversationsRoot, { recursive: true });
    // Sweep any orphaned temporary side-QA conversations left over from prior restarts/crashes
    void this.sweepOrphanedQaConversations();
  }

  private async sweepOrphanedQaConversations(): Promise<void> {
    if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) return;
    try {
      const res = await callConversationService('ListConversations', {
        pageSize: 50,
        tags: [SIDE_QA_TAG],
        includeArchived: true,
      });
      const list = Array.isArray(res?.conversations) ? res.conversations : [];
      for (const c of list) {
        if (c?.id) {
          await deleteConversationQuietly(String(c.id));
        }
      }
    } catch {
      // non-fatal on startup
    }
  }

  private legacyDiskStatePath(mainConvId: string): string {
    return join(this.conversationsRoot, sanitizeConvId(mainConvId), 'side-qa.json');
  }

  private loadProviderConfig(): SideQaProviderConfig {
    if (existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<SideQaProviderConfig>;
        const provider: SideQaProviderKind =
          parsed.provider === 'openai_compat' || parsed.provider === 'gemini'
            ? parsed.provider
            : 'antigravity';
        return {
          provider,
          baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
          modelName: typeof parsed.modelName === 'string' ? parsed.modelName : '',
          apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
        };
      } catch {
        // ignore corrupt config
      }
    }
    return { provider: 'antigravity', baseUrl: '', modelName: '', apiKey: '' };
  }

  getPublicConfig(): SideQaPublicConfig {
    const cfg = this.loadProviderConfig();
    return {
      provider: cfg.provider,
      baseUrl: cfg.baseUrl || '',
      modelName: cfg.modelName || '',
      hasApiKey: Boolean(cfg.apiKey && cfg.apiKey.trim()),
    };
  }

  saveProviderConfig(next: {
    provider?: SideQaProviderKind;
    baseUrl?: string;
    modelName?: string;
    apiKey?: string;
    clearApiKey?: boolean;
  }): SideQaPublicConfig {
    const prev = this.loadProviderConfig();
    const provider: SideQaProviderKind =
      next.provider === 'openai_compat' || next.provider === 'gemini' || next.provider === 'antigravity'
        ? next.provider
        : prev.provider;
    const merged: SideQaProviderConfig = {
      provider,
      baseUrl: typeof next.baseUrl === 'string' ? next.baseUrl.trim() : prev.baseUrl || '',
      modelName: typeof next.modelName === 'string' ? next.modelName.trim() : prev.modelName || '',
      apiKey: next.clearApiKey
        ? ''
        : typeof next.apiKey === 'string' && next.apiKey.trim()
          ? next.apiKey.trim()
          : prev.apiKey || '',
    };
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.configPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    renameSync(tmp, this.configPath);
    return this.getPublicConfig();
  }

  private getOrInitSession(mainConvId: string): SideQaState {
    const key = sanitizeConvId(mainConvId);
    const existing = this.sessions.get(key);
    if (existing) {
      existing.provider = this.loadProviderConfig().provider;
      return existing;
    }
    try {
      const legacy = this.legacyDiskStatePath(mainConvId);
      if (existsSync(legacy)) unlinkSync(legacy);
    } catch {
      // ignore
    }
    const fresh: SideQaState = {
      mainConversationId: mainConvId,
      qaConversationId: null,
      model: 'flash',
      provider: this.loadProviderConfig().provider,
      messages: [],
      updatedAt: Date.now(),
    };
    this.sessions.set(key, fresh);
    return fresh;
  }

  private scheduleArchiveIfIdle(qaId: string, state: SideQaState): void {
    if (!qaId || this.archivedQaIds.has(qaId) || this.archiveInFlight.has(qaId)) return;
    if (state.qaConversationId !== qaId) return;
    if (state.messages.some((m) => m.role === 'assistant' && m.status === 'pending')) return;

    const p = (async () => {
      if (state.qaConversationId !== qaId) return;
      if (state.messages.some((m) => m.role === 'assistant' && m.status === 'pending')) return;
      const ok = await archiveConversationQuietly(qaId);
      if (ok && state.qaConversationId === qaId) {
        this.archivedQaIds.add(qaId);
      }
    })().finally(() => {
      this.archiveInFlight.delete(qaId);
    });
    this.archiveInFlight.set(qaId, p);
  }

  private maybeProbePendingRunState(state: SideQaState, qaId: string, msg: SideQaMessage): void {
    const now = Date.now();
    const probe = this.runStateProbes.get(msg.id) ?? { lastAt: 0, idleCount: 0, inFlight: false };
    if (probe.inFlight || now - probe.lastAt < 3_500) return;

    probe.inFlight = true;
    probe.lastAt = now;
    this.runStateProbes.set(msg.id, probe);

    void callConversationService('GetConversation', { conversationId: qaId })
      .then((res) => {
        const conv = unwrapConversation(res);
        if (!conv?.id) {
          if (msg.status === 'pending') {
            msg.status = 'error';
            msg.error = '临时侧边问答会话已失效，请点击「重试本题」。';
            msg.statusDetail = undefined;
            state.updatedAt = Date.now();
          }
          if (state.qaConversationId === qaId) {
            state.qaConversationId = null;
          }
          this.archivedQaIds.delete(qaId);
          this.runStateProbes.delete(msg.id);
          this.msgProgress.delete(msg.id);
          return;
        }

        const runState = conv?.state?.runState;
        if (runState === 'RUN_STATE_IDLE') {
          const afterStep = typeof msg.afterStepIndex === 'number' ? msg.afterStepIndex : -1;
          const recheck = checkTranscriptReply(qaId, afterStep);
          if (recheck.done && recheck.replyText) {
            msg.text = recheck.replyText;
            msg.status = 'done';
            msg.statusDetail = undefined;
            msg.error = undefined;
            state.updatedAt = Date.now();
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            this.scheduleArchiveIfIdle(qaId, state);
            return;
          }
          if (recheck.error) {
            msg.status = 'error';
            msg.error = recheck.error;
            msg.statusDetail = undefined;
            state.updatedAt = Date.now();
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            this.scheduleArchiveIfIdle(qaId, state);
            return;
          }

          probe.idleCount += 1;
          if (probe.idleCount >= 2 && msg.status === 'pending') {
            msg.status = 'error';
            msg.error = '侧边问答任务已中断或未返回内容，请点击「重试本题」或切换模型。';
            msg.statusDetail = undefined;
            state.updatedAt = Date.now();
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            if (state.qaConversationId === qaId) {
              state.qaConversationId = null;
            }
            this.archivedQaIds.delete(qaId);
            void deleteConversationQuietly(qaId);
          }
        } else {
          probe.idleCount = 0;
          if (runState === 'RUN_STATE_RUNNING') {
            const prog = this.msgProgress.get(msg.id);
            if (prog) {
              prog.lastRunningAt = Date.now();
            }
          }
        }
      })
      .catch(() => {
        // transient LS query failure; keep polling until timeout
      })
      .finally(() => {
        const cur = this.runStateProbes.get(msg.id);
        if (cur) cur.inFlight = false;
      });
  }

  getState(mainConvId: string): SideQaState {
    const state = this.getOrInitSession(mainConvId);
    const qaId = state.qaConversationId;

    if (state.provider === 'antigravity' && qaId) {
      const now = Date.now();
      for (const msg of state.messages) {
        if (msg.role === 'assistant' && msg.status === 'pending') {
          const afterStep = typeof msg.afterStepIndex === 'number' ? msg.afterStepIndex : -1;
          const check = checkTranscriptReply(qaId, afterStep);
          const elapsed = now - msg.createdAt;
          let prog = this.msgProgress.get(msg.id);
          if (!prog) {
            prog = {
              lastStepIndex: afterStep,
              lastActivityAt: msg.createdAt,
              lastRunningAt: msg.createdAt,
            };
            this.msgProgress.set(msg.id, prog);
          }
          if (check.latestStepIndex > prog.lastStepIndex) {
            prog.lastStepIndex = check.latestStepIndex;
            prog.lastActivityAt = Math.max(prog.lastActivityAt, check.lastActivityAt ?? now);
          }
          if (check.lastActivityAt && check.lastActivityAt > prog.lastActivityAt) {
            prog.lastActivityAt = check.lastActivityAt;
          }

          if (check.done && check.replyText) {
            msg.text = check.replyText;
            msg.status = 'done';
            msg.statusDetail = undefined;
            msg.error = undefined;
            state.updatedAt = now;
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            this.scheduleArchiveIfIdle(qaId, state);
          } else if (check.error) {
            msg.status = 'error';
            msg.error = check.error;
            msg.statusDetail = undefined;
            state.updatedAt = now;
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            this.scheduleArchiveIfIdle(qaId, state);
          } else if (!check.transcriptExists && elapsed > STARTUP_NO_TRANSCRIPT_MS) {
            void deleteConversationQuietly(qaId);
            this.archivedQaIds.delete(qaId);
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            state.qaConversationId = null;
            msg.status = 'error';
            msg.error = '临时侧边问答会话启动异常，请点击「重试本题」。';
            msg.statusDetail = undefined;
            state.updatedAt = now;
          } else if (elapsed > HARD_MAX_ELAPSED_MS) {
            void deleteConversationQuietly(qaId);
            this.archivedQaIds.delete(qaId);
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            state.qaConversationId = null;
            msg.status = 'error';
            msg.error = '侧边问答任务已超过 10 分钟上限，已自动中止；重型全文任务建议发送到左侧主对话处理。';
            msg.statusDetail = undefined;
            state.updatedAt = now;
          } else if (now - prog.lastActivityAt > STALL_NO_ACTIVITY_MS) {
            void deleteConversationQuietly(qaId);
            this.archivedQaIds.delete(qaId);
            this.runStateProbes.delete(msg.id);
            this.msgProgress.delete(msg.id);
            state.qaConversationId = null;
            msg.status = 'error';
            msg.error = '侧边问答已超过 3 分钟无新进展，已自动中止，请点击「重试本题」或清空重来。';
            msg.statusDetail = undefined;
            state.updatedAt = now;
          } else {
            const baseDetail = check.statusDetail || '正在思考中...';
            const elapsedBuckets = Math.floor(elapsed / 5_000) * 5;
            const decorated =
              elapsedBuckets >= 10 ? `${baseDetail}（已耗时 ${elapsedBuckets}s）` : baseDetail;
            if (msg.statusDetail !== decorated) {
              msg.statusDetail = decorated;
              state.updatedAt = now;
            }
            if (check.transcriptExists && elapsed > 6_000) {
              this.maybeProbePendingRunState(state, qaId, msg);
            }
          }
        }
      }
    }

    return state;
  }

  /**
   * Manually stop an in-flight side Q&A turn without clearing conversation history.
   */
  async cancel(mainConvId: string): Promise<SideQaState> {
    const key = sanitizeConvId(mainConvId);
    const state = this.getOrInitSession(mainConvId);
    const oldQaId = state.qaConversationId;

    for (const msg of state.messages) {
      if (msg.role === 'assistant' && msg.status === 'pending') {
        msg.status = 'error';
        msg.error = '已手动停止本次回答。';
        msg.statusDetail = undefined;
        this.runStateProbes.delete(msg.id);
        this.msgProgress.delete(msg.id);
        const ac = this.directAborts.get(msg.id);
        if (ac) {
          this.directAborts.delete(msg.id);
          ac.abort(new Error('已手动停止本次回答。'));
        }
      }
    }

    if (state.provider === 'antigravity' && oldQaId) {
      state.qaConversationId = null;
      this.archivedQaIds.delete(oldQaId);
      this.archiveInFlight.delete(oldQaId);
      this.sessionQaModels.delete(key);
      await deleteConversationQuietly(oldQaId);
    }

    state.updatedAt = Date.now();
    return state;
  }

  /**
   * Permanently delete the temporary Antigravity Q&A conversation (via official
   * `ConversationService.DeleteConversation`), unlink temporary snip PNGs, and wipe
   * all in-memory messages. Triggered automatically on close / clear / unload / switch!
   */
  async reset(mainConvId: string, model?: SideQaModelTier): Promise<SideQaState> {
    const key = sanitizeConvId(mainConvId);
    const prev = this.sessions.get(key);
    const oldQaId = prev?.qaConversationId;

    if (prev) {
      for (const m of prev.messages) {
        this.runStateProbes.delete(m.id);
        this.msgProgress.delete(m.id);
        const ac = this.directAborts.get(m.id);
        if (ac) {
          this.directAborts.delete(m.id);
          ac.abort(new Error('已清空对话'));
        }
      }
    }

    // Immediately replace in-memory session first so UI sees instant wipe
    const next: SideQaState = {
      mainConversationId: mainConvId,
      qaConversationId: null,
      model: model ?? prev?.model ?? 'flash',
      provider: this.loadProviderConfig().provider,
      messages: [],
      updatedAt: Date.now(),
    };
    this.sessions.set(key, next);
    this.sessionProjectIds.delete(key);
    this.sessionQaModels.delete(key);

    // Delete temporary cropped PNGs
    const snips = this.sessionSnipFiles.get(key);
    if (snips) {
      for (const p of snips) {
        try {
          if (existsSync(p)) unlinkSync(p);
        } catch {
          // ignore
        }
      }
      snips.clear();
    }

    // Remove legacy disk cache if any
    try {
      const legacy = this.legacyDiskStatePath(mainConvId);
      if (existsSync(legacy)) unlinkSync(legacy);
    } catch {
      // ignore
    }

    // Permanently delete the temporary background conversation from Antigravity!
    if (oldQaId) {
      this.archivedQaIds.delete(oldQaId);
      this.archiveInFlight.delete(oldQaId);
      await deleteConversationQuietly(oldQaId);
    }

    return next;
  }

  async ask(req: SideQaAskRequest): Promise<SideQaState> {
    const state = this.getOrInitSession(req.mainConversationId);
    const key = sanitizeConvId(req.mainConversationId);
    const cfg = this.loadProviderConfig();
    state.provider = cfg.provider;
    const model: SideQaModelTier = req.model ?? state.model ?? 'flash';
    state.model = model;

    const question = req.question.trim() || '请详细解释并分析这部分内容。';
    const fileName = req.fileName || (req.filePath ? basename(req.filePath) : undefined);
    const now = Date.now();
    const turnId = `qa-${now}-${Math.random().toString(36).slice(2, 6)}`;

    let snipPath: string | undefined;
    let snipThumb: string | undefined;
    if (req.base64Png) {
      const rawDataUrl = req.base64Png.startsWith('data:image/')
        ? req.base64Png
        : `data:image/png;base64,${req.base64Png}`;
      if (rawDataUrl.length <= 600_000) {
        snipThumb = rawDataUrl;
      }
      if (cfg.provider === 'antigravity' && req.filePath) {
        const saved = saveConversationSnip(
          req.mainConversationId,
          req.filePath,
          req.base64Png,
          req.page,
          req.artifactsDir,
        );
        snipPath = saved.snipPath;
        let set = this.sessionSnipFiles.get(key);
        if (!set) {
          set = new Set();
          this.sessionSnipFiles.set(key, set);
        }
        set.add(saved.snipPath);
      }
    }

    const userMsg: SideQaMessage = {
      id: `${turnId}-u`,
      role: 'user',
      text: question,
      createdAt: now,
      filePath: req.filePath,
      fileName,
      locationLabel: req.locationLabel,
      quote: req.quote ? req.quote.trim().slice(0, 2600) : undefined,
      snipPath,
      snipThumb,
    };

    const assistantMsg: SideQaMessage = {
      id: `${turnId}-a`,
      role: 'assistant',
      text: '',
      createdAt: now + 1,
      status: 'pending',
      statusDetail:
        cfg.provider !== 'antigravity'
          ? '正在直连模型作答（零痕迹）...'
          : snipPath
            ? '正在查看选区截图并作答...'
            : '正在思考中...',
      afterStepIndex: -1,
    };

    const priorHistory = state.messages.slice(-10);
    state.messages.push(userMsg, assistantMsg);
    if (state.messages.length > 40) {
      state.messages = state.messages.slice(-40);
    }
    state.updatedAt = Date.now();

    // Branch A: Direct Ephemeral LLM API (OpenAI-compat / Ollama / Gemini)
    if (cfg.provider === 'openai_compat' || cfg.provider === 'gemini') {
      const imgUrl = req.base64Png
        ? req.base64Png.startsWith('data:image/')
          ? req.base64Png
          : `data:image/png;base64,${req.base64Png}`
        : undefined;
      const ac = new AbortController();
      this.directAborts.set(assistantMsg.id, ac);
      const runDirect =
        cfg.provider === 'gemini'
          ? callDirectGemini(cfg, priorHistory, userMsg, imgUrl, ac.signal)
          : callDirectOpenAiCompat(cfg, priorHistory, userMsg, imgUrl, ac.signal);

      void runDirect
        .then((reply) => {
          if (state.messages.includes(assistantMsg) && assistantMsg.status === 'pending') {
            assistantMsg.text = reply;
            assistantMsg.status = 'done';
            assistantMsg.statusDetail = undefined;
            assistantMsg.error = undefined;
            state.updatedAt = Date.now();
          }
        })
        .catch((err) => {
          if (state.messages.includes(assistantMsg) && assistantMsg.status === 'pending') {
            assistantMsg.status = 'error';
            assistantMsg.statusDetail = undefined;
            assistantMsg.error = err instanceof Error ? err.message : String(err);
            state.updatedAt = Date.now();
          }
        })
        .finally(() => {
          this.directAborts.delete(assistantMsg.id);
        });

      return state;
    }

    // Branch B: Antigravity ConversationService (kept unarchived while Turn 1 runs so the LS
    // never cancels the active cascade; archived automatically on completion -> hidden from
    // sidebar, and permanently deleted via DeleteConversation on close/clear/unload!)
    let recreated = false;
    if (state.qaConversationId) {
      const pendingArchive = this.archiveInFlight.get(state.qaConversationId);
      if (pendingArchive) {
        await pendingArchive;
      }
      const prevModel = this.sessionQaModels.get(key);
      const modelChanged = Boolean(prevModel && prevModel !== model);
      if (modelChanged || !(await isQaConversationAlive(state.qaConversationId))) {
        const staleId = state.qaConversationId;
        state.qaConversationId = null;
        this.archivedQaIds.delete(staleId);
        this.sessionQaModels.delete(key);
        void deleteConversationQuietly(staleId);
        recreated = true;
      }
    }

    const buildPrompt = (includeSystem: boolean, includeRecap: boolean): string => {
      const parts: string[] = [];
      if (includeSystem) {
        parts.push(SYSTEM_RULES);
        if (includeRecap) {
          const recent = priorHistory
            .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.status === 'done' && m.text))
            .slice(-4);
          if (recent.length > 0) {
            const recap = recent
              .map((m) => `${m.role === 'user' ? '此前提问' : '此前回答'}：${m.text.slice(0, 300)}`)
              .join('\n');
            parts.push(`附：此前侧边问答简略上下文：\n${recap}`);
          }
        }
      }
      if (req.filePath) {
        const loc = req.locationLabel ? `（${req.locationLabel}）` : '';
        parts.push(`当前预览文件：\`${req.filePath}\`${loc}`);
      }
      if (snipPath) {
        parts.push(`用户框选区域截图：\`${snipPath}\`（请先用 read_file 查看该截图再回答）`);
      }
      if (userMsg.quote) {
        parts.push(`用户选中/框选摘录：\n\`\`\`\n${userMsg.quote}\n\`\`\``);
      }
      parts.push(`用户提问：${question}`);
      return parts.join('\n\n');
    };

    let projectId: string | undefined;
    if (this.sessionProjectIds.has(key)) {
      projectId = this.sessionProjectIds.get(key);
    } else {
      projectId = await resolveProjectIdForConv(req.mainConversationId);
      this.sessionProjectIds.set(key, projectId);
    }

    const startFreshHidden = async () => {
      const title = `[临时预览问答] ${fileName ? fileName.slice(0, 28) : '文件'}`;
      const createBody: Record<string, unknown> = {
        title,
        model,
        tags: [SIDE_QA_TAG],
        prompt: [{ text: buildPrompt(true, recreated || priorHistory.length > 0) }],
      };
      if (projectId) createBody.projectId = projectId;

      const created = await callConversationService('CreateConversation', createBody);
      const newId = String(unwrapConversation(created)?.id || '').trim();
      if (!newId) {
        throw new Error('未能创建临时侧边问答会话');
      }
      // NOTE: Do NOT call UpdateConversation({ archived: true }) while Turn 1 is running —
      // Antigravity cancels an active cascade when archived during execution.
      // `scheduleArchiveIfIdle()` archives it once Turn 1 completes.
      state.qaConversationId = newId;
      this.sessionQaModels.set(key, model);
      assistantMsg.afterStepIndex = -1;
    };

    try {
      if (!state.qaConversationId) {
        await startFreshHidden();
      } else {
        const activeQaId = state.qaConversationId;
        const pendingArchive = this.archiveInFlight.get(activeQaId);
        if (pendingArchive) {
          await pendingArchive;
        }
        const watermark = getLatestStepIndex(activeQaId);
        assistantMsg.afterStepIndex = watermark;
        try {
          const sent = execAgentApiSendMessage(activeQaId, buildPrompt(false, false), projectId);
          if (sent?.error) {
            state.qaConversationId = null;
            this.archivedQaIds.delete(activeQaId);
            this.sessionQaModels.delete(key);
            await deleteConversationQuietly(activeQaId);
            recreated = true;
            await startFreshHidden();
          }
        } catch {
          // If send-message fails (e.g., project mismatch or vanished thread), cleanly recreate hidden thread!
          state.qaConversationId = null;
          this.archivedQaIds.delete(activeQaId);
          this.sessionQaModels.delete(key);
          await deleteConversationQuietly(activeQaId);
          recreated = true;
          await startFreshHidden();
        }
      }
    } catch (err) {
      assistantMsg.status = 'error';
      assistantMsg.statusDetail = undefined;
      assistantMsg.error = err instanceof Error ? err.message : String(err);
    }

    return state;
  }
}
