import type { FileKind, FilePreviewPayload, SpreadsheetPayload } from '../../server/types.js';
import { base64ToUint8Array, type McpAppBridge } from '../mcp-bridge.js';
import { escapeHtml, formatBytes } from '../utils.js';
import type { AudioVideoViewState, MediaViewState, TabViewState } from '../view-state.js';
import { mountCodeView, renderCodeLinesInto } from './code.js';
import { mountDocxPreview } from './docx.js';
import { mountMarkdownView } from './markdown.js';
import { mountAudioVideoView, mountImageView } from './media.js';
import {
  mountDocxView,
  mountNotebookView,
  mountPptxView,
  mountSpreadsheetView,
} from './office.js';
import { mountPdfView } from './pdf.js';
import { mountPptxPreview } from './pptx.js';
import {
  mountArchiveView,
  mountHexView,
  mountHtmlView,
  mountTreeView,
} from './structured.js';

export interface RenderableTab {
  id: string;
  path: string;
  name: string;
  kind: FileKind;
  payload: FilePreviewPayload;
  rawBytes?: Uint8Array;
  blobUrl?: string;
  isLocalDrop?: boolean;
  mdMode: 'rendered' | 'source' | 'split';
  treeMode: 'tree' | 'source';
  htmlMode: 'rendered' | 'source';
  svgSource: boolean;
  forceHex: boolean;
  showToc: boolean;
  viewState?: TabViewState;
}

export interface RenderDispatchContext {
  bridge: McpAppBridge;
  contentHost: HTMLElement;
  subbar: HTMLElement;
  wordWrap: boolean;
  fontSize: number;
  isStillActive: () => boolean;
  onRerender: () => void;
  onToggleWrap: () => void;
  onFontSizeChange: (sz: number) => void;
  onStatusChanged?: () => void;
  onToast: (msg: string) => void;
  onAskSlide?: (info: { slideNumber: number; slideCount: number; title: string; text: string }) => void;
}

export interface RenderMountResult {
  cleanup?: () => void;
  focusFind?: () => void;
  getViewState?: () => TabViewState | undefined;
}

async function ensureBinaryLoaded(
  tab: RenderableTab,
  ctx: RenderDispatchContext,
): Promise<Uint8Array> {
  if (tab.rawBytes) return tab.rawBytes;
  if (tab.payload.base64) {
    tab.rawBytes = base64ToUint8Array(tab.payload.base64);
    return tab.rawBytes;
  }

  ctx.subbar.style.display = 'none';
  ctx.contentHost.innerHTML = `
    <div class="fp-center-state">
      <div>正在加载 ${escapeHtml(tab.name)} (${formatBytes(tab.payload.size)})...</div>
      <div class="fp-progress-bar"><div class="fp-progress-fill" id="fp-stream-fill"></div></div>
      <div id="fp-stream-pct" style="font-size:11.5px;color:var(--fp-text-muted)">0%</div>
    </div>
  `;
  const fill = ctx.contentHost.querySelector<HTMLElement>('#fp-stream-fill');
  const pct = ctx.contentHost.querySelector<HTMLElement>('#fp-stream-pct');

  const bytes = await ctx.bridge.fetchBinaryBytes(
    tab.path,
    tab.payload.size,
    tab.payload.chunkSize ?? 450 * 1024,
    (loaded, total) => {
      const ratio = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100;
      if (fill) fill.style.width = `${ratio}%`;
      if (pct) pct.textContent = `${ratio}% (${formatBytes(loaded)} / ${formatBytes(total)})`;
    },
  );
  tab.rawBytes = bytes;
  return bytes;
}

