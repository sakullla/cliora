import assert from 'node:assert/strict';
import { test } from 'node:test';
import { antigravityTerminalActivity as agyActivity, antigravityTerminalSemantics as agySemantics } from '../../src/adapters/antigravity/terminalScreen.ts';
import { codexTerminalActivity as codexActivity } from '../../src/adapters/codex/terminalActivity.ts';
import { codexTerminalSemantics as codexSemantics } from '../../src/adapters/codex/terminalSemantics.ts';
import { PendingTerminalOutput } from '../../src/features/sessions/pendingOutput.ts';
import { reportColorScheme } from '../../src/features/sessions/terminalColorScheme.ts';
import {
  applyCommandMarker,
  idleCommandState,
  parseCommandMarker,
} from '../../src/features/sessions/terminalCommandState.ts';
import {
  TERMINAL_LINK_TEXT_LIMIT,
  createTerminalLinkCache,
  findTerminalLinks,
  oscTerminalLink,
  terminalPathContinuation,
} from '../../src/features/sessions/terminalLinkDetection.ts';
import { TerminalLiveOutput } from '../../src/features/sessions/terminalLiveOutput.ts';
import { TerminalRenderPause } from '../../src/features/sessions/terminalRenderPause.ts';
import { stripHistorySideEffects } from '../../src/features/sessions/terminalReplaySanitizer.ts';
import {
  MIN_SCROLLBAR_THUMB_PX,
  computeScrollbarMatchMarks,
  computeScrollbarScrollLine,
  computeScrollbarThumb,
  findBufferMatches,
} from '../../src/features/sessions/terminalSearch.ts';
import { contrastFloor, terminalTheme } from '../../src/features/sessions/terminalTheme.ts';

test('terminalReplaySanitizer strips OSC 52 clipboard writes, bells, and OSC queries while keeping text and palette settings', () => {
  const bytes = (s) => new TextEncoder().encode(s);
  const text = (b) => new TextDecoder().decode(b);

  assert.equal(text(stripHistorySideEffects(bytes('before\x1b]52;c;Y29waWVk\x07after'))), 'beforeafter');
  assert.equal(text(stripHistorySideEffects(bytes('a\x1b]52;c;Y29waWVk\x1b\\b'))), 'ab');
  assert.equal(text(stripHistorySideEffects(bytes('done\x07\x07!'))), 'done!');
  const plain = bytes('codex-ready\r\n> ');
  assert.equal(stripHistorySideEffects(plain), plain);
  assert.equal(text(stripHistorySideEffects(bytes('\x1b]4;1;?;2;#ff0000\x07tail'))), '\x1b]4;2;#ff0000\x1b\\tail');
  assert.equal(text(stripHistorySideEffects(bytes('a\x1b]10;?\x07b'))), 'ab');
  const kept = '\x1b]0;title\x07\x1b]133;A\x07\x1b]8;;https://example.com\x07link\x1b]8;;\x07';
  assert.equal(text(stripHistorySideEffects(bytes(kept))), kept);
  const mixed = new Uint8Array([...bytes('你好'), 0x0a, 0x1b, 0x5b, 0x33, 0x31, 0x6d, ...bytes('世界'), 0x1b, 0x5d, 0x34, 0x3b, 0x31, 0x3b, 0x3f, 0x07]);
  assert.equal(text(stripHistorySideEffects(mixed)), '你好\n\x1b[31m世界');
});

test('terminalCommandState tracks OSC 133 lifecycle, keeps failed exit visible on next prompt, and rejects malformed marks', () => {
  const run = (markers, start = idleCommandState) => markers.reduce((state, m) => applyCommandMarker(state, parseCommandMarker(m)), start);
  assert.deepEqual(parseCommandMarker('D;2;aid=7'), { kind: 'finished', exitCode: 2 });
  for (const bad of ['D', 'D;300', 'D;abc', 'D;-1']) assert.deepEqual(parseCommandMarker(bad), { kind: 'finished', exitCode: null });
  assert.equal(parseCommandMarker('X'), null);

  const finished = run(['A', 'B', 'C', 'D;1']);
  assert.equal(finished.exitCode, 1);
  const prompted = run(['A'], finished);
  assert.equal(prompted.phase, 'prompt');
  assert.equal(prompted.exitCode, 1);
  const next = run(['C'], run(['B'], prompted));
  assert.equal(next.phase, 'running');
  assert.equal(next.exitCode, null);
  assert.equal(run(['A', 'B', 'D;0']).finished, false);
});

test('TerminalLiveOutput settles bursts, damps repeated pauses, resets on boundary, and honors screen recognition', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const seen = [];
  const live = new TerminalLiveOutput((active) => seen.push(active), () => true);

  live.output();
  t.mock.timers.tick(1499);
  assert.equal(seen.at(-1), true);
  t.mock.timers.tick(1);
  assert.equal(seen.at(-1), false);

  for (let i = 0; i < 6; i += 1) { live.output(); t.mock.timers.tick(3000); }
  live.boundary();
  live.output();
  t.mock.timers.tick(1500);
  assert.equal(seen.at(-1), false);

  live.screen(true, 'content');
  t.mock.timers.tick(1000);
  assert.equal(seen.at(-1), true);
  live.screen(false);
  assert.equal(seen.at(-1), false);
});

