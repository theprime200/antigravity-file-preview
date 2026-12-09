import * as pdfjsLib from 'pdfjs-dist/build/pdf.mjs';
import { WorkerMessageHandler } from 'pdfjs-dist/build/pdf.worker.mjs';
import type { McpAppBridge } from '../mcp-bridge.js';
import type { PdfViewState } from '../view-state.js';

// Install in-process PDF.js worker so ZERO `new Worker()` / external script loads happen under strict CSP!
(globalThis as unknown as { pdfjsWorker?: { WorkerMessageHandler: unknown } }).pdfjsWorker = {
  WorkerMessageHandler,
};

export interface PdfMountCleanup {
  destroy: () => void;
  getViewState: () => PdfViewState;
}

interface PdfTextLayerInstance {
  render: () => Promise<void>;
  cancel: () => void;
}

export async function mountPdfView(
  container: HTMLElement,
  subbar: HTMLElement,
  pdfBytes: Uint8Array,
  explicitInitialPage?: number,
  bridge?: McpAppBridge,
  initialState?: PdfViewState,
): Promise<PdfMountCleanup> {
  container.innerHTML = `<div class="fp-center-state"><div>正在解析 PDF 文档（支持中文 CMap 与可选文字层）...</div></div>`;
  subbar.innerHTML = '';

  // Offline CJK CMap & Standard Font factories backed by our plugin's bundled pdfjs-dist assets.
  // Works seamlessly across BOTH Sidecar HTTP and MCP App CSP sandboxes with zero CDN access!
  const docParams: Record<string, unknown> = {
    data: pdfBytes.slice(),
    useSystemFonts: true,
    isEvalSupported: false,
  };

  if (bridge?.canCallServerTools()) {
    const activeBridge = bridge;
    class BridgeCMapReaderFactory {
      isCompressed: boolean;
      constructor(opts?: { baseUrl?: string; isCompressed?: boolean }) {
        this.isCompressed = opts?.isCompressed ?? true;
      }
      async fetch({ name }: { name: string }): Promise<{ cMapData: Uint8Array; isCompressed: boolean }> {
        const filename = `${name}${this.isCompressed ? '.bcmap' : ''}`;
        const cMapData = await activeBridge.fetchPdfAssetBytes('cmap', filename);
        return { cMapData, isCompressed: this.isCompressed };
      }
    }

    class BridgeStandardFontDataFactory {
      async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
        return activeBridge.fetchPdfAssetBytes('font', filename);
      }
    }

    docParams.useWorkerFetch = false;
    docParams.cMapUrl = 'bridge://cmaps/';
    docParams.cMapPacked = true;
    docParams.CMapReaderFactory = BridgeCMapReaderFactory;
    docParams.standardFontDataUrl = 'bridge://standard_fonts/';
    docParams.StandardFontDataFactory = BridgeStandardFontDataFactory;
  }

  const loadingTask = pdfjsLib.getDocument(docParams);
  const pdfDoc = await loadingTask.promise;
  const numPages = pdfDoc.numPages;

  let scale = initialState?.scale ?? 1.0;
  let fitWidth = initialState?.fitWidth ?? true;
  let rotation = initialState?.rotation ?? 0;
  const startPage = explicitInitialPage ?? initialState?.page ?? 1;
  const startOffsetRatio = explicitInitialPage !== undefined ? 0 : (initialState?.pageOffsetRatio ?? 0);
  const startScrollLeft = explicitInitialPage !== undefined ? 0 : (initialState?.scrollLeft ?? 0);
  let currentPageNum = Math.min(Math.max(1, startPage), numPages);
  let observer: IntersectionObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let resizeTimer: number | null = null;
  let lastStageWidth = 0;
  let destroyed = false;
  let renderGeneration = 0;

  const activeRenderTasks = new Map<number, { cancel: () => void }>();
  const activeTextLayers = new Map<number, PdfTextLayerInstance>();
  const pageBaseSizes = new Map<number, { width: number; height: number }>();

  const cancelAllActiveTasks = () => {
    for (const task of activeRenderTasks.values()) {
      try {
        task.cancel();
      } catch {
        // ignore
      }
    }
    activeRenderTasks.clear();
    for (const tl of activeTextLayers.values()) {
      try {
        tl.cancel();
      } catch {
        // ignore
      }
    }
    activeTextLayers.clear();
  };

  // ---------- Subbar Controls ----------
  const prevBtn = document.createElement('button');
  prevBtn.className = 'fp-icon-btn';
  prevBtn.textContent = '上一页';

  const pageInput = document.createElement('input');
  pageInput.type = 'number';
  pageInput.min = '1';
  pageInput.max = String(numPages);
  pageInput.value = String(currentPageNum);
  pageInput.className = 'fp-pdf-page-input';

  const pageTotal = document.createElement('span');
  pageTotal.style.cssText = 'font-size:12px;color:var(--fp-text-secondary);white-space:nowrap;';
  pageTotal.textContent = `/ ${numPages} 页`;

  const nextBtn = document.createElement('button');
  nextBtn.className = 'fp-icon-btn';
  nextBtn.textContent = '下一页';

  const divider = document.createElement('span');
  divider.style.cssText = 'width:1px;height:16px;background:var(--fp-border);margin:0 2px;flex-shrink:0;';

  const zoomOutBtn = document.createElement('button');
  zoomOutBtn.className = 'fp-icon-btn';
  zoomOutBtn.title = '缩小';
  zoomOutBtn.textContent = '−';

  const zoomLabel = document.createElement('span');
  zoomLabel.style.cssText =
    'font-size:12px;min-width:44px;text-align:center;color:var(--fp-text-secondary);font-variant-numeric:tabular-nums;';
  zoomLabel.textContent = '适宽';

  const zoomInBtn = document.createElement('button');
  zoomInBtn.className = 'fp-icon-btn';
  zoomInBtn.title = '放大';
  zoomInBtn.textContent = '+';

  const fitBtn = document.createElement('button');
  fitBtn.className = 'fp-icon-btn active';
  fitBtn.textContent = '适应宽度';

  const resetZoomBtn = document.createElement('button');
  resetZoomBtn.className = 'fp-icon-btn';
  resetZoomBtn.textContent = '100%';

  const rotateBtn = document.createElement('button');
  rotateBtn.className = 'fp-icon-btn';
  rotateBtn.title = '顺时针旋转 90°';
  rotateBtn.textContent = '旋转 ↻';

  subbar.append(
    prevBtn,
    pageInput,
    pageTotal,
    nextBtn,
    divider,
    zoomOutBtn,
    zoomLabel,
    zoomInBtn,
    fitBtn,
    resetZoomBtn,
    rotateBtn,
  );

  // ---------- Stage DOM ----------
  // Using a dedicated inner `.fp-pdf-pages-col` + `flex: 0 0 auto` on every `.fp-pdf-page-wrap`
  // guarantees pages NEVER squash vertically regardless of page count!
  const scrollArea = document.createElement('div');
  scrollArea.className = 'fp-scroll-area fp-pdf-stage';
  const pagesCol = document.createElement('div');
  pagesCol.className = 'fp-pdf-pages-col';
  scrollArea.appendChild(pagesCol);

  container.innerHTML = '';
  container.appendChild(scrollArea);

  const firstPage = await pdfDoc.getPage(1);
  if (destroyed) {
    void pdfDoc.destroy();
    return {
      destroy: () => {},
      getViewState: () => ({
        page: currentPageNum,
        pageOffsetRatio: startOffsetRatio,
        scrollLeft: startScrollLeft,
        fitWidth,
        scale,
        rotation,
      }),
    };
  }
  const firstVp0 = firstPage.getViewport({ scale: 1, rotation: 0 });
  pageBaseSizes.set(1, { width: firstVp0.width, height: firstVp0.height });

  const getRotatedBaseSize = (pageNum: number) => {
    const base = pageBaseSizes.get(pageNum) ?? { width: firstVp0.width, height: firstVp0.height };
    const swapped = rotation % 180 !== 0;
    return swapped ? { width: base.height, height: base.width } : base;
  };

  const computeEffectiveScale = (): number => {
    if (fitWidth) {
      const refSize = getRotatedBaseSize(1);
      const avail = Math.max(280, scrollArea.clientWidth - 36);
      return Math.min(2.4, Math.max(0.4, avail / refSize.width));
    }
    return scale;
  };

  let pageWraps: HTMLElement[] = [];
  const renderedPages = new Set<number>();

  const renderSinglePage = async (pageNum: number, wrap: HTMLElement, effScale: number, gen: number) => {
    if (destroyed || gen !== renderGeneration || renderedPages.has(pageNum)) return;
    renderedPages.add(pageNum);

    try {
      const page = await pdfDoc.getPage(pageNum);
      if (destroyed || gen !== renderGeneration) return;

      const rawVp = page.getViewport({ scale: 1, rotation: 0 });
      pageBaseSizes.set(pageNum, { width: rawVp.width, height: rawVp.height });

      const viewport = page.getViewport({ scale: effScale, rotation });
      const cssW = Math.max(1, Math.floor(viewport.width));
      const cssH = Math.max(1, Math.floor(viewport.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;

      wrap.style.width = `${cssW}px`;
      wrap.style.height = `${cssH}px`;
      wrap.style.setProperty('--scale-factor', String(effScale));
      wrap.innerHTML = '';
      wrap.appendChild(canvas);

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'fp-pdf-text-layer textLayer';
      wrap.appendChild(textLayerDiv);

      const badge = document.createElement('span');
      badge.className = 'fp-pdf-page-num';
      badge.textContent = `${pageNum} / ${numPages}`;
      wrap.appendChild(badge);

      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const renderTask = page.render({ canvasContext: ctx, viewport });
      activeRenderTasks.set(pageNum, renderTask);
      await renderTask.promise;
      activeRenderTasks.delete(pageNum);

      if (destroyed || gen !== renderGeneration) return;

      // Mount official selectable PDF.js v4 TextLayer so users can select & copy Chinese/English text
      const TextLayerCtor = (pdfjsLib as unknown as {
        TextLayer?: new (params: {
          textContentSource: unknown;
          container: HTMLElement;
          viewport: unknown;
        }) => PdfTextLayerInstance;
      }).TextLayer;

      if (TextLayerCtor) {
        try {
          const textContent = await page.getTextContent();
          if (destroyed || gen !== renderGeneration) return;
          const tl = new TextLayerCtor({
            textContentSource: textContent,
            container: textLayerDiv,
            viewport,
          });
          activeTextLayers.set(pageNum, tl);
          await tl.render();
          activeTextLayers.delete(pageNum);
        } catch {
          // Non-fatal: canvas rendering already succeeded
        }
      }
    } catch (err) {
      activeRenderTasks.delete(pageNum);
      if (gen === renderGeneration && !destroyed) {
        renderedPages.delete(pageNum);
        const msg = err instanceof Error ? err.message : '';
        if (!/cancel/i.test(msg)) {
          wrap.innerHTML = `<div style="padding:16px;color:#64748b;font-size:12px">第 ${pageNum} 页渲染重试中...</div>`;
        }
      }
    }
  };

  const updateNavButtons = () => {
    pageInput.value = String(currentPageNum);
    prevBtn.disabled = currentPageNum <= 1;
    nextBtn.disabled = currentPageNum >= numPages;
  };

  const jumpToPage = (p: number, smooth = true) => {
    const clamped = Math.min(Math.max(1, Math.round(p) || 1), numPages);
    currentPageNum = clamped;
    updateNavButtons();
    const target = pageWraps[clamped - 1];
    if (target) {
      target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    }
  };

  const capturePageOffsetRatio = (): number => {
    const wrap = pageWraps[currentPageNum - 1];
    if (!wrap || wrap.offsetHeight <= 0) return 0;
    const delta = scrollArea.scrollTop - wrap.offsetTop;
    return Math.max(0, Math.min(0.99, delta / wrap.offsetHeight));
  };

  const buildPages = (
    preservePage = currentPageNum,
    preserveOffsetRatio = 0,
    preserveScrollLeft = 0,
  ) => {
    if (destroyed) return;
    renderGeneration++;
    const gen = renderGeneration;

    cancelAllActiveTasks();
    if (observer) observer.disconnect();
    renderedPages.clear();
    pagesCol.innerHTML = '';
    pageWraps = [];

    const effScale = computeEffectiveScale();
    lastStageWidth = scrollArea.clientWidth;
    zoomLabel.textContent = `${Math.round(effScale * 100)}%`;
    fitBtn.classList.toggle('active', fitWidth);
    resetZoomBtn.classList.toggle('active', !fitWidth && Math.abs(effScale - 1.0) < 0.01);

    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const wrap = entry.target as HTMLElement;
            const pNum = Number(wrap.dataset.page);
            void renderSinglePage(pNum, wrap, effScale, gen);
            // Pre-render adjacent pages for silky scrolling
            if (pNum + 1 <= numPages && pageWraps[pNum]) {
              void renderSinglePage(pNum + 1, pageWraps[pNum], effScale, gen);
            }
            if (pNum - 1 >= 1 && pageWraps[pNum - 2]) {
              void renderSinglePage(pNum - 1, pageWraps[pNum - 2], effScale, gen);
            }
          }
        }
      },
      { root: scrollArea, rootMargin: '600px 0px' },
    );

    for (let i = 1; i <= numPages; i++) {
      const sz = getRotatedBaseSize(i);
      const estW = Math.max(120, Math.floor(sz.width * effScale));
      const estH = Math.max(120, Math.floor(sz.height * effScale));

      const wrap = document.createElement('div');
      wrap.className = 'fp-pdf-page-wrap';
      wrap.dataset.page = String(i);
      wrap.style.width = `${estW}px`;
      wrap.style.height = `${estH}px`;
      wrap.style.setProperty('--scale-factor', String(effScale));
      wrap.innerHTML = `<span class="fp-pdf-placeholder">第 ${i} / ${numPages} 页</span>`;
      pagesCol.appendChild(wrap);
      pageWraps.push(wrap);
      observer.observe(wrap);
    }

    const clampedPage = Math.min(Math.max(1, preservePage), numPages);
    currentPageNum = clampedPage;
    updateNavButtons();

    const applyExactPosition = () => {
      if (destroyed || gen !== renderGeneration) return;
      const target = pageWraps[clampedPage - 1];
      if (!target) return;
      const offsetPx = Math.round(Math.max(0, Math.min(0.99, preserveOffsetRatio)) * target.offsetHeight);
      scrollArea.scrollTop = Math.max(0, target.offsetTop + offsetPx);
      if (preserveScrollLeft > 0) {
        scrollArea.scrollLeft = preserveScrollLeft;
      }
      currentPageNum = clampedPage;
      updateNavButtons();
    };

    if (clampedPage > 1 || preserveOffsetRatio > 0 || preserveScrollLeft > 0) {
      applyExactPosition();
      requestAnimationFrame(applyExactPosition);
    }

    // Immediately render target page + neighbors so refresh has zero blank placeholder flash
    const targetWrap = pageWraps[clampedPage - 1];
    if (targetWrap) {
      void renderSinglePage(clampedPage, targetWrap, effScale, gen);
      if (clampedPage + 1 <= numPages && pageWraps[clampedPage]) {
        void renderSinglePage(clampedPage + 1, pageWraps[clampedPage], effScale, gen);
      }
      if (clampedPage - 1 >= 1 && pageWraps[clampedPage - 2]) {
        void renderSinglePage(clampedPage - 1, pageWraps[clampedPage - 2], effScale, gen);
      }
    }
  };

  scrollArea.addEventListener('scroll', () => {
    const mid = scrollArea.scrollTop + Math.min(120, scrollArea.clientHeight * 0.25);
    for (let i = 0; i < pageWraps.length; i++) {
      const el = pageWraps[i];
      if (el.offsetTop + el.offsetHeight > mid) {
        if (currentPageNum !== i + 1) {
          currentPageNum = i + 1;
          updateNavButtons();
        }
        break;
      }
    }
  });

  prevBtn.onclick = () => jumpToPage(currentPageNum - 1);
  nextBtn.onclick = () => jumpToPage(currentPageNum + 1);
  pageInput.onchange = () => jumpToPage(Number(pageInput.value));

  zoomOutBtn.onclick = () => {
    const ratio = capturePageOffsetRatio();
    if (fitWidth) scale = computeEffectiveScale();
    fitWidth = false;
    scale = Math.max(0.4, Math.round((scale - 0.15) * 100) / 100);
    buildPages(currentPageNum, ratio, scrollArea.scrollLeft);
  };
  zoomInBtn.onclick = () => {
    const ratio = capturePageOffsetRatio();
    if (fitWidth) scale = computeEffectiveScale();
    fitWidth = false;
    scale = Math.min(3.0, Math.round((scale + 0.15) * 100) / 100);
    buildPages(currentPageNum, ratio, scrollArea.scrollLeft);
  };
  fitBtn.onclick = () => {
    const ratio = capturePageOffsetRatio();
    fitWidth = true;
    buildPages(currentPageNum, ratio, 0);
  };
  resetZoomBtn.onclick = () => {
    const ratio = capturePageOffsetRatio();
    fitWidth = false;
    scale = 1.0;
    buildPages(currentPageNum, ratio, scrollArea.scrollLeft);
  };
  rotateBtn.onclick = () => {
    const ratio = capturePageOffsetRatio();
    rotation = (rotation + 90) % 360;
    buildPages(currentPageNum, ratio, 0);
  };

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (!fitWidth || destroyed) return;
      const w = scrollArea.clientWidth;
      if (w < 120 || Math.abs(w - lastStageWidth) < 18) return;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!destroyed && fitWidth) buildPages(currentPageNum, capturePageOffsetRatio(), scrollArea.scrollLeft);
      }, 180);
    });
    resizeObserver.observe(scrollArea);
  }

  buildPages(currentPageNum, startOffsetRatio, startScrollLeft);

  return {
    destroy: () => {
      destroyed = true;
      renderGeneration++;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeObserver?.disconnect();
      observer?.disconnect();
      cancelAllActiveTasks();
      void pdfDoc.destroy();
    },
    getViewState: () => ({
      page: currentPageNum,
      pageOffsetRatio: capturePageOffsetRatio(),
      scrollLeft: scrollArea.scrollLeft,
      fitWidth,
      scale,
      rotation,
    }),
  };
}
