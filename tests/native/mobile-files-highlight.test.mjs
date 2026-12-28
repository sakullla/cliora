import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HIGHLIGHT_MAX_CHARS,
  HIGHLIGHT_MAX_LINES,
  countLines,
  highlightCodeAsync,
  highlightLinesAsync,
  inferLanguageFromPath,
  overlayDiffPieces,
  runsText,
  shouldDegradeHighlight,
  splitRunsIntoLines,
} from '../../mobile-app/src/lib/codeHighlight.ts';
import {
  WORKSPACE_FILE_PAGE_LINES,
  appendDraftReference,
  classifyWorkspaceFilesError,
  fileBasename,
  formatFileMention,
  formatFileSize,
  formatLineRange,
  formatLineSnippetReference,
  mergeFilePages,
  normalizeWorkspacePath,
  parentWorkspacePath,
  toggleLineSelection,
  workspaceBreadcrumbs,
} from '../../mobile-app/src/models/workspaceFilesModel.ts';
import {
  CONTEXT_USAGE_HIGH_PERCENT,
  formatTokenCount,
  summarizeContextUsage,
} from '../../mobile-app/src/models/companionModels.ts';

test('codeHighlight infers required languages and returns null for unknown paths', () => {
  const cases = [
    ['src/app.ts', 'typescript'],
    ['src/View.tsx', 'typescript'],
    ['scripts/build.mjs', 'javascript'],
    ['src-tauri/src/main.rs', 'rust'],
    ['tools/check.py', 'python'],
    ['cmd/server/main.go', 'go'],
    ['package.json', 'json'],
    ['.github/workflows/ci.yml', 'yaml'],
    ['Cargo.toml', 'toml'],
    ['Cargo.lock', 'toml'],
    ['styles/main.css', 'css'],
    ['index.html', 'html'],
    ['scripts/deploy.sh', 'shell'],
    ['Makefile', 'shell'],
    ['migrations/001.sql', 'sql'],
    ['README.md', 'markdown'],
    ['native/helper.c', 'c'],
    ['native/engine.cpp', 'cpp'],
    ['android/Main.java', 'java'],
    ['ios/App.swift', 'swift'],
    ['android/Bridge.kt', 'kotlin'],
    ['Dockerfile', 'dockerfile'],
    ['Dockerfile.prod', 'dockerfile'],
    ['.env.local', 'ini'],
    ['LICENSE', null],
    ['archive.unknownext', null],
    ['', null],
    [null, null],
  ];

  for (const [filePath, expected] of cases) {
    assert.equal(inferLanguageFromPath(filePath), expected, String(filePath));
  }
});

test('codeHighlight highlights supported languages and degrades safely on unknown or oversized input', async () => {
  const tsRuns = await highlightCodeAsync('export const answer = 42;\n// comment', 'typescript');
  assert.ok(tsRuns && tsRuns.length > 0);
  assert.equal(runsText(tsRuns), 'export const answer = 42;\n// comment');
  assert.ok(tsRuns.some((run) => run.className.includes('tok-keyword')));
  assert.ok(tsRuns.some((run) => run.className.includes('tok-number')));
  assert.ok(tsRuns.some((run) => run.className.includes('tok-comment')));

  const rustLines = await highlightLinesAsync('fn main() {\n    println!("hi");\n}', 'rs');
  assert.ok(rustLines);
  assert.equal(rustLines.length, 3);
  assert.equal(runsText(rustLines[0]), 'fn main() {');
  assert.equal(runsText(rustLines[1]), '    println!("hi");');
  assert.equal(runsText(rustLines[2]), '}');
  assert.ok(rustLines[0].some((run) => run.className.includes('tok-keyword')));

  // Unclosed streaming code snippet never throws.
  const partialRuns = await highlightCodeAsync('function greet(name: string) {\n  return `hello ${name', 'ts');
  assert.ok(partialRuns && runsText(partialRuns).startsWith('function greet'));

  // Unknown language safely returns null.
  assert.equal(await highlightCodeAsync('hello world', 'not-a-real-lang'), null);
  assert.equal(await highlightCodeAsync('', 'ts'), null);

  // Over char limit degrades to plain text.
  const tooManyChars = 'a'.repeat(HIGHLIGHT_MAX_CHARS + 1);
  assert.equal(shouldDegradeHighlight(tooManyChars), true);
  assert.equal(await highlightCodeAsync(tooManyChars, 'ts'), null);

  // Over line limit degrades to plain text (even when under char limit).
  const tooManyLines = `${'x\n'.repeat(HIGHLIGHT_MAX_LINES)}y`;
  assert.equal(countLines(tooManyLines), HIGHLIGHT_MAX_LINES + 1);
  assert.equal(shouldDegradeHighlight(tooManyLines), true);
  assert.equal(await highlightLinesAsync(tooManyLines, 'ts'), null);
});

