#!/usr/bin/env node
/**
 * Post-update health check (`npm run doctor`) for the Antigravity File Preview plugin.
 * Verifies Node.js environment, deployed plugin artifacts, MCP server tools,
 * live Sidecar health, and Antigravity ConversationService compatibility.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const pluginDir = join(homedir(), '.gemini', 'config', 'plugins', 'file-preview');
const appDataRoot = join(homedir(), '.gemini', 'antigravity');
const sidecarLogPath = join(appDataRoot, 'sidecar_data', 'file-preview', 'preview', 'logs', 'sidecar.log');

let passed = 0;
let warned = 0;
let failed = 0;

function ok(title, detail = '') {
  passed += 1;
  console.log(`  [PASS] ${title}${detail ? ` — ${detail}` : ''}`);
}

function warn(title, detail = '') {
  warned += 1;
  console.log(`  [WARN] ${title}${detail ? ` — ${detail}` : ''}`);
}

function fail(title, detail = '') {
  failed += 1;
  console.log(`  [FAIL] ${title}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  console.log('\n=== Antigravity File Preview Plugin Doctor ===\n');

  // 1. Node.js version
  const major = Number(process.versions.node.split('.')[0] || 0);
  if (major >= 18) {
    ok('Node.js 运行环境', `v${process.versions.node} (${process.execPath})`);
  } else {
    fail('Node.js 运行环境', `当前 v${process.versions.node}，需要 >= 18.0.0`);
  }

  // 2. Deployed plugin directory & required files
  const requiredFiles = [
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'rules/AGENTS.md',
    'skills/file-preview/SKILL.md',
    'dist/server.cjs',
    'dist/track-hook.cjs',
    'dist/app.html',
    'dist/pdfjs/cmaps',
    'dist/pdfjs/standard_fonts',
    'sidecars/preview/sidecar.cjs',
    'sidecars/preview/sidecar.json',
    'sidecars/preview/assets/app.js',
    'sidecars/preview/assets/app.css',
  ];

  const missing = requiredFiles.filter((rel) => !existsSync(join(pluginDir, rel)));
  if (missing.length === 0) {
    const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8'));
    const appHtmlMb = (statSync(join(pluginDir, 'dist', 'app.html')).size / (1024 * 1024)).toFixed(2);
    if (Number(appHtmlMb) >= 10) {
      fail('插件包体积检查', `dist/app.html 为 ${appHtmlMb} MiB，超出 10 MiB 限制`);
    } else {
      ok('插件部署目录完整', `v${manifest.version || 'unknown'} · dist/app.html = ${appHtmlMb} MiB (${pluginDir})`);
    }
  } else {
    fail('插件部署目录完整', `缺少文件: ${missing.join(', ')}（请运行 npm run deploy）`);
  }

  // 3. MCP Server live tool & resource probe
  const serverPath = join(pluginDir, 'dist', 'server.cjs');
  if (existsSync(serverPath)) {
    const tempDir = mkdtempSync(join(tmpdir(), 'fp-doctor-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, '--data-dir', tempDir],
      env: { ...process.env },
    });
    const client = new Client({ name: 'file-preview-doctor', version: '1.0.0' });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      const resources = await client.listResources();
      const hasUi = resources.resources.some((r) => r.uri === 'ui://file-preview/app.html');
      const hasPreview = tools.tools.some((t) => t.name === 'preview_file');
      const hasQa = tools.tools.some((t) => t.name === 'app_qa_ask');
      if (hasUi && hasPreview && hasQa) {
        ok('MCP Server 启动与工具注册', `共 ${tools.tools.length} 个工具，UI 资源 ui://file-preview/app.html 正常`);
      } else {
        fail('MCP Server 启动与工具注册', `工具或 UI 资源缺失 (tools=${tools.tools.length}, hasUi=${hasUi})`);
      }
    } catch (err) {
      fail('MCP Server 启动与工具注册', err instanceof Error ? err.message : String(err));
    } finally {
      await client.close().catch(() => {});
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // 4. Sidecar live health check (from latest sidecar.log port)
  if (existsSync(sidecarLogPath)) {
    try {
      const log = readFileSync(sidecarLogPath, 'utf8');
      const matches = [...log.matchAll(/listening on (http:\/\/127\.0\.0\.1:\d+)/g)];
      const latestUrl = matches.length > 0 ? matches[matches.length - 1][1] : null;
      if (!latestUrl) {
        warn('Sidecar 实时存活检查', '日志中暂未发现监听端口（打开任意文件预览后会自动启动）');
      } else {
        const res = await fetch(`${latestUrl}/health`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          ok('Sidecar 实时存活检查', `${latestUrl}/health 返回 200 OK`);
        } else {
          warn('Sidecar 实时存活检查', `${latestUrl}/health 返回 HTTP ${res.status}`);
        }
      }
    } catch {
      warn('Sidecar 实时存活检查', '当前未检测到活跃 Sidecar 进程（Antigravity 关闭或未打开预览时属正常）');
    }
  } else {
    warn('Sidecar 实时存活检查', '尚未生成 sidecar.log（首次在 Antigravity 内打开预览后会自动生成）');
  }

  // 5. Antigravity ConversationService compatibility (for hidden auto-delete Side Q&A)
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (lsAddr && csrf) {
    try {
      const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ pageSize: 1, includeArchived: false }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        ok('Antigravity ConversationService 兼容', `http://${lsAddr} 响应正常（隐身侧边问答可用）`);
      } else {
        fail(
          'Antigravity ConversationService 兼容',
          `HTTP ${res.status}（Antigravity 大版本可能调整了接口；可在侧边问答 ⚙ 中临时切换直连 API）`,
        );
      }
    } catch (err) {
      fail('Antigravity ConversationService 兼容', err instanceof Error ? err.message : String(err));
    }
  } else {
    warn(
      'Antigravity ConversationService 兼容',
      '非 Antigravity 内置终端环境，跳过本地 LS 探测（在 Antigravity 对话或内置终端运行可完整检测）',
    );
  }

  console.log(`\n结果汇总: ${passed} 通过, ${warned} 提示, ${failed} 失败\n`);
  if (failed > 0) {
    console.log('建议修复命令: npm run deploy && npm run test:server\n');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