test('terminalLinkDetection extracts native paths/URLs, rejects unsafe OSC schemes, joins wrapped CJK paths, and bounds cache', () => {
  for (const p of ['C:\\work\\src\\main.ts:12:3', '/tmp/文档.txt', 'src/(app)/[id]/page.tsx', '.env']) {
    const matches = findTerminalLinks(`output (${p}).`);
    assert.equal(matches.length, 1, p);
    assert.equal(matches[0].value, p);
  }
  const url = 'https://example.test/a_(b)?q=1#result';
  assert.deepEqual(findTerminalLinks(`url=${url} src/app.ts`).map((m) => [m.kind, m.value]), [['url', url], ['path', 'src/app.ts']]);
  assert.deepEqual(findTerminalLinks('javascript:alert(1) and/or TCP/IP /compact'), []);
  assert.deepEqual(oscTerminalLink('file:///C:/work/a%20b.txt'), { kind: 'path', value: 'file:///C:/work/a%20b.txt' });
  for (const bad of ['javascript:alert(1)', 'data:text/plain,test', 'file:///tmp/a?exec=1', 'https://token@example.test']) {
    assert.equal(oscTerminalLink(bad), null, bad);
  }
  const fullPath = 'docs/requirements/2026-11-12-通用工作流可靠性与重复执行优化.md';
  const cut = fullPath.indexOf('复');
  assert.equal(terminalPathContinuation(`已生成（${fullPath.slice(0, cut)}`, `${fullPath.slice(cut)}）。`), fullPath);
  assert.deepEqual(findTerminalLinks('a'.repeat(TERMINAL_LINK_TEXT_LIMIT + 1)), []);
  const cached = createTerminalLinkCache();
  assert.equal(cached('src/a.ts'), cached('src/a.ts'));
});

test('terminalSearch finds matches across soft-wrapped CJK lines and aligns scrollbar marks and thumb geometry', () => {
  const makeLine = (text, isWrapped = false) => ({ isWrapped, length: text.length, translateToString: (trim) => (trim ? text.replace(/\s+$/, '') : text) });
  const buf = {
    lines: [makeLine('see /srv/project/src/fe', false), makeLine('atures/SessionTerm.tsx', true), makeLine('hard', false)],
    get length() { return this.lines.length; },
    getLine(r) { return this.lines[r]; },
  };
  const hits = findBufferMatches(buf, '/srv/project/src/features/SessionTerm.tsx', { cols: 23 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].spans.length, 2);

  const cellLine = (cells, isWrapped) => ({
    isWrapped, length: cells.length,
    translateToString: () => cells.map((c) => (c.width === 0 ? '' : (c.chars || ' '))).join(''),
    getCell: (col) => ({ getChars: () => cells[col]?.chars ?? '', getWidth: () => cells[col]?.width ?? 1 }),
  });
  const cjkBuf = {
    lines: [
      cellLine([{ chars: 'a', width: 1 }, { chars: '中', width: 2 }, { chars: '', width: 0 }, { chars: 'b', width: 1 }, { chars: '', width: 1 }], false),
      cellLine([{ chars: '文', width: 2 }, { chars: '', width: 0 }, { chars: 'c', width: 1 }, { chars: '', width: 1 }, { chars: '', width: 1 }], true),
    ],
    length: 2,
    getLine(r) { return this.lines[r]; },
  };
  assert.equal(findBufferMatches(cjkBuf, '中b文', { cols: 5 }).length, 1);

  const marks = computeScrollbarMatchMarks(Array.from({ length: 400 }, (_, i) => ({ row: i, col: 0, length: 4, spans: [{ row: i, col: 0, length: 4 }] })), 123, 500, 80);
  assert.equal(marks.filter((m) => m.active).length, 1);
  assert.equal(MIN_SCROLLBAR_THUMB_PX, 32);
  const bottom = computeScrollbarThumb({ trackHeight: 400, rows: 20, baseY: 2000, viewportY: 2000 });
  assert.equal(bottom.thumbHeight, 32);
  assert.equal(computeScrollbarScrollLine({ clientY: 500, trackTop: 100, trackHeight: 400, thumbHeight: 32, grabOffsetY: 16, total: 300 }), 300);
});

