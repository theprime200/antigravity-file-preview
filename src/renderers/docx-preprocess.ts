import JSZip from 'jszip';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

export interface DocxPreprocessMeta {
  /** Whether word/document.xml was modified in-memory for docx-preview. */
  modified: boolean;
  /** Total OOXML sections (<w:sectPr>) in the document body. */
  totalSections: number;
  /** Number of continuous (same-page) section transitions (e.g. 2-col <-> 1-col). */
  continuousTransitions: number;
  /** Number of explicit page-breaking section transitions (nextPage / oddPage / evenPage / page-size change). */
  pageBreakTransitions: number;
  /** Whether the original document contained Word-saved <w:lastRenderedPageBreak/> markers. */
  hadLastRenderedPageBreak: boolean;
  /**
   * True when section 0 sets <w:titlePg/> and defines a default header WITHOUT a first-page header.
   * Per ECMA-376 §17.10.6, page 1 should have NO header; docx-preview erroneously falls back to `default`.
   */
  firstSectionSuppressesDefaultHeader: boolean;
}

export interface DocxPreprocessResult {
  buffer: ArrayBuffer;
  meta: DocxPreprocessMeta;
}

const DEFAULT_META: DocxPreprocessMeta = {
  modified: false,
  totalSections: 1,
  continuousTransitions: 0,
  pageBreakTransitions: 0,
  hadLastRenderedPageBreak: false,
  firstSectionSuppressesDefaultHeader: false,
};

function directChildren(el: Element): Element[] {
  return Array.from(el.children);
}

function findDirectChild(el: Element, localName: string): Element | null {
  for (const child of Array.from(el.children)) {
    if (child.localName === localName) return child;
  }
  return null;
}

function getWAttr(el: Element, localName: string): string | null {
  return (
    el.getAttributeNS(W_NS, localName) ??
    el.getAttribute(`w:${localName}`) ??
    el.getAttribute(localName)
  );
}

function isWBoolEnabled(el: Element | null): boolean {
  if (!el) return false;
  const val = getWAttr(el, 'val');
  if (val == null || val === '') return true;
  const lower = val.toLowerCase();
  return lower !== '0' && lower !== 'false' && lower !== 'off';
}

function getSectType(sectPr: Element): string {
  const typeEl = findDirectChild(sectPr, 'type');
  const val = typeEl ? getWAttr(typeEl, 'val') : null;
  // Per ECMA-376 §17.6.22, omitted <w:type> defaults to "nextPage".
  return (val || 'nextPage').toLowerCase();
}

function getPageSizeKey(sectPr: Element): string {
  const pgSz = findDirectChild(sectPr, 'pgSz');
  if (!pgSz) return '';
  const w = getWAttr(pgSz, 'w') || '';
  const h = getWAttr(pgSz, 'h') || '';
  const orient = (getWAttr(pgSz, 'orient') || 'portrait').toLowerCase();
  return `${w}x${h}:${orient}`;
}

function isSamePageSize(a: Element, b: Element): boolean {
  const ka = getPageSizeKey(a);
  const kb = getPageSizeKey(b);
  if (!ka || !kb) return true;
  return ka === kb;
}

function collectPageBreakBeforeStyles(stylesDoc: Document): Set<string> {
  const pbb = new Set<string>();
  const styleEls = Array.from(stylesDoc.getElementsByTagName('*')).filter(
    (el) => el.localName === 'style',
  );
  const basedOn = new Map<string, string>();
  const explicit = new Map<string, boolean>();

  for (const st of styleEls) {
    const id = getWAttr(st, 'styleId');
    if (!id) continue;
    const baseEl = findDirectChild(st, 'basedOn');
    const baseVal = baseEl ? getWAttr(baseEl, 'val') : null;
    if (baseVal) basedOn.set(id, baseVal);
    const pPr = findDirectChild(st, 'pPr');
    const pbbEl = pPr ? findDirectChild(pPr, 'pageBreakBefore') : null;
    if (pbbEl) {
      explicit.set(id, isWBoolEnabled(pbbEl));
    }
  }

  for (const id of new Set([...explicit.keys(), ...basedOn.keys()])) {
    let cur: string | undefined = id;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (explicit.has(cur)) {
        if (explicit.get(cur)) pbb.add(id);
        break;
      }
      cur = basedOn.get(cur);
    }
  }
  return pbb;
}

