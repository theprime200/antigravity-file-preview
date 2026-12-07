import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isTransientTempFile } from './file-filter.js';
import { detectFileKind, resolveInputPath } from './file-utils.js';
import type { GeneratedFileRecord } from './session-types.js';

interface CachedTranscriptScan {
  mtimeMs: number;
  size: number;
  records: GeneratedFileRecord[];
}

const scanCache = new Map<string, CachedTranscriptScan>();
const MAX_CACHE_ENTRIES = 24;

function normalizePathKey(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export function resolveAppDataRoot(): string {
  const execDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDir) {
    const absExec = resolve(execDir);
    if (existsSync(join(absExec, 'brain'))) return absExec;
    for (let d = absExec; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') return dirname(d);
      if (existsSync(join(d, 'brain'))) return d;
    }
  }
  const pluginData = process.env.PLUGIN_DATA;
  if (pluginData) {
    for (let d = resolve(pluginData); d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'plugin_data') return dirname(d);
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

export function getTranscriptPath(conversationId: string): string | null {
  if (!conversationId || !/^[a-zA-Z0-9._-]{6,128}$/.test(conversationId)) return null;
  const logsDir = join(resolveAppDataRoot(), 'brain', conversationId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  try {
    if (existsSync(fullPath) && statSync(fullPath).size <= 50 * 1024 * 1024) {
      return fullPath;
    }
  } catch {
    // fallback to compact transcript
  }
  const compactPath = join(logsDir, 'transcript.jsonl');
  return existsSync(compactPath) ? compactPath : null;
}

function unwrapJsonString(val: unknown): string {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

function shouldSkipDiscoveredPath(absPath: string, conversationId: string): boolean {
  if (isTransientTempFile(basename(absPath))) return true;
  const lower = absPath.replace(/\\/g, '/').toLowerCase();
  if (lower.includes('/.system_generated/')) return true;
  if (lower.includes('/.user_uploaded/')) return true;
  if (lower.includes('/node_modules/')) return true;
  if (lower.includes('/.git/')) return true;
  if (lower.includes('/.gemini/antigravity/builtin/')) return true;
  if (lower.includes('/.gemini/antigravity/plugin_data/')) return true;
  if (lower.includes('/.gemini/antigravity/sidecar_data/')) return true;
  // Never include another conversation's brain directory
  const brainMatch = /\/\.gemini\/[^/]+\/brain\/([^/]+)\//.exec(lower);
  if (brainMatch && brainMatch[1] !== conversationId.toLowerCase()) {
    return true;
  }
  return false;
}

function parseTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Scan ONLY this exact conversation's `transcript.jsonl` (and its own `brain/<convId>/`
 * artifacts folder) to discover files created, modified, or linked in this conversation.
 * Works retroactively for historical conversations created before the plugin was installed,
 * while remaining 100% strictly isolated to `conversationId`.
 */
export function scanConversationTranscript(
  conversationId: string,
  options?: { clearedAt?: number },
): GeneratedFileRecord[] {
  const transcriptPath = getTranscriptPath(conversationId);
  const clearedAt = options?.clearedAt ?? 0;

  let records: GeneratedFileRecord[] = [];

  if (transcriptPath) {
    try {
      const st = statSync(transcriptPath);
      const cached = scanCache.get(conversationId);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        records = cached.records;
      } else {
        records = parseTranscriptFile(transcriptPath, conversationId);
        if (scanCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = scanCache.keys().next().value;
          if (oldest) scanCache.delete(oldest);
        }
        scanCache.set(conversationId, { mtimeMs: st.mtimeMs, size: st.size, records });
      }
    } catch {
      records = [];
    }
  }

  // Also include user-facing artifact files directly in this conversation's own brain/<convId>/ root
  const brainDir = join(resolveAppDataRoot(), 'brain', conversationId);
  const byKey = new Map<string, GeneratedFileRecord>();
  for (const r of records) {
    if (r.recordedAt >= clearedAt) {
      byKey.set(normalizePathKey(r.path), r);
    }
  }

  try {
    if (existsSync(brainDir) && statSync(brainDir).isDirectory()) {
      for (const d of readdirSync(brainDir, { withFileTypes: true })) {
        if (d.name.startsWith('.') || !d.isFile()) continue;
        if (d.name.endsWith('.metadata.json') || d.name.endsWith('.resolved') || isTransientTempFile(d.name)) continue;
        const full = join(brainDir, d.name);
        try {
          const fst = statSync(full);
          if (fst.mtimeMs < clearedAt) continue;
          const key = normalizePathKey(full);
          if (!byKey.has(key)) {
            const detected = detectFileKind(full);
            byKey.set(key, {
              path: full,
              name: d.name,
              kind: detected.kind,
              size: fst.size,
              mtimeMs: fst.mtimeMs,
              action: 'created',
              toolName: 'artifact',
              conversationId,
              recordedAt: fst.mtimeMs,
            });
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  // Filter to currently existing regular files and refresh size/mtime
  const alive: GeneratedFileRecord[] = [];
  for (const rec of byKey.values()) {
    try {
      if (!existsSync(rec.path)) continue;
      const st = statSync(rec.path);
      if (!st.isFile()) continue;
      alive.push({
        ...rec,
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      continue;
    }
  }

  alive.sort((a, b) => b.recordedAt - a.recordedAt);
  return alive.slice(0, 120);
}

function parseTranscriptFile(transcriptPath: string, conversationId: string): GeneratedFileRecord[] {
  const raw = readFileSync(transcriptPath, 'utf8');
  const lines = raw.split('\n');
  const found = new Map<string, GeneratedFileRecord>();

  const recordCandidate = (
    rawPath: string,
    action: 'created' | 'updated' | 'presented',
    toolName: string,
    timestampMs: number,
  ) => {
    if (!rawPath) return;
    // Strip markdown line anchor like #L10-L20
    const cleaned = rawPath.replace(/#L\d+(?:-L?\d+)?$/i, '').trim();
    if (!cleaned) return;
    let abs: string;
    try {
      abs = resolveInputPath(cleaned);
    } catch {
      return;
    }
    if (shouldSkipDiscoveredPath(abs, conversationId)) return;
    const key = normalizePathKey(abs);
    const prev = found.get(key);
    const detected = detectFileKind(abs);
    // Always bump timestamp to newest mention/edit in this conversation
    const bestTs = prev ? Math.max(prev.recordedAt, timestampMs) : timestampMs;
    found.set(key, {
      path: abs,
      name: basename(abs),
      kind: detected.kind,
      size: prev?.size ?? 0,
      mtimeMs: prev?.mtimeMs ?? 0,
      action: prev?.action === 'created' && action === 'presented' ? 'created' : action,
      toolName,
      conversationId,
      recordedAt: bestTs,
    });
  };

  // Support balanced parentheses inside filenames like `报告(含全图解).docx` or `v2(final).pdf`
  const FILE_URI_RE = /file:\/\/\/(?:[^\s()"'<>`]|\([^\s()"'<>`]*\))+/g;
  const MD_FILE_URI_RE = /\]\((file:\/\/\/(?:[^()\r\n]|\([^()\r\n]*\))+)\)/g;
  const MD_ANGLE_FILE_URI_RE = /\]\(<(file:\/\/\/[^>\r\n]+)>\)/g;
  const WRITE_TOOLS = new Set([
    'write_file',
    'edit_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
  ]);

  let seqTs = 1;
  for (const line of lines) {
    if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: any;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (entry?.type !== 'PLANNER_RESPONSE') continue;
    const ts = parseTimestampMs(entry.created_at, seqTs++);

    // 1. Extract files explicitly created or edited by tool calls in this conversation
    if (Array.isArray(entry.tool_calls)) {
      for (const tc of entry.tool_calls) {
        const name = String(tc?.name || '').toLowerCase();
        const args = (tc?.args && typeof tc.args === 'object' ? tc.args : {}) as Record<string, unknown>;

        if (WRITE_TOOLS.has(name)) {
          const p = unwrapJsonString(
            args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath,
          );
          if (p) {
            const action = name.includes('edit') || name.includes('replace') ? 'updated' : 'created';
            recordCandidate(p, action, name, ts);
          }
        } else if (name === 'call_mcp_tool') {
          const toolName = unwrapJsonString(args.ToolName);
          if (toolName === 'preview_file' || toolName === 'file_cards') {
            const rawArgs = args.Arguments;
            let parsedArgs: any = rawArgs;
            if (typeof rawArgs === 'string') {
              try {
                parsedArgs = JSON.parse(rawArgs);
              } catch {
                parsedArgs = null;
              }
            }
            if (parsedArgs && typeof parsedArgs === 'object') {
              if (typeof parsedArgs.path === 'string') {
                recordCandidate(parsedArgs.path, 'presented', toolName, ts);
              }
              if (Array.isArray(parsedArgs.paths)) {
                for (const item of parsedArgs.paths) {
                  if (typeof item === 'string') recordCandidate(item, 'presented', toolName, ts);
                }
              }
            }
          }
        }
      }
    }

    // 2. Extract file:/// links delivered in the assistant's markdown responses to the user
    const content = typeof entry.content === 'string' ? entry.content : '';
    if (content && content.includes('file:///')) {
      // Match angle-bracket markdown links [text](<file:///...>)
      for (const match of content.matchAll(MD_ANGLE_FILE_URI_RE)) {
        recordCandidate(match[1].trim(), 'presented', 'chat_link', ts);
      }
      // Match markdown links [text](file:///...) supporting spaces & balanced parentheses like `(含全图解).docx`
      for (const match of content.matchAll(MD_FILE_URI_RE)) {
        recordCandidate(match[1].trim(), 'presented', 'chat_link', ts);
      }
      // Also match bare file:/// URIs (also supporting balanced parentheses)
      for (const match of content.matchAll(FILE_URI_RE)) {
        const uri = match[0].replace(/[.,;!?。，；！？、]+$/, '');
        recordCandidate(uri, 'presented', 'chat_link', ts);
      }
    }
  }

  return Array.from(found.values()).sort((a, b) => b.recordedAt - a.recordedAt);
}
