import { expect, type Page } from '@playwright/test';

/**
 * What the messages on screen cover. Two independent checks, neither using the app's own placement code:
 * the visible part of every control must not intersect a message, and a point inside the control must not
 * hit one. A page without a message reports that, so an expired message never passes. `also` names
 * notices that stand in the page itself.
 */
export function toastCover(page: Page, also = ''): Promise<string[]> {
  return page.evaluate((extra) => {
    type Box = { left: number; top: number; right: number; bottom: number };
    const meet = (a: Box, b: Box): Box | null => {
      const box = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
      return box.right - box.left > 0.5 && box.bottom - box.top > 0.5 ? box : null;
    };
    const messages = [...document.querySelectorAll<HTMLElement>(`.toast, [data-workbench-notice], [data-secret-notice], [data-toast-placement] > [role="status"]${extra && `, ${extra}`}`)]
      .filter((item) => item.checkVisibility() && !item.closest('[data-leaving]'));
    if (!messages.length) return ['no message on screen'];
    const view: Box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const found = new Set<string>();
    for (const message of messages) {
      const box = message.getBoundingClientRect();
      if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) found.add(`outside the window: ${message.textContent}`);
      for (const other of messages) if (other !== message && meet(box, other.getBoundingClientRect())) found.add(`another message: ${other.textContent}`);
    }
    const modal = [...document.querySelectorAll('dialog')].filter((dialog) => dialog.matches(':modal')).pop();
    const targets = [...(modal ?? document).querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, label, [role="button"], [role="tab"], [role="switch"], [role="option"], [role="menuitem"], [contenteditable="true"], [data-acp-composer], .window-control')];
    for (const target of targets) {
      if (messages.some((message) => message.contains(target)) || target.closest('.xterm') || !target.checkVisibility({ visibilityProperty: true })) continue;
      let shown = meet(target.getBoundingClientRect(), view);
      for (let parent = target.parentElement; shown && parent && parent !== document.body; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.overflowX !== 'visible' || style.overflowY !== 'visible') shown = meet(shown, parent.getBoundingClientRect());
        if (style.position === 'fixed' || parent === modal) break;
      }
      if (!shown) continue;
      const name = target.getAttribute('aria-label') || target.textContent?.trim().slice(0, 40) || target.tagName;
      if (messages.some((message) => meet(message.getBoundingClientRect(), shown!))) found.add(`intersects: ${name}`);
      for (const x of [0.1, 0.5, 0.9]) for (const y of [0.2, 0.5, 0.8]) {
        const hit = document.elementFromPoint(shown.left + (shown.right - shown.left) * x, shown.top + (shown.bottom - shown.top) * y);
        if (hit && messages.some((message) => message.contains(hit))) found.add(`takes the press of: ${name}`);
      }
    }
    // The line a terminal writes to, and the two around it.
    for (const cursor of document.querySelectorAll('.xterm .xterm-cursor')) {
      const row = cursor.parentElement!.getBoundingClientRect();
      if (row.height && messages.some((message) => meet(message.getBoundingClientRect(), { left: row.left, right: row.right, top: row.top - row.height, bottom: row.bottom + row.height }))) found.add('terminal input line');
    }
    return [...found];
  }, also);
}

/** A message may need one more pass after the page changed under it, never longer. */
export async function expectToastClear(page: Page, also?: string) {
  await expect.poll(() => toastCover(page, also), { timeout: 1500 }).toEqual([]);
}
