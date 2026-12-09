import { escapeHtml, formatBytes, sanitizeHtml } from '../utils.js';
import type { AudioVideoViewState, MediaViewState } from '../view-state.js';

export interface MediaCleanup {
  destroy: () => void;
  getViewState?: () => MediaViewState | AudioVideoViewState;
  getScrollState?: () => { scrollTop: number; scrollLeft: number };
}

export function mountImageView(
  container: HTMLElement,
  subbar: HTMLElement,
  options: {
    srcUrl?: string;
    svgText?: string;
    name: string;
    size: number;
    isSvg?: boolean;
    showSvgSource?: boolean;
    initialState?: MediaViewState;
    initialSourceScroll?: { scrollTop?: number; scrollLeft?: number };
    onToggleSvgSource?: () => void;
    renderSourceInto?: (el: HTMLElement) => void;
  },
): MediaCleanup {
  let zoom = options.initialState?.zoom ?? 1;
  let rotation = options.initialState?.rotation ?? 0;
  let panX = options.initialState?.panX ?? 0;
  let panY = options.initialState?.panY ?? 0;
  let fitMode = options.initialState?.fitMode ?? true;
  let backdrop: 'checker' | 'bg-light' | 'bg-dark' = options.initialState?.backdrop ?? 'checker';
  let naturalInfo = '';

  subbar.innerHTML = '';
  container.innerHTML = '';

  if (options.isSvg && options.onToggleSvgSource) {
    const seg = document.createElement('div');
    seg.className = 'fp-seg';
    const b1 = document.createElement('button');
    b1.textContent = '图形预览';
    if (!options.showSvgSource) b1.className = 'active';
    b1.onclick = () => { if (options.showSvgSource) options.onToggleSvgSource?.(); };
    const b2 = document.createElement('button');
    b2.textContent = 'SVG 源码';
    if (options.showSvgSource) b2.className = 'active';
    b2.onclick = () => { if (!options.showSvgSource) options.onToggleSvgSource?.(); };
    seg.append(b1, b2);
    subbar.appendChild(seg);
  }

  if (options.isSvg && options.showSvgSource && options.renderSourceInto) {
    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll-area';
    container.appendChild(scroll);
    options.renderSourceInto(scroll);
    if (options.initialSourceScroll) {
      scroll.scrollTop = options.initialSourceScroll.scrollTop ?? 0;
      scroll.scrollLeft = options.initialSourceScroll.scrollLeft ?? 0;
      requestAnimationFrame(() => {
        scroll.scrollTop = options.initialSourceScroll?.scrollTop ?? 0;
        scroll.scrollLeft = options.initialSourceScroll?.scrollLeft ?? 0;
      });
    }
    return {
      destroy: () => {},
      getViewState: () => ({ zoom, rotation, panX, panY, fitMode, backdrop }),
      getScrollState: () => ({ scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft }),
    };
  }

  const infoSpan = document.createElement('span');
  infoSpan.style.cssText = 'font-size:11.5px;color:var(--fp-text-muted);margin-left:auto;';
  infoSpan.textContent = formatBytes(options.size);

  const bgSeg = document.createElement('div');
  bgSeg.className = 'fp-seg';
  const bgs: Array<{ k: 'checker' | 'bg-light' | 'bg-dark'; l: string }> = [
    { k: 'checker', l: '透明格' },
    { k: 'bg-light', l: '浅底' },
    { k: 'bg-dark', l: '深底' },
  ];
  const bgButtons: HTMLButtonElement[] = [];

  const stage = document.createElement('div');
  stage.className = `fp-media-stage ${backdrop}`;

  for (const b of bgs) {
    const btn = document.createElement('button');
    btn.textContent = b.l;
    if (b.k === backdrop) btn.className = 'active';
    btn.onclick = () => {
      backdrop = b.k;
      stage.className = `fp-media-stage ${backdrop}`;
      for (const bb of bgButtons) bb.classList.remove('active');
      btn.classList.add('active');
    };
    bgButtons.push(btn);
    bgSeg.appendChild(btn);
  }

  subbar.append(bgSeg, infoSpan);

  const viewport = document.createElement('div');
  viewport.className = 'fp-img-viewport';
  stage.appendChild(viewport);

  let targetEl: HTMLElement;
  if (options.isSvg && options.svgText) {
    const box = document.createElement('div');
    box.className = 'fp-svg-box';
    box.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;max-width:90%;max-height:86%;';
    box.innerHTML = sanitizeHtml(options.svgText);
    const svg = box.querySelector('svg');
    if (svg) {
      svg.style.maxWidth = '100%';
      svg.style.maxHeight = '76vh';
      svg.style.display = 'block';
    }
    targetEl = box;
  } else {
    const img = document.createElement('img');
    img.src = options.srcUrl || '';
    img.alt = options.name;
    img.draggable = false;
    img.style.maxWidth = '92%';
    img.style.maxHeight = '86%';
    img.onload = () => {
      naturalInfo = `${img.naturalWidth} × ${img.naturalHeight} px · ${formatBytes(options.size)}`;
      infoSpan.textContent = naturalInfo;
    };
    targetEl = img;
  }

  viewport.appendChild(targetEl);

  const hud = document.createElement('div');
  hud.className = 'fp-floating-hud';
  const zoomOut = document.createElement('button');
  zoomOut.className = 'fp-icon-btn';
  zoomOut.textContent = '−';
  const zoomText = document.createElement('span');
  zoomText.style.cssText = 'font-size:11.5px;min-width:44px;text-align:center;font-variant-numeric:tabular-nums;';
  zoomText.textContent = '适应';
  const zoomIn = document.createElement('button');
  zoomIn.className = 'fp-icon-btn';
  zoomIn.textContent = '+';
  const fitBtn = document.createElement('button');
  fitBtn.className = 'fp-icon-btn';
  fitBtn.textContent = '适应';
  const actualBtn = document.createElement('button');
  actualBtn.className = 'fp-icon-btn';
  actualBtn.textContent = '1:1';
  const rotateBtn = document.createElement('button');
  rotateBtn.className = 'fp-icon-btn';
  rotateBtn.textContent = '旋转 90°';

  hud.append(zoomOut, zoomText, zoomIn, fitBtn, actualBtn, rotateBtn);
  stage.appendChild(hud);
  container.appendChild(stage);

  const applyTransform = () => {
    if (fitMode) {
      targetEl.style.maxWidth = '92%';
      targetEl.style.maxHeight = '86%';
      targetEl.style.transform = `translate(${panX}px, ${panY}px) rotate(${rotation}deg)`;
      zoomText.textContent = '适应';
    } else {
      targetEl.style.maxWidth = 'none';
      targetEl.style.maxHeight = 'none';
      targetEl.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom}) rotate(${rotation}deg)`;
      zoomText.textContent = `${Math.round(zoom * 100)}%`;
    }
  };

  zoomOut.onclick = () => {
    fitMode = false;
    zoom = Math.max(0.1, Math.round((zoom / 1.25) * 100) / 100);
    applyTransform();
  };
  zoomIn.onclick = () => {
    fitMode = false;
    zoom = Math.min(12, Math.round((zoom * 1.25) * 100) / 100);
    applyTransform();
  };
  fitBtn.onclick = () => {
    fitMode = true;
    zoom = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  };
  actualBtn.onclick = () => {
    fitMode = false;
    zoom = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  };
  rotateBtn.onclick = () => {
    rotation = (rotation + 90) % 360;
    applyTransform();
  };

  // Mouse-wheel zoom
  viewport.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      fitMode = false;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoom = Math.min(12, Math.max(0.1, zoom * factor));
      applyTransform();
    },
    { passive: false },
  );

  // Drag to pan
  let dragging = false;
  let startX = 0;
  let startY = 0;
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    dragging = true;
    startX = e.clientX - panX;
    startY = e.clientY - panY;
    viewport.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!dragging) return;
    panX = e.clientX - startX;
    panY = e.clientY - startY;
    applyTransform();
  };
  const onPointerUp = () => {
    dragging = false;
  };
  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', onPointerUp);

  if (options.initialState) {
    applyTransform();
  }

  return {
    destroy: () => {
      viewport.removeEventListener('pointerdown', onPointerDown);
      viewport.removeEventListener('pointermove', onPointerMove);
      viewport.removeEventListener('pointerup', onPointerUp);
    },
    getViewState: () => ({ zoom, rotation, panX, panY, fitMode, backdrop }),
  };
}

export function mountAudioVideoView(
  container: HTMLElement,
  subbar: HTMLElement,
  options: {
    kind: 'audio' | 'video';
    blobUrl: string;
    name: string;
    mimeType: string;
    size: number;
    initialState?: AudioVideoViewState;
  },
): MediaCleanup {
  subbar.innerHTML = '';
  container.innerHTML = '';

  const stage = document.createElement('div');
  stage.className = 'fp-media-stage';

  let mediaEl: HTMLMediaElement;
  if (options.kind === 'video') {
    const video = document.createElement('video');
    video.className = 'fp-video-el';
    video.controls = true;
    video.src = options.blobUrl;
    stage.appendChild(video);
    mediaEl = video;
  } else {
    const card = document.createElement('div');
    card.className = 'fp-audio-card';
    card.innerHTML = `
      <div style="font-size:32px;margin-bottom:8px">🎵</div>
      <div style="font-weight:600;font-size:14px;margin-bottom:4px;word-break:break-all">${escapeHtml(options.name)}</div>
      <div style="font-size:11.5px;color:var(--fp-text-muted);margin-bottom:16px">${escapeHtml(options.mimeType)} · ${formatBytes(options.size)}</div>
    `;
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.style.width = '100%';
    audio.src = options.blobUrl;
    card.appendChild(audio);
    stage.appendChild(card);
    mediaEl = audio;
  }

  const initRate = options.initialState?.playbackRate ?? 1;
  mediaEl.playbackRate = initRate;
  if (options.initialState?.currentTime && options.initialState.currentTime > 0) {
    const targetTime = options.initialState.currentTime;
    mediaEl.addEventListener(
      'loadedmetadata',
      () => {
        try {
          mediaEl.currentTime = Math.min(targetTime, Number.isFinite(mediaEl.duration) ? mediaEl.duration : targetTime);
          mediaEl.playbackRate = initRate;
        } catch {
          // ignore
        }
      },
      { once: true },
    );
  }

  // Playback speed selector
  const speedSeg = document.createElement('div');
  speedSeg.className = 'fp-seg';
  const rates = [0.75, 1, 1.25, 1.5, 2];
  const btns: HTMLButtonElement[] = [];
  for (const r of rates) {
    const btn = document.createElement('button');
    btn.textContent = `${r}x`;
    if (r === initRate) btn.className = 'active';
    btn.onclick = () => {
      mediaEl.playbackRate = r;
      for (const b of btns) b.classList.remove('active');
      btn.classList.add('active');
    };
    btns.push(btn);
    speedSeg.appendChild(btn);
  }
  const label = document.createElement('span');
  label.style.cssText = 'font-size:11.5px;color:var(--fp-text-muted);';
  label.textContent = '倍速：';
  subbar.append(label, speedSeg);

  container.appendChild(stage);

  return {
    destroy: () => {
      mediaEl.pause();
      mediaEl.removeAttribute('src');
      mediaEl.load();
    },
    getViewState: () => ({
      currentTime: Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0,
      playbackRate: mediaEl.playbackRate || 1,
    }),
  };
}
