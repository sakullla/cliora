import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSpot, overlaps } from '../../src/lib/toastPlacement.ts';

const view = { left: 0, top: 0, right: 1160, bottom: 780 };
const size = { width: 300, height: 48 };
const at = (spot) => ({ left: spot.left, top: spot.top, right: spot.left + size.width, bottom: spot.top + size.height });

test("toastPlacement positions and bounds toast notifications cleanly", () => {
  // a message stands in its usual corner while nothing is there
  (() => {
  assert.deepEqual(findSpot(size, view, [], [], 'bottom-right'), { left: 840, top: 712 });
  assert.deepEqual(findSpot(size, view, [], [], 'bottom-center'), { left: 430, top: 712 });
  })();

  // a message goes to the nearest place that covers no control
  (() => {
  const controls = [{ left: 1000, top: 720, right: 1100, bottom: 754 }, { left: 700, top: 0, right: 1160, bottom: 600 }];
  const spot = at(findSpot(size, view, controls, [], 'bottom-right'));
  assert.ok(controls.every((box) => !overlaps(spot, box)));
  // Above the button, not across the window.
  assert.ok(spot.right > 1100 && spot.top > 600 && spot.bottom <= 720);
  })();

  // no control is touched whatever the page looks like
  (() => {
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let round = 0; round < 200; round += 1) {
    const controls = Array.from({ length: 40 }, () => { const left = random() * 1100; const top = random() * 760; return { left, top, right: left + 20 + random() * 120, bottom: top + 16 + random() * 30 }; });
    const spot = findSpot(size, view, controls, [], 'bottom-right');
    if (spot) assert.ok(controls.every((box) => !overlaps(at(spot), box)), `round ${round}`);
  }
  })();

  // blank ground is preferred to text, and text to nothing at all
  (() => {
  const line = { left: 840, top: 700, right: 1160, bottom: 780 };
  assert.ok(!overlaps(at(findSpot(size, view, [], [line], 'bottom-right')), line));
  assert.ok(findSpot(size, view, [], [view], 'bottom-right'));
  })();

  // a full page has no place, and neither has a window smaller than the message
  (() => {
  assert.equal(findSpot(size, view, [view], [], 'bottom-right'), null);
  assert.equal(findSpot(size, { left: 0, top: 0, right: 200, bottom: 780 }, [], [], 'bottom-right'), null);
  })();
});
