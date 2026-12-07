import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_FILE_FILTER_MODE,
  isTransientTempFile,
  normalizeFilterMode,
  type FilePreviewPreferences,
} from './file-filter.js';
import { detectFileKind } from './file-utils.js';
import type { GeneratedFileRecord, PaneCommand } from './session-types.js';
import { scanConversationTranscript } from './transcript-scanner.js';

function sanitizeConvId(convId: string): string {
  const cleaned = convId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid conversationId');
  }
  return cleaned.slice(0, 128);
}

function normalizePathKey(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

interface StoredConvDoc {
  conversationId: string;
  updatedAt: number;
  clearedAt?: number;
  files: GeneratedFileRecord[];
}

export class ConversationStore {
  private readonly convDir: string;
  private readonly cmdDir: string;
  private readonly prefsPath: string;
  private readonly paneHeartbeats = new Map<string, number>();

  constructor(private readonly dataDir: string) {
    this.convDir = join(dataDir, 'conversations');
    this.cmdDir = join(dataDir, 'commands');
    this.prefsPath = join(dataDir, 'preferences.json');
    mkdirSync(this.convDir, { recursive: true });
    mkdirSync(this.cmdDir, { recursive: true });
    this.cleanupLegacyGlobalFiles();
  }

  getPreferences(): FilePreviewPreferences {
    try {
      if (existsSync(this.prefsPath)) {
        const parsed = JSON.parse(readFileSync(this.prefsPath, 'utf8'));
        return {
          fileFilterMode: normalizeFilterMode(parsed?.fileFilterMode),
        };
      }
    } catch {
      // fall back to defaults
    }
    return { fileFilterMode: DEFAULT_FILE_FILTER_MODE };
  }

  setPreferences(partial: Partial<FilePreviewPreferences>): FilePreviewPreferences {
    const current = this.getPreferences();
    const next: FilePreviewPreferences = {
      fileFilterMode:
        partial.fileFilterMode !== undefined
          ? normalizeFilterMode(partial.fileFilterMode)
          : current.fileFilterMode,
    };
    try {
      writeFileSync(this.prefsPath, JSON.stringify(next, null, 2), 'utf8');
    } catch {
      // best effort
    }
    return next;
  }

  private cleanupLegacyGlobalFiles(): void {
    for (const legacy of ['session_files.json', 'pane_command.json', 'state.json']) {
      try {
        const p = join(this.dataDir, legacy);
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // ignore
      }
    }
  }

  private convFilePath(conversationId: string): string {
    return join(this.convDir, `${sanitizeConvId(conversationId)}.json`);
  }

  private cmdFilePath(conversationId: string): string {
    return join(this.cmdDir, `${sanitizeConvId(conversationId)}.json`);
  }

  private readConvDoc(conversationId: string): StoredConvDoc {
    try {
      const fp = this.convFilePath(conversationId);
      if (!existsSync(fp)) {
        return { conversationId, updatedAt: 0, files: [] };
      }
      const parsed = JSON.parse(readFileSync(fp, 'utf8'));
      return {
        conversationId,
        updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : 0,
        clearedAt: typeof parsed?.clearedAt === 'number' ? parsed.clearedAt : undefined,
        files: Array.isArray(parsed?.files) ? parsed.files : [],
      };
    } catch {
      return { conversationId, updatedAt: 0, files: [] };
    }
  }

  private writeConvDoc(doc: StoredConvDoc): void {
    try {
      const fp = this.convFilePath(doc.conversationId);
      writeFileSync(
        fp,
        JSON.stringify(
          {
            conversationId: doc.conversationId,
            updatedAt: Date.now(),
            ...(doc.clearedAt ? { clearedAt: doc.clearedAt } : {}),
            files: doc.files.slice(0, 120),
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      // best effort
    }
  }

  isRecentlyClaimedByOtherConversation(
    currentConversationId: string,
    filePath: string,
    mtimeMs: number,
  ): boolean {
    const targetKey = normalizePathKey(filePath);
    const currentSafe = sanitizeConvId(currentConversationId);
    const now = Date.now();
    try {
      const names = readdirSync(this.convDir);
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (id === currentSafe) continue;
        const fp = join(this.convDir, name);
        try {
          const st = statSync(fp);
          if (now - st.mtimeMs > 15_000) continue;
          const parsed = JSON.parse(readFileSync(fp, 'utf8'));
          const files: GeneratedFileRecord[] = Array.isArray(parsed?.files) ? parsed.files : [];
          for (const rec of files) {
            if (
              normalizePathKey(rec.path) === targetKey &&
              Math.abs(rec.mtimeMs - mtimeMs) < 1500 &&
              now - rec.recordedAt < 12_000
            ) {
              return true;
            }
          }
        } catch {
          continue;
        }
      }
    } catch {
      // ignore
    }
    return false;
  }

  /**
   * Return all files belonging strictly to `conversationId`, merging:
   * 1. Real-time records written by PostToolUse hook / file_cards / preview_file
   * 2. Files automatically discovered from THIS conversation's own `transcript.jsonl`
   *    (so historical conversations created before the plugin also work immediately!)
   */
  getFiles(conversationId: string, limit = 100): GeneratedFileRecord[] {
    if (!conversationId) return [];
    const doc = this.readConvDoc(conversationId);
    const clearedAt = doc.clearedAt ?? 0;

    const merged = new Map<string, GeneratedFileRecord>();

    // 1. Transcript-discovered files (strictly from brain/<conversationId>/...)
    const fromTranscript = scanConversationTranscript(conversationId, { clearedAt });
    for (const r of fromTranscript) {
      if (isTransientTempFile(r.name)) continue;
      merged.set(normalizePathKey(r.path), r);
    }

    // 2. Explicit real-time tracked records (hook + file_cards + preview_file)
    for (const r of doc.files) {
      if (!r?.path) continue;
      if (isTransientTempFile(r.name || basename(r.path))) continue;
      if (r.recordedAt < clearedAt) continue;
      try {
        if (!existsSync(r.path)) continue;
        const st = statSync(r.path);
        if (!st.isFile()) continue;
        const key = normalizePathKey(r.path);
        const prev = merged.get(key);
        const bestTs = prev ? Math.max(prev.recordedAt, r.recordedAt) : r.recordedAt;
        merged.set(key, {
          ...r,
          conversationId,
          size: st.size,
          mtimeMs: st.mtimeMs,
          recordedAt: bestTs,
        });
      } catch {
        continue;
      }
    }

    return Array.from(merged.values())
      .sort((a, b) => b.recordedAt - a.recordedAt)
      .slice(0, limit);
  }

  hasFile(conversationId: string, filePath: string, artifactsDir?: string): boolean {
    if (!conversationId) return false;
    const key = normalizePathKey(filePath);

    if (artifactsDir) {
      const artPrefix = normalizePathKey(artifactsDir);
      if (key === artPrefix || key.startsWith(artPrefix + (process.platform === 'win32' ? '\\' : '/'))) {
        return true;
      }
    }

    const files = this.getFiles(conversationId, 200);
    return files.some((r) => r?.path && normalizePathKey(r.path) === key);
  }

  recordFiles(
    conversationId: string,
    paths: string[],
    meta: { action: 'created' | 'updated' | 'presented'; toolName: string },
  ): GeneratedFileRecord[] {
    if (!conversationId) return [];
    const doc = this.readConvDoc(conversationId);
    const now = Date.now();
    const map = new Map<string, GeneratedFileRecord>();
    for (const rec of doc.files) {
      if (rec?.path) map.set(normalizePathKey(rec.path), rec);
    }

    for (const rawPath of paths) {
      try {
        const abs = resolve(rawPath);
        if (isTransientTempFile(basename(abs))) continue;
        if (!existsSync(abs)) continue;
        const st = statSync(abs);
        if (!st.isFile()) continue;
        const detected = detectFileKind(abs);
        const key = normalizePathKey(abs);
        map.set(key, {
          path: abs,
          name: basename(abs),
          kind: detected.kind,
          size: st.size,
          mtimeMs: st.mtimeMs,
          action: meta.action,
          toolName: meta.toolName,
          conversationId,
          recordedAt: now,
        });
      } catch {
        continue;
      }
    }

    doc.files = Array.from(map.values())
      .sort((a, b) => b.recordedAt - a.recordedAt)
      .slice(0, 120);
    this.writeConvDoc(doc);
    return this.getFiles(conversationId);
  }

  clearFiles(conversationId: string): void {
    if (!conversationId) return;
    this.writeConvDoc({
      conversationId,
      updatedAt: Date.now(),
      clearedAt: Date.now(),
      files: [],
    });
  }

  recordPaneHeartbeat(conversationId: string): void {
    if (!conversationId) return;
    this.paneHeartbeats.set(sanitizeConvId(conversationId), Date.now());
  }

  isPaneAlive(conversationId: string): boolean {
    if (!conversationId) return false;
    const last = this.paneHeartbeats.get(sanitizeConvId(conversationId)) ?? 0;
    return Date.now() - last < 6000;
  }

  pushPaneCommand(
    conversationId: string,
    cmd: Omit<PaneCommand, 'id' | 'createdAt'>,
  ): { command: PaneCommand; paneAlive: boolean } {
    const command: PaneCommand = {
      ...cmd,
      id: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: Date.now(),
    };
    try {
      writeFileSync(this.cmdFilePath(conversationId), JSON.stringify(command, null, 2), 'utf8');
    } catch {
      // best effort
    }
    return { command, paneAlive: this.isPaneAlive(conversationId) };
  }

  readPaneCommand(conversationId: string): PaneCommand | null {
    if (!conversationId) return null;
    try {
      const fp = this.cmdFilePath(conversationId);
      if (!existsSync(fp)) return null;
      const parsed = JSON.parse(readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed.id === 'string' && typeof parsed.filePath === 'string') {
        return parsed as PaneCommand;
      }
      return null;
    } catch {
      return null;
    }
  }
}
