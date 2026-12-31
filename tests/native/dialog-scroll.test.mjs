import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canScrollWithin, containDialogScroll } from '../../src/lib/dialogScroll.ts';

const realGetComputedStyle = globalThis.getComputedStyle;
beforeEach(() => { globalThis.getComputedStyle = (node) => node.style; });
afterEach(() => { globalThis.getComputedStyle = realGetComputedStyle; });

function box(parentNode, { top = 0, left = 0, height = 100, width = 100, y = 'visible', x = 'visible', overscroll = 'auto' } = {}) {
  return {
    nodeType: 1, parentNode, scrollTop: top, scrollLeft: left, clientHeight: 100, clientWidth: 100, scrollHeight: height, scrollWidth: width,
    style: { overflowY: y, overflowX: x, overscrollBehaviorX: overscroll, overscrollBehaviorY: overscroll },
  };
}
const wheel = (deltaY, deltaX = 0, shiftKey = false) => ({ deltaX, deltaY, shiftKey });

test("dialogScroll preserves scroll containers and focus boundaries", () => {
  // only a box with room left in the wheel direction counts, up to the dialog and no further
  (() => {
  const page = box(null, { height: 900, top: 100, y: 'auto' });
  const dialog = box(page);
  const list = box(dialog, { height: 300, y: 'auto' });
  const row = box(list);
  assert.equal(canScrollWithin(row, dialog, wheel(10)), true);
  assert.equal(canScrollWithin(row, dialog, wheel(-10)), false);
  list.scrollTop = 199.5;
  assert.equal(canScrollWithin(row, dialog, wheel(10)), false);
  assert.equal(canScrollWithin(row, dialog, wheel(-10)), true);
  assert.equal(canScrollWithin(dialog, dialog, wheel(10)), false);
  assert.equal(canScrollWithin(null, dialog, wheel(10)), false);
  // A text node inside the row is walked like any other target.
  assert.equal(canScrollWithin({ nodeType: 3, parentNode: row }, dialog, wheel(-10)), true);
  // Clipped content is not a scroll box.
  assert.equal(canScrollWithin(box(dialog, { height: 300, y: 'hidden' }), dialog, wheel(10)), false);
  })();

  // nested boxes chain inside the dialog unless they contain their own overscroll
  (() => {
  const dialog = box(null);
  const body = box(dialog, { height: 400, y: 'auto', overscroll: 'contain' });
  const inner = box(body, { height: 200, top: 100, y: 'auto' });
  assert.equal(canScrollWithin(inner, dialog, wheel(10)), true);
  inner.style.overscrollBehaviorY = 'contain';
  assert.equal(canScrollWithin(inner, dialog, wheel(10)), false);
  })();

  // the dominant axis decides, and Shift turns a plain wheel sideways
  (() => {
  const dialog = box(null);
  const code = box(dialog, { width: 500, x: 'auto' });
  assert.equal(canScrollWithin(code, dialog, wheel(2, 30)), true);
  assert.equal(canScrollWithin(code, dialog, wheel(30, 2)), false);
  assert.equal(canScrollWithin(code, dialog, wheel(30, 0, true)), true);
  assert.equal(canScrollWithin(code, dialog, wheel(0, -30)), false);
  })();

  // the guard refuses dead wheels, keeps pinch and handled wheels, and releases cleanly
  (() => {
  const eventTarget = (listeners) => ({
    addEventListener: (type, listener, options) => { assert.deepEqual(options, { passive: false }); listeners.set(type, listener); },
    removeEventListener: (type, listener) => { if (listeners.get(type) === listener) listeners.delete(type); },
  });
  const listeners = new Map();
  const pageListeners = new Map();
  const dialog = Object.assign(box(null), eventTarget(listeners), { ownerDocument: eventTarget(pageListeners) });
  const send = (extra = {}) => {
    const event = { target: dialog, ...wheel(10), ctrlKey: false, cancelable: true, defaultPrevented: false, stopped: false,
      preventDefault() { this.refused = true; }, stopPropagation() { this.stopped = true; }, ...extra };
    listeners.get('wheel')(event);
    return [!!event.refused, event.stopped];
  };
  const release = containDialogScroll(dialog);
  // Without a blocking listener on the document, wheels over ::backdrop cannot be refused.
  assert.equal(pageListeners.size, 1);
  assert.deepEqual(send(), [true, true]);
  assert.deepEqual(send({ ctrlKey: true }), [false, true]);
  assert.deepEqual(send({ defaultPrevented: true }), [false, true]);
  assert.deepEqual(send({ cancelable: false }), [false, true]);
  release();
  assert.equal(listeners.size + pageListeners.size, 0);
  })();

  // every component that opens a modal dialog attaches the guard
  (() => {
  const root = fileURLToPath(new URL('../../src/', import.meta.url));
  const files = readdirSync(root, { recursive: true }).filter((name) => /\.tsx?$/.test(name));
  const modal = files.filter((name) => {
    const source = readFileSync(path.join(root, name), 'utf8');
    return source.includes('.showModal()') || source.includes('useModalSurface(') || source.includes('aria-modal="true"');
  });
  assert.ok(modal.length >= 8);
  // GuideDialog and SidePanel get the guard from the hook, which is in the list itself.
  assert.ok(modal.includes(path.join('components', 'useModalSurface.ts')));
  const unguarded = modal.filter((name) => !/(?:containDialogScroll|useModalSurface)\(/.test(readFileSync(path.join(root, name), 'utf8')));
  assert.deepEqual(unguarded, []);
  })();
});