function hasEffectivePageBreakBefore(p: Element, pbbStyles: Set<string>): boolean {
  const pPr = findDirectChild(p, 'pPr');
  if (!pPr) return false;
  const pbbEl = findDirectChild(pPr, 'pageBreakBefore');
  if (pbbEl) return isWBoolEnabled(pbbEl);
  const pStyle = findDirectChild(pPr, 'pStyle');
  const styleId = pStyle ? getWAttr(pStyle, 'val') : null;
  return Boolean(styleId && pbbStyles.has(styleId));
}

function detectWPrefix(doc: Document): string {
  const root = doc.documentElement;
  if (!root) return 'w';
  if (root.prefix) return root.prefix;
  if (root.getAttribute('xmlns:w') === W_NS) return 'w';
  if (root.namespaceURI === W_NS && !root.prefix) return '';
  return 'w';
}

function createWElement(doc: Document, prefix: string, localName: string): Element {
  return doc.createElementNS(W_NS, prefix ? `${prefix}:${localName}` : localName);
}

function setWAttr(el: Element, prefix: string, localName: string, value: string): void {
  el.setAttributeNS(W_NS, prefix ? `${prefix}:${localName}` : localName, value);
}

const NON_VISUAL_P_CHILDREN = new Set([
  'pPr',
  'bookmarkStart',
  'bookmarkEnd',
  'proofErr',
  'permStart',
  'permEnd',
  'commentRangeStart',
  'commentRangeEnd',
  'moveFromRangeStart',
  'moveFromRangeEnd',
  'moveToRangeStart',
  'moveToRangeEnd',
]);

const NON_VISUAL_R_CHILDREN = new Set(['rPr', 'fldChar', 'instrText', 'proofErr']);

function isPureEmptySectCarrier(p: Element): boolean {
  for (const child of directChildren(p)) {
    if (!NON_VISUAL_P_CHILDREN.has(child.localName)) return false;
  }
  const pPr = findDirectChild(p, 'pPr');
  if (!pPr) return false;
  // Keep paragraphs with borders, shading, or numbering intact.
  if (
    findDirectChild(pPr, 'pBdr') ||
    findDirectChild(pPr, 'shd') ||
    findDirectChild(pPr, 'numPr')
  ) {
    return false;
  }
  return true;
}

/**
 * Strip any `<w:lastRenderedPageBreak/>` that appears BEFORE any visible content
 * inside paragraph `p` (e.g., when a paragraph already begins on a new page due to
 * a preceding `nextPage` section break, explicit `<w:br w:type="page"/>`, or
 * `<w:pageBreakBefore/>`). Preserves mid-paragraph lastRenderedPageBreaks.
 */
function stripLeadingLastRenderedPageBreak(p: Element): boolean {
  let removed = false;
  const walk = (node: Element): boolean => {
    for (const child of Array.from(node.children)) {
      const name = child.localName;
      if (NON_VISUAL_P_CHILDREN.has(name) || NON_VISUAL_R_CHILDREN.has(name)) {
        continue;
      }
      if (name === 'lastRenderedPageBreak') {
        child.parentNode?.removeChild(child);
        removed = true;
        continue;
      }
      if (name === 'r' || name === 'hyperlink' || name === 'smartTag' || name === 'ins') {
        const hitVisible = walk(child);
        if (hitVisible) return true;
        continue;
      }
      if (name === 't') {
        if ((child.textContent || '').length > 0) return true;
        continue;
      }
      // Any other content (drawing, pict, object, br, tab, sym, oMath, cr, etc.) is visible.
      return true;
    }
    return false;
  };
  walk(p);
  return removed;
}

function paragraphEndsWithPageBreak(p: Element): boolean {
  const children = directChildren(p);
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (NON_VISUAL_P_CHILDREN.has(child.localName)) continue;
    if (child.localName !== 'r') return false;
    const rChildren = directChildren(child);
    for (let j = rChildren.length - 1; j >= 0; j--) {
      const rc = rChildren[j];
      if (NON_VISUAL_R_CHILDREN.has(rc.localName)) continue;
      if (rc.localName === 'br' && (getWAttr(rc, 'type') || '').toLowerCase() === 'page') {
        return true;
      }
      if (rc.localName === 't' && (rc.textContent || '').length === 0) continue;
      return false;
    }
  }
  return false;
}

