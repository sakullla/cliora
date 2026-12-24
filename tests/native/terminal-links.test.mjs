import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalLinkCache, findTerminalLinks, oscTerminalLink, terminalPathContinuation, TERMINAL_LINK_TEXT_LIMIT } from '../../src/features/sessions/terminalLinkDetection.ts';

test('terminal paths retain native separators, Unicode, spaces and source locations', () => {
  const paths = ['C:\\work\\src\\main.ts:12:3', 'C:/work/readme.md', '\\\\server\\share\\file.txt', '\\\\?\\C:\\work\\file.txt', '/tmp/文档.txt', '~/project/', './src/a.ts', '../docs/guide.md', 'src/features/app.tsx(42,3)', 'src/(app)/[id]/page.tsx', 'node_modules/@types/node/index.d.ts', 'README.md', '.env', 'Dockerfile'];
  for (const path of paths) {
    const text = `output (${path}).`;
    const matches = findTerminalLinks(text);
    assert.equal(matches.length, 1, path);
    assert.equal(matches[0].kind, 'path');
    assert.equal(matches[0].value, path);
    assert.equal(text.slice(matches[0].start, matches[0].end), path);
  }
  for (const quote of ['"', "'", '`']) {
    const path = 'C:\\work space\\中文 file.txt';
    assert.equal(findTerminalLinks(`${quote}${path}${quote}`)[0].value, path);
    assert.equal(findTerminalLinks(`${quote}my file.md${quote}`)[0].value, 'my file.md');
  }
});

test('parenthesized terminal paths end before adjacent prose and preserve nested path punctuation', () => {
  const path = 'docs/sakullla-workflow/2026-12-21-chat-acp-mobile-relay/02-technical-solution.md';
  for (const [prefix, target] of [
    ['工作流已创建，技术方案 (', path],
    ['工作流已创建，[技术方案](', path],
    ['见 (', 'src/(app)/[id]/中文.tsx(42,3)'],
    ['see (', 'C:\\work\\目录(旧)\\file.md:8:2'],
  ]) {
    const line = prefix + target + ')已保存。';
    assert.deepEqual(findTerminalLinks(line), [
      { kind: 'path', value: target, start: prefix.length, end: prefix.length + target.length },
    ]);
  }
  const cut = path.indexOf('technical');
  assert.equal(terminalPathContinuation('方案 (' + path.slice(0, cut), path.slice(cut) + ')已保存。'), path);
  assert.equal(findTerminalLinks('"docs/a)已保存.md"')[0].value, 'docs/a)已保存.md');
});

test('URLs retain precedence, balanced punctuation and their full query', () => {
  const url = 'https://example.test/a_(b)?q=1#result';
  const matches = findTerminalLinks(`url=${url} src/app.ts (${url}).`);
  assert.deepEqual(matches.map(({ kind, value }) => ({ kind, value })), [{ kind: 'url', value: url }, { kind: 'path', value: 'src/app.ts' }, { kind: 'url', value: url }]);
  for (const text of ['hello world', '1.2.3', 'user@example.test', 'javascript:alert(1)', 'ftp://example.test/a.txt', 'C:relative.txt']) {
    assert.deepEqual(findTerminalLinks(text), [], text);
  }
});

test('OSC links allow only document URLs and file URLs', () => {
  assert.deepEqual(oscTerminalLink('file:///C:/work/a%20b.txt'), { kind: 'path', value: 'file:///C:/work/a%20b.txt' });
  assert.equal(findTerminalLinks('file:///C:/work/a%20b.txt')[0].kind, 'path');
  for (const value of ['javascript:alert(1)', 'mailto:a@example.test', 'file:///tmp/a?exec=1', 'file:///tmp/a#hash', 'https://token@example.test', 'data:text/plain,test']) assert.equal(oscTerminalLink(value), null, value);
});

