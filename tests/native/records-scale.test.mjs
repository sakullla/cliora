import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlockHeightIndex, parseTurnJump } from '../../src/features/records/virtualBlocks.ts';
import { outlinePromptSummary, parsePromptDisplay } from '../../src/features/records/promptPreview.ts';
import { historyQuestion, needsOriginal } from '../../src/adapters/historyPrompts.ts';

test('history question extraction is adapter-owned, lossless for indentation and conservative about incomplete context', () => {
  const request = '<USER_REQUEST>\r\n    Compare A and B\r\n</USER_REQUEST>';
  const full = request + '\n<ADDITIONAL_METADATA>\nWorkspace\n</ADDITIONAL_METADATA>\nCommand reference';
  const question = historyQuestion('antigravity', full);
  assert.equal(question, '    Compare A and B');
  assert.equal(needsOriginal(full, question, 'reference'), true);
  assert.equal(needsOriginal(full, question, '  compare  '), false);
  assert.equal(needsOriginal(full, question, 'unrelated'), false);
  assert.equal(historyQuestion('other', full), null);
  for (const text of ['Explain ' + full, request + request, request + ' other question', '<USER_REQUEST>unfinished',
    '<USER_REQUEST>\n</USER_REQUEST>', request + '\n<ADDITIONAL_METADATA>unfinished']) {
    assert.equal(historyQuestion('antigravity', text), null);
  }
});

test('BlockHeightIndex computes O(log N) offsets, ranges, pinning and height deltas across 6,000 blocks', () => {
  const count = 6000;
  const heights = Array.from({ length: count }, (_, i) => (i % 2 === 0 ? 100 : 200));
  const index = new BlockHeightIndex(heights);
  assert.equal(index.totalHeight, 3000 * 100 + 3000 * 200);
  assert.equal(index.offsetOf(0), 0);
  assert.equal(index.offsetOf(1), 100);
  assert.equal(index.offsetOf(2), 300);
  assert.equal(index.indexAtOffset(0), 0);
  assert.equal(index.indexAtOffset(99), 0);
  assert.equal(index.indexAtOffset(100), 1);
  assert.equal(index.indexAtOffset(299), 1);
  assert.equal(index.indexAtOffset(300), 2);
  assert.equal(index.indexAtOffset(index.totalHeight + 500), count - 1);

  const midOffset = index.offsetOf(2500);
  const range = index.rangeForViewport(midOffset, 800, 600);
  assert.ok(range.start <= 2500 && range.end >= 2500);
  assert.ok(range.end - range.start < 40, `mounted window should stay small, got ${range.end - range.start + 1}`);
  assert.equal(range.topPad, index.offsetOf(range.start));
  assert.equal(range.topPad + range.bottomPad + (index.offsetOf(range.end + 1) - index.offsetOf(range.start)), index.totalHeight);

  // Pinning extends the range to guarantee a jumped target mounts immediately.
  const pinned = index.rangeForViewport(0, 600, 300, 4200);
  assert.ok(pinned.end >= 4200);

  // Updating measured height shifts downstream offsets and returns exact delta.
  const delta = index.setHeight(10, 260);
  assert.equal(delta, 160);
  assert.equal(index.totalHeight, 900_160);
  assert.equal(index.offsetOf(11), index.offsetOf(10) + 260);
  assert.equal(index.setHeight(10, 260.2), 0);
});

test('parseTurnJump accepts #N and N within bounds and rejects out-of-range or text queries', () => {
  assert.equal(parseTurnJump('#1', 3000), 1);
  assert.equal(parseTurnJump('2450', 3000), 2450);
  assert.equal(parseTurnJump(' # 3000 ', 3000), 3000);
  assert.equal(parseTurnJump('0', 3000), null);
  assert.equal(parseTurnJump('3001', 3000), null);
  assert.equal(parseTurnJump('abc', 3000), null);
  assert.equal(parseTurnJump('#12 fix', 3000), null);
});

test('parsePromptDisplay and outlinePromptSummary clean Codex clipboard image markup while keeping text', () => {
  const sample = `<image name=[Image #1] path="C:\\Users\\demo\\Temp\\codex-clipboard-1.png">\n</image>\n[Image #1]\n请帮我排查 macOS 编译速度问题`;
  const parsed = parsePromptDisplay(sample);
  assert.deepEqual(parsed.attachments, [{ label: 'Image #1', path: 'C:\\Users\\demo\\Temp\\codex-clipboard-1.png' }]);
  assert.equal(parsed.text, '请帮我排查 macOS 编译速度问题');

  const summary = outlinePromptSummary(sample, 100, (count, first) => count > 1 ? `[${count} 张图片]` : `[图片 · ${first}]`);
  assert.equal(summary, '[图片 · Image #1] 请帮我排查 macOS 编译速度问题');

  const imageOnly = `<image name=[Image #1] path="/tmp/a.png"></image>\n[Image #1]\n<image name=[Image #2] path="/tmp/b.png"></image>\n[Image #2]`;
  const parsedMulti = parsePromptDisplay(imageOnly);
  assert.equal(parsedMulti.attachments.length, 2);
  assert.equal(parsedMulti.text, '');
  assert.equal(outlinePromptSummary(imageOnly, 100, (count) => `[${count} 张图片]`), '[2 张图片]');

  const plain = '普通提问没有任何图片标签';
  assert.deepEqual(parsePromptDisplay(plain), { attachments: [], text: plain });
});