export async function mountFileTab(
  tab: RenderableTab,
  ctx: RenderDispatchContext,
): Promise<RenderMountResult> {
  const { bridge, contentHost, subbar } = ctx;
  const p = tab.payload;

  // Deferred heavy server-side parse (e.g. big XLSX / large ZIP / Notebook)
  if (
    p.needsFetch &&
    !tab.isLocalDrop &&
    !['pdf', 'docx', 'pptx', 'image', 'audio', 'video'].includes(p.kind)
  ) {
    subbar.style.display = 'none';
    contentHost.innerHTML = `<div class="fp-center-state"><div>正在解析 ${escapeHtml(p.name)}...</div></div>`;
    const res = await bridge.callTool<{ file?: FilePreviewPayload }>('app_inspect_file', {
      filePath: tab.path,
      sheet: p.initialSheet,
    });
    if (!ctx.isStillActive()) return {};
    if (res.file) {
      tab.payload = {
        ...res.file,
        initialLine: p.initialLine,
        initialPage: p.initialPage,
        initialMode: p.initialMode,
      };
    }
  }

  const cur = tab.payload;
  subbar.style.display = 'flex';
  subbar.innerHTML = '';

  const openExternal = (url: string) => void bridge.openExternalLink(url);

  // 1. Hex / Binary
  if (tab.forceHex || cur.kind === 'binary') {
    const savedHexOffset = tab.viewState?.hexOffset ?? 0;
    if ((!cur.hexSlice || (savedHexOffset > 0 && cur.hexSlice.offset !== savedHexOffset)) && !tab.isLocalDrop) {
      const res = await bridge.callTool<{ hexSlice: FilePreviewPayload['hexSlice'] }>(
        'app_read_hex_slice',
        { filePath: tab.path, offset: savedHexOffset },
      );
      if (!ctx.isStillActive()) return {};
      cur.hexSlice = res.hexSlice;
    }
    if (cur.hexSlice) {
      const hexRes = mountHexView(
        contentHost,
        subbar,
        cur.hexSlice,
        tab.isLocalDrop
          ? undefined
          : async (offset) => {
              const res = await bridge.callTool<{
                hexSlice: NonNullable<FilePreviewPayload['hexSlice']>;
              }>('app_read_hex_slice', { filePath: tab.path, offset });
              return res.hexSlice;
            },
        tab.viewState,
      );
      return { getViewState: hexRes.getViewState };
    }
  }

  // 2. Markdown
  if (cur.kind === 'markdown') {
    const mdText = cur.text ?? '';
    const explicitLine = cur.initialLine;
    cur.initialLine = undefined;
    const mdRes = mountMarkdownView(contentHost, subbar, mdText, {
      mode: tab.mdMode,
      showToc: tab.showToc,
      initialState: explicitLine ? undefined : tab.viewState,
      onModeChange: (m) => {
        tab.mdMode = m;
        ctx.onRerender();
      },
      onToggleToc: () => {
        tab.showToc = !tab.showToc;
        ctx.onRerender();
      },
      onOpenLink: openExternal,
      resolveImage:
        tab.isLocalDrop || !bridge.canCallServerTools()
          ? undefined
          : async (relSrc) => {
              try {
                const res = await bridge.callTool<{ mimeType: string; base64: string }>(
                  'app_read_relative_asset',
                  { baseFile: tab.path, relPath: relSrc },
                );
                if (res.mimeType && res.base64) {
                  return `data:${res.mimeType};base64,${res.base64}`;
                }
                return null;
              } catch {
                return null;
              }
            },
      renderSourceInto: (el) => {
        renderCodeLinesInto(el, mdText, 'markdown', {
          wordWrap: true,
          fontSize: ctx.fontSize,
          highlightLine: explicitLine,
        });
      },
    });
    return { cleanup: mdRes.destroy, getViewState: mdRes.getViewState };
  }

  // 3. PDF (mozilla/pdf.js with offline CJK CMaps + TextLayer)
  if (cur.kind === 'pdf') {
    const bytes = await ensureBinaryLoaded(tab, ctx);
    if (!ctx.isStillActive()) return {};
    subbar.style.display = 'flex';
    const explicitPage = cur.initialPage;
    cur.initialPage = undefined;
    const pdfRes = await mountPdfView(
      contentHost,
      subbar,
      bytes,
      explicitPage,
      bridge,
      tab.viewState?.pdf,
    );
    return {
      cleanup: pdfRes.destroy,
      getViewState: () => ({ ...(tab.viewState ?? {}), pdf: pdfRes.getViewState() }),
    };
  }

  // 4. SVG
  if (cur.kind === 'svg') {
    const svgText = cur.text ?? '';
    const imgRes = mountImageView(contentHost, subbar, {
      svgText,
      name: cur.name,
      size: cur.size,
      isSvg: true,
      showSvgSource: tab.svgSource,
      initialState: tab.viewState?.media,
      initialSourceScroll: tab.viewState
        ? { scrollTop: tab.viewState.scrollTop, scrollLeft: tab.viewState.scrollLeft }
        : undefined,
      onToggleSvgSource: () => {
        tab.svgSource = !tab.svgSource;
        ctx.onRerender();
      },
      renderSourceInto: (el) => {
        renderCodeLinesInto(el, svgText, 'xml', { wordWrap: ctx.wordWrap, fontSize: ctx.fontSize });
      },
    });
    return {
      cleanup: imgRes.destroy,
      getViewState: () => {
        const sc = imgRes.getScrollState?.();
        return {
          ...(tab.viewState ?? {}),
          ...(sc ? { scrollTop: sc.scrollTop, scrollLeft: sc.scrollLeft } : {}),
          media: imgRes.getViewState?.() as MediaViewState | undefined,
        };
      },
    };
  }

  // 5. Raster Images
  if (cur.kind === 'image') {
    const bytes = await ensureBinaryLoaded(tab, ctx);
    if (!ctx.isStillActive()) return {};
    subbar.style.display = 'flex';
    if (!tab.blobUrl) {
      tab.blobUrl = URL.createObjectURL(
        new Blob([bytes.slice()], { type: cur.mimeType || 'image/png' }),
      );
    }
    const imgRes = mountImageView(contentHost, subbar, {
      srcUrl: tab.blobUrl,
      name: cur.name,
      size: cur.size,
      initialState: tab.viewState?.media,
    });
    return {
      cleanup: imgRes.destroy,
      getViewState: () => ({
        ...(tab.viewState ?? {}),
        media: imgRes.getViewState?.() as MediaViewState | undefined,
      }),
    };
  }

  // 6. Audio / Video
  if (cur.kind === 'audio' || cur.kind === 'video') {
    const bytes = await ensureBinaryLoaded(tab, ctx);
    if (!ctx.isStillActive()) return {};
    subbar.style.display = 'flex';
    if (!tab.blobUrl) {
      tab.blobUrl = URL.createObjectURL(new Blob([bytes.slice()], { type: cur.mimeType }));
    }
    const avRes = mountAudioVideoView(contentHost, subbar, {
      kind: cur.kind,
      blobUrl: tab.blobUrl,
      name: cur.name,
      mimeType: cur.mimeType,
      size: cur.size,
      initialState: tab.viewState?.av,
    });
    return {
      cleanup: avRes.destroy,
      getViewState: () => ({
        ...(tab.viewState ?? {}),
        av: avRes.getViewState?.() as AudioVideoViewState | undefined,
      }),
    };
  }

  // 7. DOCX (VolodymyrBaydalka/docxjs `docx-preview` + Mammoth semantic HTML fallback)
  if (cur.kind === 'docx') {
    if (cur.docxHtml !== undefined && !cur.base64 && !cur.needsFetch && !tab.rawBytes) {
      mountDocxView(contentHost, subbar, cur.docxHtml, cur.docxWarnings, openExternal);
      const sc = contentHost.querySelector<HTMLElement>('.fp-scroll-area');
      if (sc && tab.viewState?.scrollTop) {
        sc.scrollTop = tab.viewState.scrollTop;
        requestAnimationFrame(() => {
          sc.scrollTop = tab.viewState?.scrollTop ?? 0;
        });
      }
      return {
        getViewState: () => ({
          scrollTop: sc?.scrollTop ?? 0,
          scrollLeft: sc?.scrollLeft ?? 0,
        }),
      };
    }
    const bytes = await ensureBinaryLoaded(tab, ctx);
    if (!ctx.isStillActive()) return {};
    subbar.style.display = 'flex';
    const docxRes = await mountDocxPreview(contentHost, subbar, bytes, {
      fileName: cur.name,
      initialState: tab.viewState?.docx,
      onOpenLink: openExternal,
      onToast: ctx.onToast,
      onLoadFallbackHtml:
        tab.isLocalDrop || !bridge.canCallServerTools()
          ? undefined
          : async () => {
              const res = await bridge.callTool<{ html: string; warnings: string[] }>(
                'app_docx_fallback_html',
                { filePath: tab.path },
              );
              return { html: res.html ?? '', warnings: res.warnings ?? [] };
            },
    });
    return {
      cleanup: docxRes.destroy,
      getViewState: () => ({ ...(tab.viewState ?? {}), docx: docxRes.getViewState() }),
    };
  }

  // 8. Spreadsheets
  if (cur.kind === 'spreadsheet' && cur.spreadsheet) {
    const sheetRes = mountSpreadsheetView(
      contentHost,
      subbar,
      cur.spreadsheet,
      async (params) => {
        if (tab.isLocalDrop) return cur.spreadsheet!;
        const res = await bridge.callTool<{ spreadsheet: SpreadsheetPayload }>(
          'app_read_spreadsheet_page',
          { filePath: tab.path, ...params },
        );
        cur.spreadsheet = res.spreadsheet;
        return res.spreadsheet;
      },
      ctx.onToast,
      tab.viewState?.spreadsheet,
    );
    return {
      cleanup: sheetRes.destroy,
      getViewState: () => ({ ...(tab.viewState ?? {}), spreadsheet: sheetRes.getViewState() }),
    };
  }

  // 9. PPTX (`501351981/pptx-preview` visual renderer + structured XML slide outline fallback)
  if (cur.kind === 'pptx') {
    const explicitSlide = cur.initialPage;
    cur.initialPage = undefined;
    if (!cur.base64 && !cur.needsFetch && !tab.rawBytes && cur.pptxSlides) {
      const startSlide = explicitSlide ?? ((tab.viewState?.pptx?.slideIndex ?? 0) + 1);
      const outlineRes = mountPptxView(contentHost, subbar, cur.pptxSlides, startSlide, {
        initialScrollTop: explicitSlide ? undefined : tab.viewState?.pptx?.scrollTop,
      });
      return {
        cleanup: outlineRes.destroy,
        getViewState: () => ({
          ...(tab.viewState ?? {}),
          pptx: {
            viewMode: 'outline',
            slideIndex: outlineRes.getCurrentIndex(),
            zoomMode: tab.viewState?.pptx?.zoomMode ?? 'fit-window',
            manualScale: tab.viewState?.pptx?.manualScale ?? 1.0,
            filmstripOpen: tab.viewState?.pptx?.filmstripOpen ?? true,
            filmstripUserToggled: tab.viewState?.pptx?.filmstripUserToggled ?? false,
            showNotes: tab.viewState?.pptx?.showNotes ?? false,
            scrollTop: outlineRes.getScrollTop(),
            scrollLeft: 0,
          },
        }),
      };
    }
    const bytes = await ensureBinaryLoaded(tab, ctx);
    if (!ctx.isStillActive()) return {};
    subbar.style.display = 'flex';
    const pptxRes = await mountPptxPreview(contentHost, subbar, bytes, {
      fileName: cur.name,
      initialSlide: explicitSlide,
      initialState: tab.viewState?.pptx,
      fallbackSlides: cur.pptxSlides,
      onAskSlide: ctx.onAskSlide,
      onToast: ctx.onToast,
      onLoadFallbackSlides:
        tab.isLocalDrop || !bridge.canCallServerTools()
          ? undefined
          : async () => {
              const res = await bridge.callTool<{ file?: FilePreviewPayload }>('app_inspect_file', {
                filePath: tab.path,
              });
              const slides = res.file?.pptxSlides ?? [];
              cur.pptxSlides = slides;
              return slides;
            },
    });
    return {
      cleanup: pptxRes.destroy,
      getViewState: () => ({ ...(tab.viewState ?? {}), pptx: pptxRes.getViewState() }),
    };
  }

  // 10. Jupyter Notebook
  if (cur.kind === 'notebook' && cur.notebook) {
    const nbRes = mountNotebookView(contentHost, subbar, cur.notebook, openExternal, tab.viewState);
    return { cleanup: nbRes.destroy, getViewState: nbRes.getViewState };
  }

  // 11. Archive (ZIP)
  if (cur.kind === 'archive' && cur.archive) {
    const arcRes = mountArchiveView(
      contentHost,
      subbar,
      cur.archive,
      async (entryPath) => {
        const res = await bridge.callTool<{
          entry: {
            entryPath: string;
            name: string;
            kind: FileKind;
            language?: string;
            mimeType: string;
            size: number;
            text?: string;
            base64?: string;
            warning?: string;
          };
        }>('app_read_archive_entry', { archivePath: tab.path, entryPath });
        return res.entry;
      },
      tab.viewState?.archive,
    );
    return {
      getViewState: () => ({ ...(tab.viewState ?? {}), archive: arcRes.getViewState() }),
    };
  }

  // 12. HTML
  if (cur.kind === 'html') {
    const htmlText = cur.text ?? '';
    const explicitLine = cur.initialLine;
    cur.initialLine = undefined;
    const htmlRes = mountHtmlView(contentHost, subbar, {
      htmlText,
      mode: tab.htmlMode,
      initialState: explicitLine ? undefined : tab.viewState,
      onModeChange: (m) => {
        tab.htmlMode = m;
        ctx.onRerender();
      },
      renderSourceInto: (el) => {
        renderCodeLinesInto(el, htmlText, 'xml', {
          wordWrap: ctx.wordWrap,
          fontSize: ctx.fontSize,
          highlightLine: explicitLine,
        });
      },
    });
    return { cleanup: htmlRes.destroy, getViewState: htmlRes.getViewState };
  }

  // 13. JSON / YAML Tree
  if ((cur.kind === 'json' || cur.kind === 'yaml') && cur.structuredData !== undefined) {
    const rawText = cur.text ?? '';
    const explicitLine = cur.initialLine;
    cur.initialLine = undefined;
    const treeRes = mountTreeView(contentHost, subbar, {
      data: cur.structuredData,
      rawText,
      language: cur.language ?? cur.kind,
      mode: tab.treeMode,
      initialState: explicitLine ? undefined : tab.viewState,
      onModeChange: (m) => {
        tab.treeMode = m;
        ctx.onRerender();
      },
      renderSourceInto: (el) => {
        renderCodeLinesInto(el, rawText, cur.language ?? cur.kind, {
          wordWrap: ctx.wordWrap,
          fontSize: ctx.fontSize,
          highlightLine: explicitLine,
        });
      },
      onToast: ctx.onToast,
    });
    return { cleanup: treeRes.destroy, getViewState: treeRes.getViewState };
  }

  // 14. Code / Plain Text
  const codeText = cur.text ?? '';
  const explicitLine = cur.initialLine;
  cur.initialLine = undefined;
  const ctrl = mountCodeView(contentHost, subbar, {
    text: codeText,
    language: cur.language,
    wordWrap: ctx.wordWrap,
    fontSize: ctx.fontSize,
    highlightLine: explicitLine,
    initialState: explicitLine ? undefined : tab.viewState,
    truncated: cur.textTruncated,
    totalBytes: cur.size,
    loadedBytes: cur.textBytesLoaded ?? codeText.length,
    onToggleWrap: ctx.onToggleWrap,
    onFontSizeChange: ctx.onFontSizeChange,
    onLoadMore: tab.isLocalDrop
      ? undefined
      : async () => {
          const offset = cur.textBytesLoaded ?? 0;
          const res = await bridge.callTool<{
            length: number;
            hasMore: boolean;
            data: string;
          }>('app_read_chunk', {
            filePath: tab.path,
            offset,
            length: 350 * 1024,
            encoding: 'utf8',
          });
          cur.text = (cur.text ?? '') + res.data;
          cur.textBytesLoaded = offset + res.length;
          cur.textTruncated = res.hasMore;
          cur.lineCount = cur.text.split('\n').length;
          ctx.onStatusChanged?.();
          ctx.onRerender();
        },
    onToast: ctx.onToast,
  });
  return {
    cleanup: ctrl.destroy,
    focusFind: ctrl.focusFind,
    getViewState: ctrl.getViewState,
  };
}
