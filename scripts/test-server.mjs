import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';

const sampleDir = join(tmpdir(), 'file-preview-test-samples');
rmSync(sampleDir, { recursive: true, force: true });
mkdirSync(sampleDir, { recursive: true });

// Ensure demo samples exist
writeFileSync(
  join(sampleDir, 'overview.md'),
  `# File Preview 侧边预览演示文档\n\n行内公式：$E = mc^2$。\n\n$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$\n\n\`\`\`ts\nexport const ok = true;\n\`\`\`\n`,
  'utf8',
);

const wb = XLSX.utils.book_new();
const ws = XLSX.utils.aoa_to_sheet([
  ['月份', '区域', '营收(万元)'],
  ['2026-01', '华东', 420.5],
  ['2026-05', '华东', 489.9],
  ['2026-02', '华北', 318.0],
]);
ws['!merges'] = [{ s: { r: 1, c: 1 }, e: { r: 2, c: 1 } }];
ws['!cols'] = [{ wch: 12 }, { wch: 10 }, { wch: 14 }];
XLSX.utils.book_append_sheet(wb, ws, '季度营收');
XLSX.writeFile(wb, join(sampleDir, 'sales_data.xlsx'));

// Add a tiny 1x1 PNG alongside overview.md to verify relative Markdown image loading
writeFileSync(
  join(sampleDir, 'pixel.png'),
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64',
  ),
);

writeFileSync(
  join(sampleDir, 'metrics.csv'),
  '日期,模型,延迟(ms)\n2026-11-30,Model-C,95\n',
  'utf8',
);

const archiveZip = new JSZip();
archiveZip.file('README.md', '# Archive Inner Readme\n\n压缩包内预览测试');
writeFileSync(join(sampleDir, 'bundle.zip'), await archiveZip.generateAsync({ type: 'nodebuffer' }));

// ---------- End-to-End & Cross-Conversation Isolation Tests ----------

const deployedServer = join(homedir(), '.gemini', 'config', 'plugins', 'file-preview', 'dist', 'server.cjs');
const hookBin = join(homedir(), '.gemini', 'config', 'plugins', 'file-preview', 'dist', 'track-hook.cjs');
const tempDataDir = join(homedir(), '.gemini', 'data', 'file-preview-isolation-test');
const tempExecDataDir = join(tmpdir(), 'file-preview-exec-data-test');
rmSync(tempDataDir, { recursive: true, force: true });
rmSync(tempExecDataDir, { recursive: true, force: true });

// Create a simulated historical conversation (conv-HIST-333) that predates the plugin
const histLogsDir = join(tempExecDataDir, 'brain', 'conv-HIST-333', '.system_generated', 'logs');
mkdirSync(histLogsDir, { recursive: true });
const histFileUri = `file:///${join(sampleDir, 'sales_data.xlsx').replace(/\\/g, '/')}`;
writeFileSync(
  join(histLogsDir, 'transcript_full.jsonl'),
  JSON.stringify({
    type: 'PLANNER_RESPONSE',
    created_at: '2026-11-30T01:00:00Z',
    content: `已完成报表：[sales_data.xlsx](${histFileUri})`,
  }) + '\n',
  'utf8',
);

const transport = new StdioClientTransport({
  command: 'node',
  args: [deployedServer, `--data-dir=${tempDataDir}`],
  env: { ...process.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: tempExecDataDir },
});

const client = new Client({ name: 'isolation-test', version: '1.2.0' }, { capabilities: {} });
await client.connect(transport);

const callWithConv = (name, args, convId) =>
  client.callTool({
    name,
    arguments: args,
    _meta: convId ? { 'antigravity.google/conversation_id': convId } : undefined,
  });

