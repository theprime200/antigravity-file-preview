import { renderAsync } from 'docx-preview';
import { copyToClipboard, escapeHtml } from '../utils.js';
import { mountDocxView } from './office.js';

export interface DocxPreviewOptions {
  fileName: string;
  onLoadFallbackHtml?: () => Promise<{ html: string; warnings: string[] }>;
  onOpenLink?: (url: string) => void;
  onToast?: (msg: string) => void;
}

export interface DocxMountCleanup {
  destroy: () => void;
}

/**
 * High-fidelity Word (.docx) previewer powered by `VolodymyrBaydalka/docxjs` (`docx-preview`).
 * Renders real A4/Letter Word pages, covers, three-line tables, horizontal/vertical merged cells,
 * headers/footers, and embedded images with automatic fit-width scaling for narrow side panes,
 * plus a one-click Mammoth semantic HTML fallback toggle.
 */
export async function mountDocxPreview(
  container: HTMLElement,
  subbar: HTMLElement,
  docxBytes: Uint8Array,
  options: DocxPreviewOptions,
): Promise<DocxMountCleanup> {
  let destroyed = false;
  let mode: 'native' | 'text' = 'native';
  let fitWidth = true;
  let manualScale = 1.0;
  let resizeObserver: ResizeObserver | null = null;
  let innerObserver: ResizeObserver | null = null;
  let fallbackCache: { html: string; warnings: string[] } | null = null;

  const disconnectObservers = () => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    innerObserver?.disconnect();
    innerObserver = null;
  };

  const renderFallbackTextMode = async (reasonBanner?: string) => {
    disconnectObservers();
    mode = 'text';
    container.innerHTML = `<div class="fp-center-state"><div>正在切换到兼容文本视图...</div></div>`;
    subbar.innerHTML = '';

    if (!options.onLoadFallbackHtml) {
      container.innerHTML = `<div class="fp-center-state"><div>当前环境无法加载兼容文本视图</div></div>`;
      return;
    }

    try {
      if (!fallbackCache) {
        fallbackCache = await options.onLoadFallbackHtml();
      }
      if (destroyed) return;
      const warnings = reasonBanner
        ? [reasonBanner, ...fallbackCache.warnings]
        : fallbackCache.warnings;
      mountDocxView(container, subbar, fallbackCache.html, warnings, options.onOpenLink);

      // Add a button to switch back to native Word layout
      const nativeBtn = document.createElement('button');
      nativeBtn.className = 'fp-icon-btn';
      nativeBtn.textContent = '切回 Word 排版';
      nativeBtn.onclick = () => void renderNativeWordMode();
      subbar.insertBefore(nativeBtn, subbar.firstChild);
    } catch (err) {
      if (destroyed) return;
      container.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)"><div>Word 文档解析失败</div><div style="font-size:12px">${escapeHtml(err instanceof Error ? err.message : String(err))}</div></div>`;
    }
  };

  const renderNativeWordMode = async () => {
    disconnectObservers();
    mode = 'native';
    subbar.innerHTML = '';
    container.innerHTML = `<div class="fp-center-state"><div>正在渲染 Word 原始排版 (${escapeHtml(options.fileName)})...</div></div>`;

    const infoLabel = document.createElement('span');
    infoLabel.style.cssText = 'font-size:12px;color:var(--fp-text-secondary);white-space:nowrap;';
    infoLabel.textContent = 'Word 原始排版';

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

    const resetBtn = document.createElement('button');
    resetBtn.className = 'fp-icon-btn';
    resetBtn.textContent = '100%';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'fp-icon-btn';
    copyBtn.style.marginLeft = 'auto';
    copyBtn.textContent = '复制文本';

    subbar.append(infoLabel, zoomOutBtn, zoomLabel, zoomInBtn, fitBtn, resetBtn, copyBtn);

    if (options.onLoadFallbackHtml) {
      const textModeBtn = document.createElement('button');
      textModeBtn.className = 'fp-icon-btn';
      textModeBtn.title = '切换到暗色友好纯文本/HTML 阅读视图';
      textModeBtn.textContent = '兼容文本';
      textModeBtn.onclick = () => void renderFallbackTextMode();
      subbar.appendChild(textModeBtn);
    }

    const scrollArea = document.createElement('div');
    scrollArea.className = 'fp-scroll-area fp-docx-stage';

    const styleHost = document.createElement('div');
    styleHost.style.display = 'none';

    const sizer = document.createElement('div');
    sizer.className = 'fp-docx-sizer';

    const scaler = document.createElement('div');
    scaler.className = 'fp-docx-scaler';

    const bodyHost = document.createElement('div');
    bodyHost.className = 'fp-docx-host';

    scaler.appendChild(bodyHost);
    sizer.appendChild(scaler);
    scrollArea.append(styleHost, sizer);

    try {
      // Mount container first so font metrics & layout can settle cleanly
      container.innerHTML = '';
      container.appendChild(scrollArea);

      await renderAsync(docxBytes.slice().buffer, bodyHost, styleHost, {
        className: 'fp-docx',
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        ignoreFonts: false,
        breakPages: true,
        ignoreLastRenderedPageBreak: true,
        experimental: true,
        trimXmlDeclaration: true,
        useBase64URL: true,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        renderEndnotes: true,
        debug: false,
      });

      if (destroyed || mode !== 'native') return;

      // Fix docx-preview upstream limitation for full-page `behindDoc="1"` + `<wp:wrapNone/>` cover/background images:
      // 1) docx-preview wraps `wrapNone` images in `<div style="width:0px;height:0px;position:relative">`, so any
      //    `max-width:100%` collapses them to 0px and ignores `behindDoc="1"` layering & `relativeFrom="page"` origin.
      // 2) Promote full-page wrapNone images directly onto their `<section class="fp-docx">` as a true background layer
      //    (`z-index: 0`) behind all editable textboxes & content (`z-index: 2`).
      const pages = bodyHost.querySelectorAll<HTMLElement>('section.fp-docx');
      pages.forEach((sec) => {
        const pageW = sec.offsetWidth || 794;
        const pageH = sec.offsetHeight || 1123;
        const zeroWraps = Array.from(sec.querySelectorAll<HTMLElement>('div, span')).filter((el) => {
          const sw = el.style.width;
          const sh = el.style.height;
          return (sw === '0px' || sw === '0pt') && (sh === '0px' || sh === '0pt');
        });
        for (const zw of zeroWraps) {
          const imgs = Array.from(zw.querySelectorAll<HTMLImageElement>('img'));
          for (const img of imgs) {
            img.style.maxWidth = 'none';
            const iw = parseFloat(getComputedStyle(img).width) || img.offsetWidth || 0;
            const ih = parseFloat(getComputedStyle(img).height) || img.offsetHeight || 0;
            if (iw >= pageW * 0.65 && ih >= pageH * 0.5) {
              // Full-page cover / watermark background image: anchor to page origin (0,0) behind text!
              const bgLayer = document.createElement('div');
              bgLayer.className = 'fp-docx-bg-layer';
              bgLayer.style.left = zw.style.left || '0px';
              bgLayer.style.top = zw.style.top || '0px';
              img.style.display = 'block';
              img.style.width = img.style.width || `${pageW}px`;
              img.style.height = img.style.height || `${pageH}px`;
              bgLayer.appendChild(img);
              sec.insertBefore(bgLayer, sec.firstChild);
            }
          }
        }
      });

      infoLabel.textContent =
        pages.length > 0 ? `Word 排版 · 共 ${pages.length} 节` : 'Word 原始排版';

      // Intercept external http(s) links inside the Word document
      bodyHost.addEventListener('click', (e) => {
        const a = (e.target as HTMLElement).closest('a');
        if (!a) return;
        const href = a.getAttribute('href') || '';
        if (/^https?:\/\//i.test(href)) {
          e.preventDefault();
          options.onOpenLink?.(href);
        }
      });

      copyBtn.onclick = async () => {
        const text = (bodyHost.innerText || '').trim();
        await copyToClipboard(text);
        options.onToast?.('已复制 Word 文档纯文本');
      };

      const getNaturalPageWidth = (): number => {
        let maxW = 0;
        pages.forEach((sec) => {
          const w = sec.offsetWidth;
          if (w > maxW) maxW = w;
        });
        if (maxW > 100) return maxW + 24;
        return Math.max(bodyHost.scrollWidth, 794);
      };

      const applyScale = () => {
        if (destroyed || mode !== 'native') return;
        const natW = getNaturalPageWidth();
        const availW = Math.max(260, scrollArea.clientWidth - 28);
        const effScale = fitWidth
          ? Math.min(1.4, Math.max(0.35, availW / natW))
          : manualScale;

        scaler.style.width = `${natW}px`;
        scaler.style.transform = `scale(${effScale})`;
        const natH = Math.max(bodyHost.scrollHeight, bodyHost.offsetHeight, 300);
        sizer.style.width = `${Math.ceil(natW * effScale)}px`;
        sizer.style.height = `${Math.ceil(natH * effScale)}px`;

        zoomLabel.textContent = `${Math.round(effScale * 100)}%`;
        fitBtn.classList.toggle('active', fitWidth);
        resetBtn.classList.toggle('active', !fitWidth && Math.abs(effScale - 1.0) < 0.01);
      };

      zoomOutBtn.onclick = () => {
        if (fitWidth) {
          const natW = getNaturalPageWidth();
          manualScale = Math.max(0.35, (scrollArea.clientWidth - 28) / natW);
        }
        fitWidth = false;
        manualScale = Math.max(0.35, Math.round((manualScale - 0.12) * 100) / 100);
        applyScale();
      };
      zoomInBtn.onclick = () => {
        if (fitWidth) {
          const natW = getNaturalPageWidth();
          manualScale = Math.max(0.35, (scrollArea.clientWidth - 28) / natW);
        }
        fitWidth = false;
        manualScale = Math.min(2.2, Math.round((manualScale + 0.12) * 100) / 100);
        applyScale();
      };
      fitBtn.onclick = () => {
        fitWidth = true;
        applyScale();
      };
      resetBtn.onclick = () => {
        fitWidth = false;
        manualScale = 1.0;
        applyScale();
      };

      applyScale();
      requestAnimationFrame(() => applyScale());
      window.setTimeout(() => applyScale(), 250);

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => applyScale());
        resizeObserver.observe(scrollArea);
        innerObserver = new ResizeObserver(() => applyScale());
        innerObserver.observe(bodyHost);
      }
    } catch (err) {
      if (destroyed) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (options.onLoadFallbackHtml) {
        await renderFallbackTextMode(`原生 Word 引擎降级至兼容视图（${msg}）`);
      } else {
        container.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)"><div>Word 渲染失败</div><div style="font-size:12px">${escapeHtml(msg)}</div></div>`;
      }
    }
  };

  await renderNativeWordMode();

  return {
    destroy: () => {
      destroyed = true;
      disconnectObservers();
    },
  };
}
