import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  INSPECTOR_DIFF_MIN_WIDTH,
  INSPECTOR_OVERVIEW_DEFAULT_WIDTH,
  INSPECTOR_OVERVIEW_MIN_WIDTH,
  clampInspectorWidth,
  defaultInspectorWidth,
  extractInspectorChangedFiles,
  inspectorHasContent,
  latestTurnTimelineSlice,
  resolveInspectorDiffFiles,
  resolveInspectorOpen,
  shouldClearStaleDiff,
} from '../../src/features/sessions/acp/inspectorModel.ts';

function baseSnapshot(overrides = {}) {
  return {
    timeline: [],
    state: 'ready',
    pending: [],
    ...overrides,
  };
}

function diffTool(id, path, oldText, newText, turnId = 't1') {
  return {
    kind: 'tool',
    id,
    callId: `call-${id}`,
    title: `Edit ${path}`,
    toolKind: 'edit',
    status: 'completed',
    content: [{
      type: 'diff',
      path,
      oldText,
      newText,
      truncated: false,
      change: oldText == null ? 'add' : 'modify',
      oldPath: null,
      isBinary: false,
      partial: false,
    }],
    locations: [{ path, line: 1 }],
    rawInput: null,
    capabilities: [],
    turnId,
    subagent: null,
    permission: null,
  };
}

test('focused Changes drawer stays collapsed by default and only signals hasContent on file changes', () => {
  assert.equal(resolveInspectorOpen(null, false), false);
  assert.equal(resolveInspectorOpen(undefined, false), false);
  assert.equal(resolveInspectorOpen(false, false), false);
  assert.equal(resolveInspectorOpen(true, false), true);
  assert.equal(resolveInspectorOpen(null, true), true);
  assert.equal(resolveInspectorOpen(false, true), true);

  assert.equal(inspectorHasContent(baseSnapshot()), false);

  const plainChat = baseSnapshot({
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: 'Hello', truncated: false, turnId: 't1', subagent: null },
      { kind: 'message', id: 'a1', role: 'agent', text: 'Hi!', truncated: false, turnId: 't1', subagent: null },
      { kind: 'turn', id: 'te1', turnId: 't1', reason: 'end_turn' },
    ],
  });
  assert.equal(inspectorHasContent(plainChat), false);

  const withEdit = baseSnapshot({
    timeline: [diffTool('tool1', 'src/foo.ts', 'a\n', 'b\n', 't1')],
  });
  assert.equal(inspectorHasContent(withEdit), true);
});

test('extractInspectorChangedFiles separates latest-turn files from full session files', () => {
  const timeline = [
    { kind: 'message', id: 'u1', role: 'user', text: 'First change', truncated: false, turnId: 't1', subagent: null },
    diffTool('tool1', 'src/a.ts', 'a\n', 'a1\n', 't1'),
    { kind: 'turn', id: 'te1', turnId: 't1', reason: 'end_turn' },
    { kind: 'message', id: 'u2', role: 'user', text: 'Second change', truncated: false, turnId: 't2', subagent: null },
    diffTool('tool2', 'src/b.ts', null, 'export const b = 1;\n', 't2'),
  ];

  const slice = latestTurnTimelineSlice(timeline);
  assert.equal(slice.turnId, 't2');
  assert.equal(slice.items.length, 2);

  const files = extractInspectorChangedFiles(timeline);
  assert.equal(files.all.length, 2);
  assert.equal(files.currentTurn.length, 1);
  assert.equal(files.currentTurn[0].path, 'src/b.ts');
  assert.equal(files.currentTurnId, 't2');
  assert.equal(files.hasDistinctTurnScope, true);
});

