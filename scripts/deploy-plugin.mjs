import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const pluginDir = join(homedir(), '.gemini', 'config', 'plugins', 'file-preview');

const serverSrc = resolve(rootDir, 'dist/server/server.cjs');
const sidecarSrc = resolve(rootDir, 'dist/server/sidecar.cjs');
const hookSrc = resolve(rootDir, 'dist/server/track-hook.cjs');
const uiSrc = resolve(rootDir, 'dist/ui/index.html');
const sidecarJsSrc = resolve(rootDir, 'dist/sidecar-ui/app.js');
const sidecarCssSrc = resolve(rootDir, 'dist/sidecar-ui/app.css');

for (const [label, file] of [
  ['server.cjs', serverSrc],
  ['sidecar.cjs', sidecarSrc],
  ['track-hook.cjs', hookSrc],
  ['dist/ui/index.html', uiSrc],
  ['dist/sidecar-ui/app.js', sidecarJsSrc],
  ['dist/sidecar-ui/app.css', sidecarCssSrc],
]) {
  if (!existsSync(file)) {
    throw new Error(`Missing built artifact (${label}): ${file}. Run npm run build first.`);
  }
}

const cssContent = readFileSync(sidecarCssSrc, 'utf8');
if (!cssContent.includes('.fp-tabbar') || !cssContent.includes('.fp-prose')) {
  throw new Error('Sanity check failed: dist/sidecar-ui/app.css does not contain expected UI CSS rules!');
}

const uiSizeMb = (statSync(uiSrc).size / (1024 * 1024)).toFixed(2);
if (statSync(uiSrc).size >= 10 * 1024 * 1024) {
  throw new Error(`UI bundle (${uiSizeMb} MiB) exceeds Antigravity's 10 MiB resource limit!`);
}

const pdfjsCmapsSrc = resolve(rootDir, 'node_modules/pdfjs-dist/cmaps');
const pdfjsFontsSrc = resolve(rootDir, 'node_modules/pdfjs-dist/standard_fonts');
if (!existsSync(pdfjsCmapsSrc) || !existsSync(pdfjsFontsSrc)) {
  throw new Error('Missing pdfjs-dist cmaps or standard_fonts in node_modules!');
}

mkdirSync(join(pluginDir, 'dist', 'pdfjs'), { recursive: true });
mkdirSync(join(pluginDir, 'assets'), { recursive: true });
mkdirSync(join(pluginDir, 'skills', 'file-preview'), { recursive: true });
mkdirSync(join(pluginDir, 'rules'), { recursive: true });
mkdirSync(join(pluginDir, 'sidecars', 'preview', 'assets'), { recursive: true });

cpSync(serverSrc, join(pluginDir, 'dist', 'server.cjs'));
cpSync(hookSrc, join(pluginDir, 'dist', 'track-hook.cjs'));
cpSync(uiSrc, join(pluginDir, 'dist', 'app.html'));
cpSync(pdfjsCmapsSrc, join(pluginDir, 'dist', 'pdfjs', 'cmaps'), { recursive: true });
cpSync(pdfjsFontsSrc, join(pluginDir, 'dist', 'pdfjs', 'standard_fonts'), { recursive: true });
cpSync(sidecarSrc, join(pluginDir, 'sidecars', 'preview', 'sidecar.cjs'));
cpSync(sidecarJsSrc, join(pluginDir, 'sidecars', 'preview', 'assets', 'app.js'));
cpSync(sidecarCssSrc, join(pluginDir, 'sidecars', 'preview', 'assets', 'app.css'));
const sidecarManifestRaw = readFileSync(resolve(rootDir, 'plugin/sidecars/preview/sidecar.json'), 'utf8');
const sidecarManifest = JSON.parse(sidecarManifestRaw);
sidecarManifest.command = process.platform === 'win32' ? 'node.exe' : 'node';
writeFileSync(
  join(pluginDir, 'sidecars', 'preview', 'sidecar.json'),
  `${JSON.stringify(sidecarManifest, null, 2)}\n`,
  'utf8',
);
cpSync(resolve(rootDir, 'plugin/assets/logo.svg'), join(pluginDir, 'assets', 'logo.svg'));
cpSync(resolve(rootDir, 'plugin/plugin.json'), join(pluginDir, 'plugin.json'));
cpSync(resolve(rootDir, 'plugin/mcp_config.json'), join(pluginDir, 'mcp_config.json'));
cpSync(resolve(rootDir, 'plugin/hooks.json'), join(pluginDir, 'hooks.json'));
cpSync(resolve(rootDir, 'plugin/README.md'), join(pluginDir, 'README.md'));
cpSync(
  resolve(rootDir, 'plugin/skills/file-preview/SKILL.md'),
  join(pluginDir, 'skills', 'file-preview', 'SKILL.md'),
);
cpSync(resolve(rootDir, 'plugin/rules/AGENTS.md'), join(pluginDir, 'rules', 'AGENTS.md'));

console.log(`Deployed file-preview plugin to: ${pluginDir}`);
console.log(`  - dist/app.html:                      ${uiSizeMb} MiB (limit 10.00 MiB)`);
console.log(`  - sidecars/preview/assets/app.js:     ${(statSync(sidecarJsSrc).size / 1024).toFixed(1)} KiB`);
console.log(`  - sidecars/preview/assets/app.css:    ${(statSync(sidecarCssSrc).size / 1024).toFixed(1)} KiB`);
console.log(`  - sidecars/preview/sidecar.cjs:       ${(statSync(sidecarSrc).size / 1024).toFixed(1)} KiB`);
console.log(`  - dist/server.cjs:                    ${(statSync(serverSrc).size / 1024).toFixed(1)} KiB`);
console.log(`  - dist/track-hook.cjs:                ${(statSync(hookSrc).size / 1024).toFixed(1)} KiB`);
