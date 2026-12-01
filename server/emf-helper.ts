import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import JSZip from 'jszip';

interface CachedOfficeBuffer {
  key: string;
  buffer: Buffer | null;
  touchedAt: number;
}

const MAX_CACHE_ENTRIES = 6;
const officeCache = new Map<string, CachedOfficeBuffer>();

function pruneCache(): void {
  if (officeCache.size <= MAX_CACHE_ENTRIES) return;
  const entries = [...officeCache.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
  while (officeCache.size > MAX_CACHE_ENTRIES && entries.length > 0) {
    const oldest = entries.shift();
    if (oldest) officeCache.delete(oldest[0]);
  }
}

function runPowerShellConvert(tempDir: string, manifestPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const psScript = `param([string]$ManifestPath)
Add-Type -AssemblyName System.Drawing
$items = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($items -isnot [System.Array]) { $items = @($items) }
foreach ($it in $items) {
  try {
    $mf = New-Object System.Drawing.Imaging.Metafile($it.src)
    $w = [Math]::Max(1, $mf.Width)
    $h = [Math]::Max(1, $mf.Height)
    $targetW = [Math]::Min(2400, [Math]::Max($w, 1600))
    $targetH = [Math]::Max(1, [int][Math]::Round($targetW * ($h / [double]$w)))
    if ($targetH -gt 2400) {
      $targetH = 2400
      $targetW = [Math]::Max(1, [int][Math]::Round($targetH * ($w / [double]$h)))
    }
    $bmp = New-Object System.Drawing.Bitmap($targetW, $targetH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.DrawImage($mf, 0, 0, $targetW, $targetH)
    $g.Dispose()
    $mf.Dispose()
    $bmp.Save($it.dst, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
  } catch {
    # Skip individual unreadable metafiles gracefully
  }
}
`;
    const scriptPath = join(tempDir, 'convert.ps1');
    writeFileSync(scriptPath, psScript, 'utf8');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, manifestPath],
      { timeout: 15_000, windowsHide: true },
      (err) => {
        if (err) reject(err);
        else resolve();
      },
    );
  });
}

/**
 * Transparently converts Windows vector metafiles (`*.emf` / `*.wmf`) embedded inside `.pptx` or `.docx`
 * archives into high-DPI transparent PNGs in memory so Chromium renderers (`pptx-preview` / `docx-preview`)
 * display Visio/CAD/PowerPoint circuit & engineering diagrams crisply instead of broken image icons.
 *
 * Read-only: NEVER modifies the original file on disk.
 * Returns `null` if the file has no EMF/WMF assets or on non-Windows platforms.
 */