test('splitRunsIntoLines and overlayDiffPieces keep exact text and word marks', () => {
  const split = splitRunsIntoLines([
    { text: 'let a = 1;\n\nreturn a;', className: 'tok-keyword' },
  ]);
  assert.equal(split.length, 3);
  assert.equal(runsText(split[0]), 'let a = 1;');
  assert.equal(runsText(split[1]), '');
  assert.equal(runsText(split[2]), 'return a;');

  const runs = [
    { text: 'const ', className: 'tok-keyword' },
    { text: 'value', className: 'tok-variableName' },
    { text: ' = ', className: 'tok-operator' },
    { text: '123', className: 'tok-number' },
  ];
  const pieces = [
    { op: 'equal', text: 'const val' },
    { op: 'insert', text: 'ue = 12' },
    { op: 'equal', text: '3' },
  ];
  const overlaid = overlayDiffPieces(pieces, runs);
  assert.equal(overlaid.map((p) => p.text).join(''), 'const value = 123');
  assert.deepEqual(overlaid, [
    { text: 'const ', className: 'tok-keyword', changed: false },
    { text: 'val', className: 'tok-variableName', changed: false },
    { text: 'ue', className: 'tok-variableName', changed: true },
    { text: ' = ', className: 'tok-operator', changed: true },
    { text: '12', className: 'tok-number', changed: true },
    { text: '3', className: 'tok-number', changed: false },
  ]);
});

test('workspaceFilesModel handles paths, breadcrumbs, sizes, selection, snippets and draft appending', () => {
  assert.equal(normalizeWorkspacePath('./src\\components//App.tsx/'), 'src/components/App.tsx');
  assert.equal(normalizeWorkspacePath('.'), '');
  assert.equal(parentWorkspacePath(''), null);
  assert.equal(parentWorkspacePath('src'), '');
  assert.equal(parentWorkspacePath('src/components/App.tsx'), 'src/components');
  assert.deepEqual(workspaceBreadcrumbs('src/lib/util'), [
    { label: 'src', path: 'src' },
    { label: 'lib', path: 'src/lib' },
    { label: 'util', path: 'src/lib/util' },
  ]);
  assert.equal(fileBasename('src/lib/util.ts'), 'util.ts');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2 KB');
  assert.equal(formatFileSize(1536), '1.5 KB');
  assert.equal(formatFileSize(2 * 1024 * 1024), '2 MB');
  assert.equal(formatFileMention('src/main.rs'), '@src/main.rs');

  // Line selection transitions: empty -> single -> range -> new single -> deselect
  let sel = toggleLineSelection(null, 5);
  assert.deepEqual(sel, { start: 5, end: 5 });
  assert.equal(formatLineRange(sel), '5');
  sel = toggleLineSelection(sel, 2);
  assert.deepEqual(sel, { start: 2, end: 5 });
  assert.equal(formatLineRange(sel), '2-5');
  sel = toggleLineSelection(sel, 8);
  assert.deepEqual(sel, { start: 8, end: 8 });
  sel = toggleLineSelection(sel, 8);
  assert.equal(sel, null);

  // Code snippet reference preserves lines and safely escapes embedded triple backticks.
  const snippet = formatLineSnippetReference({
    path: 'docs/guide.md',
    startLine: 2,
    endLine: 3,
    lines: ['# Title', '```ts', 'const a = 1;', '```'],
    language: 'markdown',
  });
  assert.equal(snippet, '@docs/guide.md:2-3\n````markdown\n```ts\nconst a = 1;\n````');

  // Draft append never overwrites existing user text.
  assert.equal(appendDraftReference('', '@src/a.ts'), '@src/a.ts');
  assert.equal(appendDraftReference('Please check', '@src/a.ts'), 'Please check @src/a.ts');
  assert.equal(
    appendDraftReference('Explain this:', '@src/a.ts:1\n```ts\nconst x = 1;\n```'),
    'Explain this:\n\n@src/a.ts:1\n```ts\nconst x = 1;\n```',
  );
});

