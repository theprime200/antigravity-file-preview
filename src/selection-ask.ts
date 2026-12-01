import type { McpAppBridge } from './mcp-bridge.js';
import type { RenderableTab } from './renderers/dispatch.js';
import { copyToClipboard } from './utils.js';

export interface SelectionCapture {
  kind: 'text' | 'region';
  text: string;
  locationLabel: string;
  page?: number;
  imageDataUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
}

export interface SelectionAskOptions {
  rootEl: HTMLElement;
  viewportEl: HTMLElement;
  contentHost: HTMLElement;
  bridge: McpAppBridge;
  getActiveTab: () => RenderableTab | null;
  onCaptureForSideQa: (capture: SelectionCapture) => void;
  onToast: (msg: string) => void;
  onBoxModeChanged?: (active: boolean) => void;
}

export interface SelectionAskController {
  isBoxMode: () => boolean;
  setBoxMode: (active: boolean) => void;
  toggleBoxMode: () => void;
  captureCurrentSelectionOrFile: () => SelectionCapture | null;
  dismissAll: () => void;
  destroy: () => void;
}

function rectsIntersect(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): boolean {
  return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
}

function detectLocationFromElement(el: Element | null, contentHost: HTMLElement): { label: string; page?: number } {
  if (!el) return { label: '' };

  const pdfWrap = el.closest<HTMLElement>('.fp-pdf-page-wrap[data-page]');
  if (pdfWrap) {
    const p = Number(pdfWrap.dataset.page);
    if (Number.isFinite(p) && p > 0) return { label: `第 ${p} 页`, page: p };
  }

  const codeRow = el.closest<HTMLElement>('.fp-code-row');
  if (codeRow) {
    const ln = codeRow.querySelector('.fp-code-ln')?.textContent?.trim();
    if (ln) return { label: `第 ${ln} 行` };
  }

  const docxSec = el.closest<HTMLElement>('section.fp-docx');
  if (docxSec) {
    const all = Array.from(contentHost.querySelectorAll('section.fp-docx'));
    const idx = all.indexOf(docxSec);
    if (idx >= 0) return { label: `第 ${idx + 1} 页`, page: idx + 1 };
  }

  const sheetTable = el.closest('.fp-grid-table');
  if (sheetTable) {
    const activeTab = contentHost.querySelector('.fp-sheet-tab.active')?.textContent?.trim();
    if (activeTab) return { label: `工作表 ${activeTab}` };
  }

  const pptxCard = el.closest<HTMLElement>('[data-slide]');
  if (pptxCard) {
    const sn = Number(pptxCard.dataset.slide);
    if (Number.isFinite(sn) && sn > 0) return { label: `第 ${sn} 页幻灯片`, page: sn };
  }

  const slideCard = el.closest('.fp-slide-card');
  if (slideCard) {
    const badge = slideCard.querySelector('.fp-badge')?.textContent?.trim();
    if (badge) return { label: badge };
  }

  return { label: '' };
}

function detectSelectionLocation(sel: Selection, contentHost: HTMLElement): { label: string; page?: number } {
  const anchorEl =
    sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement ?? null;
  const focusEl =
    sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode?.parentElement ?? null;

  // Code line range if selection spans multiple rows
  const rowA = anchorEl?.closest<HTMLElement>('.fp-code-row');
  const rowB = focusEl?.closest<HTMLElement>('.fp-code-row');
  if (rowA && rowB) {
    const la = Number(rowA.querySelector('.fp-code-ln')?.textContent?.trim());
    const lb = Number(rowB.querySelector('.fp-code-ln')?.textContent?.trim());
    if (Number.isFinite(la) && Number.isFinite(lb)) {
      const lo = Math.min(la, lb);
      const hi = Math.max(la, lb);
      return { label: lo === hi ? `第 ${lo} 行` : `第 ${lo}–${hi} 行` };
    }
  }

  const locA = detectLocationFromElement(anchorEl, contentHost);
  const locB = detectLocationFromElement(focusEl, contentHost);
  if (locA.page && locB.page && locA.page !== locB.page) {
    const lo = Math.min(locA.page, locB.page);
    const hi = Math.max(locA.page, locB.page);
    return { label: `第 ${lo}–${hi} 页`, page: lo };
  }
  return locA.label ? locA : locB;
}

