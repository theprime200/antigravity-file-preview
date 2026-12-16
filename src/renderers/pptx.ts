import JSZip from 'jszip';
import { init as initPptxPreview } from 'pptx-preview';
import type { PptxSlide } from '../../server/types.js';
import { escapeHtml } from '../utils.js';
import type { PptxViewState } from '../view-state.js';
import { mountPptxView } from './office.js';

export interface PptxAskSlidePayload {
  slideNumber: number;
  slideCount: number;
  title: string;
  text: string;
}

export interface PptxPreviewOptions {
  fileName: string;
  initialSlide?: number;
  initialState?: PptxViewState;
  fallbackSlides?: PptxSlide[];
  onLoadFallbackSlides?: () => Promise<PptxSlide[]>;
  onAskSlide?: (info: PptxAskSlidePayload) => void;
  onToast?: (msg: string) => void;
}

export interface PptxMountCleanup {
  destroy: () => void;
  getViewState: () => PptxViewState;
}

type PptxViewMode = 'studio' | 'list' | 'outline';
type PptxZoomMode = 'fit-window' | 'fit-width' | 'manual';

const DRAWINGML_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const RPR_INHERIT_ATTRS = ['sz', 'b', 'i', 'u', 'strike', 'baseline', 'spc', 'kern'] as const;
const RPR_FILL_TAGS = new Set(['solidFill', 'noFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill']);
const RPR_FONT_TAGS = ['latin', 'ea', 'cs'] as const;
const SLIDE_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';

const SUP_START = '\uE001';
const SUP_END = '\uE002';
const SUB_START = '\uE003';
const SUB_END = '\uE004';
const BASELINE_MARKER_RE = /\uE001([^\uE001-\uE004]+)\uE002|\uE003([^\uE001-\uE004]+)\uE004/g;

/**
 * Resolve an OOXML OPC relationship target per ECMA-376 Part 2:
 * - Leading `/` targets are package-root-relative (e.g. `/ppt/slides/slide17.xml` -> `ppt/slides/slide17.xml`)
 * - Relative targets resolve against `baseDir` (e.g. `slides/slide4.xml` in `ppt` -> `ppt/slides/slide4.xml`)
 */
