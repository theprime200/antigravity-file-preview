import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { readPreviewBinarySlice } from './emf-helper.js';
import { normalizeFilterMode } from './file-filter.js';
import {
  detectFileKind,
  readFileSlice,
  resolveInputPath,
  toFileUri,
} from './file-utils.js';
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
import { revealFileInOs } from './window-launcher.js';

const APP_URI = 'ui://file-preview/app.html';
const RESOURCE_MIME = 'text/html;profile=mcp-app';

function parseDataDir(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
    if (arg.startsWith('--data_dir=')) return arg.slice('--data_dir='.length);
  }
  return process.env.FILE_PREVIEW_DATA_DIR || join(homedir(), '.gemini', 'data', 'file-preview');
}

function resolveAppHtmlPath(): string {
  if (process.env.FILE_PREVIEW_APP_HTML && existsSync(process.env.FILE_PREVIEW_APP_HTML)) {
    return process.env.FILE_PREVIEW_APP_HTML;
  }
  const candidates = [
    resolve(__dirname, 'app.html'),
    resolve(__dirname, '../ui/index.html'),
    resolve(__dirname, '../dist/ui/index.html'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Authoritatively resolve the conversationId for this MCP request.
 * Antigravity injects `antigravity.google/conversation_id` (and `root_conversation_id`)
 * in `request.params._meta` on every tool call. Host metadata always takes precedence
 * over client-supplied arguments so conversations can never spoof or leak into each other.
 */
function resolveConversationContext(
  reqMeta: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
): { conversationId: string | null; artifactsDir?: string } {
  const hostConv =
    (typeof reqMeta?.['antigravity.google/conversation_id'] === 'string' &&
      reqMeta['antigravity.google/conversation_id'].trim()) ||
    (typeof reqMeta?.['antigravity.google/root_conversation_id'] === 'string' &&
      reqMeta['antigravity.google/root_conversation_id'].trim()) ||
    '';

  const argConv =
    typeof args.conversationId === 'string' && args.conversationId.trim()
      ? args.conversationId.trim()
      : '';

  const artifactsDir =
    typeof reqMeta?.['antigravity.google/artifacts_dir'] === 'string' &&
    reqMeta['antigravity.google/artifacts_dir'].trim()
      ? reqMeta['antigravity.google/artifacts_dir'].trim()
      : undefined;

  // Prefer host-injected conversationId; fallback to view-bound conversationId only when host omits _meta
  const conversationId = hostConv || argConv || null;
  return { conversationId, artifactsDir };
}

const dataDir = parseDataDir();
const conversationStore = new ConversationStore(dataDir);
const qaManager = new SideQaManager(dataDir);
let cachedClientWorkspaceDirs: string[] = [];

const server = new Server(
  {
    name: 'file-preview',
    version: '2.8.4',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

async function refreshClientRoots(): Promise<string[]> {
  try {
    const caps = server.getClientCapabilities();
    if (caps?.roots) {
      const res = await server.listRoots();
      const dirs: string[] = [];
      for (const r of res.roots ?? []) {
        if (r.uri?.startsWith('file://')) {
          dirs.push(resolveInputPath(r.uri));
        }
      }
      if (dirs.length > 0) cachedClientWorkspaceDirs = dirs;
    }
  } catch {
    // Client may not support roots/list
  }
  return cachedClientWorkspaceDirs;
}

// ---------- Resources ----------

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: APP_URI,
        name: 'Conversation File Preview',
        description: 'Strictly conversation-scoped side-pane and inline-card file previewer',
        mimeType: RESOURCE_MIME,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
  const htmlPath = resolveAppHtmlPath();
  if (!existsSync(htmlPath)) {
    throw new Error(`File Preview UI HTML not found at ${htmlPath}`);
  }
  const html = readFileSync(htmlPath, 'utf8');
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

// ---------- Tool Definitions ----------

// Strictly conversation-scoped aux_pane only (no global sidebar without a conversation!)
const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [{ type: 'aux_pane', title: '文件预览工作台' }],
  },
};

const INLINE_META = {
  ui: { resourceUri: APP_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const TOOLS = [
  {
    name: 'file_cards',
    title: '对话文件快捷预览卡片',
    description:
      'Render compact, one-click file preview cards DIRECTLY INLINE in the current conversation whenever files are generated, updated, or exported. Strictly isolated to the current conversation (never shows files from other conversations).',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of local file paths generated or modified in this conversation.',
        },
        path: {
          type: 'string',
          description: 'Optional single file path shortcut.',
        },
        title: {
          type: 'string',
          description: 'Optional concise header label above the cards.',
        },
        autoExpandFirst: {
          type: 'boolean',
          description: 'If true, automatically expands the first file preview inline immediately.',
        },
      },
    },
    _meta: INLINE_META,
  },
  {
    name: 'preview_file',
    title: '文件预览',
    description:
      'Open and preview files generated or referenced in the CURRENT conversation inside Antigravity\'s right side pane. Strictly isolated per conversation: never displays files from other conversations. Call with no arguments to open this conversation\'s file list.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional primary file path from this conversation to preview in the side pane.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional batch of files from this conversation to register in its live preview list.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'rendered', 'source', 'hex'],
          description: 'Optional initial view mode (default: auto).',
        },
        line: {
          type: 'number',
          description: 'Optional 1-based line number to jump to and highlight in code/text views.',
        },
        page: {
          type: 'number',
          description: 'Optional 1-based page or slide number for PDF / PPTX files.',
        },
        sheet: {
          type: 'string',
          description: 'Optional sheet name to focus in Excel workbooks.',
        },
      },
    },
    _meta: PANE_META,
  },
  {
    name: 'app_poll_updates',
    title: 'Poll current conversation files and side-pane commands',
    description: 'Internal app tool: heartbeat + fetch files strictly belonging to the owning conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        surface: { type: 'string', enum: ['pane', 'inline'] },
        conversationId: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_push_to_pane',
    title: 'Push a conversation file from inline card to its side pane',
    description: 'Internal app tool: sync a file to the owning conversation\'s side pane.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'rendered', 'source', 'hex'] },
      },
      required: ['filePath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_clear_generated',
    title: 'Clear current conversation file list',
    description: 'Internal app tool: clear tracked files for the current conversation only.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_inspect_file',
    title: 'Inspect and parse a file belonging to the current conversation',
    description: 'Internal app tool: inspect a file strictly scoped to the current conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'rendered', 'source', 'hex'] },
        sheet: { type: 'string' },
      },
      required: ['filePath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_chunk',
    title: 'Read a byte chunk from a conversation file',
    description: 'Internal app tool: stream chunks of a file belonging to the current conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
        offset: { type: 'number' },
        length: { type: 'number' },
        encoding: { type: 'string', enum: ['base64', 'utf8'] },
      },
      required: ['filePath', 'offset'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_spreadsheet_page',
    title: 'Query spreadsheet sheet/page for a conversation file',
    description: 'Internal app tool: paginate, filter, and sort rows in a conversation spreadsheet.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
        sheet: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
        search: { type: 'string' },
        sortCol: { type: 'number' },
        sortDir: { type: 'string', enum: ['asc', 'desc'] },
      },
      required: ['filePath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_archive_entry',
    title: 'Read an inner file from a conversation ZIP archive',
    description: 'Internal app tool: extract and preview a single entry from a conversation ZIP.',
    inputSchema: {
      type: 'object',
      properties: {
        archivePath: { type: 'string' },
        entryPath: { type: 'string' },
        conversationId: { type: 'string' },
      },
      required: ['archivePath', 'entryPath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_hex_slice',
    title: 'Read a hex slice from a conversation binary file',
    description: 'Internal app tool: read a paginated hex slice for a conversation file.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
        offset: { type: 'number' },
        length: { type: 'number' },
      },
      required: ['filePath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_stat_file',
    title: 'Check file modification timestamp for a conversation file',
    description: 'Internal app tool: lightweight file stat check for live-reload watch.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
      },
      required: ['filePath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_pdf_asset',
    title: 'Read bundled PDF.js CMap or standard font asset',
    description: 'Internal app tool: serve offline pdfjs-dist CJK cmaps and standard_fonts.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['cmap', 'font'] },
        name: { type: 'string' },
      },
      required: ['kind', 'name'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_relative_asset',
    title: 'Read a local relative image referenced inside a conversation Markdown file',
    description: 'Internal app tool: load a relative image referenced by an allowed Markdown file.',
    inputSchema: {
      type: 'object',
      properties: {
        baseFile: { type: 'string' },
        relPath: { type: 'string' },
        conversationId: { type: 'string' },
      },
      required: ['baseFile', 'relPath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_docx_fallback_html',
    title: 'Convert a conversation DOCX file to fallback HTML via Mammoth',
    description: 'Internal app tool: fallback semantic HTML rendering for complex or legacy DOCX files.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
      },
      required: ['filePath'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_snip',
    title: 'Save a visual box-selection PNG crop strictly inside the current conversation scratch folder',
    description: 'Internal app tool: persist a cropped PNG region from a conversation file so the user can ask AI about diagrams/charts/formulas.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceFile: { type: 'string' },
        base64Png: { type: 'string' },
        page: { type: 'number' },
        conversationId: { type: 'string' },
      },
      required: ['sourceFile', 'base64Png'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_qa_state',
    title: 'Fetch standalone side-pane Q&A thread state for the current conversation',
    description: 'Internal app tool: read side-pane Q&A history and poll pending replies without polluting the main conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_qa_ask',
    title: 'Ask a side-pane question about a selection/region without polluting the main conversation',
    description: 'Internal app tool: dispatch a question to the dedicated background Q&A thread for this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        filePath: { type: 'string' },
        fileName: { type: 'string' },
        locationLabel: { type: 'string' },
        page: { type: 'number' },
        quote: { type: 'string' },
        base64Png: { type: 'string' },
        model: { type: 'string', enum: ['flash', 'pro', 'flash_lite'] },
        conversationId: { type: 'string' },
      },
      required: ['question'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_qa_reset',
    title: 'Clear and reset ephemeral side-pane Q&A chat for the current conversation',
    description: 'Internal app tool: clear side-pane Q&A messages and temporary snips for the current conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', enum: ['flash', 'pro', 'flash_lite'] },
        conversationId: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_qa_cancel',
    title: 'Stop an in-flight side-pane Q&A turn without clearing history',
    description: 'Internal app tool: cancel a pending side-pane Q&A reply for the current conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_qa_config',
    title: 'Get or update side-pane Q&A engine configuration',
    description: 'Internal app tool: configure zero-trace direct LLM API (OpenAI-compat/Ollama/Gemini) or Antigravity detached mode.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'save'] },
        provider: { type: 'string', enum: ['antigravity', 'openai_compat', 'gemini'] },
        baseUrl: { type: 'string' },
        modelName: { type: 'string' },
        apiKey: { type: 'string' },
        clearApiKey: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_set_preferences',
    title: 'Save file preview list filter preferences',
    description: 'Internal app tool: persist conversation file filter mode (deliverables/media/all).',
    inputSchema: {
      type: 'object',
      properties: {
        fileFilterMode: { type: 'string', enum: ['deliverables', 'media', 'all'] },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_reveal_file',
    title: 'Reveal a conversation file in the OS file manager',
    description: 'Internal app tool: open Windows File Explorer / macOS Finder and select a file belonging to the current conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        conversationId: { type: 'string' },
      },
      required: ['filePath'],
    },
    _meta: APP_ONLY_META,
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

// ---------- Helpers ----------

function okResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent,
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
    structuredContent: { error: message },
  };
}

function assertConversationAccess(
  conversationId: string | null,
  filePath: string,
  artifactsDir?: string,
): string | null {
  if (!conversationId) {
    return '当前视图未绑定到具体对话，无法读取文件。请在对应对话内打开文件预览。';
  }
  if (!conversationStore.hasFile(conversationId, filePath, artifactsDir)) {
    return '该文件不属于当前对话，已阻止跨对话访问。';
  }
  return null;
}

// ---------- Tool Handlers ----------

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;
  const args = (rawArgs ?? {}) as Record<string, any>;
  const reqMeta = (request.params as Record<string, unknown>)._meta as
    | Record<string, unknown>
    | undefined;
  const { conversationId, artifactsDir } = resolveConversationContext(reqMeta, args);

  try {
    switch (name) {
      case 'file_cards': {
        if (!conversationId) {
          return errorResult('未能识别当前对话 ID，无法绑定对话隔离文件卡片。');
        }
        const wsDirs = await refreshClientRoots();
        const fallbackBase = wsDirs[0] || process.cwd();

        const rawList: string[] = [];
        if (Array.isArray(args.paths)) {
          for (const p of args.paths) {
            if (typeof p === 'string' && p.trim()) rawList.push(p.trim());
          }
        }
        if (typeof args.path === 'string' && args.path.trim()) {
          rawList.unshift(args.path.trim());
        }

        const seen = new Set<string>();
        const cards: Array<{
          path: string;
          fileUrl: string;
          name: string;
          dir: string;
          ext: string;
          kind: string;
          language?: string;
          size: number;
          mtimeMs: number;
          exists: boolean;
        }> = [];
        const existingPaths: string[] = [];

        for (const raw of rawList) {
          const abs = resolveInputPath(raw, fallbackBase);
          const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
          if (seen.has(key)) continue;
          seen.add(key);

          let exists = false;
          let size = 0;
          let mtimeMs = 0;
          try {
            if (existsSync(abs) && !statSync(abs).isDirectory()) {
              const st = statSync(abs);
              exists = true;
              size = st.size;
              mtimeMs = st.mtimeMs;
              existingPaths.push(abs);
            }
          } catch {
            // ignore
          }
          const detected = detectFileKind(abs);
          cards.push({
            path: abs,
            fileUrl: toFileUri(abs),
            name: basename(abs),
            dir: dirname(abs),
            ext: extname(abs).toLowerCase(),
            kind: detected.kind,
            language: detected.language,
            size,
            mtimeMs,
            exists,
          });
        }

        if (existingPaths.length > 0) {
          conversationStore.recordFiles(conversationId, existingPaths, {
            action: 'presented',
            toolName: 'file_cards',
          });
        }

        const title =
          typeof args.title === 'string' && args.title.trim()
            ? args.title.trim()
            : cards.length === 1
              ? '本对话文件 · 点击直接预览'
              : `本对话生成 ${cards.length} 个文件 · 点击直接预览`;

        return okResult(
          `已在当前对话展示 ${cards.length} 个可点击预览卡片：${cards.map((c) => c.name).join('、')}。`,
          {
            surface: 'inline',
            action: 'cards',
            conversationId,
            title,
            cards,
            autoExpandFirst: Boolean(args.autoExpandFirst),
            paneAlive: conversationStore.isPaneAlive(conversationId),
          },
        );
      }

      case 'preview_file': {
        if (!conversationId) {
          return okResult('当前视图未绑定具体对话，不显示任何其他对话的文件。', {
            surface: 'pane',
            action: 'unbound',
            conversationId: null,
            generatedFiles: [],
          });
        }

        const wsDirs = await refreshClientRoots();
        const fallbackBase = wsDirs[0] || process.cwd();

        const extraPaths: string[] = [];
        if (Array.isArray(args.paths)) {
          for (const p of args.paths) {
            if (typeof p === 'string' && p.trim()) {
              const abs = resolveInputPath(p.trim(), fallbackBase);
              if (existsSync(abs) && !statSync(abs).isDirectory()) {
                extraPaths.push(abs);
              }
            }
          }
        }
        if (extraPaths.length > 0) {
          conversationStore.recordFiles(conversationId, extraPaths, {
            action: 'presented',
            toolName: 'preview_file',
          });
        }

        const rawPath =
          typeof args.path === 'string' && args.path.trim()
            ? args.path.trim()
            : extraPaths[0] || '';

        if (!rawPath) {
          const convFiles = conversationStore.getFiles(conversationId);
          return okResult(
            convFiles.length > 0
              ? `已在侧边窗口打开当前对话的文件列表（共 ${convFiles.length} 个文件）。`
              : '已在侧边窗口打开当前对话的文件预览（当前对话暂无生成文件）。',
            {
              surface: 'pane',
              action: 'home',
              conversationId,
              generatedFiles: convFiles,
              preferences: conversationStore.getPreferences(),
            },
          );
        }

        const resolvedPath = resolveInputPath(rawPath, fallbackBase);
        if (!existsSync(resolvedPath) || statSync(resolvedPath).isDirectory()) {
          return okResult(`未找到可预览文件：${resolvedPath}`, {
            surface: 'pane',
            action: 'error',
            conversationId,
            error: `文件不存在或为目录：${resolvedPath}`,
            generatedFiles: conversationStore.getFiles(conversationId),
          });
        }

        const payload = await inspectFile(resolvedPath, {
          forTrajectory: true,
          mode: args.mode,
          line: typeof args.line === 'number' ? args.line : undefined,
          page: typeof args.page === 'number' ? args.page : undefined,
          sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
        });

        conversationStore.recordFiles(conversationId, [resolvedPath], {
          action: 'presented',
          toolName: 'preview_file',
        });

        return okResult(
          `已在当前对话的侧边窗口预览 ${payload.name}（类型：${payload.kind}，大小：${formatBytes(payload.size)}）。`,
          {
            surface: 'pane',
            action: 'preview',
            conversationId,
            file: payload,
            generatedFiles: conversationStore.getFiles(conversationId),
            preferences: conversationStore.getPreferences(),
          },
        );
      }

      case 'app_poll_updates': {
        if (!conversationId) {
          return okResult('ok', {
            conversationId: null,
            generatedFiles: [],
            paneCommand: null,
            paneAlive: false,
            preferences: conversationStore.getPreferences(),
          });
        }
        if (args.surface !== 'inline') {
          conversationStore.recordPaneHeartbeat(conversationId);
        }
        return okResult('ok', {
          conversationId,
          generatedFiles: conversationStore.getFiles(conversationId),
          paneCommand: conversationStore.readPaneCommand(conversationId),
          paneAlive: conversationStore.isPaneAlive(conversationId),
          preferences: conversationStore.getPreferences(),
        });
      }

      case 'app_push_to_pane': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return errorResult(denied);
        const res = conversationStore.pushPaneCommand(conversationId!, {
          filePath,
          mode: args.mode,
        });
        return okResult('ok', res as unknown as Record<string, unknown>);
      }

      case 'app_clear_generated': {
        if (conversationId) {
          conversationStore.clearFiles(conversationId);
        }
        return okResult('ok', { conversationId, generatedFiles: [] });
      }

      case 'app_inspect_file': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return errorResult(denied);
        if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
          return errorResult(`文件不存在：${filePath}`);
        }
        const payload = await inspectFile(filePath, {
          forTrajectory: false,
          mode: args.mode,
          sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
        });
        return okResult('ok', {
          conversationId,
          file: payload,
          generatedFiles: conversationStore.getFiles(conversationId!),
        });
      }

      case 'app_read_chunk': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return errorResult(denied);
        const offset = Math.max(0, Number(args.offset ?? 0));
        const length = Math.min(Math.max(1, Number(args.length ?? DEFAULT_BINARY_CHUNK)), 512 * 1024);
        const encoding = args.encoding === 'utf8' ? 'utf8' : 'base64';
        const { buffer, totalSize } =
          (encoding === 'base64' ? await readPreviewBinarySlice(filePath, offset, length) : null) ??
          readFileSlice(filePath, offset, length);
        return okResult('ok', {
          offset,
          length: buffer.length,
          totalSize,
          hasMore: offset + buffer.length < totalSize,
          data: encoding === 'utf8' ? buffer.toString('utf8') : buffer.toString('base64'),
        });
      }

      case 'app_read_spreadsheet_page': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return errorResult(denied);
        const page = querySpreadsheetPage(filePath, {
          sheet: typeof args.sheet === 'string' ? args.sheet : undefined,
          offset: typeof args.offset === 'number' ? args.offset : 0,
          limit: typeof args.limit === 'number' ? args.limit : 200,
          search: typeof args.search === 'string' ? args.search : undefined,
          sortCol: typeof args.sortCol === 'number' ? args.sortCol : undefined,
          sortDir: args.sortDir === 'desc' ? 'desc' : 'asc',
        });
        return okResult('ok', { spreadsheet: page });
      }

      case 'app_read_archive_entry': {
        const archivePath = resolveInputPath(String(args.archivePath ?? ''));
        const denied = assertConversationAccess(conversationId, archivePath, artifactsDir);
        if (denied) return errorResult(denied);
        const entryPath = String(args.entryPath ?? '');
        const entry = await readArchiveEntry(archivePath, entryPath);
        return okResult('ok', { entry });
      }

      case 'app_read_hex_slice': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return errorResult(denied);
        const offset = Math.max(0, Number(args.offset ?? 0));
        const length = Math.min(Math.max(1, Number(args.length ?? DEFAULT_HEX_SLICE)), 64 * 1024);
        const hexSlice = readHexSlice(filePath, offset, length);
        return okResult('ok', { hexSlice });
      }

      case 'app_stat_file': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return okResult('ok', { exists: false });
        if (!existsSync(filePath)) {
          return okResult('ok', { exists: false });
        }
        const st = statSync(filePath);
        return okResult('ok', {
          exists: true,
          size: st.size,
          mtimeMs: st.mtimeMs,
          isDir: st.isDirectory(),
        });
      }

      case 'app_read_pdf_asset': {
        const kind = args.kind === 'font' ? 'font' : 'cmap';
        const assetName = String(args.name ?? '');
        const base64 = readPdfAssetBase64(__dirname, kind, assetName);
        if (!base64) {
          return errorResult(`PDF 资源不存在：${kind}/${assetName}`);
        }
        return okResult('ok', { kind, name: assetName, data: base64 });
      }

      case 'app_read_relative_asset': {
        const baseFile = resolveInputPath(String(args.baseFile ?? ''));
        const denied = assertConversationAccess(conversationId, baseFile, artifactsDir);
        if (denied) return errorResult(denied);
        const relPath = String(args.relPath ?? '');
        const img = readRelativeImageAsset(baseFile, relPath);
        if (!img) {
          return errorResult(`相对图片资源不可用或超出允许范围：${relPath}`);
        }
        return okResult('ok', img);
      }

      case 'app_docx_fallback_html': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return errorResult(denied);
        const fallback = await parseDocxFallbackHtml(filePath);
        return okResult('ok', fallback);
      }

      case 'app_save_snip': {
        const sourceFile = resolveInputPath(String(args.sourceFile ?? ''));
        const denied = assertConversationAccess(conversationId, sourceFile, artifactsDir);
        if (denied) return errorResult(denied);
        const base64Png = String(args.base64Png ?? '');
        const page = typeof args.page === 'number' ? args.page : undefined;
        const saved = saveConversationSnip(conversationId!, sourceFile, base64Png, page, artifactsDir);
        return okResult('ok', saved);
      }

      case 'app_qa_state': {
        if (!conversationId) {
          return okResult('ok', {
            mainConversationId: '',
            qaConversationId: null,
            model: 'flash',
            messages: [],
            updatedAt: Date.now(),
          });
        }
        return okResult('ok', qaManager.getState(conversationId) as unknown as Record<string, unknown>);
      }

      case 'app_qa_ask': {
        if (!conversationId) {
          return errorResult('当前视图未绑定具体对话，无法发起侧边问答。');
        }
        let resolvedFile: string | undefined;
        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const abs = resolveInputPath(args.filePath.trim());
          const denied = assertConversationAccess(conversationId, abs, artifactsDir);
          if (denied) return errorResult(denied);
          resolvedFile = abs;
        }
        const model: SideQaModelTier =
          args.model === 'pro' || args.model === 'flash_lite' || args.model === 'flash'
            ? args.model
            : 'flash';
        const state = await qaManager.ask({
          mainConversationId: conversationId,
          question: String(args.question ?? ''),
          filePath: resolvedFile,
          fileName: typeof args.fileName === 'string' ? args.fileName : undefined,
          locationLabel: typeof args.locationLabel === 'string' ? args.locationLabel : undefined,
          page: typeof args.page === 'number' ? args.page : undefined,
          quote: typeof args.quote === 'string' ? args.quote : undefined,
          base64Png: typeof args.base64Png === 'string' ? args.base64Png : undefined,
          model,
          artifactsDir,
        });
        return okResult('ok', state as unknown as Record<string, unknown>);
      }

      case 'app_qa_reset': {
        if (!conversationId) return errorResult('未绑定对话');
        const model: SideQaModelTier | undefined =
          args.model === 'pro' || args.model === 'flash_lite' || args.model === 'flash'
            ? args.model
            : undefined;
        return okResult('ok', (await qaManager.reset(conversationId, model)) as unknown as Record<string, unknown>);
      }

      case 'app_qa_cancel': {
        if (!conversationId) return errorResult('未绑定对话');
        return okResult('ok', (await qaManager.cancel(conversationId)) as unknown as Record<string, unknown>);
      }

      case 'app_qa_config': {
        if (args.action === 'save') {
          const provider: SideQaProviderKind | undefined =
            args.provider === 'openai_compat' || args.provider === 'gemini' || args.provider === 'antigravity'
              ? args.provider
              : undefined;
          const saved = qaManager.saveProviderConfig({
            provider,
            baseUrl: typeof args.baseUrl === 'string' ? args.baseUrl : undefined,
            modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
            apiKey: typeof args.apiKey === 'string' ? args.apiKey : undefined,
            clearApiKey: Boolean(args.clearApiKey),
          });
          return okResult('ok', saved as unknown as Record<string, unknown>);
        }
        return okResult('ok', qaManager.getPublicConfig() as unknown as Record<string, unknown>);
      }

      case 'app_set_preferences': {
        const saved = conversationStore.setPreferences({
          fileFilterMode: normalizeFilterMode(args.fileFilterMode),
        });
        return okResult('ok', saved as unknown as Record<string, unknown>);
      }

      case 'app_reveal_file': {
        const filePath = resolveInputPath(String(args.filePath ?? ''));
        const denied = assertConversationAccess(conversationId, filePath, artifactsDir);
        if (denied) return errorResult(denied);
        const result = revealFileInOs(filePath);
        if (!result.ok) {
          return errorResult(result.error || '无法在文件资源管理器中显示该文件');
        }
        return okResult('ok', { ok: true, path: filePath });
      }

      default:
        return errorResult(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[file-preview] fatal error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
