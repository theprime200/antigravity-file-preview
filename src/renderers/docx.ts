import { renderAsync } from 'docx-preview';
import { copyToClipboard, escapeHtml } from '../utils.js';
import {
  captureTextAnchor,
  computeRestoredScrollTop,
  scheduleScrollRestore,
  type DocxViewState,
} from '../view-state.js';
import { preprocessDocxForPreview } from './docx-preprocess.js';
import { mountDocxView } from './office.js';

export interface DocxPreviewOptions {
  fileName: string;
  initialState?: DocxViewState;
  onLoadFallbackHtml?: () => Promise<{ html: string; warnings: string[] }>;
  onOpenLink?: (url: string) => void;
  onToast?: (msg: string) => void;
}

export interface DocxMountCleanup {
  destroy: () => void;
  getViewState: () => DocxViewState;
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
  let mode: 'native' | 'text' = options.initialState?.mode === 'text' ? 'text' : 'native';
  let fitWidth = options.initialState?.fitWidth ?? true;
  let manualScale = options.initialState?.manualScale ?? 1.0;
  let resizeObserver: ResizeObserver | null = null;
  let innerObserver: ResizeObserver | null = null;
  let cancelPendingRestore: (() => void) | null = null;
  let activeScrollArea: HTMLElement | null = null;
  let activeContentRoot: HTMLElement | null = null;
  let fallbackCache: { html: string; warnings: string[] } | null = null;

