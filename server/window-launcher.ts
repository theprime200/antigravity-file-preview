import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface LaunchWindowResult {
  ok: boolean;
  method: string;
  error?: string;
}

function findFirstExisting(paths: Array<string | undefined>): string | null {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

function spawnDetached(command: string, args: string[], windowsHide = false): void {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide,
  });
  child.on('error', () => {
    // non-fatal background launch error
  });
  child.unref();
}

/**
 * Open a clean standalone desktop app window (frameless browser `--app=<url>` window,
 * with no browser tabs or address bar) pointing strictly to our own local loopback sidecar.
 */
export function openStandaloneAppWindow(
  url: string,
  opts?: { width?: number; height?: number },
): LaunchWindowResult {
  const w = Math.max(720, Math.min(2400, opts?.width ?? 1280));
  const h = Math.max(520, Math.min(1600, opts?.height ?? 860));

  try {
    if (process.platform === 'win32') {
      const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
      const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
      const localApp = process.env.LOCALAPPDATA || '';

      const browserExe = findFirstExisting([
        join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        localApp ? join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
        join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        localApp ? join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : undefined,
      ]);

      if (browserExe) {
        const name = browserExe.toLowerCase().includes('msedge') ? 'msedge-app' : 'chrome-app';
        spawnDetached(browserExe, [
          `--app=${url}`,
          `--window-size=${w},${h}`,
          '--new-window',
        ]);
        return { ok: true, method: name };
      }

      // Fallback: open in default browser
      spawnDetached('cmd.exe', ['/c', 'start', '', url], true);
      return { ok: true, method: 'cmd-start' };
    }

    if (process.platform === 'darwin') {
      const browserBin = findFirstExisting([
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      ]);
      if (browserBin) {
        spawnDetached(browserBin, [`--app=${url}`, `--window-size=${w},${h}`, '--new-window']);
        return { ok: true, method: 'macos-app' };
      }
      spawnDetached('open', [url]);
      return { ok: true, method: 'macos-open' };
    }

    // Linux
    const linuxBrowser = findFirstExisting([
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    ]);
    if (linuxBrowser) {
      spawnDetached(linuxBrowser, [`--app=${url}`, `--window-size=${w},${h}`, '--new-window']);
      return { ok: true, method: 'linux-app' };
    }
    spawnDetached('xdg-open', [url]);
    return { ok: true, method: 'xdg-open' };
  } catch (err) {
    return {
      ok: false,
      method: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Reveal a conversation-scoped file in the OS file manager (Windows File Explorer / macOS Finder / Linux file manager).
 */
export function revealFileInOs(filePath: string): { ok: boolean; error?: string } {
  try {
    const absPath = resolve(filePath);
    if (process.platform === 'win32') {
      const winPath = absPath.replace(/\//g, '\\').replace(/"/g, '');
      if (existsSync(winPath)) {
        // Use windowsVerbatimArguments so Node does NOT wrap `/select,` inside quotes
        // (which breaks Windows explorer.exe when paths contain spaces, commas, or parentheses).
        const child = spawn('explorer.exe', [`/select,"${winPath}"`], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          windowsVerbatimArguments: true,
        });
        child.on('error', () => {
          // non-fatal background launch error
        });
        child.unref();
        return { ok: true };
      }
      const parentDir = dirname(winPath);
      if (existsSync(parentDir)) {
        spawnDetached('explorer.exe', [parentDir]);
        return { ok: true };
      }
      return { ok: false, error: '文件或所在目录不存在' };
    }
    if (process.platform === 'darwin') {
      if (existsSync(absPath)) {
        spawnDetached('open', ['-R', absPath]);
        return { ok: true };
      }
      const parentDir = dirname(absPath);
      if (existsSync(parentDir)) {
        spawnDetached('open', [parentDir]);
        return { ok: true };
      }
      return { ok: false, error: '文件或所在目录不存在' };
    }
    const parentDir = dirname(absPath);
    if (!existsSync(parentDir)) {
      return { ok: false, error: '文件所在目录不存在' };
    }
    spawnDetached('xdg-open', [parentDir]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
