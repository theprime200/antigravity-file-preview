/**
 * Unified per-tab reading position & viewport state snapshot.
 * Captured immediately before a manual refresh, live auto-watch reload,
 * or tab switch, and restored seamlessly after the updated document renders.
 */

export interface DocxViewState {
  mode: 'native' | 'text';
  fitWidth: boolean;
  manualScale: number;
  scrollTop: number;
  scrollLeft: number;
  scrollRatio: number;
  anchorText?: string;
  anchorViewportOffset?: number;
}

export interface PdfViewState {
  page: number;
  /** Vertical offset ratio (0..1) inside the active page wrap */
  pageOffsetRatio: number;
  scrollLeft: number;
  fitWidth: boolean;
  scale: number;
  rotation: number;
}

export interface PptxViewState {
  viewMode: 'studio' | 'list' | 'outline';
  slideIndex: number;
  zoomMode: 'fit-window' | 'fit-width' | 'manual';
  manualScale: number;
  filmstripOpen: boolean;
  filmstripUserToggled: boolean;
  showNotes: boolean;
  scrollTop: number;
  scrollLeft: number;
  thumbScrollTop?: number;
}

export interface SpreadsheetViewState {
  sheet: string;
  offset: number;
  search: string;
  sortCol?: number;
  sortDir: 'asc' | 'desc';
  scrollTop: number;
  scrollLeft: number;
}

export interface MediaViewState {
  zoom: number;
  rotation: number;
  panX: number;
  panY: number;
  fitMode: boolean;
  backdrop: 'checker' | 'bg-light' | 'bg-dark';
}

export interface AudioVideoViewState {
  currentTime: number;
  playbackRate: number;
}

export interface TreeViewState {
  defaultDepth: number;
  filterText: string;
  scrollTop: number;
  scrollLeft: number;
}

export interface ArchiveViewState {
  selectedPath: string;
  search: string;
  listScrollTop: number;
  previewScrollTop: number;
}

export interface TabViewState {
  scrollTop?: number;
  scrollLeft?: number;
  scrollRatio?: number;
  secondaryScrollTop?: number;
  secondaryScrollLeft?: number;
  anchorText?: string;
  anchorViewportOffset?: number;
  hexOffset?: number;
  docx?: DocxViewState;
  pdf?: PdfViewState;
  pptx?: PptxViewState;
  spreadsheet?: SpreadsheetViewState;
  media?: MediaViewState;
  av?: AudioVideoViewState;
  tree?: TreeViewState;
  archive?: ArchiveViewState;
}

export function normalizeAnchorSnippet(raw: string | null | undefined): string {
  return (raw || '').replace(/\s+/g, ' ').trim().slice(0, 72);
}

/**
 * Find the first meaningful visible block (heading / paragraph / table row) near the
 * top of `scrollEl` so even if earlier sections grow or shrink on reload, we can
 * re-anchor to the exact content the user was reading.
 */
export function captureTextAnchor(
  scrollEl: HTMLElement,
  rootEl: HTMLElement,
  selector = 'h1, h2, h3, h4, h5, h6, p, li, tr',
): { anchorText?: string; anchorViewportOffset?: number } {
  if (scrollEl.scrollTop <= 16) return {};
  const stageRect = scrollEl.getBoundingClientRect();
  if (stageRect.height <= 0) return {};

  const candidates = rootEl.querySelectorAll<HTMLElement>(selector);
  let bestText = '';
  let bestOffset = 0;

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 || rect.width <= 0) continue;
    // First block intersecting or just below the top edge of the scroll viewport
    if (rect.bottom < stageRect.top + 4) continue;
    if (rect.top > stageRect.bottom) break;
    const snippet = normalizeAnchorSnippet(el.textContent);
    if (snippet.length < 6) continue;
    bestText = snippet;
    bestOffset = Math.round(rect.top - stageRect.top);
    break;
  }

  return bestText ? { anchorText: bestText, anchorViewportOffset: bestOffset } : {};
}