/**
 * Extract all visible text intersecting a drawn screen-space rectangle,
 * sorted in natural top-to-bottom / left-to-right reading order.
 */
function extractTextAndLocationInRect(
  contentHost: HTMLElement,
  selRect: { left: number; top: number; right: number; bottom: number },
): { text: string; locationLabel: string; page?: number } {
  const pieces: Array<{ top: number; left: number; text: string }> = [];
  const pdfPages = new Set<number>();
  const codeLines: number[] = [];
  const docxPages = new Set<number>();
  const allDocxSecs = Array.from(contentHost.querySelectorAll<HTMLElement>('section.fp-docx'));

  // Detect overlapping PDF pages even if page is scanned/image-only
  contentHost.querySelectorAll<HTMLElement>('.fp-pdf-page-wrap[data-page]').forEach((wrap) => {
    const r = wrap.getBoundingClientRect();
    if (rectsIntersect(r, selRect)) {
      const p = Number(wrap.dataset.page);
      if (Number.isFinite(p) && p > 0) pdfPages.add(p);
    }
  });

  // Detect overlapping DOCX sections
  allDocxSecs.forEach((sec, idx) => {
    if (rectsIntersect(sec.getBoundingClientRect(), selRect)) {
      docxPages.add(idx + 1);
    }
  });

  const walker = document.createTreeWalker(contentHost, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let node: Node | null;

  while ((node = walker.nextNode())) {
    const raw = node.nodeValue;
    if (!raw || !raw.trim()) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    if (
      parent.closest(
        '.fp-pdf-page-num, .fp-pdf-placeholder, .fp-floating-hud, .fp-snip-overlay, .fp-ask-modal, .fp-sel-pill, style, script',
      )
    ) {
      continue;
    }

    // Track code line numbers separately instead of mixing them into extracted code text
    if (parent.closest('.fp-code-ln')) {
      const r = parent.getBoundingClientRect();
      if (rectsIntersect(r, selRect)) {
        const n = Number(raw.trim());
        if (Number.isFinite(n)) codeLines.push(n);
      }
      continue;
    }

    range.selectNodeContents(node);
    const nodeRect = range.getBoundingClientRect();
    if (nodeRect.width <= 0 && nodeRect.height <= 0) continue;
    if (!rectsIntersect(nodeRect, selRect)) continue;

    // If the entire node sits comfortably inside the rect (or is short), take it directly
    const fullyInside =
      nodeRect.left >= selRect.left - 4 &&
      nodeRect.right <= selRect.right + 4 &&
      nodeRect.top >= selRect.top - 4 &&
      nodeRect.bottom <= selRect.bottom + 4;

    if (fullyInside || raw.length <= 24) {
      const trimmed = raw.replace(/\s+/g, ' ').trim();
      if (trimmed) {
        pieces.push({ top: nodeRect.top, left: nodeRect.left, text: trimmed });
      }
      continue;
    }

    // Fine-grained slice for long paragraphs/code lines partially overlapping the drawn box
    const step = raw.length > 240 ? 6 : 2;
    let chunkBuf = '';
    let chunkTop = nodeRect.top;
    let chunkLeft = nodeRect.left;
    let capturedAny = false;

    for (let i = 0; i < raw.length; i += step) {
      const end = Math.min(raw.length, i + step);
      range.setStart(node, i);
      range.setEnd(node, end);
      const r = range.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && rectsIntersect(r, selRect)) {
        if (!capturedAny) {
          chunkTop = r.top;
          chunkLeft = r.left;
          capturedAny = true;
        }
        chunkBuf += raw.slice(i, end);
      }
    }
    const cleaned = chunkBuf.replace(/\s+/g, ' ').trim();
    if (cleaned) {
      pieces.push({ top: chunkTop, left: chunkLeft, text: cleaned });
    }
  }

  pieces.sort((a, b) => {
    const dy = a.top - b.top;
    if (Math.abs(dy) > 7) return dy;
    return a.left - b.left;
  });

  // Reconstruct readable lines
  const lines: string[] = [];
  let curLine = '';
  let lastTop: number | null = null;
  for (const p of pieces) {
    if (lastTop === null || Math.abs(p.top - lastTop) > 8) {
      if (curLine.trim()) lines.push(curLine.trim());
      curLine = p.text;
      lastTop = p.top;
    } else {
      const needsSpace =
        curLine.length > 0 &&
        /[a-zA-Z0-9]$/.test(curLine) &&
        /^[a-zA-Z0-9]/.test(p.text);
      curLine += (needsSpace ? ' ' : '') + p.text;
    }
  }
  if (curLine.trim()) lines.push(curLine.trim());

  const text = lines.join('\n').slice(0, 3500);

  let locationLabel = '';
  let page: number | undefined;
  if (pdfPages.size > 0) {
    const sorted = Array.from(pdfPages).sort((a, b) => a - b);
    page = sorted[0];
    locationLabel =
      sorted.length === 1 ? `第 ${sorted[0]} 页` : `第 ${sorted[0]}–${sorted[sorted.length - 1]} 页`;
  } else if (codeLines.length > 0) {
    const lo = Math.min(...codeLines);
    const hi = Math.max(...codeLines);
    locationLabel = lo === hi ? `第 ${lo} 行` : `第 ${lo}–${hi} 行`;
  } else if (docxPages.size > 0) {
    const sorted = Array.from(docxPages).sort((a, b) => a - b);
    page = sorted[0];
    locationLabel =
      sorted.length === 1 ? `第 ${sorted[0]} 页` : `第 ${sorted[0]}–${sorted[sorted.length - 1]} 页`;
  } else {
    const activeSheet = contentHost.querySelector('.fp-sheet-tab.active')?.textContent?.trim();
    if (activeSheet) locationLabel = `工作表 ${activeSheet}`;
  }

  return { text, locationLabel, page };
}