function checkFirstSectionSuppressesDefaultHeader(sectPr: Element | undefined): boolean {
  if (!sectPr) return false;
  const titlePg = findDirectChild(sectPr, 'titlePg');
  if (!isWBoolEnabled(titlePg)) return false;
  let hasFirst = false;
  let hasDefault = false;
  for (const child of directChildren(sectPr)) {
    if (child.localName !== 'headerReference') continue;
    const t = (getWAttr(child, 'type') || 'default').toLowerCase();
    if (t === 'first') hasFirst = true;
    if (t === 'default') hasDefault = true;
  }
  return hasDefault && !hasFirst;
}

/**
 * Normalize OOXML section breaks and redundant `<w:lastRenderedPageBreak/>` markers
 * in-memory before feeding the archive to `docx-preview` with `ignoreLastRenderedPageBreak: false`.
 *
 * Why this is needed:
 * 1. With `ignoreLastRenderedPageBreak: true`, `docx-preview` breaks EVERY `<w:sectPr>`—including
 *    `<w:type w:val="continuous"/>` (used by two-column academic papers to insert full-width figures
 *    and tables)—into separate full-height A4 page cards, creating massive 60–85% empty white voids.
 * 2. With `ignoreLastRenderedPageBreak: false`, `docx-preview` merges continuous sections nicely,
 *    BUT ignores explicit `nextPage`/`oddPage`/`evenPage` section breaks when a programmatic `.docx`
 *    (e.g. `python-docx`) has no `<w:lastRenderedPageBreak/>`, and double-breaks into blank pages
 *    when Microsoft Word writes `<w:lastRenderedPageBreak/>` right onto a paragraph that already has
 *    `<w:pageBreakBefore/>` or immediately follows a `nextPage` section break.
 */