try {
  // 1. Resource & Tools check
  const { resources } = await client.listResources();
  assert.equal(resources[0].uri, 'ui://file-preview/app.html');
  assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');

  const resContent = await client.readResource({ uri: 'ui://file-preview/app.html' });
  const htmlSize = Buffer.byteLength(resContent.contents[0].text, 'utf8');
  assert.ok(htmlSize > 100_000 && htmlSize < 10 * 1024 * 1024);
  console.log(`✓ UI resource verified (${(htmlSize / 1024 / 1024).toFixed(2)} MiB)`);

  const { tools } = await client.listTools();
  const previewTool = tools.find((t) => t.name === 'preview_file');
  const cardsTool = tools.find((t) => t.name === 'file_cards');
  assert.ok(previewTool && cardsTool);
  // Strictly aux_pane only — NO global entrypoint without a conversation!
  const eps = previewTool._meta?.['com.google.antigravity/ui']?.entrypoints;
  assert.equal(eps.length, 1);
  assert.equal(eps[0].type, 'aux_pane');
  assert.equal(cardsTool._meta?.['com.google.antigravity/ui'], undefined);
  console.log(`✓ Tools metadata verified (${tools.length} tools; aux_pane-only + inline file_cards)`);

  // 2. Unbound call (no conversation_id) must show ZERO files and refuse file reads
  const unbound = await callWithConv('preview_file', {}, null);
  assert.equal(unbound.structuredContent.action, 'unbound');
  assert.deepEqual(unbound.structuredContent.generatedFiles, []);
  const unboundInspect = await callWithConv('app_inspect_file', { filePath: join(sampleDir, 'overview.md') }, null);
  assert.equal(unboundInspect.isError, true);
  console.log(`✓ Unbound (no-conversation) context returns empty list and blocks file reads`);

  // 3. Conversation A presents overview.md and sales_data.xlsx via file_cards
  const fileA1 = join(sampleDir, 'overview.md');
  const fileA2 = join(sampleDir, 'sales_data.xlsx');
  const fileB1 = join(sampleDir, 'metrics.csv');

  const cardsA = await callWithConv(
    'file_cards',
    { paths: [fileA1, fileA2], title: '对话 A 产出' },
    'conv-AAA-111',
  );
  assert.equal(cardsA.structuredContent.conversationId, 'conv-AAA-111');
  assert.equal(cardsA.structuredContent.cards.length, 2);

  // Conv A pushes pane command & polls
  await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-AAA-111');
  const pushA = await callWithConv('app_push_to_pane', { filePath: fileA2 }, 'conv-AAA-111');
  assert.equal(pushA.structuredContent.paneAlive, true);

  // Conv A CAN inspect its own files
  const inspectA = await callWithConv('app_inspect_file', { filePath: fileA1 }, 'conv-AAA-111');
  assert.equal(inspectA.isError, undefined);
  assert.equal(inspectA.structuredContent.file.kind, 'markdown');
  console.log(`✓ Conversation A can preview & push its own files`);

  // 4. STRICT ISOLATION CHECK: Conversation B sees ZERO files from Conversation A!
  const homeB = await callWithConv('preview_file', {}, 'conv-BBB-222');
  assert.equal(homeB.structuredContent.action, 'home');
  assert.equal(homeB.structuredContent.conversationId, 'conv-BBB-222');
  assert.deepEqual(homeB.structuredContent.generatedFiles, []);

  const pollB = await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-BBB-222');
  assert.deepEqual(pollB.structuredContent.generatedFiles, []);
  assert.equal(pollB.structuredContent.paneCommand, null);
  console.log(`✓ Conversation B sees 0 files and 0 pane commands from Conversation A`);

  // 5. HARD ACCESS CONTROL: Conversation B is BLOCKED from inspecting Conv A's file (even if spoofing args.conversationId!)
  const crossInspect = await callWithConv(
    'app_inspect_file',
    { filePath: fileA1, conversationId: 'conv-AAA-111' }, // spoof attempt!
    'conv-BBB-222', // authoritative host _meta!
  );
  assert.equal(crossInspect.isError, true);
  assert.ok(crossInspect.content[0].text.includes('不属于当前对话'));

  const crossChunk = await callWithConv(
    'app_read_chunk',
    { filePath: fileA2, offset: 0, conversationId: 'conv-AAA-111' },
    'conv-BBB-222',
  );
  assert.equal(crossChunk.isError, true);

  const crossSheet = await callWithConv(
    'app_read_spreadsheet_page',
    { filePath: fileA2, conversationId: 'conv-AAA-111' },
    'conv-BBB-222',
  );
  assert.equal(crossSheet.isError, true);

  const crossReveal = await callWithConv(
    'app_reveal_file',
    { filePath: fileA2, conversationId: 'conv-AAA-111' },
    'conv-BBB-222',
  );
  assert.equal(crossReveal.isError, true);
  console.log(`✓ Cross-conversation access & spoof attempts HARD-BLOCKED on server`);

  // 6. PostToolUse hook writes strictly per conversationId
  const hookOutB = execFileSync('node', [hookBin], {
    input: JSON.stringify({
      hookEventName: 'PostToolUse',
      conversationId: 'conv-BBB-222',
      cwd: sampleDir,
      workspacePaths: [sampleDir],
      toolCall: { id: 'tc-b1', name: 'write_file', args: { Path: fileB1 } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf8',
  });
  assert.equal(hookOutB.trim(), '{}');

  // Now Conv B has ONLY metrics.csv, and Conv A STILL has ONLY overview.md + sales_data.xlsx!
  const pollB2 = await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-BBB-222');
  assert.equal(pollB2.structuredContent.generatedFiles.length, 1);
  assert.equal(pollB2.structuredContent.generatedFiles[0].name, 'metrics.csv');

  const pollA2 = await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-AAA-111');
  assert.equal(pollA2.structuredContent.generatedFiles.length, 2);
  assert.ok(pollA2.structuredContent.generatedFiles.every((f) => f.name !== 'metrics.csv'));
  console.log(`✓ PostToolUse hook isolates Conv A (2 files) and Conv B (1 file) with zero bleed`);

  // 7. Concurrent run_command in Conv A must NOT steal Conv B's freshly written metrics.csv
  execFileSync('node', [hookBin], {
    input: JSON.stringify({
      hookEventName: 'PostToolUse',
      conversationId: 'conv-AAA-111',
      cwd: sampleDir,
      workspacePaths: [sampleDir],
      toolCall: { id: 'tc-a-cmd', name: 'run_command', args: { CommandLine: 'echo hi' } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf8',
  });
  const pollA3 = await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-AAA-111');
  assert.ok(
    pollA3.structuredContent.generatedFiles.every((f) => f.name !== 'metrics.csv'),
    'Conv A run_command must not steal Conv B file',
  );
  console.log(`✓ Concurrent run_command anti-theft check passed`);

  // 8. Conv A spreadsheet query & archive entry still work cleanly
  const zipFile = join(sampleDir, 'bundle.zip');
  await callWithConv('preview_file', { path: zipFile }, 'conv-AAA-111');
  const arcRes = await callWithConv(
    'app_read_archive_entry',
    { archivePath: zipFile, entryPath: 'README.md' },
    'conv-AAA-111',
  );
  assert.equal(arcRes.isError, undefined);
  assert.ok(arcRes.structuredContent.entry.text.includes('Archive Inner Readme'));

  const sheetA = await callWithConv(
    'app_read_spreadsheet_page',
    { filePath: fileA2, sheet: '季度营收', search: '华东', sortCol: 2, sortDir: 'desc' },
    'conv-AAA-111',
  );
  assert.equal(sheetA.structuredContent.spreadsheet.rows.length, 2);
  assert.equal(sheetA.structuredContent.spreadsheet.rows[0][0], '2026-05');
  // Natural order spreadsheet returns merges & colWidths
  const sheetNat = await callWithConv(
    'app_read_spreadsheet_page',
    { filePath: fileA2, sheet: '季度营收' },
    'conv-AAA-111',
  );
  assert.equal(sheetNat.structuredContent.spreadsheet.merges?.length, 1);
  assert.equal(sheetNat.structuredContent.spreadsheet.colWidths?.length, 3);
  console.log(`✓ Scoped spreadsheet (merges + colWidths) & archive inner preview verified`);

  // 8b. v2.0 offline PDF CJK CMap asset + Markdown relative image asset + cross-conv block
  const cmapRes = await callWithConv(
    'app_read_pdf_asset',
    { kind: 'cmap', name: 'Adobe-GB1-UCS2.bcmap' },
    'conv-AAA-111',
  );
  assert.equal(cmapRes.isError, undefined);
  assert.ok(cmapRes.structuredContent.data.length > 5000);

  const relImgOk = await callWithConv(
    'app_read_relative_asset',
    { baseFile: fileA1, relPath: './pixel.png' },
    'conv-AAA-111',
  );
  assert.equal(relImgOk.isError, undefined);
  assert.equal(relImgOk.structuredContent.mimeType, 'image/png');

  const relImgCrossBlocked = await callWithConv(
    'app_read_relative_asset',
    { baseFile: fileA1, relPath: './pixel.png' },
    'conv-BBB-222',
  );
  assert.equal(relImgCrossBlocked.isError, true);

  // 8c. v2.1 box-select visual snip saver (strictly isolated inside owning conversation scratch/)
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const snipOk = await callWithConv(
    'app_save_snip',
    { sourceFile: fileA1, base64Png: tinyPngBase64, page: 3 },
    'conv-AAA-111',
  );
  assert.equal(snipOk.isError, undefined);
  assert.ok(snipOk.structuredContent.snipPath.includes('conv-AAA-111'));
  assert.ok(snipOk.structuredContent.snipPath.endsWith('.png'));

  const snipCrossBlocked = await callWithConv(
    'app_save_snip',
    { sourceFile: fileA1, base64Png: tinyPngBase64, page: 3 },
    'conv-BBB-222',
  );
  assert.equal(snipCrossBlocked.isError, true);

  // 8d. v2.2/v2.3 ephemeral Side-Pane Q&A state, config, reset & strict cross-conversation file block
  const qaStateA = await callWithConv('app_qa_state', {}, 'conv-AAA-111');
  assert.equal(qaStateA.isError, undefined);
  assert.deepEqual(qaStateA.structuredContent.messages, []);
  const qaResetA = await callWithConv('app_qa_reset', { model: 'pro' }, 'conv-AAA-111');
  assert.equal(qaResetA.structuredContent.model, 'pro');
  const qaCfg = await callWithConv('app_qa_config', { action: 'get' }, 'conv-AAA-111');
  assert.equal(qaCfg.structuredContent.provider, 'antigravity');
  const qaCrossBlocked = await callWithConv(
    'app_qa_ask',
    { question: '解释一下', filePath: fileA1 },
    'conv-BBB-222',
  );
  assert.equal(qaCrossBlocked.isError, true);
  console.log(`✓ v2.0–v2.3 PDF CMap, relative image, visual snip & ephemeral Side-Pane Q&A verified`);

  // 9. Historical conversation auto-discovery from transcript_full.jsonl (still strictly isolated!)
  const histHome = await callWithConv('preview_file', {}, 'conv-HIST-333');
  assert.equal(histHome.structuredContent.generatedFiles.length, 1);
  assert.equal(histHome.structuredContent.generatedFiles[0].name, 'sales_data.xlsx');
  const histInspect = await callWithConv('app_inspect_file', { filePath: fileA2 }, 'conv-HIST-333');
  assert.equal(histInspect.isError, undefined);
  assert.equal(histInspect.structuredContent.file.kind, 'spreadsheet');
  // Another unrelated conversation still sees 0 files from conv-HIST-333
  const freshConv = await callWithConv('preview_file', {}, 'conv-FRESH-999');
  assert.deepEqual(freshConv.structuredContent.generatedFiles, []);
  console.log(`✓ Historical conversation transcript auto-discovery + strict isolation verified`);

  // 10. v2.7.0 Deliverable-first filter preferences + Office temp lock file exclusion
  const pollPrefsDefault = await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-AAA-111');
  assert.equal(pollPrefsDefault.structuredContent.preferences?.fileFilterMode, 'deliverables');
  const savedAll = await callWithConv('app_set_preferences', { fileFilterMode: 'all' }, 'conv-AAA-111');
  assert.equal(savedAll.structuredContent.fileFilterMode, 'all');
  const pollPrefsAfter = await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-AAA-111');
  assert.equal(pollPrefsAfter.structuredContent.preferences?.fileFilterMode, 'all');
  // Reset back to default deliverables
  await callWithConv('app_set_preferences', { fileFilterMode: 'deliverables' }, 'conv-AAA-111');

  // Transient Office lock file (~$report.docx) written by hook must NEVER appear in generatedFiles
  const officeLockFile = join(sampleDir, '~$report.docx');
  writeFileSync(officeLockFile, 'lock', 'utf8');
  execFileSync('node', [hookBin], {
    input: JSON.stringify({
      hookEventName: 'PostToolUse',
      conversationId: 'conv-AAA-111',
      cwd: sampleDir,
      workspacePaths: [sampleDir],
      toolCall: { id: 'tc-lock', name: 'write_file', args: { Path: officeLockFile } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf8',
  });
  const pollAfterLock = await callWithConv('app_poll_updates', { surface: 'pane' }, 'conv-AAA-111');
  assert.ok(
    pollAfterLock.structuredContent.generatedFiles.every((f) => !f.name.startsWith('~$')),
    'Transient ~$ Office lock files must be excluded',
  );
  console.log(`✓ v2.7.0 deliverable filter preferences persistence & ~$ Office lock exclusion verified`);

  console.log('\nALL STRICT PER-CONVERSATION ISOLATION TESTS PASSED!');
} finally {
  await client.close();
  rmSync(tempDataDir, { recursive: true, force: true });
  rmSync(tempExecDataDir, { recursive: true, force: true });
  rmSync(sampleDir, { recursive: true, force: true });
}