function loadSvgAsImage(svg: SVGSVGElement): Promise<HTMLImageElement | null> {
  return new Promise((resolveImg) => {
    try {
      const clone = svg.cloneNode(true) as SVGSVGElement;
      if (!clone.getAttribute('xmlns')) {
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      }
      const rect = svg.getBoundingClientRect();
      if (!clone.getAttribute('width')) clone.setAttribute('width', String(Math.max(1, Math.round(rect.width))));
      if (!clone.getAttribute('height')) clone.setAttribute('height', String(Math.max(1, Math.round(rect.height))));
      const serialized = new XMLSerializer().serializeToString(clone);
      const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolveImg(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolveImg(null);
      };
      img.src = url;
    } catch {
      resolveImg(null);
    }
  });
}

/**
 * Composite all intersecting `<canvas>`, `<img>`, and `<svg>` elements inside the
 * user's box selection into a crisp cropped PNG data URL.
 */
async function captureVisualRegionPng(
  contentHost: HTMLElement,
  selRect: { left: number; top: number; right: number; bottom: number; width: number; height: number },
): Promise<{ dataUrl: string; width: number; height: number } | null> {
  const visualNodes = Array.from(
    contentHost.querySelectorAll<HTMLCanvasElement | HTMLImageElement | SVGSVGElement>('canvas, img, svg'),
  ).filter((el) => {
    if (el.closest('.fp-floating-hud, .fp-snip-overlay, .fp-ask-modal, .fp-sel-pill')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 32 || r.height < 32) return false;
    return rectsIntersect(r, selRect);
  });

  if (visualNodes.length === 0) return null;

  const maxSide = 1400;
  const dpr = Math.min(window.devicePixelRatio || 1.5, 2);
  const scale = Math.min(dpr, maxSide / Math.max(selRect.width, selRect.height, 1));
  const outW = Math.max(1, Math.round(selRect.width * scale));
  const outH = Math.max(1, Math.round(selRect.height * scale));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext('2d');
  if (!ctx) return null;

  // Paper-friendly white backdrop for documents, subtle neutral for standalone images
  const isDocSurface = Boolean(contentHost.querySelector('.fp-pdf-stage, .fp-docx-stage, .fp-pptx-canvas-stage'));
  ctx.fillStyle = isDocSurface ? '#ffffff' : '#11141b';
  ctx.fillRect(0, 0, outW, outH);

  let drewAny = false;

  for (const el of visualNodes) {
    const r = el.getBoundingClientRect();
    const ix1 = Math.max(selRect.left, r.left);
    const iy1 = Math.max(selRect.top, r.top);
    const ix2 = Math.min(selRect.right, r.right);
    const iy2 = Math.min(selRect.bottom, r.bottom);
    const iw = ix2 - ix1;
    const ih = iy2 - iy1;
    if (iw <= 1 || ih <= 1) continue;

    const dx = (ix1 - selRect.left) * scale;
    const dy = (iy1 - selRect.top) * scale;
    const dw = iw * scale;
    const dh = ih * scale;

    try {
      if (el instanceof HTMLCanvasElement) {
        if (el.width === 0 || el.height === 0) continue;
        const sx = ((ix1 - r.left) / r.width) * el.width;
        const sy = ((iy1 - r.top) / r.height) * el.height;
        const sw = (iw / r.width) * el.width;
        const sh = (ih / r.height) * el.height;
        ctx.drawImage(el, sx, sy, sw, sh, dx, dy, dw, dh);
        drewAny = true;
      } else if (el instanceof HTMLImageElement) {
        if (!el.complete || el.naturalWidth === 0 || el.naturalHeight === 0) continue;
        const sx = ((ix1 - r.left) / r.width) * el.naturalWidth;
        const sy = ((iy1 - r.top) / r.height) * el.naturalHeight;
        const sw = (iw / r.width) * el.naturalWidth;
        const sh = (ih / r.height) * el.naturalHeight;
        ctx.drawImage(el, sx, sy, sw, sh, dx, dy, dw, dh);
        drewAny = true;
      } else if (el instanceof SVGSVGElement) {
        const img = await loadSvgAsImage(el);
        if (!img || img.naturalWidth === 0 || img.naturalHeight === 0) continue;
        const sx = ((ix1 - r.left) / r.width) * img.naturalWidth;
        const sy = ((iy1 - r.top) / r.height) * img.naturalHeight;
        const sw = (iw / r.width) * img.naturalWidth;
        const sh = (ih / r.height) * img.naturalHeight;
        ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
        drewAny = true;
      }
    } catch {
      // Skip tainted or unreadable element cleanly
    }
  }

  if (!drewAny) return null;
  try {
    return {
      dataUrl: outCanvas.toDataURL('image/png'),
      width: Math.round(selRect.width),
      height: Math.round(selRect.height),
    };
  } catch {
    return null;
  }
}