function resolveOpcZipPath(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/').trim();
  const raw = cleaned.startsWith('/') ? cleaned.slice(1) : `${baseDir}/${cleaned}`;
  const out: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

const UNSUPPORTED_PRST_ALIASES: Record<string, string> = {
  flowChartAlternateProcess: 'roundRect',
  flowChartDecision: 'diamond',
  flowChartData: 'parallelogram',
  flowChartConnector: 'ellipse',
  flowChartPreparation: 'hexagon',
  flowChartPredefinedProcess: 'rect',
  flowChartInternalStorage: 'rect',
  flowChartDocument: 'rect',
  flowChartMultidocument: 'rect',
  flowChartManualOperation: 'trapezoid',
  flowChartExtract: 'triangle',
  flowChartMerge: 'triangle',
};

type CustPathCmd =
  | { type: 'moveTo' | 'lnTo'; pts: [[number, number]] }
  | { type: 'cubicBezTo'; pts: [[number, number], [number, number], [number, number]] }
  | { type: 'close' };

const CUST_GEOM_PRESETS: Record<string, { w: number; h: number; cmds: CustPathCmd[] }> = {
  // Exact OOXML flowChartDelay (flat left side + semicircular/semi-elliptical right side)
  flowChartDelay: {
    w: 10000000,
    h: 10000000,
    cmds: [
      { type: 'moveTo', pts: [[0, 0]] },
      { type: 'lnTo', pts: [[5000000, 0]] },
      {
        type: 'cubicBezTo',
        pts: [
          [7761424, 0],
          [10000000, 2238576],
          [10000000, 5000000],
        ],
      },
      {
        type: 'cubicBezTo',
        pts: [
          [10000000, 7761424],
          [7761424, 10000000],
          [5000000, 10000000],
        ],
      },
      { type: 'lnTo', pts: [[0, 10000000]] },
      { type: 'close' },
    ],
  },
  // Stadium / pill shape (flowChartTerminator)
  flowChartTerminator: {
    w: 10000000,
    h: 10000000,
    cmds: [
      { type: 'moveTo', pts: [[2500000, 0]] },
      { type: 'lnTo', pts: [[7500000, 0]] },
      {
        type: 'cubicBezTo',
        pts: [
          [8880712, 0],
          [10000000, 2238576],
          [10000000, 5000000],
        ],
      },
      {
        type: 'cubicBezTo',
        pts: [
          [10000000, 7761424],
          [8880712, 10000000],
          [7500000, 10000000],
        ],
      },
      { type: 'lnTo', pts: [[2500000, 10000000]] },
      {
        type: 'cubicBezTo',
        pts: [
          [1119288, 10000000],
          [0, 7761424],
          [0, 5000000],
        ],
      },
      {
        type: 'cubicBezTo',
        pts: [
          [0, 2238576],
          [1119288, 0],
          [2500000, 0],
        ],
      },
      { type: 'close' },
    ],
  },
};

function buildCustGeomElement(
  doc: XMLDocument,
  spec: { w: number; h: number; cmds: CustPathCmd[] },
): Element {
  const cust = doc.createElementNS(DRAWINGML_NS, 'a:custGeom');
  cust.appendChild(doc.createElementNS(DRAWINGML_NS, 'a:avLst'));
  cust.appendChild(doc.createElementNS(DRAWINGML_NS, 'a:gdLst'));
  cust.appendChild(doc.createElementNS(DRAWINGML_NS, 'a:ahLst'));
  cust.appendChild(doc.createElementNS(DRAWINGML_NS, 'a:cxnLst'));
  const rect = doc.createElementNS(DRAWINGML_NS, 'a:rect');
  rect.setAttribute('l', '0');
  rect.setAttribute('t', '0');
  rect.setAttribute('r', '0');
  rect.setAttribute('b', '0');
  cust.appendChild(rect);

  const pathLst = doc.createElementNS(DRAWINGML_NS, 'a:pathLst');
  const path = doc.createElementNS(DRAWINGML_NS, 'a:path');
  path.setAttribute('w', String(spec.w));
  path.setAttribute('h', String(spec.h));

  for (const cmd of spec.cmds) {
    const el = doc.createElementNS(DRAWINGML_NS, `a:${cmd.type}`);
    if (cmd.type !== 'close') {
      for (const [x, y] of cmd.pts) {
        const pt = doc.createElementNS(DRAWINGML_NS, 'a:pt');
        pt.setAttribute('x', String(x));
        pt.setAttribute('y', String(y));
        el.appendChild(pt);
      }
    }
    path.appendChild(el);
  }
  pathLst.appendChild(path);
  cust.appendChild(pathLst);
  return cust;
}

function upgradeUnsupportedShapesInSlide(doc: XMLDocument): boolean {
  let changed = false;
  const allElems = Array.from(doc.getElementsByTagName('*'));
  for (const el of allElems) {
    if (localTag(el) !== 'prstGeom') continue;
    const prst = el.getAttribute('prst') || '';
    if (!prst) continue;
    const custSpec = CUST_GEOM_PRESETS[prst];
    if (custSpec && el.parentNode) {
      el.parentNode.replaceChild(buildCustGeomElement(doc, custSpec), el);
      changed = true;
      continue;
    }
    const alias = UNSUPPORTED_PRST_ALIASES[prst];
    if (alias) {
      el.setAttribute('prst', alias);
      changed = true;
    }
  }
  return changed;
}

function tagBaselineRunsInSlide(doc: XMLDocument): boolean {
  let changed = false;
  const allElems = doc.getElementsByTagName('*');
  for (let i = 0; i < allElems.length; i++) {
    const el = allElems[i];
    if (localTag(el) !== 'r' && localTag(el) !== 'fld') continue;
    const rPr = directChildByLocalName(el, 'rPr');
    const rawBaseline = rPr?.getAttribute('baseline');
    if (!rawBaseline) continue;
    const val = parseInt(rawBaseline, 10);
    if (!Number.isFinite(val) || Math.abs(val) < 5000) continue;
    const tEl = directChildByLocalName(el, 't');
    const txt = tEl?.textContent;
    if (!tEl || !txt) continue;
    if (txt.includes(SUP_START) || txt.includes(SUB_START)) continue;
    tEl.textContent =
      val > 0 ? `${SUP_START}${txt}${SUP_END}` : `${SUB_START}${txt}${SUB_END}`;
    changed = true;
  }
  return changed;
}

function upgradeBaselineMarkersInDom(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const v = node.nodeValue;
    if (v && (v.includes(SUP_START) || v.includes(SUB_START))) {
      targets.push(node as Text);
    }
  }
  for (const textNode of targets) {
    const raw = textNode.nodeValue || '';
    const frag = document.createDocumentFragment();
    let lastIdx = 0;
    BASELINE_MARKER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BASELINE_MARKER_RE.exec(raw)) !== null) {
      if (m.index > lastIdx) {
        frag.appendChild(document.createTextNode(raw.slice(lastIdx, m.index)));
      }
      const isSup = m[1] !== undefined;
      const el = document.createElement(isSup ? 'sup' : 'sub');
      el.className = isSup ? 'fp-pptx-sup' : 'fp-pptx-sub';
      el.textContent = (isSup ? m[1] : m[2]) || '';
      frag.appendChild(el);
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < raw.length) {
      frag.appendChild(document.createTextNode(raw.slice(lastIdx)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }
}

/**
 * Canonicalize slides inside the in-memory PPTX ZIP strictly according to
 * `ppt/presentation.xml` `<p:sldIdLst>` order (ECMA-376 standard).
 *
 * Fixes upstream `pptx-preview` bug where slides are loaded from `[Content_Types].xml`
 * and sorted by filename integer (`slide1`, `slide2`, ..., `slide17`), which causes
 * inserted/reordered slides (like `slide17.xml` placed at Slide 4) to appear on the
 * wrong page and shifts all subsequent slide numbers out of sync with PowerPoint.
 */
async function canonicalizeSlideOrder(
  zip: JSZip,
  parser: DOMParser,
  serializer: XMLSerializer,
): Promise<boolean> {
  const presEntry = zip.file('ppt/presentation.xml');
  const relsEntry = zip.file('ppt/_rels/presentation.xml.rels');
  const ctEntry = zip.file('[Content_Types].xml');
  if (!presEntry || !relsEntry || !ctEntry) return false;

  const presXml = await presEntry.async('string');
  const relsXml = await relsEntry.async('string');
  const ctXml = await ctEntry.async('string');

  const presDoc = parser.parseFromString(presXml, 'application/xml');
  const relsDoc = parser.parseFromString(relsXml, 'application/xml');
  const ctDoc = parser.parseFromString(ctXml, 'application/xml');
  if (
    presDoc.querySelector('parsererror') ||
    relsDoc.querySelector('parsererror') ||
    ctDoc.querySelector('parsererror')
  ) {
    return false;
  }

  // Map rId -> Relationship element & resolved zip path
  const relById = new Map<string, { el: Element; zipPath: string }>();
  const relEls = Array.from(relsDoc.getElementsByTagName('*')).filter(
    (el) => localTag(el) === 'Relationship',
  );
  for (const rel of relEls) {
    const id = rel.getAttribute('Id') || '';
    const target = rel.getAttribute('Target') || '';
    if (id && target) {
      relById.set(id, { el: rel, zipPath: resolveOpcZipPath('ppt', target) });
    }
  }

  // Read authoritative PowerPoint slide order from <p:sldIdLst> -> <p:sldId r:id="..."/>
  const orderedSlides: Array<{ rid: string; origZipPath: string; relEl: Element }> = [];
  const presElems = Array.from(presDoc.getElementsByTagName('*'));
  for (const el of presElems) {
    if (localTag(el) !== 'sldId') continue;
    const rid =
      el.getAttribute('r:id') ||
      el.getAttributeNS(
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
        'id',
      ) ||
      '';
    if (!rid) continue;
    const hit = relById.get(rid);
    if (!hit) continue;
    if (!zip.file(hit.zipPath)) continue;
    orderedSlides.push({ rid, origZipPath: hit.zipPath, relEl: hit.el });
  }

  if (orderedSlides.length === 0) return false;

  // Check whether existing ZIP slide filenames + Content_Types already match canonical 1..N order
  const ctOverrides = Array.from(ctDoc.getElementsByTagName('*')).filter(
    (el) =>
      localTag(el) === 'Override' &&
      el.getAttribute('ContentType') === SLIDE_CONTENT_TYPE,
  );
  const alreadyCanonical =
    ctOverrides.length === orderedSlides.length &&
    orderedSlides.every((item, idx) => {
      const expected = `ppt/slides/slide${idx + 1}.xml`;
      return (
        item.origZipPath.toLowerCase() === expected &&
        (ctOverrides[idx]?.getAttribute('PartName') || '').toLowerCase() === `/${expected}`
      );
    });

  if (alreadyCanonical) return false;

  // Read every ordered slide XML + its companion _rels file BEFORE modifying the ZIP
  const loadedSlides: Array<{
    slideXml: string;
    slideRelsXml: string | null;
    relEl: Element;
  }> = [];
  for (const item of orderedSlides) {
    const slideXml = await zip.file(item.origZipPath)!.async('string');
    const lastSlash = item.origZipPath.lastIndexOf('/');
    const slideDir = lastSlash >= 0 ? item.origZipPath.slice(0, lastSlash) : 'ppt/slides';
    const slideFile = lastSlash >= 0 ? item.origZipPath.slice(lastSlash + 1) : item.origZipPath;
    const relsPath = `${slideDir}/_rels/${slideFile}.rels`;
    const slideRelsXml = (await zip.file(relsPath)?.async('string')) ?? null;
    loadedSlides.push({ slideXml, slideRelsXml, relEl: item.relEl });
  }

  // Remove old slide XMLs & slide rels (also cleans any unreferenced orphaned slides)
  for (const key of Object.keys(zip.files)) {
    if (
      /^ppt\/slides\/slide\d+\.xml$/i.test(key) ||
      /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(key)
    ) {
      zip.remove(key);
    }
  }

  // Write canonical 1..N slides & update presentation.xml.rels Targets
  for (let i = 0; i < loadedSlides.length; i++) {
    const num = i + 1;
    const newSlidePath = `ppt/slides/slide${num}.xml`;
    const newRelsPath = `ppt/slides/_rels/slide${num}.xml.rels`;
    zip.file(newSlidePath, loadedSlides[i].slideXml);
    if (loadedSlides[i].slideRelsXml !== null) {
      zip.file(newRelsPath, loadedSlides[i].slideRelsXml!);
    }
    loadedSlides[i].relEl.setAttribute('Target', `slides/slide${num}.xml`);
  }

  // Rebuild slide <Override> entries in [Content_Types].xml in exact 1..N order
  const ctRoot = ctDoc.documentElement;
  const ctNs = ctRoot.namespaceURI || 'http://schemas.openxmlformats.org/package/2006/content-types';
  for (const ov of ctOverrides) {
    ov.parentNode?.removeChild(ov);
  }
  for (let i = 0; i < loadedSlides.length; i++) {
    const ov = ctDoc.createElementNS(ctNs, 'Override');
    ov.setAttribute('PartName', `/ppt/slides/slide${i + 1}.xml`);
    ov.setAttribute('ContentType', SLIDE_CONTENT_TYPE);
    ctRoot.appendChild(ov);
  }

  zip.file('ppt/_rels/presentation.xml.rels', serializer.serializeToString(relsDoc));
  zip.file('[Content_Types].xml', serializer.serializeToString(ctDoc));
  return true;
}

function localTag(el: Element): string {
  return el.localName || el.nodeName.split(':').pop() || '';
}

function directChildByLocalName(parent: Element | null | undefined, name: string): Element | null {
  if (!parent) return null;
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i];
    if (localTag(ch) === name) return ch;
  }
  return null;
}

