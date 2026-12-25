import { expect, type Locator } from '@playwright/test';

export type TextFitOptions = {
  /** Characters that must be readable at the start of a text that is cut. */
  lead?: number;
  /** Texts inside these selectors are not judged (a code sample, a log). */
  ignore?: string;
  /** Require the whole text in a `title` or accessible name when it is cut. */
  full?: boolean;
};

/**
 * Reads what a person can actually see of every text inside `target`, not only where its boxes are:
 * - the first characters are visible (a centred or shrunk box can cut both ends);
 * - a text that does not fit ends in an ellipsis, and its whole text is in a title or accessible name;
 * - nothing runs past the left or right edge of the window;
 * - no line is cut through, and lines that are left out end in an ellipsis (a line clamp);
 * - no visible text lies on another text or on a control it does not belong to, or under an opaque box.
 * Text that can be scrolled into view is not judged. Returns one line per problem.
 *
 * What it does not see:
 * - the value or placeholder of an input, textarea or select: it is not text in the page, and a field scrolls;
 * - a text of which no line is shown at all, which is how a page folds a part away on purpose;
 * - what a picture really shows: an image, a video, a canvas or a `url()` background counts as opaque all over, and a
 *   gradient only when none of its colours is transparent, so a fade over the end of a text is not reported;
 * - a cover with `pointer-events: none`, a partly transparent one (below 90%), one made by a pseudo element of an
 *   ancestor, a sticky or fixed bar (the page scrolls under it), and a small one between the three sampled points
 *   of a line. Points outside the window are not sampled.
 */