export function createSelectionAskController(options: SelectionAskOptions): SelectionAskController {
  const { viewportEl, contentHost, getActiveTab, onCaptureForSideQa, onToast, onBoxModeChanged } = options;

  let boxMode = false;
  let pillEl: HTMLElement | null = null;
  let overlayEl: HTMLElement | null = null;
  let selCheckTimer: number | null = null;
  let destroyed = false;

  const hidePill = () => {
    if (pillEl) {
      pillEl.remove();
      pillEl = null;
    }
  };

  const setBoxMode = (active: boolean) => {
    if (boxMode === active) return;
    boxMode = active;
    onBoxModeChanged?.(boxMode);
    hidePill();

    if (overlayEl) {
      overlayEl.remove();
      overlayEl = null;
    }

    if (!boxMode) return;
    if (!getActiveTab()) {
      boxMode = false;
      onBoxModeChanged?.(false);
      onToast('请先打开一个文件，再进行框选提问');
      return;
    }

    window.getSelection()?.removeAllRanges();

    const overlay = document.createElement('div');
    overlay.className = 'fp-snip-overlay';
    overlay.innerHTML = `
      <div class="fp-snip-hint">
        <span>✂ 拖拽框选任意区域（图表 / 公式 / 表格 / 文字）在侧边栏提问 · Esc 退出</span>
        <button type="button" class="fp-snip-cancel-btn">退出框选</button>
      </div>
      <div class="fp-snip-rect" style="display:none"><span class="fp-snip-dim"></span></div>
    `;
    const rectEl = overlay.querySelector<HTMLElement>('.fp-snip-rect')!;
    const dimEl = overlay.querySelector<HTMLElement>('.fp-snip-dim')!;
    const cancelBtn = overlay.querySelector<HTMLButtonElement>('.fp-snip-cancel-btn')!;
    cancelBtn.onclick = (e) => {
      e.stopPropagation();
      setBoxMode(false);
    };

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let curX = 0;
    let curY = 0;

    const updateRectVisual = () => {
      const ovRect = overlay.getBoundingClientRect();
      const x1 = Math.max(0, Math.min(startX, curX) - ovRect.left);
      const y1 = Math.max(0, Math.min(startY, curY) - ovRect.top);
      const x2 = Math.min(ovRect.width, Math.max(startX, curX) - ovRect.left);
      const y2 = Math.min(ovRect.height, Math.max(startY, curY) - ovRect.top);
      const w = Math.max(0, x2 - x1);
      const h = Math.max(0, y2 - y1);
      rectEl.style.display = 'block';
      rectEl.style.left = `${x1}px`;
      rectEl.style.top = `${y1}px`;
      rectEl.style.width = `${w}px`;
      rectEl.style.height = `${h}px`;
      dimEl.textContent = `${Math.round(w)} × ${Math.round(h)}`;
    };

    overlay.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('.fp-snip-hint')) return;
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      startX = curX = e.clientX;
      startY = curY = e.clientY;
      overlay.setPointerCapture(e.pointerId);
      updateRectVisual();
    });

    overlay.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      curX = e.clientX;
      curY = e.clientY;
      updateRectVisual();
    });

    const finishDrag = async (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      try {
        overlay.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }

      const ovRect = overlay.getBoundingClientRect();
      const left = Math.max(ovRect.left, Math.min(startX, curX));
      const top = Math.max(ovRect.top, Math.min(startY, curY));
      const right = Math.min(ovRect.right, Math.max(startX, curX));
      const bottom = Math.min(ovRect.bottom, Math.max(startY, curY));
      const width = right - left;
      const height = bottom - top;

      if (width < 12 || height < 12) {
        rectEl.style.display = 'none';
        return;
      }

      overlay.style.display = 'none';
      const selRect = { left, top, right, bottom, width, height };
      const { text, locationLabel, page } = extractTextAndLocationInRect(contentHost, selRect);
      const visual = await captureVisualRegionPng(contentHost, selRect);

      setBoxMode(false);
      if (destroyed) return;

      if (!text && !visual) {
        onToast('选区内未检测到可识别的文字或图像，请重新框选');
        return;
      }

      onCaptureForSideQa({
        kind: 'region',
        text,
        locationLabel:
          locationLabel || (visual ? `图像选区 ${visual.width}×${visual.height}` : '框选区域'),
        page,
        imageDataUrl: visual?.dataUrl,
        imageWidth: visual?.width,
        imageHeight: visual?.height,
      });
    };

    overlay.addEventListener('pointerup', (e) => void finishDrag(e));
    overlay.addEventListener('pointercancel', () => {
      dragging = false;
      rectEl.style.display = 'none';
    });

    contentHost.appendChild(overlay);
    overlayEl = overlay;
  };

  const showSelectionPill = () => {
    if (boxMode || destroyed) return;
    const tab = getActiveTab();
    if (!tab) {
      hidePill();
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hidePill();
      return;
    }

    const text = sel.toString().trim();
    if (!text) {
      hidePill();
      return;
    }

    const anchorInHost = sel.anchorNode && contentHost.contains(sel.anchorNode);
    const focusInHost = sel.focusNode && contentHost.contains(sel.focusNode);
    if (!anchorInHost && !focusInHost) {
      hidePill();
      return;
    }

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hidePill();
      return;
    }

    const { label, page } = detectSelectionLocation(sel, contentHost);
    const capture: SelectionCapture = {
      kind: 'text',
      text: text.slice(0, 3500),
      locationLabel: label,
      page,
    };

    hidePill();
    const pill = document.createElement('div');
    pill.className = 'fp-sel-pill';
    pill.innerHTML = `
      <button type="button" class="fp-sel-pill-btn primary" data-act="ask" title="在预览内嵌侧边问答栏直接问 AI（不占用主对话）">✨ 侧边问 AI</button>
      <button type="button" class="fp-sel-pill-btn" data-act="copy-btw" title="复制带文件与页码定位的引用，粘贴到 Antigravity 原生「+ 侧边提问」标签页">📋 复制给侧边提问</button>
      <button type="button" class="fp-sel-pill-btn" data-act="copy" title="仅复制纯文字">复制</button>
    `;

    pill.addEventListener('mousedown', (e) => e.preventDefault());

    pill.querySelector<HTMLButtonElement>('[data-act="ask"]')!.onclick = () => {
      hidePill();
      onCaptureForSideQa(capture);
    };
    pill.querySelector<HTMLButtonElement>('[data-act="copy-btw"]')!.onclick = async () => {
      const loc = capture.locationLabel ? `（${capture.locationLabel}）` : '';
      const formatted = `针对文件 \`${tab.path}\`${loc} 中的选中内容提问：\n\`\`\`\n${capture.text.trim()}\n\`\`\`\n我的问题：`;
      await copyToClipboard(formatted);
      hidePill();
      onToast('已复制选区引用，切到右侧「+ 侧边提问」粘贴即可提问');
    };
    pill.querySelector<HTMLButtonElement>('[data-act="copy"]')!.onclick = async () => {
      await copyToClipboard(capture.text);
      hidePill();
      onToast('已复制选中内容');
    };

    viewportEl.appendChild(pill);
    pillEl = pill;

    const vpRect = viewportEl.getBoundingClientRect();
    const pillW = pill.offsetWidth || 160;
    const pillH = pill.offsetHeight || 32;
    let left = rect.left - vpRect.left + rect.width / 2 - pillW / 2;
    left = Math.max(8, Math.min(vpRect.width - pillW - 8, left));
    let top = rect.top - vpRect.top - pillH - 8;
    if (top < 8) {
      top = Math.min(vpRect.height - pillH - 8, rect.bottom - vpRect.top + 8);
    }
    pill.style.left = `${Math.round(left)}px`;
    pill.style.top = `${Math.round(top)}px`;
  };

  const schedulePillCheck = () => {
    if (selCheckTimer) window.clearTimeout(selCheckTimer);
    selCheckTimer = window.setTimeout(showSelectionPill, 30);
  };

  const onMouseUp = (e: MouseEvent) => {
    if ((e.target as HTMLElement)?.closest('.fp-sel-pill, .fp-snip-overlay, .fp-qa-drawer')) return;
    schedulePillCheck();
  };

  const onKeyUp = (e: KeyboardEvent) => {
    if (e.shiftKey && e.key.startsWith('Arrow')) {
      schedulePillCheck();
    }
  };

  const onDocMouseDown = (e: MouseEvent) => {
    if (pillEl && !(e.target as HTMLElement)?.closest('.fp-sel-pill')) {
      hidePill();
    }
  };

  const onScrollCapture = () => {
    if (pillEl) hidePill();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (boxMode) {
        e.preventDefault();
        setBoxMode(false);
        return;
      }
      if (pillEl) {
        hidePill();
      }
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 's') {
      if (getActiveTab()) {
        e.preventDefault();
        setBoxMode(!boxMode);
      }
    }
  };

  contentHost.addEventListener('mouseup', onMouseUp);
  contentHost.addEventListener('keyup', onKeyUp);
  contentHost.addEventListener('scroll', onScrollCapture, true);
  document.addEventListener('mousedown', onDocMouseDown);
  window.addEventListener('keydown', onKeyDown);

  return {
    isBoxMode: () => boxMode,
    setBoxMode,
    toggleBoxMode: () => setBoxMode(!boxMode),
    captureCurrentSelectionOrFile: () => {
      const tab = getActiveTab();
      if (!tab) return null;
      const sel = window.getSelection();
      const selText = sel && !sel.isCollapsed ? sel.toString().trim() : '';
      if (selText && sel && ((sel.anchorNode && contentHost.contains(sel.anchorNode)) || (sel.focusNode && contentHost.contains(sel.focusNode)))) {
        const { label, page } = detectSelectionLocation(sel, contentHost);
        return {
          kind: 'text',
          text: selText.slice(0, 3500),
          locationLabel: label,
          page,
        };
      }
      return null;
    },
    dismissAll: () => {
      setBoxMode(false);
      hidePill();
    },
    destroy: () => {
      destroyed = true;
      if (selCheckTimer) window.clearTimeout(selCheckTimer);
      setBoxMode(false);
      hidePill();
      contentHost.removeEventListener('mouseup', onMouseUp);
      contentHost.removeEventListener('keyup', onKeyUp);
      contentHost.removeEventListener('scroll', onScrollCapture, true);
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    },
  };
}
