import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { isTransientTempFile } from './file-filter.js';
import { ConversationStore } from './session-store.js';
import { resolveAppDataRoot } from './transcript-scanner.js';

const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.venv', 'venv', '__pycache__',
  '.next', '.nuxt', '.cache', 'dist', 'build', '.idea', '.vs', '.vscode',
]);

const IGNORE_EXTS = new Set(['.tmp', '.bak', '.swp', '.lock', '.pid', '.pyc', '.pyo']);

function readStdin(): Promise<string> {
  return new Promise((res) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => res(data));
    process.stdin.on('error', () => res(data));
    setTimeout(() => res(data), 1500);
  });
}

function scanRecentFiles(
  rootDirs: string[],
  sinceMs: number,
  conversationId: string,
  store: ConversationStore,
): string[] {
  const found: Array<{ path: string; mtimeMs: number }> = [];
  const seen = new Set<string>();
  let visited = 0;
  const MAX_VISITED = 1500;

  function walk(dir: string, depth: number) {
    if (depth > 5 || visited >= MAX_VISITED) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (visited >= MAX_VISITED) break;
      visited++;
      if (d.name.startsWith('.') && d.name !== '.env') continue;
      if (d.isDirectory()) {
        if (IGNORE_DIRS.has(d.name)) continue;
        walk(join(dir, d.name), depth + 1);
      } else {
        const ext = extname(d.name).toLowerCase();
        if (IGNORE_EXTS.has(ext) || isTransientTempFile(d.name)) continue;
        const full = join(dir, d.name);
        try {
          const st = statSync(full);
          if (st.isFile() && st.mtimeMs >= sinceMs && st.size > 0) {
            // Skip files just written by a concurrent different conversation
            if (store.isRecentlyClaimedByOtherConversation(conversationId, full, st.mtimeMs)) {
              continue;
            }
            const key = process.platform === 'win32' ? full.toLowerCase() : full;
            if (!seen.has(key)) {
              seen.add(key);
              found.push({ path: full, mtimeMs: st.mtimeMs });
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }

  for (const r of rootDirs) {
    if (!r) continue;
    try {
      const abs = resolve(r);
      if (existsSync(abs) && statSync(abs).isDirectory()) {
        walk(abs, 0);
      }
    } catch {
      // ignore
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, 12).map((f) => f.path);
}

async function main() {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      process.stdout.write('{}');
      return;
    }
    const payload = JSON.parse(raw);
    if (payload?.error) {
      process.stdout.write('{}');
      return;
    }

    // Strict per-conversation isolation: refuse to record if conversationId is absent
    const conversationId =
      typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
    if (!conversationId) {
      process.stdout.write('{}');
      return;
    }

    const dataDir =
      process.env.PLUGIN_DATA ||
      process.env.FILE_PREVIEW_DATA_DIR ||
      join(resolveAppDataRoot(), 'plugin_data', 'file-preview');

    const store = new ConversationStore(dataDir);
    const toolName = String(payload?.toolCall?.name ?? '').toLowerCase();
    const args = (payload?.toolCall?.args ?? {}) as Record<string, unknown>;

    // 1. Direct file write / edit tools (exact path owned by this conversation)
    const directPath =
      args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.file_path;

    if (typeof directPath === 'string' && directPath.trim()) {
      const abs = resolve(String(payload?.cwd || process.cwd()), directPath.trim());
      // Allow this conversation's artifact files, but skip internal .system_generated logs
      const isInternalSystem = /[\\/]\.system_generated[\\/]/i.test(abs) || /[\\/]\.gemini[\\/]config[\\/]/i.test(abs);
      if (!isInternalSystem && !isTransientTempFile(basename(abs))) {
        const action = toolName.includes('edit') || toolName.includes('replace') ? 'updated' : 'created';
        store.recordFiles(conversationId, [abs], { action, toolName });
      }
      process.stdout.write('{}');
      return;
    }

    // 2. Shell command that generated files in this conversation's workspace
    if (toolName === 'run_command') {
      const candidateRoots: string[] = [];
      if (typeof payload?.cwd === 'string') candidateRoots.push(payload.cwd);
      if (Array.isArray(payload?.workspacePaths)) {
        for (const wp of payload.workspacePaths) {
          if (typeof wp === 'string') candidateRoots.push(wp);
        }
      }
      const recent = scanRecentFiles(candidateRoots, Date.now() - 15_000, conversationId, store);
      if (recent.length > 0) {
        store.recordFiles(conversationId, recent, { action: 'created', toolName: 'run_command' });
      }
    }
  } catch {
    // Never fail a tool lifecycle hook
  }
  process.stdout.write('{}');
}

void main();
