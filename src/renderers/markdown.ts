import katex from 'katex';
import { Marked } from 'marked';
import { escapeHtml, highlightCode, sanitizeHtml } from '../utils.js';
import {
  captureTextAnchor,
  computeRestoredScrollTop,
  scheduleScrollRestore,
  type TabViewState,
} from '../view-state.js';

export interface TocHeading {
  level: number;
  text: string;
  id: string;
}

export interface RenderedMarkdown {
  html: string;
  headings: TocHeading[];
}

function renderKatexSafe(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
    });
  } catch {
    return `<code>${escapeHtml(tex)}</code>`;
  }
}

/**
 * Protect fenced/inline code blocks, render display & inline LaTeX math via KaTeX,
 * then parse Markdown with GFM + syntax highlighting.
 */
export function renderMarkdownContent(rawMarkdown: string): RenderedMarkdown {
  const placeholders: string[] = [];
  const stash = (html: string) => {
    const token = `@@FP_MATH_${placeholders.length}@@`;
    placeholders.push(html);
    return token;
  };

  // Preserve code fences and inline code before math substitution
  const codePlaceholders: string[] = [];
  const stashCode = (m: string) => {
    const token = `@@FP_CODE_${codePlaceholders.length}@@`;
    codePlaceholders.push(m);
    return token;
  };

  let src = rawMarkdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, stashCode);
  src = src.replace(/`[^`\n]+`/g, stashCode);

  // Display math: $$...$$ or \[...\]
  src = src.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => stash(renderKatexSafe(tex, true)));
  src = src.replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => stash(renderKatexSafe(tex, true)));

  // Inline math: $...$ (not escaped, not preceded/followed by spaces awkwardly) or \(...\)
  src = src.replace(/\\\((.+?)\\\)/g, (_, tex) => stash(renderKatexSafe(tex, false)));
  src = src.replace(/(^|[^\\$])\$([^\s$][^$\n]*?[^\s$\\]|[^\s$\\])\$(?!\d)/g, (_, pre, tex) => {
    return `${pre}${stash(renderKatexSafe(tex, false))}`;
  });

  // Restore code blocks
  src = src.replace(/@@FP_CODE_(\d+)@@/g, (_, idx) => codePlaceholders[Number(idx)] ?? '');

  const headings: TocHeading[] = [];
  const slugCount = new Map<string, number>();

  const marked = new Marked({
    gfm: true,
    breaks: false,
  });

  marked.use({
    renderer: {
      heading(token) {
        const plain = token.text.replace(/<[^>]+>/g, '').replace(/@@FP_MATH_\d+@@/g, 'math').trim();
        const baseSlug =
          plain
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s-]/gu, '')
            .replace(/\s+/g, '-')
            .slice(0, 60) || `section-${headings.length + 1}`;
        const count = slugCount.get(baseSlug) ?? 0;
        slugCount.set(baseSlug, count + 1);
        const id = count === 0 ? baseSlug : `${baseSlug}-${count}`;
        headings.push({ level: token.depth, text: plain, id });
        const inner = this.parser.parseInline(token.tokens);
        return `<h${token.depth} id="${escapeHtml(id)}">${inner}</h${token.depth}>\n`;
      },
      code(token) {
        const lang = (token.lang || '').trim().split(/\s+/)[0];
        const highlighted = highlightCode(token.text, lang);
        const langBadge = lang ? `<div style="font-size:10.5px;color:var(--fp-text-muted);margin-bottom:6px;text-transform:uppercase;letter-spacing:.04em">${escapeHtml(lang)}</div>` : '';
        return `<pre>${langBadge}<code class="hljs language-${escapeHtml(lang || 'plaintext')}">${highlighted}</code></pre>\n`;
      },
    },
  });

  let html = marked.parse(src) as string;
  html = sanitizeHtml(html);

  // Restore KaTeX HTML safely (generated directly by KaTeX)
  html = html.replace(/@@FP_MATH_(\d+)@@/g, (_, idx) => placeholders[Number(idx)] ?? '');

  return { html, headings };
}

export function mountMarkdownView(
  container: HTMLElement,
  subbar: HTMLElement,
  markdownText: string,
  options: {
    mode: 'rendered' | 'source' | 'split';
    showToc: boolean;
    initialState?: TabViewState;
    onModeChange: (mode: 'rendered' | 'source' | 'split') => void;
    onToggleToc: () => void;
    onOpenLink: (url: string) => void;
    renderSourceInto: (el: HTMLElement) => void;
    resolveImage?: (relSrc: string) => Promise<string | null>;
  },
): { getViewState: () => TabViewState; destroy: () => void } {
  const { html, headings } = renderMarkdownContent(markdownText);
  let destroyed = false;
  const cancels: Array<() => void> = [];

  // Subbar controls
  subbar.innerHTML = '';
  const seg = document.createElement('div');
  seg.className = 'fp-seg';
  const modes: Array<{ key: 'rendered' | 'source' | 'split'; label: string }> = [
    { key: 'rendered', label: '渲染预览' },
    { key: 'split', label: '双栏对照' },
    { key: 'source', label: '源码' },
  ];
  for (const m of modes) {
    const btn = document.createElement('button');
    btn.textContent = m.label;
    if (options.mode === m.key) btn.className = 'active';
    btn.onclick = () => options.onModeChange(m.key);
    seg.appendChild(btn);
  }
  subbar.appendChild(seg);

  if (headings.length > 0 && options.mode !== 'source') {
    const tocBtn = document.createElement('button');
    tocBtn.className = `fp-icon-btn ${options.showToc ? 'active' : ''}`;
    tocBtn.textContent = `目录 (${headings.length})`;
    tocBtn.onclick = options.onToggleToc;
    subbar.appendChild(tocBtn);
  }

  container.innerHTML = '';

  if (options.mode === 'source') {
    const srcWrap = document.createElement('div');
    srcWrap.className = 'fp-scroll-area';
    container.appendChild(srcWrap);
    options.renderSourceInto(srcWrap);
    if (options.initialState && ((options.initialState.scrollTop ?? 0) > 0 || (options.initialState.scrollLeft ?? 0) > 0)) {
      const st = options.initialState;
      cancels.push(
        scheduleScrollRestore(
          srcWrap,
          () => {
            const maxT = Math.max(0, srcWrap.scrollHeight - srcWrap.clientHeight);
            srcWrap.scrollTop = Math.min(maxT, st.scrollTop ?? 0);
            srcWrap.scrollLeft = st.scrollLeft ?? 0;
          },
          () => destroyed,
          [60],
        ),
      );
    }
    return {
      getViewState: () => {
        const maxT = Math.max(0, srcWrap.scrollHeight - srcWrap.clientHeight);
        return {
          scrollTop: srcWrap.scrollTop,
          scrollLeft: srcWrap.scrollLeft,
          scrollRatio: maxT > 0 ? srcWrap.scrollTop / maxT : 0,
        };
      },
      destroy: () => {
        destroyed = true;
        for (const c of cancels) c();
      },
    };
  }

  const layout = document.createElement('div');
  layout.className = 'fp-md-layout';

  if (options.showToc && headings.length > 0 && options.mode === 'rendered') {
    const toc = document.createElement('nav');
    toc.className = 'fp-md-toc';
    toc.innerHTML = `<div class="fp-md-toc-title">文档目录</div>`;
    for (const h of headings) {
      const a = document.createElement('a');
      a.href = `#${h.id}`;
      a.textContent = h.text;
      a.style.paddingLeft = `${6 + Math.max(0, h.level - 1) * 12}px`;
      a.onclick = (e) => {
        e.preventDefault();
        const target = layout.querySelector<HTMLElement>(`#${CSS.escape(h.id)}`);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      toc.appendChild(a);
    }
    layout.appendChild(toc);
  }

  const buildRenderedScroll = () => {
    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll-area';
    const prose = document.createElement('article');
    prose.className = 'fp-prose';
    prose.innerHTML = html;

    // Async hydrate local relative images (e.g. ![diagram](./04_preview/fig.png)) via conversation-scoped asset bridge
    if (options.resolveImage) {
      const imgs = prose.querySelectorAll<HTMLImageElement>('img[src]');
      imgs.forEach((img) => {
        const rawSrc = (img.getAttribute('src') || '').trim();
        if (!rawSrc || /^(https?:|data:|blob:)/i.test(rawSrc)) return;
        img.dataset.relSrc = rawSrc;
        img.removeAttribute('src');
        img.style.minHeight = '24px';
        void options.resolveImage!(rawSrc)
          .then((dataUrl) => {
            if (dataUrl) {
              img.src = dataUrl;
            } else {
              img.alt = img.alt || `图片未找到: ${rawSrc}`;
              img.title = `未能加载相对图片: ${rawSrc}`;
            }
          })
          .catch(() => {
            img.alt = img.alt || `图片加载失败: ${rawSrc}`;
          });
      });
    }

    prose.addEventListener('click', (e) => {
      const link = (e.target as HTMLElement).closest('a');
      if (!link) return;
      const href = link.getAttribute('href') || '';
      if (href.startsWith('#')) {
        e.preventDefault();
        const target = prose.querySelector<HTMLElement>(`#${CSS.escape(href.slice(1))}`);
        target?.scrollIntoView({ behavior: 'smooth' });
      } else if (/^https?:\/\//i.test(href)) {
        e.preventDefault();
        options.onOpenLink(href);
      }
    });
    scroll.appendChild(prose);
    return scroll;
  };

  let primaryScroll: HTMLElement;
  let primaryRoot: HTMLElement;
  let secondaryScroll: HTMLElement | null = null;

  if (options.mode === 'split') {
    const split = document.createElement('div');
    split.className = 'fp-md-split';
    const left = document.createElement('div');
    options.renderSourceInto(left);
    const rightScroll = buildRenderedScroll();
    split.appendChild(left);
    split.appendChild(rightScroll);
    layout.appendChild(split);
    primaryScroll = rightScroll;
    primaryRoot = rightScroll.querySelector<HTMLElement>('.fp-prose') ?? rightScroll;
    secondaryScroll = left;
  } else {
    const renderedScroll = buildRenderedScroll();
    layout.appendChild(renderedScroll);
    primaryScroll = renderedScroll;
    primaryRoot = renderedScroll.querySelector<HTMLElement>('.fp-prose') ?? renderedScroll;
  }

  container.appendChild(layout);

  if (options.initialState) {
    const st = options.initialState;
    if ((st.scrollTop ?? 0) > 0 || (st.scrollLeft ?? 0) > 0 || Boolean(st.anchorText)) {
      cancels.push(
        scheduleScrollRestore(
          primaryScroll,
          () => {
            primaryScroll.scrollTop = computeRestoredScrollTop(primaryScroll, primaryRoot, st);
            primaryScroll.scrollLeft = st.scrollLeft ?? 0;
          },
          () => destroyed,
          [80, 260],
        ),
      );
    }
    if (secondaryScroll && ((st.secondaryScrollTop ?? 0) > 0 || (st.secondaryScrollLeft ?? 0) > 0)) {
      const sec = secondaryScroll;
      cancels.push(
        scheduleScrollRestore(
          sec,
          () => {
            sec.scrollTop = st.secondaryScrollTop ?? 0;
            sec.scrollLeft = st.secondaryScrollLeft ?? 0;
          },
          () => destroyed,
          [80],
        ),
      );
    }
  }

  return {
    getViewState: () => {
      const maxT = Math.max(0, primaryScroll.scrollHeight - primaryScroll.clientHeight);
      return {
        scrollTop: primaryScroll.scrollTop,
        scrollLeft: primaryScroll.scrollLeft,
        scrollRatio: maxT > 0 ? primaryScroll.scrollTop / maxT : 0,
        ...(secondaryScroll
          ? {
              secondaryScrollTop: secondaryScroll.scrollTop,
              secondaryScrollLeft: secondaryScroll.scrollLeft,
            }
          : {}),
        ...captureTextAnchor(primaryScroll, primaryRoot),
      };
    },
    destroy: () => {
      destroyed = true;
      for (const c of cancels) c();
    },
  };
}