test('resolveInspectorDiffFiles and shouldClearStaleDiff keep embedded diff drawer live and safe', () => {
  const snapshot = baseSnapshot({
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: 'Update files', truncated: false, turnId: 't1', subagent: null },
      diffTool('tool1', 'src/a.ts', 'old\n', 'new\n', 't1'),
      diffTool('tool2', 'src/b.ts', null, 'created\n', 't1'),
    ],
  });
  const section = extractInspectorChangedFiles(snapshot.timeline);
  assert.equal(resolveInspectorDiffFiles(snapshot, section, null).length, 0);
  assert.equal(resolveInspectorDiffFiles(snapshot, section, { scope: 'all' }).length, 2);
  assert.equal(resolveInspectorDiffFiles(snapshot, section, { scope: 'turn' }).length, 2);

  // Subagent inside a parallel group or nested parent tree resolves its changed files live.
  const nestedSubSnapshot = baseSnapshot({
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: 'Parallel agents', truncated: false, turnId: 't1', subagent: null },
      { kind: 'subagent', id: 'sub:a', sessionId: 'sa', parent: null, title: 'A', description: null, state: 'completed', stopReason: 'end_turn', summary: '', cwd: null, additionalDirectories: null, capabilities: [], plan: [], config: [], usage: null, turnId: 't1' },
      { kind: 'subagent', id: 'sub:b', sessionId: 'sb', parent: null, title: 'B', description: null, state: 'completed', stopReason: 'end_turn', summary: '', cwd: null, additionalDirectories: null, capabilities: [], plan: [], config: [], usage: null, turnId: 't1' },
      { kind: 'subagent', id: 'sub:c', sessionId: 'sc', parent: 'sb', title: 'C', description: null, state: 'completed', stopReason: 'end_turn', summary: '', cwd: null, additionalDirectories: null, capabilities: [], plan: [], config: [], usage: null, turnId: 't1' },
      { ...diffTool('sub-edit', 'src/nested.ts', 'old\n', 'new\n', 't1'), subagent: 'sc' },
    ],
  });
  const nestedSection = extractInspectorChangedFiles(nestedSubSnapshot.timeline);
  const subFiles = resolveInspectorDiffFiles(nestedSubSnapshot, nestedSection, { scope: 'turn', segmentId: 'sub:b' });
  assert.deepEqual(subFiles.map((f) => f.path), ['src/nested.ts']);

  assert.equal(shouldClearStaleDiff({
    hasDiff: false,
    scope: 'all',
    resolvedFilesCount: 0,
    worktreeLoading: false,
    worktreeLoaded: true,
  }), false);
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'worktree',
    resolvedFilesCount: 0,
    worktreeLoading: true,
    worktreeLoaded: false,
  }), false);
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'worktree',
    resolvedFilesCount: 0,
    worktreeLoading: false,
    worktreeLoaded: true,
  }), true);
});

test('inspector width defaults and clamping keep comfortable drawer bounds at 720px and 1360px', () => {
  assert.equal(defaultInspectorWidth('overview', 1360), INSPECTOR_OVERVIEW_DEFAULT_WIDTH);
  assert.equal(defaultInspectorWidth('overview', 720), INSPECTOR_OVERVIEW_MIN_WIDTH);
  assert.ok(defaultInspectorWidth('diff', 1360) >= 520);

  assert.equal(clampInspectorWidth(120, 'overview', 1360), INSPECTOR_OVERVIEW_MIN_WIDTH);
  assert.equal(clampInspectorWidth(900, 'overview', 1360), 440);
  assert.equal(clampInspectorWidth(200, 'diff', 1360), INSPECTOR_DIFF_MIN_WIDTH);
});

test('AcpInspector component stays focused on 2 clean views (Changes & Diff + Steps / Subagents) without Outline, File Browser, or Git Delivery bloat', () => {
  const src = readFileSync(new URL('../../src/features/sessions/acp/AcpInspector.tsx', import.meta.url), 'utf8');
  const launcherSrc = readFileSync(new URL('../../src/features/sessions/WorkbenchLauncher.tsx', import.meta.url), 'utf8');
  const convCss = readFileSync(new URL('../../src/features/sessions/AcpConversation.module.css', import.meta.url), 'utf8');

  assert.match(src, /data-acp-inspector=/);
  assert.match(src, /<Segmented<AcpFilesScope>/);
  assert.doesNotMatch(src, /diffCommentsModel|diffKeptModel|commentsBar|AcpFileBrowser|AcpGitDeliveryPanel|InspectorOutline/);
  assert.match(src, /export type AcpInspectorView = 'changes' \| 'steps';/);
  assert.match(src, /<Segmented<AcpInspectorView>/);
  assert.match(src, /<AcpStepsInspector\b/);
  assert.match(src, /onDockedWidthChange\?\.\(open && layout === 'docked' && !diffActive \? resolvedWidth : 0\)/);
  assert.match(src, /style=\{!diffActive && layout === 'docked' \? \{ width: `\$\{resolvedWidth\}px` \} : undefined\}/);
  assert.match(src, /\{layout === 'docked' && !diffActive && \(/);
  assert.match(src, /data-acp-diff-overlay-frame=""/);
  assert.match(src, /if \(diffActive && event\.target === event\.currentTarget\)/);
  assert.doesNotMatch(launcherSrc, /t\('sessions\.advancedSectionLaunch'\)/);
  assert.match(launcherSrc, /sessions\.acpPresetSaveFailed/);
  assert.match(launcherSrc, /sessions\.acpPresetDeleteFailed/);
  assert.doesNotMatch(convCss, /62vh/);
});
