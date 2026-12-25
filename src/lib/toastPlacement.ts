/**
 * Where a floating message may stand. Pages differ too much for one fixed corner: whatever corner is
 * chosen, some page keeps a button there. The message therefore looks for a free place, starting from
 * its usual one, and moves only when a control comes to stand under it.
 *
 * `findSpot` is pure (rectangles in, position out); the rest reads the page.
 */
export type Box = { left: number; top: number; right: number; bottom: number };
export type Anchor = 'bottom-right' | 'bottom-center';
export type Obstacles = {
  /** Controls, inputs and window buttons: never covered. */
  hard: Box[];
  /** Whole terminals: avoided as long as there is a place elsewhere. */
  terminals: Box[];
  /** The part of a terminal that takes input: never covered. */
  terminalInput: Box[];
  /** Plain text: covered only when no emptier place is near. */
  text: Box[];
};

const CELL = 4;
const EDGE = 20;
const GAP = 4;
/** How far (px) a message travels to avoid covering its own area in plain text. */
const TEXT_COST = 1600;

export function overlaps(a: Box, b: Box, gap = 0): boolean {
  return a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap;
}

/** Summed-area table over a coarse grid: any rectangle's covered cells in four reads. */
function coverage(bounds: Box, boxes: Box[], gap: number) {
  const cols = Math.max(1, Math.ceil((bounds.right - bounds.left) / CELL));
  const rows = Math.max(1, Math.ceil((bounds.bottom - bounds.top) / CELL));
  const stride = cols + 1;
  const sums = new Int32Array(stride * (rows + 1));
  // Difference array first, so a page full of large boxes costs no more than one of small ones.
  for (const box of boxes) {
    const left = Math.max(0, Math.floor((box.left - gap - bounds.left) / CELL));
    const top = Math.max(0, Math.floor((box.top - gap - bounds.top) / CELL));
    const right = Math.min(cols, Math.ceil((box.right + gap - bounds.left) / CELL));
    const bottom = Math.min(rows, Math.ceil((box.bottom + gap - bounds.top) / CELL));
    if (right <= left || bottom <= top) continue;
    sums[top * stride + left] += 1; sums[top * stride + right] -= 1;
    sums[bottom * stride + left] -= 1; sums[bottom * stride + right] += 1;
  }
  const covered = new Int32Array(stride * (rows + 1));
  for (let row = 0; row < rows; row += 1) {
    let line = 0; let run = 0;
    for (let col = 0; col < cols; col += 1) {
      line += sums[row * stride + col];
      sums[row * stride + col] = line + (row ? sums[(row - 1) * stride + col] : 0);
      if (sums[row * stride + col] > 0) run += 1;
      covered[(row + 1) * stride + col + 1] = covered[row * stride + col + 1] + run;
    }
  }
  return { cols, rows, count: (left: number, top: number, right: number, bottom: number) =>
    covered[bottom * stride + right] - covered[top * stride + right] - covered[bottom * stride + left] + covered[top * stride + left] };
}

/** The free place nearest to the anchor, or null when no place of this size is free. */
export function findSpot(size: { width: number; height: number }, bounds: Box, hard: Box[], text: Box[], anchor: Anchor): { left: number; top: number } | null {
  const area = { left: bounds.left + EDGE, top: bounds.top + GAP, right: bounds.right - EDGE, bottom: bounds.bottom - EDGE };
  const freeX = area.right - area.left - size.width;
  const freeY = area.bottom - area.top - size.height;
  if (freeX < 0 || freeY < 0) return null;
  const homeX = anchor === 'bottom-center' ? freeX / 2 : freeX;
  const blocked = coverage(area, hard, GAP);
  const written = coverage(area, text, 0);
  const wide = Math.ceil(size.width / CELL); const high = Math.ceil(size.height / CELL);
  let best: { left: number; top: number } | null = null;
  let bestCost = Infinity;
  const columns = steps(freeX, homeX); const lines = steps(freeY, freeY);
  for (const y of lines) for (const x of columns) {
    const cost = Math.hypot(x - homeX, y - freeY);
    if (cost >= bestCost) continue;
    const left = Math.floor(x / CELL); const top = Math.floor(y / CELL);
    // Positions off the grid touch one more cell.
    const right = Math.min(blocked.cols, left + wide + (x % CELL ? 1 : 0)); const bottom = Math.min(blocked.rows, top + high + (y % CELL ? 1 : 0));
    if (blocked.count(left, top, right, bottom)) continue;
    const total = cost + TEXT_COST * written.count(left, top, right, bottom) / (wide * high);
    if (total < bestCost) { bestCost = total; best = { left: area.left + x, top: area.top + y }; }
  }
  return best;
}