  const disconnectObservers = () => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    innerObserver?.disconnect();
    innerObserver = null;
    cancelPendingRestore?.();
    cancelPendingRestore = null;
  };

  const captureCurrentState = (): DocxViewState => {
    if (!activeScrollArea) {
      return {
        mode,
        fitWidth,
        manualScale,
        scrollTop: options.initialState?.scrollTop ?? 0,
        scrollLeft: options.initialState?.scrollLeft ?? 0,
        scrollRatio: options.initialState?.scrollRatio ?? 0,
        anchorText: options.initialState?.anchorText,
        anchorViewportOffset: options.initialState?.anchorViewportOffset,
      };
    }
    const maxScroll = Math.max(0, activeScrollArea.scrollHeight - activeScrollArea.clientHeight);
    const scrollTop = activeScrollArea.scrollTop;
    const scrollLeft = activeScrollArea.scrollLeft;
    const scrollRatio = maxScroll > 0 ? scrollTop / maxScroll : 0;
    const anchor = activeContentRoot
      ? captureTextAnchor(activeScrollArea, activeContentRoot)
      : {};
    return {
      mode,
      fitWidth,
      manualScale,
      scrollTop,
      scrollLeft,
      scrollRatio,
      ...anchor,
    };
  };

  const renderFallbackTextMode = async (reasonBanner?: string, restore?: DocxViewState) => {
    disconnectObservers();
    activeScrollArea = null;
    activeContentRoot = null;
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
      activeScrollArea = container.querySelector<HTMLElement>('.fp-scroll-area');
      activeContentRoot = container.querySelector<HTMLElement>('.fp-prose');

      if (restore && activeScrollArea && activeContentRoot) {
        const sc = activeScrollArea;
        const root = activeContentRoot;
        cancelPendingRestore = scheduleScrollRestore(
          sc,
          () => {
            sc.scrollTop = computeRestoredScrollTop(sc, root, restore);
            sc.scrollLeft = restore.scrollLeft || 0;
          },
          () => destroyed || mode !== 'text',
        );
      }

      // Add a button to switch back to native Word layout
      const nativeBtn = document.createElement('button');
      nativeBtn.className = 'fp-icon-btn';
      nativeBtn.textContent = '切回 Word 排版';
      nativeBtn.onclick = () => {
        const snap = captureCurrentState();
        void renderNativeWordMode({ ...snap, mode: 'native' });
      };
      subbar.insertBefore(nativeBtn, subbar.firstChild);
    } catch (err) {
      if (destroyed) return;
      container.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)"><div>Word 文档解析失败</div><div style="font-size:12px">${escapeHtml(err instanceof Error ? err.message : String(err))}</div></div>`;
    }
  };

  const renderNativeWordMode = async (restore?: DocxViewState) => {
    disconnectObservers();
    activeScrollArea = null;
    activeContentRoot = null;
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
      textModeBtn.onclick = () => {
        const snap = captureCurrentState();
        void renderFallbackTextMode(undefined, { ...snap, mode: 'text' });
      };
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
    activeScrollArea = scrollArea;
    activeContentRoot = bodyHost;

    try {
      // Mount container first so font metrics & layout can settle cleanly
      container.innerHTML = '';
      container.appendChild(scrollArea);

      const { buffer: preparedBuffer, meta: docMeta } = await preprocessDocxForPreview(docxBytes);
      if (destroyed || mode !== 'native') return;

      await renderAsync(preparedBuffer, bodyHost, styleHost, {
        className: 'fp-docx',
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        ignoreFonts: false,
        breakPages: true,
        // Respect Word's <w:lastRenderedPageBreak/> AND keep <w:type w:val="continuous"/> sections
        // flowing seamlessly inside the same page (explicit nextPage/oddPage/evenPage section breaks
        // are normalized cleanly in preprocessDocxForPreview above).
        ignoreLastRenderedPageBreak: false,
        // Disable docx-preview's experimental 500ms setTimeout word-spacing tab calculator:
        // it measures getBoundingClientRect() AFTER CSS transform:scale(...) is applied,
        // inflating tab widths by (1 - scale) and causing TOC lines to wrap & justify-explode!
        // Instead, we upgrade tab-stop paragraphs deterministically into scale-proof CSS Flexbox rows below.
        experimental: false,
        trimXmlDeclaration: true,
        useBase64URL: true,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        renderEndnotes: true,
        debug: false,
      });

      if (destroyed || mode !== 'native') return;

      // Upgrade Word TOC & single-tab right-aligned lines (page numbers, headers/footers) into
      // scale-independent Flexbox rows so they NEVER wrap or stretch under inherited `text-align: justify`.
      const enhanceWordTabStops = (root: HTMLElement) => {
        const paragraphs = root.querySelectorAll<HTMLParagraphElement>('p');
        for (const p of paragraphs) {
          const tabSpans = Array.from(p.querySelectorAll<HTMLSpanElement>('span')).filter(
            (sp) => sp.children.length === 0 && sp.textContent === '\u2003',
          );
          if (tabSpans.length === 0) continue;

          const isToc =
            /toc|目录/i.test(p.className) ||
            Boolean(p.querySelector('a[href^="#_Toc"], a[href^="#_toc"]'));

          // Prevent inherited `Normal` (`text-align: justify`) from exploding character spacing
          // on any paragraph containing Word tab stops.
          if (isToc || getComputedStyle(p).textAlign === 'justify') {
            p.style.textAlign = 'left';
          }

          if (tabSpans.length !== 1) continue;
          const tabSpan = tabSpans[0];

          // Choose the immediate flex row host: either a wrapping TOC `<a>` or `<p>` itself.
          const anchor = tabSpan.closest('a');
          let rowHost: HTMLElement = p;
          if (anchor && anchor.parentElement === p) {
            const outsideText = Array.from(p.childNodes)
              .filter((n) => n !== anchor)
              .map((n) => n.textContent || '')
              .join('')
              .trim();
            if (!outsideText) {
              rowHost = anchor;
            }
          }

          // Locate direct child of rowHost containing tabSpan
          let tabChild: Node | null = tabSpan;
          while (tabChild && tabChild.parentNode !== rowHost) {
            tabChild = tabChild.parentNode;
          }
          if (!tabChild || tabChild.parentNode !== rowHost) continue;

          const allChildren = Array.from(rowHost.childNodes);
          const tabIdx = allChildren.indexOf(tabChild as ChildNode);
          if (tabIdx < 0) continue;

          const beforeNodes = allChildren.slice(0, tabIdx);
          const afterNodes = allChildren.slice(tabIdx + 1);
          const leftText = beforeNodes.map((n) => n.textContent || '').join('').trim();
          const rightText = afterNodes.map((n) => n.textContent || '').join('').trim();

          const looksLikeRightTab =
            isToc || (leftText.length > 0 && rightText.length > 0 && rightText.length <= 28);
          if (!looksLikeRightTab) continue;

          const useDots =
            isToc || /^[\dIVXivx]+(\s*[-–—/]\s*[\dIVXivx]+)?$/.test(rightText);

          if (isToc) {
            p.style.textIndent = '0';
          }
          rowHost.classList.add('fp-docx-tab-row');

          const leftWrap = document.createElement('span');
          leftWrap.className = 'fp-docx-tab-left';
          for (const n of beforeNodes) leftWrap.appendChild(n);

          const leader = document.createElement('span');
          leader.className = useDots
            ? 'fp-docx-tab-leader fp-docx-tab-leader-dot'
            : 'fp-docx-tab-leader';
          leader.setAttribute('aria-hidden', 'true');

          const rightWrap = document.createElement('span');
          rightWrap.className = 'fp-docx-tab-right';
          for (const n of afterNodes) rightWrap.appendChild(n);

          rowHost.innerHTML = '';
          rowHost.append(leftWrap, leader, rightWrap);
        }
      };
      enhanceWordTabStops(bodyHost);

      // Collapse tagged empty continuous-section carrier paragraphs (w:line="2" => 0.1pt)
      // and empty transition <article> wrappers inside multi-article continuous pages,
      // matching Microsoft Word's zero-height continuous section breaks.
      const hasVisualContent = (el: HTMLElement): boolean => {
        if ((el.textContent || '').replace(/[\s\u200B\uFEFF]/g, '').length > 0) return true;
        return Boolean(el.querySelector('img, svg, table, canvas, math, hr, video, audio, iframe'));
      };
      bodyHost.querySelectorAll<HTMLParagraphElement>('section.fp-docx p').forEach((p) => {
        if (p.style.lineHeight === '0.1pt' && !hasVisualContent(p)) {
          if (p.querySelector('[id], [name]')) {
            p.style.height = '0';
            p.style.minHeight = '0';
            p.style.margin = '0';
            p.style.padding = '0';
            p.style.overflow = 'hidden';
          } else {
            p.style.display = 'none';
          }
        }
      });

      const pages = bodyHost.querySelectorAll<HTMLElement>('section.fp-docx');
      pages.forEach((sec, pageIdx) => {
        // Per ECMA-376 §17.10.6, when titlePg is enabled on section 0 without a `first` header,
        // page 1 must not fall back to the `default` running header.
        if (pageIdx === 0 && docMeta.firstSectionSuppressesDefaultHeader) {
          const hdr = sec.querySelector<HTMLElement>(':scope > header');
          if (hdr) hdr.style.display = 'none';
        }

        // Remove completely empty continuous-section <article> shells (e.g. empty 2-col divider
        // between two full-width elements) so CSS `:last-of-type` still hits the last visible article.
        const articles = Array.from(sec.querySelectorAll<HTMLElement>(':scope > article'));
        if (articles.length > 1) {
          for (const art of articles) {
            const visibleChild = Array.from(art.children).some((c) => {
              const he = c as HTMLElement;
              return he.style.display !== 'none' && hasVisualContent(he);
            });
            if (!visibleChild && !hasVisualContent(art) && !art.querySelector('[id], [name]')) {
              art.remove();
            }
          }
        }

        // Fix docx-preview upstream limitation for full-page `behindDoc="1"` + `<wp:wrapNone/>` cover/background images:
        // 1) docx-preview wraps `wrapNone` images in `<div style="width:0px;height:0px;position:relative">`, so any
        //    `max-width:100%` collapses them to 0px and ignores `behindDoc="1"` layering & `relativeFrom="page"` origin.
        // 2) Promote full-page wrapNone images directly onto their `<section class="fp-docx">` as a true background layer
        //    (`z-index: 0`) behind all editable textboxes & content (`z-index: 2`).
        const pageW = sec.offsetWidth || 794;
        const basePageH = parseFloat(getComputedStyle(sec).minHeight) || sec.offsetHeight || 1123;
        const pageH = Math.min(sec.offsetHeight || basePageH, basePageH);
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
              img.style.height = img.style.height || `${basePageH}px`;
              bgLayer.appendChild(img);
              sec.insertBefore(bgLayer, sec.firstChild);
            }
          }
        }
      });

      if (pages.length > 1) {
        infoLabel.textContent = `Word 排版 · 共 ${pages.length} 页`;
        infoLabel.title = '';
      } else if (pages.length === 1) {
        const firstMinH = parseFloat(getComputedStyle(pages[0]).minHeight) || 1123;
        const isContinuousFlow =
          !docMeta.hadLastRenderedPageBreak &&
          (docMeta.continuousTransitions > 0 || pages[0].offsetHeight > firstMinH * 1.25);
        if (isContinuousFlow) {
          infoLabel.textContent = 'Word 排版 · 连续视图';
          infoLabel.title =
            '该文档未包含 Word 分页缓存，已按连续分节流式无缝排版（经 Word 保存后将自动按真实页码分页）';
        } else {
          infoLabel.textContent = 'Word 排版 · 共 1 页';
          infoLabel.title = '';
        }
      } else {
        infoLabel.textContent = 'Word 原始排版';
        infoLabel.title = '';
      }

      // Intercept external http(s) links AND internal TOC #bookmark jumps inside the Word document
      bodyHost.addEventListener('click', (e) => {
        const a = (e.target as HTMLElement).closest('a');
        if (!a) return;
        const href = a.getAttribute('href') || '';
        if (/^https?:\/\//i.test(href)) {
          e.preventDefault();
          options.onOpenLink?.(href);
        } else if (href.startsWith('#') && href.length > 1) {
          e.preventDefault();
          const targetId = decodeURIComponent(href.slice(1));
          const escaped =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(targetId)
              : targetId.replace(/["\\]/g, '\\$&');
          const target =
            bodyHost.querySelector<HTMLElement>(`[id="${escaped}"], [name="${escaped}"]`) ||
            document.getElementById(targetId);
          if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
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

      const hasRestorePos =
        Boolean(restore) &&
        ((restore!.scrollTop ?? 0) > 0 ||
          (restore!.scrollLeft ?? 0) > 0 ||
          Boolean(restore!.anchorText));

      if (hasRestorePos && restore) {
        const restoreSnapshot = restore;
        cancelPendingRestore = scheduleScrollRestore(
          scrollArea,
          () => {
            applyScale();
            scrollArea.scrollTop = computeRestoredScrollTop(
              scrollArea,
              bodyHost,
              restoreSnapshot,
            );
            scrollArea.scrollLeft = restoreSnapshot.scrollLeft || 0;
          },
          () => destroyed || mode !== 'native',
          [100, 260, 480],
        );
      } else {
        requestAnimationFrame(() => applyScale());
        window.setTimeout(() => applyScale(), 250);
      }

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
        await renderFallbackTextMode(`原生 Word 引擎降级至兼容视图（${msg}）`, restore);
      } else {
        container.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)"><div>Word 渲染失败</div><div style="font-size:12px">${escapeHtml(msg)}</div></div>`;
      }
    }
  };

  if (mode === 'text' && options.onLoadFallbackHtml) {
    await renderFallbackTextMode(undefined, options.initialState);
  } else {
    await renderNativeWordMode(options.initialState);
  }

  return {
    destroy: () => {
      destroyed = true;
      disconnectObservers();
    },
    getViewState: captureCurrentState,
  };
}