export async function prepareOfficeBinaryForPreview(filePath: string): Promise<Buffer | null> {
  if (process.platform !== 'win32') return null;

  const ext = extname(filePath).toLowerCase();
  if (ext !== '.pptx' && ext !== '.docx') return null;

  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  // Skip very large archives (> 45 MiB) to keep preview latency crisp
  if (st.size > 45 * 1024 * 1024) return null;

  const cacheKey = `${filePath.toLowerCase()}|${st.mtimeMs}|${st.size}`;
  const cached = officeCache.get(cacheKey);
  if (cached) {
    cached.touchedAt = Date.now();
    return cached.buffer;
  }

  let tempDir: string | null = null;
  try {
    const rawBuf = readFileSync(filePath);
    const zip = await JSZip.loadAsync(rawBuf);
    const emfEntries = Object.keys(zip.files).filter((k) =>
      /^(ppt|word)\/media\/[^/]+\.(emf|wmf)$/i.test(k),
    );

    if (emfEntries.length === 0) {
      officeCache.set(cacheKey, { key: cacheKey, buffer: null, touchedAt: Date.now() });
      pruneCache();
      return null;
    }

    tempDir = mkdtempSync(join(tmpdir(), 'fp-emf-'));
    const jobs: Array<{ zipKey: string; newZipKey: string; oldBase: string; newBase: string; src: string; dst: string }> = [];

    for (let i = 0; i < emfEntries.length; i++) {
      const zipKey = emfEntries[i];
      const entry = zip.file(zipKey);
      if (!entry) continue;
      const oldBase = zipKey.split('/').pop() || `meta_${i}.emf`;
      const stem = oldBase.replace(/\.(emf|wmf)$/i, '');
      // Avoid colliding with an existing PNG of the same stem
      let newBase = `${stem}.png`;
      let newZipKey = zipKey.replace(/[^/]+$/, newBase);
      if (zip.file(newZipKey)) {
        newBase = `${stem}_fpconv_${i}.png`;
        newZipKey = zipKey.replace(/[^/]+$/, newBase);
      }

      const src = join(tempDir, `in_${i}${extname(oldBase).toLowerCase()}`);
      const dst = join(tempDir, `out_${i}.png`);
      writeFileSync(src, await entry.async('nodebuffer'));
      jobs.push({ zipKey, newZipKey, oldBase, newBase, src, dst });
    }

    if (jobs.length === 0) {
      officeCache.set(cacheKey, { key: cacheKey, buffer: null, touchedAt: Date.now() });
      pruneCache();
      return null;
    }

    const manifestPath = join(tempDir, 'jobs.json');
    writeFileSync(
      manifestPath,
      JSON.stringify(jobs.map((j) => ({ src: j.src, dst: j.dst }))),
      'utf8',
    );
    await runPowerShellConvert(tempDir, manifestPath);

    const replacements: Array<{ oldBase: string; newBase: string }> = [];
    for (const job of jobs) {
      if (!existsSync(job.dst)) continue;
      const pngBuf = readFileSync(job.dst);
      if (pngBuf.length < 32) continue;
      zip.remove(job.zipKey);
      zip.file(job.newZipKey, pngBuf);
      replacements.push({ oldBase: job.oldBase, newBase: job.newBase });
    }

    if (replacements.length === 0) {
      officeCache.set(cacheKey, { key: cacheKey, buffer: null, touchedAt: Date.now() });
      pruneCache();
      return null;
    }

    // Update all .rels files referencing converted EMF/WMF media
    const relsFiles = Object.keys(zip.files).filter((k) => k.endsWith('.rels'));
    for (const relPath of relsFiles) {
      const rf = zip.file(relPath);
      if (!rf) continue;
      let text = await rf.async('string');
      let changed = false;
      for (const rep of replacements) {
        if (text.includes(rep.oldBase)) {
          text = text.split(rep.oldBase).join(rep.newBase);
          changed = true;
        }
      }
      if (changed) zip.file(relPath, text);
    }

    // Ensure [Content_Types].xml declares image/png
    const ctFile = zip.file('[Content_Types].xml');
    if (ctFile) {
      let ct = await ctFile.async('string');
      if (!/Extension\s*=\s*"png"/i.test(ct)) {
        ct = ct.replace(
          /(<Types\b[^>]*>)/i,
          '$1<Default Extension="png" ContentType="image/png"/>',
        );
        zip.file('[Content_Types].xml', ct);
      }
    }

    const outBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    officeCache.set(cacheKey, { key: cacheKey, buffer: outBuf, touchedAt: Date.now() });
    pruneCache();
    return outBuf;
  } catch {
    return null;
  } finally {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export async function readPreviewBinarySlice(
  filePath: string,
  offset: number,
  length: number,
): Promise<{ buffer: Buffer; totalSize: number } | null> {
  const prepared = await prepareOfficeBinaryForPreview(filePath);
  if (!prepared) return null;
  const safeOffset = Math.max(0, Math.min(offset, prepared.length));
  const safeEnd = Math.min(prepared.length, safeOffset + Math.max(0, length));
  return {
    buffer: prepared.subarray(safeOffset, safeEnd),
    totalSize: prepared.length,
  };
}