function steps(length: number, home: number): number[] {
  const values = [home];
  for (let value = 0; value <= length; value += CELL) if (value !== home) values.push(value);
  return values;
}

const CONTROLS = [
  'a[href]', 'button', 'input', 'select', 'textarea', 'summary', 'label', 'iframe', '[contenteditable]:not([contenteditable="false"])', '[draggable="true"]',
  ...['button', 'link', 'tab', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'option', 'switch', 'checkbox', 'radio', 'slider', 'spinbutton', 'combobox', 'textbox', 'searchbox', 'treeitem', 'separator']
    .map((role) => `[role="${role}"]`),
  // The whole card, not only its buttons: a message inside it would still stand in the input.
  '[data-acp-composer]', '.window-controls',
].join(',');
const PLACED = '[data-toast-placement]';

/** Reads the page once. `own` is the message being placed; other messages are obstacles as well. */
export function readObstacles(own: HTMLElement, withText: boolean): Obstacles {
  const root = own.closest('dialog') ?? document.body;
  const view: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const clips = new Map<Element, Box | null>();
  // What the scrolling and clipping ancestors leave visible of an element's children.
  function clip(element: Element | null): Box | null {
    if (!element || element === document.documentElement || element === document.body) return view;
    const known = clips.get(element);
    if (known !== undefined) return known;
    const style = getComputedStyle(element);
    const outer = style.position === 'fixed' || element.matches('dialog:modal') ? view : clip(element.parentElement);
    const result = style.visibility === 'hidden' && !element.childElementCount ? null
      : outer && (style.overflowX !== 'visible' || style.overflowY !== 'visible') ? cut(element.getBoundingClientRect(), outer) : outer;
    clips.set(element, result);
    return result;
  }
  const visible = (element: Element, rect: Box = element.getBoundingClientRect()): Box | null => {
    if (rect.right <= rect.left || rect.bottom <= rect.top || !overlaps(rect, view)) return null;
    const outer = getComputedStyle(element).position === 'fixed' ? view : clip(element.parentElement);
    return outer && element.checkVisibility({ visibilityProperty: true }) ? cut(rect, outer) : null;
  };

  const hard: Box[] = []; const terminals: Box[] = []; const terminalInput: Box[] = []; const text: Box[] = [];
  for (const element of root.querySelectorAll(CONTROLS)) {
    if (own.contains(element) || element.closest('.xterm')) continue;
    const box = visible(element);
    if (box) hard.push(box);
  }
  for (const element of document.querySelectorAll(PLACED)) {
    if (element === own || element.closest('dialog') !== own.closest('dialog')) continue;
    for (const child of element.children) { const box = visible(child); if (box) hard.push(box); }
  }
  // The macOS traffic lights belong to the system; the page only knows their place.
  if (document.documentElement.dataset.native === 'macos') hard.push({ left: 0, top: 0, right: 80, bottom: 40 });
  for (const element of root.querySelectorAll('.xterm')) {
    const box = visible(element);
    if (!box) continue;
    terminals.push(box);
    // A shell writes at its cursor, a full-screen CLI keeps its input near the bottom.
    terminalInput.push({ ...box, top: box.top + (box.bottom - box.top) / 2 });
    const cursor = element.querySelector('.xterm-helper-textarea')?.getBoundingClientRect();
    if (cursor && cursor.left >= box.left && cursor.top >= box.top && cursor.top < box.bottom) {
      terminalInput.push({ ...box, top: Math.max(box.top, cursor.top - 64), bottom: Math.min(box.bottom, cursor.bottom + 64) });
    }
  }
  if (withText) {
    const range = document.createRange();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
      if (node.nodeType === Node.TEXT_NODE) return node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      const element = node as Element;
      if (element.matches(`${PLACED}, .xterm, script, style`)) return NodeFilter.FILTER_REJECT;
      if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return NodeFilter.FILTER_REJECT;
      const rect = element.getBoundingClientRect();
      // A box with a size outside the window holds nothing to see, apart from fixed children the controls cover.
      return rect.width && rect.height && !overlaps(rect, view) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    });
    for (let node = walker.nextNode(); node && text.length < 3000; node = walker.nextNode()) {
      range.selectNodeContents(node);
      const box = node.parentElement && visible(node.parentElement, range.getBoundingClientRect());
      if (box) text.push(box);
    }
  }
  return { hard, terminals, terminalInput, text };
}

function cut(a: Box, b: Box): Box | null {
  const box = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
  return box.right > box.left && box.bottom > box.top ? box : null;
}