test('TerminalRenderPause holds renderer and selection redraws across WebGL fallback and restores cleanly on dispose', () => {
  class Renderer { draws = 0; renderRows() { this.draws += 1; } }
  class RenderService {
    redraws = [];
    _renderer = { value: new Renderer() };
    setRenderer(r) { this._renderer.value = r; }
    handleSelectionChanged(s, e, c) { this.redraws.push([s, e, c]); }
  }
  const service = new RenderService();
  const pause = new TerminalRenderPause({ _core: { _renderService: service } });
  pause.pause();
  service._renderer.value.renderRows();
  assert.equal(service._renderer.value.draws, 0);
  const fallback = new Renderer();
  service.setRenderer(fallback);
  fallback.renderRows();
  assert.equal(fallback.draws, 0);
  service.handleSelectionChanged([0, 0], [1, 1], false);
  service.handleSelectionChanged([2, 3], [5, 7], true);
  assert.equal(service.redraws.length, 0);
  pause.resume();
  fallback.renderRows();
  assert.equal(fallback.draws, 1);
  assert.deepEqual(service.redraws, [[[2, 3], [5, 7], true]]);
  pause.dispose();
  assert.equal(service.handleSelectionChanged, RenderService.prototype.handleSelectionChanged);
});

test('reportColorScheme tracks mode 2031, answers 996/2031 queries, and suppresses answers during replay', () => {
  const handlers = [];
  const term = {
    parser: { registerCsiHandler: (id, run) => { const e = { id, run }; handlers.unshift(e); return { dispose: () => handlers.splice(handlers.indexOf(e), 1) }; } },
    write: (final, params, intermediates) => handlers.filter(({ id }) => id.prefix === '?' && id.final === final && id.intermediates === intermediates).some(({ run }) => run(params)),
  };
  const state = { theme: 'light', replaying: true };
  const sent = [];
  const reports = reportColorScheme(term, { scheme: () => state.theme, send: (r) => sent.push(r), replaying: () => state.replaying });

  term.write('h', [2031]);
  assert.equal(term.write('n', [996]), false);
  assert.deepEqual(sent, []);
  state.replaying = false;
  state.theme = 'dark';
  reports.changed();
  assert.equal(term.write('n', [996]), true);
  assert.equal(term.write('p', [2031], '$'), true);
  assert.deepEqual(sent, ['\x1b[?997;1n', '\x1b[?997;1n', '\x1b[?2031;1$y']);
  term.write('l', [2031]);
  reports.changed();
  assert.equal(sent.length, 3);
  reports.dispose();
  assert.equal(handlers.length, 0);
});

test('terminalTheme meets WCAG 4.5:1 text contrast on both light and dark canvases', () => {
  const lum = (hex) => {
    const n = Number.parseInt(hex.slice(1, 7), 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const slots = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightBlack', 'foreground'];
  for (const mode of ['dark', 'light']) {
    const theme = terminalTheme(mode);
    assert.equal(contrastFloor(mode), 4.5);
    for (const slot of slots) {
      assert.ok(ratio(theme[slot], theme.background) >= 4.5, `${mode}.${slot}`);
    }
  }
});

test('Codex and Antigravity terminal screen heuristics distinguish busy, idle, approval, and unknown prose', () => {
  const composer = ['Worked for 9m 1s', '› Ask Codex to do anything', '', 'gpt-6 · cliora', '  ? for shortcuts'];
  assert.equal(codexActivity({ title: '⠋ previous', lines: composer }), false);
  assert.equal(codexActivity({ title: '', lines: ['• Working (esc to interrupt)', '› ', '? for shortcuts'] }), true);
  assert.equal(codexActivity({ title: 'project', lines: ['The answer contains ? for shortcuts.'] }), null);
  assert.equal(codexSemantics({ title: '', lines: composer })?.inputReady, true);
  const approval = codexSemantics({ title: '', lines: ['Would you like to run the following command?', '› 1. Yes, proceed (y)', '  2. No (esc)', '  ? for shortcuts'] });
  assert.equal(approval?.attention, 'approval');
  assert.equal(approval?.inputReady, false);

  const agy = (...lines) => ({ title: '', lines });
  assert.equal(agyActivity(agy('Running command... 18s', '> ', 'esc to cancel          Model')), true);
  assert.equal(agyActivity(agy('All done.', '│ > next task │', '? for shortcuts          Model')), false);
  assert.equal(agyActivity(agy('Theme', '> 1. Dark', '  2. Light', 'esc to cancel')), null);
  assert.equal(agySemantics(agy('Uploading (esc to cancel)')), null);
});

test('PendingTerminalOutput bounds sessions, bytes, and chunks while preserving order and releasing accounting', () => {
  const pending = new PendingTerminalOutput(4, 40, 20, 3);
  for (let i = 0; i < 100; i += 1) {
    pending.push(`closed-${i}`, { data: 'abcdefghijkl', offset: i * 9 });
    assert.ok(pending.size <= 4 && pending.byteLength <= 40);
  }
  assert.deepEqual(pending.drain('closed-0'), []);
  assert.deepEqual(pending.drain('closed-99'), [{ data: 'abcdefghijkl', offset: 891 }]);
  pending.push('oversized', { data: 'x'.repeat(21) });
  pending.push('empty', { data: '' });
  pending.clear();
  assert.equal(pending.size, 0);
  assert.equal(pending.byteLength, 0);
});