function directChildrenByLocalName(parent: Element | null | undefined, name: string): Element[] {
  if (!parent) return [];
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i];
    if (localTag(ch) === name) out.push(ch);
  }
  return out;
}

function hexLuminance(hex: string): number {
  const clean = hex.replace(/^#/, '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return 0;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function isShapeLightFillWithLightFontRef(txBody: Element): boolean {
  const sp = txBody.parentElement;
  if (!sp || localTag(sp) !== 'sp') return false;
  const spPr = directChildByLocalName(sp, 'spPr');
  const style = directChildByLocalName(sp, 'style');
  if (!spPr || !style) return false;

  const solidFill = directChildByLocalName(spPr, 'solidFill');
  const srgb = directChildByLocalName(solidFill, 'srgbClr');
  const val = srgb?.getAttribute('val') || '';
  if (!val || hexLuminance(val) < 0.72) return false;

  const fontRef = directChildByLocalName(style, 'fontRef');
  const scheme = directChildByLocalName(fontRef, 'schemeClr');
  const schemeVal = scheme?.getAttribute('val') || '';
  return schemeVal === 'lt1' || schemeVal === 'bg1';
}

function applyDefRPrToRun(doc: XMLDocument, runEl: Element, sources: Element[], forceDarkInk: boolean): boolean {
  let rPr = directChildByLocalName(runEl, 'rPr');
  let changed = false;

  const ensureRPr = (): Element => {
    if (!rPr) {
      rPr = doc.createElementNS(DRAWINGML_NS, 'a:rPr');
      runEl.insertBefore(rPr, runEl.firstChild);
      changed = true;
    }
    return rPr;
  };

  // Merge attributes from highest-priority source down (sources ordered high -> low)
  for (const attr of RPR_INHERIT_ATTRS) {
    if (rPr?.hasAttribute(attr)) continue;
    for (const src of sources) {
      const v = src.getAttribute(attr);
      if (v !== null) {
        ensureRPr().setAttribute(attr, v);
        changed = true;
        break;
      }
    }
  }

  // Merge solidFill if run has no explicit fill
  const hasFill = rPr
    ? Array.from(rPr.children).some((c) => RPR_FILL_TAGS.has(localTag(c)))
    : false;
  if (!hasFill) {
    let copiedFill = false;
    for (const src of sources) {
      const srcFill = directChildByLocalName(src, 'solidFill');
      if (srcFill) {
        const target = ensureRPr();
        target.insertBefore(srcFill.cloneNode(true), target.firstChild);
        copiedFill = true;
        changed = true;
        break;
      }
    }
    if (!copiedFill && forceDarkInk) {
      const target = ensureRPr();
      const sf = doc.createElementNS(DRAWINGML_NS, 'a:solidFill');
      const clr = doc.createElementNS(DRAWINGML_NS, 'a:srgbClr');
      clr.setAttribute('val', '1F2937');
      sf.appendChild(clr);
      target.insertBefore(sf, target.firstChild);
      changed = true;
    }
  }

  // Merge font family tags (latin / ea / cs)
  for (const tag of RPR_FONT_TAGS) {
    if (rPr && directChildByLocalName(rPr, tag)) continue;
    for (const src of sources) {
      const srcFont = directChildByLocalName(src, tag);
      if (srcFont) {
        ensureRPr().appendChild(srcFont.cloneNode(true));
        changed = true;
        break;
      }
    }
  }

  return changed;
}

/**
 * Pre-normalize an in-memory PPTX package before handing it to `pptx-preview`:
 * 1. Canonicalize slide filenames strictly according to `ppt/presentation.xml` `<p:sldIdLst>`
 *    (so inserted/reordered slides match PowerPoint's real slide order & page numbers 1:1).
 * 2. Propagate `<a:pPr><a:defRPr>` & `<a:lstStyle>` onto `<a:r><a:rPr>` (fixes white-on-white
 *    invisible text & 18pt fallback fonts in `python-pptx` shapes).
 * 3. Convert unsupported OOXML preset geometries (e.g. `flowChartDelay`, `flowChartTerminator`)
 *    into exact `<a:custGeom>` paths so cover/TOC/diagram shapes never vanish.
 * 4. Tag native OOXML `<a:rPr baseline="...">` superscripts/subscripts so they render as real
 *    `<sup>`/`<sub>` elements after `pptx-preview` builds the DOM.
 */
async function normalizePptxPackage(pptxBytes: Uint8Array): Promise<ArrayBuffer> {
  try {
    const zip = await JSZip.loadAsync(pptxBytes);
    const parser = new DOMParser();
    const serializer = new XMLSerializer();
    let anyModified = false;

    if (await canonicalizeSlideOrder(zip, parser, serializer)) {
      anyModified = true;
    }

    const slideFiles = Object.keys(zip.files).filter((k) =>
      /^ppt\/slides\/slide\d+\.xml$/i.test(k),
    );

    for (const path of slideFiles) {
      const entry = zip.file(path);
      if (!entry) continue;
      const xmlText = await entry.async('string');
      const needsWork =
        xmlText.includes('defRPr') ||
        xmlText.includes('fontRef') ||
        xmlText.includes('baseline=') ||
        xmlText.includes('flowChart');
      if (!needsWork) continue;

      const doc = parser.parseFromString(xmlText, 'application/xml');
      if (doc.querySelector('parsererror')) continue;

      let fileModified = false;
      const allElems = doc.getElementsByTagName('*');
      const txBodies: Element[] = [];
      for (let i = 0; i < allElems.length; i++) {
        if (localTag(allElems[i]) === 'txBody') txBodies.push(allElems[i]);
      }

      for (const txBody of txBodies) {
        const forceDarkInk = isShapeLightFillWithLightFontRef(txBody);
        const lstStyle = directChildByLocalName(txBody, 'lstStyle');
        const lstDefRPr = directChildByLocalName(directChildByLocalName(lstStyle, 'defPPr'), 'defRPr');

        const paragraphs = directChildrenByLocalName(txBody, 'p');
        for (const p of paragraphs) {
          const pPr = directChildByLocalName(p, 'pPr');
          const pDefRPr = directChildByLocalName(pPr, 'defRPr');
          const lvl = Number(pPr?.getAttribute('lvl') || '0');
          const lvlPPr = directChildByLocalName(lstStyle, `lvl${lvl + 1}pPr`);
          const lvlDefRPr = directChildByLocalName(lvlPPr, 'defRPr');

          const sources = [pDefRPr, lvlDefRPr, lstDefRPr].filter((x): x is Element => Boolean(x));
          if (sources.length === 0 && !forceDarkInk) continue;

          for (let ci = 0; ci < p.children.length; ci++) {
            const child = p.children[ci];
            const tag = localTag(child);
            if (tag === 'r' || tag === 'fld') {
              if (applyDefRPrToRun(doc, child, sources, forceDarkInk)) {
                fileModified = true;
              }
            }
          }
        }
      }

      if (upgradeUnsupportedShapesInSlide(doc)) {
        fileModified = true;
      }
      if (tagBaselineRunsInSlide(doc)) {
        fileModified = true;
      }

      if (fileModified) {
        zip.file(path, serializer.serializeToString(doc));
        anyModified = true;
      }
    }

    if (!anyModified) {
      return pptxBytes.slice().buffer;
    }
    return await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' });
  } catch {
    return pptxBytes.slice().buffer;
  }
}

function getSlideTitleAndText(
  slideEl: HTMLElement | undefined,
  fallback: PptxSlide | undefined,
  slideNum: number,
): { title: string; text: string } {
  const rawText = (slideEl?.innerText || '').replace(/\r/g, '').trim();
  const lines = rawText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const title = fallback?.title?.trim() || lines[0]?.slice(0, 60) || `第 ${slideNum} 页幻灯片`;
  const text = rawText || (fallback?.paragraphs || []).join('\n');
  return { title, text };
}

/**
 * High-fidelity Codex / Keynote-style PowerPoint (.pptx) Presentation Studio.
 * - Pre-normalizes OOXML `<a:defRPr>` so `python-pptx` & PowerPoint shapes render 1:1 with sharp colors & sizes.
 * - Default Studio Mode: matte dark stage, floating collapsible left thumbnail filmstrip (`N slides`),
 *   large centered active slide with automatic `适应窗口` fit-window scaling, zoom selector, and fullscreen play (`▶`).
 * - Also supports continuous vertical list view, structured outline view, speaker notes drawer, and one-click slide Q&A.
 */
export async function mountPptxPreview(
  container: HTMLElement,
  subbar: HTMLElement,
  pptxBytes: Uint8Array,
  options: PptxPreviewOptions,
): Promise<PptxMountCleanup> {
  const initSt = options.initialState;
  let destroyed = false;
  let viewMode: PptxViewMode = initSt?.viewMode ?? 'studio';
  let zoomMode: PptxZoomMode = initSt?.zoomMode ?? 'fit-window';
  let manualScale = initSt?.manualScale ?? 1.0;
  let currentIndex =
    options.initialSlide !== undefined
      ? Math.max(0, options.initialSlide - 1)
      : Math.max(0, initSt?.slideIndex ?? 0);
  let filmstripOpen = initSt?.filmstripOpen ?? true;
  let filmstripUserToggled = initSt?.filmstripUserToggled ?? false;
  let showNotes = initSt?.showNotes ?? false;
  let isFullscreen = false;

  let previewer: ReturnType<typeof initPptxPreview> | null = null;
  let outlineCleanup: (() => void) | null = null;
  let outlineGetIndex: (() => number) | null = null;
  let activeScrollHost: HTMLElement | null = null;
  let activeThumbList: HTMLElement | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let keyHandler: ((e: KeyboardEvent) => void) | null = null;
  let fullscreenOverlay: HTMLElement | null = null;
  let fallbackSlides = options.fallbackSlides;

  const captureViewState = (): PptxViewState => {
    const slideIdx = viewMode === 'outline' && outlineGetIndex ? outlineGetIndex() : currentIndex;
    return {
      viewMode,
      slideIndex: Math.max(0, slideIdx),
      zoomMode,
      manualScale,
      filmstripOpen,
      filmstripUserToggled,
      showNotes,
      scrollTop: activeScrollHost?.scrollTop ?? initSt?.scrollTop ?? 0,
      scrollLeft: activeScrollHost?.scrollLeft ?? initSt?.scrollLeft ?? 0,
      thumbScrollTop: activeThumbList?.scrollTop ?? initSt?.thumbScrollTop,
    };
  };

  // Cached rendered slides from one-shot high-DPI pptx-preview render
  let renderedSlides: HTMLElement[] = [];
  let slideW = 1280;
  let slideH = 720;
  let offscreenHost: HTMLElement | null = null;

  const cleanupViewListeners = () => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (keyHandler) {
      window.removeEventListener('keydown', keyHandler);
      keyHandler = null;
    }
    if (fullscreenOverlay) {
      fullscreenOverlay.remove();
      fullscreenOverlay = null;
      isFullscreen = false;
    }
    if (outlineCleanup) {
      try {
        outlineCleanup();
      } catch {
        // ignore
      }
      outlineCleanup = null;
    }
    outlineGetIndex = null;
    activeScrollHost = null;
    activeThumbList = null;
  };

  const destroyAll = () => {
    cleanupViewListeners();
    if (previewer) {
      try {
        previewer.destroy();
      } catch {
        // ignore
      }
      previewer = null;
    }
    if (offscreenHost) {
      offscreenHost.remove();
      offscreenHost = null;
    }
    renderedSlides = [];
  };

  const ensureFallbackSlides = async (): Promise<PptxSlide[]> => {
    if (fallbackSlides && fallbackSlides.length > 0) return fallbackSlides;
    if (options.onLoadFallbackSlides) {
      fallbackSlides = await options.onLoadFallbackSlides();
    }
    return fallbackSlides ?? [];
  };

  const ensureSlidesRendered = async (): Promise<boolean> => {
    if (renderedSlides.length > 0) return true;

    const normalizedBuf = await normalizePptxPackage(pptxBytes);
    if (destroyed) return false;

    offscreenHost = document.createElement('div');
    offscreenHost.style.cssText =
      'position:fixed;left:-99999px;top:-99999px;width:1280px;visibility:hidden;pointer-events:none;';
    document.body.appendChild(offscreenHost);

    previewer = initPptxPreview(offscreenHost, {
      width: 1280,
      height: 1280,
      mode: 'list',
    });

    await previewer.preview(normalizedBuf);
    if (destroyed) return false;

    const wrappers = Array.from(
      offscreenHost.querySelectorAll<HTMLElement>('.pptx-preview-slide-wrapper'),
    );
    if (wrappers.length === 0) return false;

    const first = wrappers[0];
    slideW = parseFloat(first.style.width) || first.offsetWidth || 1280;
    slideH = parseFloat(first.style.height) || first.offsetHeight || 720;

    // Detach each slide wrapper into clean reusable nodes (remove library margin/scroll artifacts)
    renderedSlides = wrappers.map((w, idx) => {
      upgradeBaselineMarkersInDom(w);
      w.style.margin = '0';
      w.style.position = 'relative';
      w.style.top = '0';
      w.style.left = '0';
      w.style.width = `${slideW}px`;
      w.style.height = `${slideH}px`;
      w.style.overflow = 'hidden';
      w.style.flexShrink = '0';
      w.dataset.slide = String(idx + 1);
      return w;
    });

    if (currentIndex >= renderedSlides.length) {
      currentIndex = Math.max(0, renderedSlides.length - 1);
    }

    const hasVisualContent = renderedSlides.some(
      (s) => s.innerText.trim().length > 0 || s.querySelector('svg, img, canvas'),
    );
    return hasVisualContent;
  };

  const renderOutlineMode = async (reasonBanner?: string, restoreScrollTop?: number) => {
    cleanupViewListeners();
    viewMode = 'outline';
    const slides = await ensureFallbackSlides();
    if (destroyed) return;

    const res = mountPptxView(container, subbar, slides, currentIndex + 1, {
      initialScrollTop: restoreScrollTop,
      onSlideChange: (idx) => {
        currentIndex = idx;
      },
    });
    outlineCleanup = res.destroy;
    outlineGetIndex = res.getCurrentIndex;
    activeScrollHost = container.querySelector<HTMLElement>('.fp-scroll-area');

    const backBtn = document.createElement('button');
    backBtn.className = 'fp-icon-btn primary';
    backBtn.textContent = '返回幻灯片视图';
    backBtn.onclick = () => void renderStudioMode();
    subbar.insertBefore(backBtn, subbar.firstChild);

    if (reasonBanner) {
      const banner = document.createElement('div');
      banner.className = 'fp-banner';
      banner.textContent = reasonBanner;
      container.insertBefore(banner, container.firstChild);
    }
  };

  const buildModeSeg = (): HTMLElement => {
    const seg = document.createElement('div');
    seg.className = 'fp-seg';
    const modes: Array<{ key: PptxViewMode; label: string }> = [
      { key: 'studio', label: '幻灯片' },
      { key: 'list', label: '连续' },
      { key: 'outline', label: '大纲' },
    ];
    for (const m of modes) {
      const btn = document.createElement('button');
      btn.textContent = m.label;
      if (viewMode === m.key) btn.className = 'active';
      btn.onclick = () => {
        if (m.key === viewMode) return;
        if (m.key === 'outline') void renderOutlineMode();
        else if (m.key === 'list') void renderListMode();
        else void renderStudioMode();
      };
      seg.appendChild(btn);
    }
    return seg;
  };

  const renderListMode = async (restorePos?: { scrollTop?: number; scrollLeft?: number }) => {
    cleanupViewListeners();
    viewMode = 'list';
    subbar.innerHTML = '';

    const seg = buildModeSeg();
    const info = document.createElement('span');
    info.style.cssText = 'font-size:12px;color:var(--fp-text-secondary);white-space:nowrap;';
    info.textContent = `共 ${renderedSlides.length} 页 · 连续浏览`;
    subbar.append(seg, info);

    const scrollArea = document.createElement('div');
    scrollArea.className = 'fp-scroll-area fp-pptx-list-stage';
    activeScrollHost = scrollArea;

    const listCol = document.createElement('div');
    listCol.className = 'fp-pptx-list-col';

    const cardEntries: Array<{
      item: HTMLElement;
      sizer: HTMLElement;
      scaler: HTMLElement;
    }> = [];

    renderedSlides.forEach((slideEl, idx) => {
      const item = document.createElement('div');
      item.className = 'fp-pptx-list-item';

      const badge = document.createElement('div');
      badge.className = 'fp-pptx-list-badge';
      badge.textContent = `${idx + 1} / ${renderedSlides.length}`;

      const sizer = document.createElement('div');
      sizer.className = 'fp-pptx-sizer';

      const scaler = document.createElement('div');
      scaler.className = 'fp-pptx-scaler fp-pptx-slide-surface';
      scaler.style.width = `${slideW}px`;
      scaler.style.height = `${slideH}px`;
      scaler.appendChild(slideEl);

      sizer.appendChild(scaler);
      item.append(badge, sizer);
      listCol.appendChild(item);
      cardEntries.push({ item, sizer, scaler });
    });

    scrollArea.appendChild(listCol);
    container.innerHTML = '';
    container.appendChild(scrollArea);

    scrollArea.addEventListener('scroll', () => {
      const mid = scrollArea.scrollTop + Math.min(120, scrollArea.clientHeight * 0.25);
      for (let i = 0; i < cardEntries.length; i++) {
        const el = cardEntries[i].item;
        if (el.offsetTop + el.offsetHeight > mid) {
          currentIndex = i;
          break;
        }
      }
    });

    const applyListScale = () => {
      if (destroyed || viewMode !== 'list') return;
      const availW = Math.max(260, scrollArea.clientWidth - 40);
      const effScale = Math.min(1.15, Math.max(0.28, availW / slideW));
      for (const entry of cardEntries) {
        entry.scaler.style.transform = `scale(${effScale})`;
        entry.sizer.style.width = `${Math.ceil(slideW * effScale)}px`;
        entry.sizer.style.height = `${Math.ceil(slideH * effScale)}px`;
      }
    };

    const restoreListScroll = () => {
      if (destroyed || viewMode !== 'list') return;
      if (restorePos && ((restorePos.scrollTop ?? 0) > 0 || (restorePos.scrollLeft ?? 0) > 0)) {
        scrollArea.scrollTop = restorePos.scrollTop ?? 0;
        scrollArea.scrollLeft = restorePos.scrollLeft ?? 0;
      } else if (currentIndex > 0 && cardEntries[currentIndex]) {
        scrollArea.scrollTop = Math.max(0, cardEntries[currentIndex].item.offsetTop - 12);
      }
    };

    applyListScale();
    restoreListScroll();
    requestAnimationFrame(() => {
      applyListScale();
      restoreListScroll();
    });
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => applyListScale());
      resizeObserver.observe(scrollArea);
    }
  };

  const renderStudioMode = async (restorePos?: {
    scrollTop?: number;
    scrollLeft?: number;
    thumbScrollTop?: number;
  }) => {
    cleanupViewListeners();
    viewMode = 'studio';
    subbar.innerHTML = '';

    const count = renderedSlides.length;
    const hasAnyNotes = (fallbackSlides ?? []).some((s) => s.notes && s.notes.trim().length > 0);

    // --- Subbar (Codex / Keynote clean control bar) ---
    const toggleFilmBtn = document.createElement('button');
    toggleFilmBtn.className = 'fp-icon-btn';
    toggleFilmBtn.title = '显示 / 隐藏左侧幻灯片缩略图';
    toggleFilmBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.8" y="2.2" width="12.4" height="11.6" rx="2"/><path d="M5.8 2.2v11.6"/></svg>`;

    const seg = buildModeSeg();

    const navGroup = document.createElement('div');
    navGroup.className = 'fp-pptx-nav-group';
    const prevBtn = document.createElement('button');
    prevBtn.className = 'fp-icon-btn';
    prevBtn.title = '上一页 (← / ↑)';
    prevBtn.textContent = '‹';
    const counterSpan = document.createElement('span');
    counterSpan.className = 'fp-pptx-counter';
    const nextBtn = document.createElement('button');
    nextBtn.className = 'fp-icon-btn';
    nextBtn.title = '下一页 (→ / ↓)';
    nextBtn.textContent = '›';
    navGroup.append(prevBtn, counterSpan, nextBtn);

    const askSlideBtn = document.createElement('button');
    if (options.onAskSlide) {
      askSlideBtn.className = 'fp-icon-btn fp-pptx-ask-btn';
      askSlideBtn.title = '在侧边问答中针对当前页提问或提出修改建议';
      askSlideBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 11.8 11.5 3.3a1.2 1.2 0 0 1 1.7 1.7L4.7 13.5 2.2 14l.8-2.2Z"/></svg><span>问本页</span>`;
      askSlideBtn.onclick = () => {
        const slideEl = renderedSlides[currentIndex];
        const fb = fallbackSlides?.[currentIndex];
        const { title, text } = getSlideTitleAndText(slideEl, fb, currentIndex + 1);
        options.onAskSlide?.({
          slideNumber: currentIndex + 1,
          slideCount: count,
          title,
          text,
        });
      };
    }

    const rightControls = document.createElement('div');
    rightControls.className = 'fp-pptx-subbar-right';

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.className = 'fp-icon-btn';
    zoomOutBtn.title = '缩小';
    zoomOutBtn.textContent = '−';

    const zoomSelect = document.createElement('select');
    zoomSelect.className = 'fp-pptx-zoom-select';
    zoomSelect.title = '缩放模式';
    zoomSelect.innerHTML = `
      <option value="fit-window">适应窗口</option>
      <option value="fit-width">适应宽度</option>
      <option value="0.75">75%</option>
      <option value="1">100%</option>
      <option value="1.25">125%</option>
      <option value="1.5">150%</option>
    `;
    zoomSelect.value = zoomMode === 'manual' ? String(manualScale) : zoomMode;

    const zoomInBtn = document.createElement('button');
    zoomInBtn.className = 'fp-icon-btn';
    zoomInBtn.title = '放大';
    zoomInBtn.textContent = '+';

    const playBtn = document.createElement('button');
    playBtn.className = 'fp-icon-btn fp-pptx-play-btn';
    playBtn.title = '全屏演示当前幻灯片 (F)';
    playBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4.5 3.2 12.6 8l-8.1 4.8V3.2Z" stroke-linejoin="round"/></svg>`;

    rightControls.append(zoomOutBtn, zoomSelect, zoomInBtn, playBtn);

    const notesBtn = document.createElement('button');
    if (hasAnyNotes) {
      notesBtn.className = `fp-icon-btn ${showNotes ? 'active' : ''}`;
      notesBtn.textContent = '备注';
      rightControls.appendChild(notesBtn);
    }

    subbar.append(toggleFilmBtn, seg, navGroup);
    if (options.onAskSlide) subbar.appendChild(askSlideBtn);
    subbar.appendChild(rightControls);

    // --- Studio Dark Matte Workspace ---
    const studio = document.createElement('div');
    studio.className = 'fp-pptx-studio';

    // Floating Left Thumbnail Filmstrip Card (Codex-style)
    const filmstrip = document.createElement('aside');
    filmstrip.className = 'fp-pptx-filmstrip';

    const filmHead = document.createElement('div');
    filmHead.className = 'fp-pptx-filmstrip-head';
    const filmCount = document.createElement('span');
    filmCount.className = 'fp-pptx-filmstrip-count';
    filmCount.textContent = `${count} slides`;
    const filmCollapseBtn = document.createElement('button');
    filmCollapseBtn.className = 'fp-pptx-filmstrip-toggle';
    filmCollapseBtn.title = '收起缩略图栏';
    filmCollapseBtn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.8" y="2.2" width="12.4" height="11.6" rx="2"/><path d="M5.8 2.2v11.6"/></svg>`;
    filmHead.append(filmCount, filmCollapseBtn);

    const thumbList = document.createElement('div');
    thumbList.className = 'fp-pptx-thumb-list';
    activeThumbList = thumbList;

    const THUMB_W = 108;
    const THUMB_H = Math.max(48, Math.round((slideH / slideW) * THUMB_W));
    const thumbScale = THUMB_W / slideW;
    const thumbButtons: HTMLButtonElement[] = [];

    renderedSlides.forEach((slideEl, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fp-pptx-thumb-item';
      btn.title = `切换到第 ${idx + 1} 页`;

      const num = document.createElement('span');
      num.className = 'fp-pptx-thumb-num';
      num.textContent = String(idx + 1);

      const frame = document.createElement('div');
      frame.className = 'fp-pptx-thumb-frame';
      frame.style.width = `${THUMB_W}px`;
      frame.style.height = `${THUMB_H}px`;

      const cloneWrap = document.createElement('div');
      cloneWrap.className = 'fp-pptx-thumb-scaler';
      cloneWrap.style.width = `${slideW}px`;
      cloneWrap.style.height = `${slideH}px`;
      cloneWrap.style.transform = `scale(${thumbScale})`;
      const clone = slideEl.cloneNode(true) as HTMLElement;
      clone.removeAttribute('data-slide');
      cloneWrap.appendChild(clone);
      frame.appendChild(cloneWrap);

      btn.append(num, frame);
      btn.onclick = () => selectSlide(idx);
      thumbList.appendChild(btn);
      thumbButtons.push(btn);
    });

    filmstrip.append(filmHead, thumbList);

    // Floating Re-open Pill when filmstrip is collapsed
    const reopenPill = document.createElement('button');
    reopenPill.type = 'button';
    reopenPill.className = 'fp-pptx-filmstrip-pill';
    reopenPill.title = '展开左侧缩略图栏';
    reopenPill.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.8" y="2.2" width="12.4" height="11.6" rx="2"/><path d="M5.8 2.2v11.6"/></svg><span>${count} slides</span>`;

    // Main Centered Slide Viewport
    const stageViewport = document.createElement('div');
    stageViewport.className = 'fp-pptx-stage-viewport';
    activeScrollHost = stageViewport;

    const stageInner = document.createElement('div');
    stageInner.className = 'fp-pptx-stage-inner';

    const activeSizer = document.createElement('div');
    activeSizer.className = 'fp-pptx-active-sizer';

    const activeCard = document.createElement('div');
    activeCard.className = 'fp-pptx-active-card fp-pptx-slide-surface';
    activeCard.style.width = `${slideW}px`;
    activeCard.style.height = `${slideH}px`;

    activeSizer.appendChild(activeCard);
    stageInner.appendChild(activeSizer);
    stageViewport.appendChild(stageInner);

    // Speaker Notes Drawer (synced to active slide)
    const notesDrawer = document.createElement('div');
    notesDrawer.className = 'fp-pptx-notes-drawer';
    notesDrawer.style.display = showNotes && hasAnyNotes ? 'block' : 'none';

    studio.append(filmstrip, reopenPill, stageViewport);
    container.innerHTML = '';
    container.append(studio, notesDrawer);

    const computeEffectiveScale = (availW: number, availH: number): number => {
      if (zoomMode === 'fit-window') {
        return Math.min(1.6, Math.max(0.22, Math.min(availW / slideW, availH / slideH)));
      }
      if (zoomMode === 'fit-width') {
        return Math.min(1.8, Math.max(0.25, availW / slideW));
      }
      return manualScale;
    };

    const applyStageLayout = () => {
      if (destroyed || viewMode !== 'studio') return;
      const totalW = studio.clientWidth || 720;
      const totalH = studio.clientHeight || 520;

      // Auto-collapse filmstrip only on ultra-narrow panes unless user explicitly toggled it
      if (!filmstripUserToggled) {
        filmstripOpen = totalW >= 500 && count > 1;
      }

      const dockFilmstrip = filmstripOpen && totalW >= 560;
      filmstrip.classList.toggle('collapsed', !filmstripOpen);
      reopenPill.classList.toggle('visible', !filmstripOpen);
      toggleFilmBtn.classList.toggle('active', filmstripOpen);

      const leftGutter = dockFilmstrip ? 176 : 20;
      const rightGutter = 24;
      const topGutter = 20;
      const bottomGutter = 20;

      stageViewport.style.paddingLeft = `${leftGutter}px`;
      stageViewport.style.paddingRight = `${rightGutter}px`;
      stageViewport.style.paddingTop = `${topGutter}px`;
      stageViewport.style.paddingBottom = `${bottomGutter}px`;

      const availW = Math.max(180, totalW - leftGutter - rightGutter);
      const availH = Math.max(140, totalH - topGutter - bottomGutter);
      const effScale = computeEffectiveScale(availW, availH);

      const scaledW = Math.ceil(slideW * effScale);
      const scaledH = Math.ceil(slideH * effScale);

      activeCard.style.transform = `scale(${effScale})`;
      activeSizer.style.width = `${scaledW}px`;
      activeSizer.style.height = `${scaledH}px`;
      stageViewport.classList.toggle('scrollable', scaledW > availW + 4 || scaledH > availH + 4);

      // Update dynamic option text if manual scale isn't a preset
      if (zoomMode === 'fit-window') {
        zoomSelect.value = 'fit-window';
      } else if (zoomMode === 'fit-width') {
        zoomSelect.value = 'fit-width';
      } else {
        const preset = String(manualScale);
        const hasPreset = Array.from(zoomSelect.options).some((o) => o.value === preset);
        let customOpt = zoomSelect.querySelector<HTMLOptionElement>('option[data-custom="1"]');
        if (hasPreset) {
          customOpt?.remove();
          zoomSelect.value = preset;
        } else {
          if (!customOpt) {
            customOpt = document.createElement('option');
            customOpt.dataset.custom = '1';
            zoomSelect.appendChild(customOpt);
          }
          customOpt.value = preset;
          customOpt.textContent = `${Math.round(manualScale * 100)}%`;
          zoomSelect.value = preset;
        }
      }
    };

    const syncNotesDrawer = () => {
      if (!hasAnyNotes) return;
      const fb = fallbackSlides?.[currentIndex];
      const txt = fb?.notes?.trim() || '';
      notesDrawer.innerHTML = txt
        ? `<div class="fp-pptx-note-item"><strong>第 ${currentIndex + 1} 页备注 · ${escapeHtml(fb?.title || '')}</strong><div>${escapeHtml(txt)}</div></div>`
        : `<div class="fp-pptx-note-item" style="color:var(--fp-text-muted)">第 ${currentIndex + 1} 页暂无演讲者备注</div>`;
    };

    const selectSlide = (nextIdx: number, instant = false) => {
      if (destroyed || count === 0) return;
      currentIndex = Math.max(0, Math.min(count - 1, nextIdx));
      const slideEl = renderedSlides[currentIndex];
      activeCard.innerHTML = '';
      activeCard.dataset.slide = String(currentIndex + 1);
      activeCard.appendChild(slideEl);

      counterSpan.textContent = `${currentIndex + 1} / ${count}`;
      prevBtn.disabled = currentIndex === 0;
      nextBtn.disabled = currentIndex === count - 1;

      thumbButtons.forEach((b, i) => b.classList.toggle('active', i === currentIndex));
      if (!instant) {
        thumbButtons[currentIndex]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else {
        thumbButtons[currentIndex]?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      }
      syncNotesDrawer();

      // If fullscreen presentation overlay is open, sync its slide too
      if (isFullscreen && fullscreenOverlay) {
        updateFullscreenSlide();
      }
    };

    // --- Fullscreen Slideshow Mode ---
    let fsSlideCard: HTMLElement | null = null;
    let fsSizer: HTMLElement | null = null;
    let fsCounter: HTMLElement | null = null;

    const layoutFullscreenSlide = () => {
      if (!fsSlideCard || !fsSizer) return;
      const vw = Math.max(320, window.innerWidth - 48);
      const vh = Math.max(240, window.innerHeight - 80);
      const s = Math.min(vw / slideW, vh / slideH);
      fsSlideCard.style.transform = `scale(${s})`;
      fsSizer.style.width = `${Math.ceil(slideW * s)}px`;
      fsSizer.style.height = `${Math.ceil(slideH * s)}px`;
    };

    const updateFullscreenSlide = () => {
      if (!fsSlideCard || !fsCounter) return;
      fsSlideCard.innerHTML = '';
      const clone = renderedSlides[currentIndex].cloneNode(true) as HTMLElement;
      fsSlideCard.appendChild(clone);
      fsCounter.textContent = `${currentIndex + 1} / ${count}`;
      layoutFullscreenSlide();
    };

    const closeFullscreen = () => {
      isFullscreen = false;
      window.removeEventListener('resize', layoutFullscreenSlide);
      if (fullscreenOverlay) {
        fullscreenOverlay.remove();
        fullscreenOverlay = null;
      }
      fsSlideCard = null;
      fsSizer = null;
      fsCounter = null;
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
    };

    const openFullscreen = () => {
      if (isFullscreen) return;
      isFullscreen = true;
      const overlay = document.createElement('div');
      overlay.className = 'fp-pptx-fs-overlay';

      fsSizer = document.createElement('div');
      fsSizer.className = 'fp-pptx-active-sizer';

      fsSlideCard = document.createElement('div');
      fsSlideCard.className = 'fp-pptx-active-card fp-pptx-slide-surface';
      fsSlideCard.style.width = `${slideW}px`;
      fsSlideCard.style.height = `${slideH}px`;
      fsSizer.appendChild(fsSlideCard);

      const hud = document.createElement('div');
      hud.className = 'fp-pptx-fs-hud';
      const fsPrev = document.createElement('button');
      fsPrev.className = 'fp-pptx-fs-btn';
      fsPrev.textContent = '◀ 上一页';
      fsPrev.onclick = () => selectSlide(currentIndex - 1);

      fsCounter = document.createElement('span');
      fsCounter.className = 'fp-pptx-fs-counter';

      const fsNext = document.createElement('button');
      fsNext.className = 'fp-pptx-fs-btn';
      fsNext.textContent = '下一页 ▶';
      fsNext.onclick = () => selectSlide(currentIndex + 1);

      const fsExit = document.createElement('button');
      fsExit.className = 'fp-pptx-fs-btn';
      fsExit.textContent = '退出演示 (Esc)';
      fsExit.onclick = closeFullscreen;

      hud.append(fsPrev, fsCounter, fsNext, fsExit);
      overlay.append(fsSizer, hud);
      document.body.appendChild(overlay);
      fullscreenOverlay = overlay;

      updateFullscreenSlide();
      window.addEventListener('resize', layoutFullscreenSlide);
      try {
        void overlay.requestFullscreen?.().catch(() => {});
      } catch {
        // fallback fixed overlay works even if iframe disallows Fullscreen API
      }
    };

    // --- Event Wiring ---
    const toggleFilmstrip = () => {
      filmstripUserToggled = true;
      filmstripOpen = !filmstripOpen;
      applyStageLayout();
    };
    toggleFilmBtn.onclick = toggleFilmstrip;
    filmCollapseBtn.onclick = toggleFilmstrip;
    reopenPill.onclick = toggleFilmstrip;

    prevBtn.onclick = () => selectSlide(currentIndex - 1);
    nextBtn.onclick = () => selectSlide(currentIndex + 1);
    playBtn.onclick = () => openFullscreen();

    notesBtn.onclick = () => {
      showNotes = !showNotes;
      notesBtn.classList.toggle('active', showNotes);
      notesDrawer.style.display = showNotes ? 'block' : 'none';
      applyStageLayout();
    };

    zoomSelect.onchange = () => {
      const val = zoomSelect.value;
      if (val === 'fit-window' || val === 'fit-width') {
        zoomMode = val;
      } else {
        const parsed = parseFloat(val);
        if (Number.isFinite(parsed) && parsed > 0) {
          zoomMode = 'manual';
          manualScale = parsed;
        }
      }
      applyStageLayout();
    };

    const stepZoom = (delta: number) => {
      const curScale =
        zoomMode === 'manual'
          ? manualScale
          : computeEffectiveScale(
              Math.max(180, studio.clientWidth - (filmstripOpen ? 206 : 48)),
              Math.max(140, studio.clientHeight - 40),
            );
      zoomMode = 'manual';
      manualScale = Math.min(2.0, Math.max(0.3, Math.round((curScale + delta) * 100) / 100));
      applyStageLayout();
    };
    zoomOutBtn.onclick = () => stepZoom(-0.12);
    zoomInBtn.onclick = () => stepZoom(0.12);

    keyHandler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Escape' && isFullscreen) {
        e.preventDefault();
        closeFullscreen();
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown' || (isFullscreen && e.key === ' ')) {
        e.preventDefault();
        selectSlide(currentIndex + 1);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp') {
        e.preventDefault();
        selectSlide(currentIndex - 1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        selectSlide(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        selectSlide(count - 1);
      } else if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (isFullscreen) closeFullscreen();
        else openFullscreen();
      }
    };
    window.addEventListener('keydown', keyHandler);

    selectSlide(currentIndex, Boolean(restorePos));
    applyStageLayout();
    const applyRestoreScroll = () => {
      if (destroyed || viewMode !== 'studio' || !restorePos) return;
      if (typeof restorePos.thumbScrollTop === 'number' && restorePos.thumbScrollTop > 0) {
        thumbList.scrollTop = restorePos.thumbScrollTop;
      }
      if ((restorePos.scrollTop ?? 0) > 0) stageViewport.scrollTop = restorePos.scrollTop!;
      if ((restorePos.scrollLeft ?? 0) > 0) stageViewport.scrollLeft = restorePos.scrollLeft!;
    };
    applyRestoreScroll();
    requestAnimationFrame(() => {
      applyStageLayout();
      applyRestoreScroll();
    });
    window.setTimeout(applyStageLayout, 200);

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => applyStageLayout());
      resizeObserver.observe(studio);
    }
  };

  // --- Initial Render ---
  subbar.innerHTML = '';
  container.innerHTML = `<div class="fp-center-state"><div>正在高保真解析幻灯片 (${escapeHtml(options.fileName)})...</div></div>`;

  try {
    const ok = await ensureSlidesRendered();
    if (destroyed) return { destroy: destroyAll, getViewState: captureViewState };

    if (!ok) {
      const slides = await ensureFallbackSlides();
      if (slides.length > 0) {
        await renderOutlineMode(
          '该 PPTX 缺少主题母版定义，已自动切换至结构大纲视图',
          initSt?.viewMode === 'outline' ? initSt.scrollTop : undefined,
        );
      } else {
        container.innerHTML = `<div class="fp-center-state"><div>未检测到可显示的幻灯片内容</div></div>`;
      }
    } else if (viewMode === 'list') {
      await renderListMode(initSt);
    } else if (viewMode === 'outline') {
      await renderOutlineMode(undefined, initSt?.scrollTop);
    } else {
      await renderStudioMode(initSt);
    }
  } catch (err) {
    if (destroyed) return { destroy: destroyAll, getViewState: captureViewState };
    const msg = err instanceof Error ? err.message : String(err);
    const slides = await ensureFallbackSlides();
    if (slides.length > 0) {
      await renderOutlineMode(
        `幻灯片图形渲染降级至结构视图（${msg}）`,
        initSt?.viewMode === 'outline' ? initSt.scrollTop : undefined,
      );
    } else {
      container.innerHTML = `<div class="fp-center-state" style="color:var(--fp-danger)"><div>PPTX 渲染失败</div><div style="font-size:12px">${escapeHtml(msg)}</div></div>`;
    }
  }

  return {
    destroy: () => {
      destroyed = true;
      destroyAll();
    },
    getViewState: captureViewState,
  };
}