export async function preprocessDocxForPreview(
  docxBytes: Uint8Array,
): Promise<DocxPreprocessResult> {
  const fallbackBuffer = docxBytes.slice().buffer;
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return { buffer: fallbackBuffer, meta: { ...DEFAULT_META } };
  }

  try {
    const zip = await JSZip.loadAsync(docxBytes);
    const docEntry = zip.file('word/document.xml');
    if (!docEntry) {
      return { buffer: fallbackBuffer, meta: { ...DEFAULT_META } };
    }

    const docXml = await docEntry.async('string');
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(docXml, 'application/xml');
    if (xmlDoc.getElementsByTagName('parsererror').length > 0) {
      return { buffer: fallbackBuffer, meta: { ...DEFAULT_META } };
    }

    const body = findDirectChild(xmlDoc.documentElement, 'body');
    if (!body) {
      return { buffer: fallbackBuffer, meta: { ...DEFAULT_META } };
    }

    let pbbStyles = new Set<string>();
    const stylesEntry = zip.file('word/styles.xml');
    if (stylesEntry) {
      try {
        const stylesDoc = parser.parseFromString(
          await stylesEntry.async('string'),
          'application/xml',
        );
        if (stylesDoc.getElementsByTagName('parsererror').length === 0) {
          pbbStyles = collectPageBreakBeforeStyles(stylesDoc);
        }
      } catch {
        // Ignore malformed styles.xml
      }
    }

    const prefix = detectWPrefix(xmlDoc);
    const bodyChildren = directChildren(body);

    interface SectionEntry {
      sectPr: Element;
      carrierP: Element | null;
      bodyIndex: number;
    }

    const sections: SectionEntry[] = [];
    let hadLastRenderedPageBreak = false;

    for (let i = 0; i < bodyChildren.length; i++) {
      const child = bodyChildren[i];
      if (child.localName === 'p') {
        if (
          !hadLastRenderedPageBreak &&
          Array.from(child.getElementsByTagName('*')).some(
            (el) => el.localName === 'lastRenderedPageBreak',
          )
        ) {
          hadLastRenderedPageBreak = true;
        }
        const pPr = findDirectChild(child, 'pPr');
        const sectPr = pPr ? findDirectChild(pPr, 'sectPr') : null;
        if (sectPr) {
          sections.push({ sectPr, carrierP: child, bodyIndex: i });
        }
      } else if (child.localName === 'sectPr') {
        sections.push({ sectPr: child, carrierP: null, bodyIndex: i });
      }
    }

    let modified = false;
    let continuousTransitions = 0;
    let pageBreakTransitions = 0;

    // 1. Handle every section transition S[k-1] -> S[k] per ECMA-376 §17.6.22.
    for (let k = 1; k < sections.length; k++) {
      const prev = sections[k - 1];
      const next = sections[k];
      const nextType = getSectType(next.sectPr);
      const sameSize = isSamePageSize(prev.sectPr, next.sectPr);
      const isContinuous =
        (nextType === 'continuous' || nextType === 'nextcolumn') && sameSize;

      if (!isContinuous) {
        pageBreakTransitions++;
        if (prev.carrierP && !paragraphEndsWithPageBreak(prev.carrierP)) {
          const r = createWElement(xmlDoc, prefix, 'r');
          const br = createWElement(xmlDoc, prefix, 'br');
          setWAttr(br, prefix, 'type', 'page');
          r.appendChild(br);
          prev.carrierP.appendChild(r);
          modified = true;
        }

        // Prevent duplicate blank page when the first paragraph of the next section
        // ALSO carries a leading <w:lastRenderedPageBreak/> or redundant <w:pageBreakBefore/>.
        const afterEl = bodyChildren[prev.bodyIndex + 1];
        if (afterEl && afterEl.localName === 'p') {
          if (stripLeadingLastRenderedPageBreak(afterEl)) {
            modified = true;
          }
          if (hasEffectivePageBreakBefore(afterEl, pbbStyles)) {
            let afterPPr = findDirectChild(afterEl, 'pPr');
            if (!afterPPr) {
              afterPPr = createWElement(xmlDoc, prefix, 'pPr');
              afterEl.insertBefore(afterPPr, afterEl.firstChild);
            }
            const existingPbb = findDirectChild(afterPPr, 'pageBreakBefore');
            if (existingPbb) {
              setWAttr(existingPbb, prefix, 'val', '0');
            } else {
              const pbbZero = createWElement(xmlDoc, prefix, 'pageBreakBefore');
              setWAttr(pbbZero, prefix, 'val', '0');
              afterPPr.appendChild(pbbZero);
            }
            modified = true;
          }
        }
      } else {
        continuousTransitions++;
        // Collapse pure-empty continuous section-break carrier paragraphs (as emitted by
        // python-docx `add_section(CONTINUOUS)`) so they do not add bogus 1em blank lines
        // or skew 2-column balancing. Tagged via exact 0.1pt line height (`w:line="2"`).
        if (prev.carrierP && isPureEmptySectCarrier(prev.carrierP)) {
          const pPr = findDirectChild(prev.carrierP, 'pPr');
          if (pPr) {
            const oldSpacing = findDirectChild(pPr, 'spacing');
            if (oldSpacing) pPr.removeChild(oldSpacing);
            const spacing = createWElement(xmlDoc, prefix, 'spacing');
            setWAttr(spacing, prefix, 'before', '0');
            setWAttr(spacing, prefix, 'after', '0');
            setWAttr(spacing, prefix, 'line', '2');
            setWAttr(spacing, prefix, 'lineRule', 'exact');
            pPr.insertBefore(spacing, findDirectChild(pPr, 'sectPr'));
            modified = true;
          }
        }
      }
    }

    // 2. De-duplicate leading <w:lastRenderedPageBreak/> colliding with pageBreakBefore,
    //    explicit trailing <w:br w:type="page"/> on the previous paragraph, or doc start.
    let prevEndedWithPageBreak = false;
    let seenAnyBodyContent = false;
    for (const child of bodyChildren) {
      if (child.localName === 'p') {
        const hasPbb = hasEffectivePageBreakBefore(child, pbbStyles);
        if (!seenAnyBodyContent || hasPbb || prevEndedWithPageBreak) {
          if (stripLeadingLastRenderedPageBreak(child)) {
            modified = true;
          }
        }
        prevEndedWithPageBreak = paragraphEndsWithPageBreak(child);
        if (!isPureEmptySectCarrier(child)) {
          seenAnyBodyContent = true;
        }
      } else if (child.localName !== 'sectPr') {
        prevEndedWithPageBreak = false;
        seenAnyBodyContent = true;
      }
    }

    const meta: DocxPreprocessMeta = {
      modified,
      totalSections: Math.max(1, sections.length),
      continuousTransitions,
      pageBreakTransitions,
      hadLastRenderedPageBreak,
      firstSectionSuppressesDefaultHeader: checkFirstSectionSuppressesDefaultHeader(
        sections[0]?.sectPr,
      ),
    };

    if (!modified) {
      return { buffer: fallbackBuffer, meta };
    }

    const serialized = new XMLSerializer().serializeToString(xmlDoc);
    zip.file('word/document.xml', serialized, { compression: 'STORE' });
    const outBuffer = await zip.generateAsync({ type: 'arraybuffer' });
    return { buffer: outBuffer, meta };
  } catch {
    return { buffer: fallbackBuffer, meta: { ...DEFAULT_META } };
  }
}
