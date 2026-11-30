import { init as initPptxPreview } from 'pptx-preview';
import type { PptxSlide } from '../../server/types.js';
import { escapeHtml } from '../utils.js';
import { mountPptxView } from './office.js';

export interface PptxPreviewOptions {
  fileName: string;
  initialSlide?: number;
  fallbackSlides?: PptxSlide[];
  onLoadFallbackSlides?: () => Promise<PptxSlide[]>;
}

export interface PptxMountCleanup {
  destroy: () => void;
}

/**
 * High-fidelity PowerPoint (.pptx) previewer powered by `501351981/pptx-preview`.
 * Supports continuous list view, single-slide presentation mode, responsive fit-width scaling,
 * speaker notes drawer, and automatic fallback to structured XML slide cards for minimal decks.
 */
export async function mountPptxPreview(
  container: HTMLElement,
  subbar: HTMLElement,
  pptxBytes: Uint8Array,
  options: PptxPreviewOptions,
): Promise<PptxMountCleanup> {
  let destroyed = false;
  let viewMode: 'list' | 'slide' | 'outline' = 'list';
  let previewer: ReturnType<typeof initPptxPreview> | null = null;
  let outlineCleanup: (() => void) | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let fallbackSlides = options.fallbackSlides;
  let showNotes = false;

  const cleanupCurrent = () => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (previewer) {
      try {
        previewer.destroy();
      } catch {
        // ignore
      }
      previewer = null;
    }
    if (outlineCleanup) {
      try {
        outlineCleanup();
      } catch {
        // ignore
      }
      outlineCleanup = null;
    }
  };

  const ensureFallbackSlides = async (): Promise<PptxSlide[]> => {
    if (fallbackSlides && fallbackSlides.length > 0) return fallbackSlides;
    if (options.onLoadFallbackSlides) {
      fallbackSlides = await options.onLoadFallbackSlides();
    }
    return fallbackSlides ?? [];
  };

  const renderOutlineMode = async (reasonBanner?: string) => {
    cleanupCurrent();
    viewMode = 'outline';
    const slides = await ensureFallbackSlides();
    if (destroyed) return;

    const res = mountPptxView(container, subbar, slides, options.initialSlide ?? 1);
    outlineCleanup = res.destroy;

    const backBtn = document.createElement('button');
    backBtn.className = 'fp-icon-btn';
    backBtn.textContent = '幻灯片渲染';
    backBtn.onclick = () => void renderCanvasMode('list');
    subbar.insertBefore(backBtn, subbar.firstChild);

    if (reasonBanner) {
      const banner = document.createElement('div');
      banner.className = 'fp-banner';
      banner.textContent = reasonBanner;
      container.insertBefore(banner, container.firstChild);
    }
  };

  const renderCanvasMode = async (mode: 'list' | 'slide') => {
    cleanupCurrent();
    viewMode = mode;
    subbar.innerHTML = '';
    container.innerHTML = `<div class="fp-center-state"><div>正在渲染幻灯片 (${escapeHtml(options.fileName)})...</div></div>`;

    // Segmented mode toggle
    const seg = document.createElement('div');
    seg.className = 'fp-seg';
    const modes: Array<{ key: 'list' | 'slide' | 'outline'; label: string }> = [
      { key: 'list', label: '列表浏览' },
      { key: 'slide', label: '单页演示' },
      { key: 'outline', label: '大纲视图' },
    ];
    for (const m of modes) {
      const btn = document.createElement('button');
      btn.textContent = m.label;
      if (viewMode === m.key) btn.className = 'active';
      btn.onclick = () => {
        if (m.key === 'outline') void renderOutlineMode();
        else void renderCanvasMode(m.key);
      };
      seg.appendChild(btn);
    }

    const slideInfo = document.createElement('span');
    slideInfo.style.cssText = 'font-size:12px;color:var(--fp-text-secondary);white-space:nowrap;';
    slideInfo.textContent = 'PPTX 渲染';

    subbar.append(seg, slideInfo);

    const hasAnyNotes = (fallbackSlides ?? []).some((s) => s.notes && s.notes.trim().length > 0);
    const notesBtn = document.createElement('button');
    if (hasAnyNotes) {
      notesBtn.className = `fp-icon-btn ${showNotes ? 'active' : ''}`;
      notesBtn.style.marginLeft = 'auto';
      notesBtn.textContent = '演讲者备注';
      subbar.appendChild(notesBtn);
    }

    const scrollArea = document.createElement('div');
    scrollArea.className = 'fp-scroll-area fp-pptx-canvas-stage';

    const sizer = document.createElement('div');
    sizer.className = 'fp-pptx-sizer';

    const scaler = document.createElement('div');
    scaler.className = 'fp-pptx-scaler';

    const canvasHost = document.createElement('div');
    canvasHost.className = 'fp-pptx-host';

    scaler.appendChild(canvasHost);
    sizer.appendChild(scaler);
    scrollArea.appendChild(sizer);

    const notesDrawer = document.createElement('div');
    notesDrawer.className = 'fp-pptx-notes-drawer';
    notesDrawer.style.display = showNotes && hasAnyNotes ? 'block' : 'none';
    if (hasAnyNotes && fallbackSlides) {
      notesDrawer.innerHTML = fallbackSlides
        .filter((s) => s.notes.trim())
        .map(
          (s) =>
            `<div class="fp-pptx-note-item"><strong>第 ${s.index} 页 · ${escapeHtml(s.title)}</strong><div>${escapeHtml(s.notes)}</div></div>`,
        )
        .join('');
    }

    notesBtn.onclick = () => {
      showNotes = !showNotes;
      notesBtn.classList.toggle('active', showNotes);
      notesDrawer.style.display = showNotes ? 'block' : 'none';
    };

    container.innerHTML = '';
    container.append(scrollArea, notesDrawer);

    const baseWidth = 960;
    const baseHeight = 540;

    try {
      previewer = initPptxPreview(canvasHost, {
        width: baseWidth,
        height: baseHeight,
        mode,
      });

      await previewer.preview(pptxBytes.slice().buffer);
      if (destroyed || viewMode !== mode) return;

      const count = previewer.slideCount || 0;
      const hasRenderedContent = canvasHost.innerText.trim().length > 0 || canvasHost.querySelector('svg, img, canvas, div');

      if (count === 0 || !hasRenderedContent) {
        const slides = await ensureFallbackSlides();
        if (slides.length > 0) {
          await renderOutlineMode('该 PPTX 缺少主题母版定义，已自动切换至结构大纲视图');
          return;
        }
      }

      slideInfo.textContent = count > 0 ? `共 ${count} 页幻灯片` : 'PPTX 预览';

      if (mode === 'slide' && options.initialSlide && options.initialSlide > 1 && options.initialSlide <= count) {
        try {
          previewer.renderSingleSlide(options.initialSlide - 1);
        } catch {
          // ignore
        }
      }

      const applyScale = () => {
        if (destroyed || viewMode !== mode) return;
        const availW = Math.max(260, scrollArea.clientWidth - 28);
        const natW = Math.max(canvasHost.scrollWidth, baseWidth);
        const effScale = Math.min(1.25, Math.max(0.32, availW / natW));
        scaler.style.width = `${natW}px`;
        scaler.style.transform = `scale(${effScale})`;
        const natH = Math.max(canvasHost.scrollHeight, canvasHost.offsetHeight, baseHeight);
        sizer.style.width = `${Math.ceil(natW * effScale)}px`;
        sizer.style.height = `${Math.ceil(natH * effScale)}px`;
      };

      applyScale();
      requestAnimationFrame(() => applyScale());
      window.setTimeout(() => applyScale(), 240);

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => applyScale());
        resizeObserver.observe(scrollArea);
        resizeObserver.observe(canvasHost);
      }
    } catch (err) {
      if (destroyed) return;
      const msg = err instanceof Error ? err.message : String(err);
      const slides = await ensureFallbackSlides();
      if (slides.length > 0) {
        await renderOutlineMode(`幻灯片图形渲染降级至结构视图（${msg}）`);
      } else {
        container.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)"><div>PPTX 渲染失败</div><div style="font-size:12px">${escapeHtml(msg)}</div></div>`;
      }
    }
  };

  await renderCanvasMode('list');

  return {
    destroy: () => {
      destroyed = true;
      cleanupCurrent();
    },
  };
}