export function textProblems(target: Locator, { lead = 2, ignore = '', full = true }: TextFitOptions = {}): Promise<string[]> {
  return target.evaluate((root, { lead, ignore, full }) => {
    type Box = { left: number; right: number; top: number; bottom: number };
    type Seen = { node: Element; text: string; box: Box };
    const problems: string[] = [];
    const seen: Seen[] = [];
    const cross = (a: Box, b: Box): Box => ({ left: Math.max(a.left, b.left), right: Math.min(a.right, b.right), top: Math.max(a.top, b.top), bottom: Math.min(a.bottom, b.bottom) });
    const shown = (node: Element) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    const inline = (node: Element) => getComputedStyle(node).display === 'inline' || getComputedStyle(node).display === 'contents';
    const short = (text: string) => text.length > 48 ? `${text.slice(0, 45)}…` : text;
    // `rgba(r, g, b, a)` and `color(srgb r g b / a)` end in their alpha; any other computed color is opaque.
    const opaque = (color: string) => (color.startsWith('rgba') || color.includes('/') ? parseFloat(color.match(/[\d.]+(?:e-?\d+)?/g)!.at(-1)!) : 1) >= .9;
    const painted = (image: string) => {
      if (image === 'none') return false;
      if (/url\(|image-set\(/.test(image)) return true;
      const colors = image.match(/\b(?:rgba?|color|oklch|oklab|lab|lch)\([^()]*\)/g);
      return !!colors && colors.every(opaque);
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      const owner = node.parentElement!;
      const text = node.data.trim();
      if (!text || owner.closest('svg, style, script, textarea') || ignore && owner.closest(ignore) || !shown(owner)) continue;
      const from = node.data.indexOf(text);
      const range = document.createRange();
      range.setStart(node, from); range.setEnd(node, from + text.length);
      const lines = [...range.getClientRects()].filter(rect => rect.width > 0);
      if (!lines.length) continue;
      // Every ancestor that cuts its content narrows what is visible.
      let clip: Box = { left: 0, right: innerWidth, top: -Infinity, bottom: Infinity };
      // Up and down only what cannot be scrolled to counts as cut.
      const fixed = { top: -Infinity, bottom: Infinity };
      let scroller = false;
      let clamped = false;
      let cutter: Element | null = null;
      let direct = true;
      let cutterDirect = false;
      let skip = false;
      for (let at: Element | null = owner; at && at !== document.documentElement; at = at.parentElement) {
        const style = getComputedStyle(at);
        const rect = at.getBoundingClientRect();
        // Text for screen readers only.
        if (style.position === 'absolute' && rect.width <= 1 && rect.height <= 1) { skip = true; break; }
        const clipsX = style.overflowX !== 'visible' && style.display !== 'inline';
        const clipsY = style.overflowY !== 'visible' && style.display !== 'inline';
        if (clipsX || clipsY) {
          // Exact, not from the rounded clientWidth: boxes that end on one line would otherwise seem to cut each other.
          const border = parseFloat(style.borderRightWidth);
          const bar = at instanceof HTMLElement ? Math.max(0, at.offsetWidth - at.clientWidth - at.clientLeft - Math.round(border)) : 0;
          const edge = border + bar;
          const inner = { left: rect.left + at.clientLeft, top: rect.top + at.clientTop, right: rect.right - edge, bottom: rect.top + at.clientTop + at.clientHeight };
          const scrolls = (value: string) => value === 'auto' || value === 'scroll';
          if (scrolls(style.overflowX) && at.scrollWidth > at.clientWidth + 1 && (lines[0].left < inner.left - 1 || lines[0].right > inner.right + 1)) { skip = true; break; }
          if (clipsX) {
            if (inner.right < clip.right - .01) { cutter = at; cutterDirect = direct; }
            clip.left = Math.max(clip.left, inner.left); clip.right = Math.min(clip.right, inner.right);
          }
          if (clipsY) {
            clip.top = Math.max(clip.top, inner.top); clip.bottom = Math.min(clip.bottom, inner.bottom);
            if (scrolls(style.overflowY) && at.scrollHeight > at.clientHeight + 1) scroller = true;
            if (!scroller) {
              fixed.top = Math.max(fixed.top, inner.top); fixed.bottom = Math.min(fixed.bottom, inner.bottom);
              if (style.webkitLineClamp !== 'none') clamped = true;
            }
          }
        }
        if (style.position === 'fixed') break;
        if (direct && !inline(at)) direct = false;
      }
      if (skip) continue;
      const visible = lines.map(rect => cross(rect, clip)).filter(rect => rect.bottom - rect.top > 3);
      // A line pushed out of its row entirely is not shown at all, like a folded one.
      if (!visible.length) continue;
      // With `pre-wrap` the space at which a line wraps is a box of its own that hangs past the edge and shows nothing.
      const space = parseFloat(getComputedStyle(owner).fontSize) * .4;
      const right = Math.max(...lines.filter((rect, index) => !(rect.width < space && lines[index - 1]?.top === rect.top && lines[index + 1]?.top > rect.top)).map(rect => rect.right));
      const cut = right > clip.right + 1;
      const chars = [...text].slice(0, lead).join('').length;
      range.setEnd(node, from + chars);
      const start = [...range.getClientRects()].filter(rect => rect.width > 0);
      const mark = cut ? parseFloat(getComputedStyle(owner).fontSize) * .6 : 0;
      if (start.some(rect => rect.left < clip.left - 1 || rect.right > clip.right - mark + 1)) problems.push(`start not visible: "${short(text)}"`);
      else if (cut) {
        const style = cutter && getComputedStyle(cutter);
        const flow = !!style && !/flex|grid/.test(style.display);
        if (!style) problems.push(`runs past the edge of the window: "${short(text)}"`);
        else if (style.textOverflow !== 'ellipsis' || !flow || !cutterDirect) problems.push(`cut without an ellipsis: "${short(text)}"`);
        else if (full) {
          // A shortened path starts with its own ellipsis: the rest of it has to be in the title.
          const whole = text.replace(/\s+/g, ' ').replace(/^…(?=[\\/])/, '');
          let named = false;
          for (let at: Element | null = owner, depth = 0; at && depth < 6 && !named; at = at.parentElement, depth++) named = [at.getAttribute('title'), at.getAttribute('aria-label')].some(value => !!value?.replace(/\s+/g, ' ').includes(whole));
          if (!named) problems.push(`cut without its full text: "${short(text)}"`);
        }
      }
      // The share of each line that is left. Letters are a little taller than a tight line, so a sliver may go.
      const shares = lines.map(rect => (Math.min(rect.bottom, fixed.bottom) - Math.max(rect.top, fixed.top)) / rect.height);
      if (shares.some(share => share > .15 && share < .75)) problems.push(`a line is only partly visible: "${short(text)}"`);
      else if (!clamped && shares.some(share => share <= .15)) problems.push(`lines are cut without an ellipsis: "${short(text)}"`);
      // Ask the page what is on top at the start, the middle and the end of the first line.
      const first = cross(visible[0], { left: 0, right: innerWidth, top: 0, bottom: innerHeight });
      if (first.right - first.left > 2 && first.bottom - first.top > 3 && getComputedStyle(owner).pointerEvents !== 'none') {
        const y = (first.top + first.bottom) / 2;
        const covered = [first.left + 1, (first.left + first.right) / 2, first.right - 1].filter(x => {
          const hit = document.elementFromPoint(x, y);
          if (!hit || hit.contains(owner)) return false;
          let solid = false;
          for (let at: Element | null = hit; at && !at.contains(owner); at = at.parentElement) {
            const style = getComputedStyle(at);
            if (style.position === 'sticky' || style.position === 'fixed') return false;
            if (Number(style.opacity) < .9) return false;
            if (opaque(style.backgroundColor) || painted(style.backgroundImage) || at.matches('img, video, canvas, iframe')) solid = true;
          }
          return solid;
        });
        if (covered.length) problems.push(`covered by another box: "${short(text)}"`);
      }
      for (const box of visible) if (box.right - box.left > 1) seen.push({ node: owner, text, box });
    }
    const overlaps = (a: Box, b: Box) => {
      const both = cross(a, b);
      return both.right - both.left > 2 && both.bottom - both.top > .4 * Math.min(a.bottom - a.top, b.bottom - b.top);
    };
    const related = (a: Element, b: Element) => a.contains(b) || b.contains(a);
    // A row scrolled half out of its list ends at the list's edge, not under the line below it.
    const seenPart = (control: Element) => {
      let box: Box = control.getBoundingClientRect();
      for (let at = control.parentElement; at && at !== document.documentElement; at = at.parentElement) if (getComputedStyle(at).overflowY !== 'visible') box = cross(box, at.getBoundingClientRect());
      return box;
    };
    const controls = [...root.querySelectorAll('button, a[href], input, select, textarea, summary, [role="button"], [role="tab"], [role="switch"]')].filter(node => shown(node) && !(ignore && node.closest(ignore)));
    for (const [index, one] of seen.entries()) {
      for (const control of controls) if (!related(control, one.node) && overlaps(one.box, seenPart(control))) problems.push(`"${short(one.text)}" lies on the control "${short(control.getAttribute('aria-label') ?? control.textContent?.trim() ?? control.tagName)}"`);
      for (const other of seen.slice(index + 1)) if (one.node !== other.node && !related(one.node, other.node) && overlaps(one.box, other.box)) problems.push(`"${short(one.text)}" lies on "${short(other.text)}"`);
    }
    return [...new Set(problems)];
  }, { lead, ignore, full });
}

/** Waits until every text inside `target` can be read; `where` names the variant in a failure. */
export async function expectReadable(target: Locator, where = '', options?: TextFitOptions) {
  await expect.poll(() => textProblems(target, options), { message: where || undefined }).toEqual([]);
}
