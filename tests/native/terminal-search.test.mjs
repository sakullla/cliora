import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeScrollbarMatchMarks,
  computeScrollbarScrollLine,
  computeScrollbarThumb,
  findBufferMatches,
  MIN_SCROLLBAR_THUMB_PX,
} from '../../src/features/sessions/terminalSearch.ts';

function makeLine(text, isWrapped = false) {
  return {
    isWrapped,
    length: text.length,
    translateToString(trimRight = false) {
      return trimRight ? text.replace(/\s+$/, '') : text;
    },
  };
}

function makeBuffer(lines) {
  return {
    length: lines.length,
    getLine(row) {
      return lines[row];
    },
  };
}

/** Build a cell-accurate line supporting wide CJK glyphs (width 2) and empty wrap-padding cells. */
function makeCellLine(cells, isWrapped = false) {
  return {
    isWrapped,
    length: cells.length,
    translateToString(trimRight = false) {
      const raw = cells.map((c) => (c.width === 0 ? '' : (c.chars || ' '))).join('');
      return trimRight ? raw.replace(/\s+$/, '') : raw;
    },
    getCell(col) {
      const cell = cells[col];
      if (!cell) return { getChars: () => '', getWidth: () => 1 };
      return { getChars: () => cell.chars, getWidth: () => cell.width };
    },
  };
}

test('findBufferMatches matches single-line, multi-hit, and case sensitivity', () => {
  const buffer = makeBuffer([
    makeLine('alpha Beta ALPHA'),
    makeLine('second line'),
  ]);
  assert.deepEqual(findBufferMatches(buffer, '   '), []);

  const insensitive = findBufferMatches(buffer, 'alpha', { caseSensitive: false, cols: 80 });
  assert.equal(insensitive.length, 2);
  assert.deepEqual(insensitive[0], { row: 0, col: 0, length: 5, spans: [{ row: 0, col: 0, length: 5 }] });
  assert.deepEqual(insensitive[1], { row: 0, col: 11, length: 5, spans: [{ row: 0, col: 11, length: 5 }] });

  const sensitive = findBufferMatches(buffer, 'ALPHA', { caseSensitive: true, cols: 80 });
  assert.equal(sensitive.length, 1);
  assert.equal(sensitive[0].col, 11);
});

test('findBufferMatches joins isWrapped soft-wrapped lines and produces multi-row spans', () => {
  const buffer = makeBuffer([
    makeLine('see /srv/project/cliora/src/fe', false),
    makeLine('atures/sessions/SessionTerm', true),
    makeLine('inal.tsx:1080 ok   ', true),
    makeLine('next hard line', false),
  ]);
  const query = '/srv/project/cliora/src/features/sessions/SessionTerminal.tsx';
  const hits = findBufferMatches(buffer, query, { cols: 30 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].row, 0);
  assert.equal(hits[0].col, 4);
  assert.deepEqual(hits[0].spans, [
    { row: 0, col: 4, length: 26 },
    { row: 1, col: 0, length: 27 },
    { row: 2, col: 0, length: 8 },
  ]);
  // Linear cell length across 30-col rows: (2 - 0) * 30 + (0 + 8) - 4 = 64
  assert.equal(hits[0].length, 64);
});

test('findBufferMatches does not join across non-wrapped hard newlines and preserves trailing spaces before wrap', () => {
  const buffer = makeBuffer([
    makeLine('hello ', false),
    makeLine('world', true),
    makeLine('foo', false),
    makeLine('bar', false),
  ]);
  const wrappedSpace = findBufferMatches(buffer, 'hello world', { cols: 6 });
  assert.equal(wrappedSpace.length, 1);
  assert.deepEqual(wrappedSpace[0].spans, [
    { row: 0, col: 0, length: 6 },
    { row: 1, col: 0, length: 5 },
  ]);

  assert.deepEqual(findBufferMatches(buffer, 'foobar', { cols: 6 }), []);
});

test('findBufferMatches handles CJK wide glyphs and empty last-column wrap padding', () => {
  // 5 columns: row 0 has "a"(1), "中"(2), "b"(1), empty wrap padding ""(1)
  // row 1 (wrapped) has "文"(2), "c"(1)
  const row0 = makeCellLine([
    { chars: 'a', width: 1 },
    { chars: '中', width: 2 },
    { chars: '', width: 0 },
    { chars: 'b', width: 1 },
    { chars: '', width: 1 }, // empty padding left by wide glyph wrapping to next row
  ], false);
  const row1 = makeCellLine([
    { chars: '文', width: 2 },
    { chars: '', width: 0 },
    { chars: 'c', width: 1 },
    { chars: '', width: 1 },
    { chars: '', width: 1 },
  ], true);
  const buffer = makeBuffer([row0, row1]);
  const hits = findBufferMatches(buffer, '中b文', { cols: 5 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].row, 0);
  assert.equal(hits[0].col, 1);
  assert.deepEqual(hits[0].spans, [
    { row: 0, col: 1, length: 3 }, // col 1..4 ("中"(2) + "b"(1))
    { row: 1, col: 0, length: 2 }, // col 0..2 ("文"(2))
  ]);
  // Linear cells: (1 - 0) * 5 + (0 + 2) - 1 = 6
  assert.equal(hits[0].length, 6);
});

test('computeScrollbarMatchMarks buckets dense hits while preserving the active match tick', () => {
  const matches = Array.from({ length: 400 }, (_, i) => ({
    row: i,
    col: 0,
    length: 4,
    spans: [{ row: i, col: 0, length: 4 }],
  }));
  const marks = computeScrollbarMatchMarks(matches, 123, 500, 80);
  const active = marks.filter((m) => m.active);
  assert.equal(active.length, 1);
  assert.ok(Math.abs(active[0].ratio - 123 / 499) < 1e-6);
  assert.ok(marks.length <= 82);
  assert.deepEqual(computeScrollbarMatchMarks([], 0, 100), []);
});

test('scrollbar geometry aligns thumb with 32px minimum and preserves grab offset without jumping', () => {
  assert.equal(MIN_SCROLLBAR_THUMB_PX, 32);

  // Tiny viewport ratio clamps thumb to 32px and sits flush with track bottom at viewportY === baseY.
  const bottom = computeScrollbarThumb({ trackHeight: 400, rows: 20, baseY: 2000, viewportY: 2000 });
  assert.equal(bottom.thumbHeight, 32);
  assert.equal(bottom.thumbTop + bottom.thumbHeight, 400);

  // Mid-track position: grabbing the middle of the thumb keeps the exact buffer line on pointerdown.
  const mid = computeScrollbarThumb({ trackHeight: 400, rows: 30, baseY: 300, viewportY: 150 });
  const grabOffsetY = mid.thumbHeight / 2;
  const pointerYOnThumb = 100 + mid.thumbTop + grabOffsetY;
  assert.equal(
    computeScrollbarScrollLine({
      clientY: pointerYOnThumb,
      trackTop: 100,
      trackHeight: 400,
      thumbHeight: mid.thumbHeight,
      grabOffsetY,
      total: 300,
    }),
    150,
  );

  // Dragging to the bottom edge reaches the last row cleanly.
  assert.equal(
    computeScrollbarScrollLine({
      clientY: 100 + 400,
      trackTop: 100,
      trackHeight: 400,
      thumbHeight: mid.thumbHeight,
      grabOffsetY,
      total: 300,
    }),
    300,
  );
});