test('workspaceFilesModel merges paginated reads and classifies RPC errors', () => {
  assert.equal(WORKSPACE_FILE_PAGE_LINES, 400);

  const page1 = mergeFilePages(null, {
    content: 'line1\nline2',
    startLine: 1,
    endLine: 2,
    totalLines: 4,
    truncated: true,
  });
  assert.deepEqual(page1, {
    lines: ['line1', 'line2'],
    startLine: 1,
    endLine: 2,
    totalLines: 4,
    truncated: true,
  });

  const page2 = mergeFilePages(page1, {
    content: 'line2\nline3\nline4',
    startLine: 2,
    endLine: 4,
    totalLines: 4,
    truncated: false,
  });
  assert.deepEqual(page2, {
    lines: ['line1', 'line2', 'line3', 'line4'],
    startLine: 1,
    endLine: 4,
    totalLines: 4,
    truncated: false,
  });

  const empty = mergeFilePages(null, {
    content: '',
    startLine: 0,
    endLine: 0,
    totalLines: 0,
    truncated: false,
  });
  assert.deepEqual(empty.lines, []);
  assert.equal(empty.truncated, false);

  // If the file shrinks between page 1 and loadMore (content === '' with endLine < startLine),
  // do not append a spurious empty line and clear truncated.
  const shrunk = mergeFilePages(page1, {
    content: '',
    startLine: 3,
    endLine: 2,
    totalLines: 2,
    truncated: false,
  });
  assert.deepEqual(shrunk.lines, ['line1', 'line2']);
  assert.equal(shrunk.startLine, 1);
  assert.equal(shrunk.endLine, 2);
  assert.equal(shrunk.truncated, false);

  assert.equal(classifyWorkspaceFilesError({ code: 'host_offline', message: 'offline' }), 'offline');
  assert.equal(
    classifyWorkspaceFilesError({ code: 'invalid_request', message: 'Invalid wire request payload: unknown variant workspace_list_tree' }),
    'unsupported_host',
  );
  assert.equal(
    classifyWorkspaceFilesError({ code: 'unsupported_capability', message: 'SSH 远端会话暂不支持本地工作区文件' }),
    'ssh_unsupported',
  );
  assert.equal(
    classifyWorkspaceFilesError({ code: 'not_found', message: '文件不存在' }),
    'not_found',
  );
  assert.equal(
    classifyWorkspaceFilesError({ code: 'invalid_request', message: '路径越界或符号链接指向工作区外部，已拒绝访问' }),
    'protected',
  );
  assert.equal(classifyWorkspaceFilesError({ code: 'internal_error', message: 'boom' }), 'unknown');
});

test('summarizeContextUsage formats tokens and flags >=70% usage without empty placeholders', () => {
  assert.equal(CONTEXT_USAGE_HIGH_PERCENT, 70);
  assert.equal(summarizeContextUsage(null), null);
  assert.equal(summarizeContextUsage(undefined), null);
  assert.equal(summarizeContextUsage({ used: 1000, size: 0 }), null);
  assert.equal(summarizeContextUsage({ used: -1, size: 100_000 }), null);

  assert.equal(formatTokenCount(840), '840');
  assert.equal(formatTokenCount(12_400), '12.4k');
  assert.equal(formatTokenCount(148_200), '148k');
  assert.equal(formatTokenCount(1_250_000), '1.3M');

  const normal = summarizeContextUsage({ used: 62_000, size: 200_000 });
  assert.deepEqual(normal, {
    used: 62_000,
    size: 200_000,
    percent: 31,
    usedLabel: '62k',
    sizeLabel: '200k',
    high: false,
  });

  const boundary = summarizeContextUsage({ used: 140_000, size: 200_000 });
  assert.equal(boundary?.percent, 70);
  assert.equal(boundary?.high, true);

  const clamped = summarizeContextUsage({ used: 250_000, size: 200_000 });
  assert.equal(clamped?.percent, 100);
  assert.equal(clamped?.high, true);
});