/**
 * Compute target scrollTop for a refreshed scrollable document:
 * 1. If an anchor paragraph/heading snippet matches cleanly near the previous scroll position,
 *    keep that exact element pinned at the same viewport offset (resilient to edits above).
 * 2. Otherwise fall back to the saved `scrollTop` clamped to `[0, maxScroll]` (or ratio if wildly out of range).
 */
export function computeRestoredScrollTop(
  scrollEl: HTMLElement,
  rootEl: HTMLElement,
  saved: {
    scrollTop?: number;
    scrollRatio?: number;
    anchorText?: string;
    anchorViewportOffset?: number;
  },
  selector = 'h1, h2, h3, h4, h5, h6, p, li, tr',
): number {
  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  if (maxScroll <= 0) return 0;

  const fallbackTop = Math.max(
    0,
    Math.min(
      maxScroll,
      typeof saved.scrollTop === 'number' && Number.isFinite(saved.scrollTop)
        ? saved.scrollTop
        : typeof saved.scrollRatio === 'number' && Number.isFinite(saved.scrollRatio)
          ? Math.round(saved.scrollRatio * maxScroll)
          : 0,
    ),
  );

  const targetSnippet = normalizeAnchorSnippet(saved.anchorText);
  if (targetSnippet.length >= 6 && (saved.scrollTop ?? 0) > 16) {
    const stageRect = scrollEl.getBoundingClientRect();
    const candidates = rootEl.querySelectorAll<HTMLElement>(selector);
    let bestDelta = Number.POSITIVE_INFINITY;
    let bestTop: number | null = null;

    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const snippet = normalizeAnchorSnippet(el.textContent);
      if (snippet !== targetSnippet) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const elContentTop = rect.top - stageRect.top + scrollEl.scrollTop;
      const desiredTop = Math.max(
        0,
        Math.min(maxScroll, Math.round(elContentTop - (saved.anchorViewportOffset ?? 0))),
      );
      const delta = Math.abs(desiredTop - fallbackTop);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestTop = desiredTop;
      }
    }

    if (bestTop !== null) {
      return bestTop;
    }
  }

  return fallbackTop;
}

/**
 * Watch for user-initiated scroll / wheel / pointer / key input on a scroll container
 * so deferred layout-settle restorations stop immediately once the user takes control.
 */
export function createUserInteractionGuard(target: HTMLElement): {
  hasUserInteracted: () => boolean;
  dispose: () => void;
} {
  let interacted = false;
  const mark = () => {
    interacted = true;
  };
  target.addEventListener('wheel', mark, { passive: true });
  target.addEventListener('pointerdown', mark, { passive: true });
  target.addEventListener('touchstart', mark, { passive: true });
  return {
    hasUserInteracted: () => interacted,
    dispose: () => {
      target.removeEventListener('wheel', mark);
      target.removeEventListener('pointerdown', mark);
      target.removeEventListener('touchstart', mark);
    },
  };
}

/**
 * Restore scroll position immediately + across 2 layout settle passes (RAF & short timeout)
 * so async fonts/images/scaling never snap the viewport back to top.
 */
export function scheduleScrollRestore(
  scrollEl: HTMLElement,
  applyFn: () => void,
  isCancelled: () => boolean,
  settleDelaysMs: number[] = [80, 260],
): () => void {
  const guard = createUserInteractionGuard(scrollEl);
  const timers: number[] = [];
  let rafId: number | null = null;

  const runIfSafe = () => {
    if (isCancelled() || guard.hasUserInteracted()) return;
    applyFn();
  };

  runIfSafe();
  rafId = requestAnimationFrame(() => {
    rafId = null;
    runIfSafe();
  });
  for (const ms of settleDelaysMs) {
    timers.push(window.setTimeout(runIfSafe, ms));
  }

  return () => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    for (const t of timers) window.clearTimeout(t);
    guard.dispose();
  };
}