test('hover parsing is bounded and caches content without retaining stale row coordinates', () => {
  assert.deepEqual(findTerminalLinks('a'.repeat(TERMINAL_LINK_TEXT_LIMIT + 1)), []);
  assert.equal(findTerminalLinks('src/file.ts '.repeat(500)).length, 128);
  const cached = createTerminalLinkCache();
  const original = cached('src/old.ts');
  assert.equal(cached('src/old.ts'), original);
  assert.equal(cached('src/new.ts')[0].value, 'src/new.ts');
  for (let index = 0; index < 32; index++) cached(`src/${index}.ts`);
  assert.notEqual(cached('src/old.ts'), original);
});

test('prose with slashes, slash commands and tech names stays plain text', () => {
  for (const text of ['的压缩输出能力：DTS/DTS-HD', 'and/or', 'TCP/IP', '1/2', '2024/10/30', '/compact', '用 /model 切换', 'Node.js 与 Vue.js', 'e.g. this', 'v0.4.52', 'github.com', '当前方案更有针对性。']) {
    assert.deepEqual(findTerminalLinks(text), [], text);
  }
  const cjk = '说明（/C:/Users/me/project/README.md:204）、音频策略（src/audio/CoreAudioOutput.kt:83）';
  assert.deepEqual(findTerminalLinks(cjk).map(({ value }) => value), ['/C:/Users/me/project/README.md:204', 'src/audio/CoreAudioOutput.kt:83']);
  assert.deepEqual(findTerminalLinks('see packages/player/android').map(({ value }) => value), ['packages/player/android']);
});

test('wrapped rows in full-width brackets and Chinese prose hand the native layer the exact path', () => {
  // Reproduction of the 2026-11-09 user screenshot: a POSIX absolute path wrapped after
  // `docs/` inside full-width brackets with Chinese context. Wrapped display rows rejoin
  // at the wrap point with no extra character, matching the logical-line assembly that
  // SessionTerminal feeds to findTerminalLinks; the value below is what openWorkbenchPath
  // would pass to the native command.
  const expected = '/Users/fixture-user/project/sample-workspaces/demo-app-notifications/docs/sample-report.md';
  const rows = [
    '示例分析完成（/Users/fixture-user/project/sample-workspaces/demo-app-notifications/docs/',
    'sample-report.md），详见上述文档。',
  ];
  const joined = rows.join('');
  const matches = findTerminalLinks(joined);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].kind, 'path');
  assert.equal(matches[0].value, expected);
  assert.equal(joined.slice(matches[0].start, matches[0].end), expected);
  // The same path unwrapped on one row must yield the identical value.
  const single = findTerminalLinks('分析完成（' + expected + '），详见上述文档。');
  assert.equal(single.length, 1);
  assert.equal(single[0].value, expected);
});

test('a path split by a TUI hard wrap joins only when the next row completes its extension', () => {
  // Reproduction of the 2026-11-12 report: Codex paints its own wrapped rows, so xterm
  // reports two independent buffer lines instead of one isWrapped line.
  const path = 'docs/requirements/2026-11-12-通用工作流可靠性与重复执行优化.md';
  const cut = path.indexOf('复');
  assert.equal(terminalPathContinuation(`已生成并通过检查（${path.slice(0, cut)}`, `${path.slice(cut)}）。`), path);
  assert.equal(terminalPathContinuation('docs/requirements/2026-11-12-通用工作流可靠性与重', '复执行优化.md），详见上述文档。'), path);

  // Complete paths, ordinary prose and fragments without a known final extension stay apart.
  assert.equal(terminalPathContinuation('see docs/guide.md', '下一行从这里开始。'), null);
  assert.equal(terminalPathContinuation('目录 docs/requirements', '覆盖六类通用改进及回归验收，'), null);
  assert.equal(terminalPathContinuation('见 docs/requirements', '没有扩展名'), null);
  assert.equal(terminalPathContinuation('plain output', 'guide.md'), null);
  // A tail with trailing prose is not a path cut at the row edge.
  assert.equal(terminalPathContinuation('see docs/requirements 后面还有文字', '续写.md'), null);
});
