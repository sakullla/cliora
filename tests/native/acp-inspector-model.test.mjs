import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  INSPECTOR_DIFF_MIN_WIDTH,
  INSPECTOR_OVERVIEW_DEFAULT_WIDTH,
  INSPECTOR_OVERVIEW_MIN_WIDTH,
  buildInspectorModel,
  clampInspectorWidth,
  defaultInspectorTab,
  defaultInspectorWidth,
  extractInspectorBackgroundTasks,
  extractInspectorChangedFiles,
  extractInspectorPlan,
  extractInspectorSubagents,
  inspectorHasContent,
  inspectorSectionToTab,
  resolveInspectorDiffFiles,
  resolveInspectorOpen,
  shouldClearStaleDiff,
} from '../../src/features/sessions/acp/inspectorModel.ts';
import {
  extractTurnOutline,
  latestTurnTimelineSlice,
  resolveActiveTurnItemId,
} from '../../src/features/sessions/acp/turnOutlineModel.ts';

function baseSnapshot(overrides = {}) {
  return {
    timeline: [],
    plans: [],
    plan: [],
    background: { known: false, items: [] },
    terminals: [],
    state: 'ready',
    pending: [],
    lastTurnReason: '',
    ...overrides,
  };
}

test('inspector stays collapsed by default and plain multi-turn Q&A never triggers hasContent', () => {
  assert.equal(resolveInspectorOpen(null, false), false);
  assert.equal(resolveInspectorOpen(undefined, false), false);
  assert.equal(resolveInspectorOpen(false, false), false);
  assert.equal(resolveInspectorOpen(true, false), true);
  assert.equal(resolveInspectorOpen(null, true), true);
  assert.equal(resolveInspectorOpen(false, true), true);

  const empty = baseSnapshot();
  assert.equal(inspectorHasContent(empty), false);

  const singleTurn = baseSnapshot({
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: 'Hello', truncated: false, turnId: 't1', subagent: null },
      { kind: 'message', id: 'a1', role: 'agent', text: 'Hi!', truncated: false, turnId: 't1', subagent: null },
      { kind: 'turn', id: 'te1', turnId: 't1', reason: 'end_turn' },
    ],
  });
  assert.equal(inspectorHasContent(singleTurn), false);

  // Plain multi-turn Q&A (2+ / 3+ turns) never sets hasContent or auto-opens the drawer
  const threePlainTurns = baseSnapshot({
    timeline: [
      ...singleTurn.timeline,
      { kind: 'message', id: 'u2', role: 'user', text: 'Second question', truncated: false, turnId: 't2', subagent: null },
      { kind: 'message', id: 'a2', role: 'agent', text: 'Second answer', truncated: false, turnId: 't2', subagent: null },
      { kind: 'turn', id: 'te2', turnId: 't2', reason: 'end_turn' },
      { kind: 'message', id: 'u3', role: 'user', text: 'Third question', truncated: false, turnId: 't3', subagent: null },
      { kind: 'message', id: 'a3', role: 'agent', text: 'Third answer', truncated: false, turnId: 't3', subagent: null },
      { kind: 'turn', id: 'te3', turnId: 't3', reason: 'end_turn' },
    ],
  });
  assert.equal(inspectorHasContent(threePlainTurns), false);
  const plainModel = buildInspectorModel(threePlainTurns, { live: true });
  assert.equal(plainModel.hasContent, false);
  assert.equal(plainModel.counts.turns, 3);

  // v1 plan signals engineering content
  assert.equal(inspectorHasContent(baseSnapshot({
    plan: [{ content: 'Inspect repo', priority: 'high', status: 'in_progress' }],
  })), true);

  // v2 plan signals engineering content
  assert.equal(inspectorHasContent(baseSnapshot({
    plans: [{ id: 'p1', planId: 'plan-1', entries: [], markdown: '1. Step A', turnId: 't1', subagent: null }],
  })), true);

  // Changed file diff signals engineering content
  assert.equal(inspectorHasContent(baseSnapshot({
    timeline: [{
      kind: 'tool',
      id: 'tool1',
      callId: 'c1',
      title: 'Edit foo.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [{
        type: 'diff',
        path: 'src/foo.ts',
        oldText: 'a\n',
        newText: 'b\n',
        truncated: false,
        change: 'modify',
        oldPath: null,
        isBinary: false,
        partial: false,
      }],
      locations: [],
      rawInput: null,
      capabilities: [],
      turnId: 't1',
      subagent: null,
      permission: null,
    }],
  })), true);

  // Subagent signals engineering content
  assert.equal(inspectorHasContent(baseSnapshot({
    timeline: [{
      kind: 'subagent',
      id: 'sub1',
      sessionId: 'child-1',
      parent: null,
      title: 'Researcher',
      description: null,
      state: 'running',
      stopReason: null,
      summary: '',
      cwd: null,
      additionalDirectories: null,
      capabilities: [],
      plan: [],
      config: [],
      usage: null,
      turnId: 't1',
    }],
  })), true);

  // Live background task signals engineering content; ended session does not
  const bgSnap = baseSnapshot({
    state: 'running',
    background: {
      known: true,
      items: [{ kind: 'terminal', id: 'exec-1', title: 'npm test', state: 'running', session: null }],
    },
  });
  assert.equal(inspectorHasContent(bgSnap, { live: true }), true);
  assert.equal(inspectorHasContent(bgSnap, { live: false }), false);
});

test('inspectorSectionToTab and defaultInspectorTab map legacy sections and pick the relevant 2-Tab view', () => {
  assert.equal(inspectorSectionToTab('files'), 'changes');
  assert.equal(inspectorSectionToTab('changes'), 'changes');
  assert.equal(inspectorSectionToTab('plan'), 'activity');
  assert.equal(inspectorSectionToTab('background'), 'activity');
  assert.equal(inspectorSectionToTab('subagents'), 'activity');
  assert.equal(inspectorSectionToTab('turns'), 'activity');
  assert.equal(inspectorSectionToTab('activity'), 'activity');
  assert.equal(inspectorSectionToTab(null), 'activity');

  const emptyModel = buildInspectorModel(baseSnapshot(), { live: true });
  assert.equal(defaultInspectorTab(emptyModel), 'changes');
  assert.equal(defaultInspectorTab(emptyModel, { worktreeFilesCount: 2 }), 'changes');
  assert.equal(defaultInspectorTab(emptyModel, { commentsCount: 1 }), 'changes');

  const planOnlyModel = buildInspectorModel(baseSnapshot({
    plans: [{ id: 'p1', planId: 'plan-1', entries: [], markdown: '1. Plan only', turnId: 't1', subagent: null }],
  }), { live: true });
  assert.equal(defaultInspectorTab(planOnlyModel), 'activity');

  const turnsOnlyModel = buildInspectorModel(baseSnapshot({
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: 'Explain this', truncated: false, turnId: 't1', subagent: null },
    ],
  }), { live: true });
  assert.equal(defaultInspectorTab(turnsOnlyModel), 'activity');
  assert.equal(defaultInspectorTab(turnsOnlyModel, { worktreeFilesCount: 1 }), 'changes');
});

test('extractInspectorPlan handles v1 plan and v2 plans with progress and activePlan selection', () => {
  const v1 = extractInspectorPlan(baseSnapshot({
    plan: [
      { content: 'Step 1', priority: 'high', status: 'completed' },
      { content: 'Step 2', priority: 'medium', status: 'in_progress' },
      { content: 'Step 3', priority: 'low', status: 'pending' },
    ],
  }));
  assert.equal(v1.source, 'v1');
  assert.equal(v1.totalSteps, 3);
  assert.equal(v1.completedSteps, 1);
  assert.equal(v1.progress, 33);
  assert.equal(v1.finished, false);
  assert.equal(v1.activePlan?.currentStep, 'Step 2');
  assert.equal(v1.activePlan?.itemId, null);

  const v2 = extractInspectorPlan(baseSnapshot({
    plans: [
      {
        id: 'plan-item-1',
        planId: 'p1',
        entries: [{ content: 'Done step', priority: 'medium', status: 'completed' }],
        markdown: null,
        turnId: 't1',
        subagent: null,
      },
      {
        id: 'plan-item-2',
        planId: 'p2',
        entries: [
          { content: 'Phase 2a', priority: 'high', status: 'completed' },
          { content: 'Phase 2b', priority: 'high', status: 'in_progress' },
        ],
        markdown: null,
        turnId: 't2',
        subagent: null,
      },
    ],
    // v1 legacy field should be ignored when v2 plans are present
    plan: [{ content: 'Legacy duplicate', priority: 'low', status: 'pending' }],
  }));
  assert.equal(v2.source, 'v2');
  assert.equal(v2.plans.length, 2);
  assert.equal(v2.totalSteps, 3);
  assert.equal(v2.completedSteps, 2);
  assert.equal(v2.progress, 67);
  assert.equal(v2.activePlan?.id, 'plan-item-2');
  assert.equal(v2.activePlan?.itemId, 'plan-item-2');
});

test('extractInspectorBackgroundTasks resolves terminals, tools, subagents, stop targets, and filters finished/dismissed', () => {
  const snapshot = baseSnapshot({
    state: 'running',
    terminals: [
      {
        terminalId: 'exec-live',
        command: 'npm run dev',
        cwd: '/repo',
        output: 'ready',
        truncated: false,
        exitStatus: null,
        released: false,
        subagent: null,
        agentOwned: false,
        cancel: false,
      },
      {
        terminalId: 'exec-agent',
        command: 'cargo watch',
        cwd: '/repo',
        output: 'watching',
        truncated: false,
        exitStatus: null,
        released: false,
        subagent: null,
        agentOwned: true,
        cancel: true,
      },
      {
        terminalId: 'exec-exited',
        command: 'echo hi',
        cwd: '/repo',
        output: 'hi',
        truncated: false,
        exitStatus: { exitCode: 0, signal: null },
        released: false,
        subagent: null,
        agentOwned: false,
        cancel: false,
      },
    ],
    timeline: [
      {
        kind: 'tool',
        id: 'item-tool-1',
        callId: 'call-1',
        title: 'Run dev server',
        toolKind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 'exec-live' }],
        locations: [],
        rawInput: null,
        capabilities: ['cancel'],
        turnId: 't1',
        subagent: null,
        permission: null,
      },
      {
        kind: 'subagent',
        id: 'item-sub-1',
        sessionId: 'sub-session-1',
        parent: null,
        title: 'Code reviewer',
        description: null,
        state: 'running',
        stopReason: null,
        summary: '',
        cwd: null,
        additionalDirectories: null,
        capabilities: ['cancel'],
        plan: [],
        config: [],
        usage: null,
        turnId: 't1',
      },
    ],
    background: {
      known: true,
      items: [
        { kind: 'other', id: 'exec-live', title: '', state: 'running', session: null },
        { kind: 'terminal', id: 'exec-agent', title: '', state: 'running', session: null },
        { kind: 'terminal', id: 'exec-exited', title: 'echo hi', state: 'running', session: null },
        { kind: 'other', id: 'sub-session-1', title: '', state: 'running', session: null },
        { kind: 'tool', id: 'bg-done', title: 'Already done', state: 'completed', session: null },
      ],
    },
  });

  const tasks = extractInspectorBackgroundTasks(snapshot, { live: true });
  assert.equal(tasks.length, 3);

  assert.equal(tasks[0].id, 'exec-live');
  assert.equal(tasks[0].kind, 'terminal');
  assert.equal(tasks[0].title, 'npm run dev');
  assert.equal(tasks[0].timelineItemId, 'item-tool-1');
  assert.deepEqual(tasks[0].stopTarget, { kind: 'killTerminal', terminalId: 'exec-live' });

  assert.equal(tasks[1].id, 'exec-agent');
  assert.deepEqual(tasks[1].stopTarget, {
    kind: 'cancelWorkItem',
    workKind: 'terminal',
    target: 'exec-agent',
    subagent: null,
  });

  assert.equal(tasks[2].id, 'sub-session-1');
  assert.equal(tasks[2].kind, 'session');
  assert.equal(tasks[2].title, 'Code reviewer');
  assert.deepEqual(tasks[2].stopTarget, {
    kind: 'cancelWorkItem',
    workKind: 'session',
    target: 'sub-session-1',
    subagent: null,
  });

  // Dismissed IDs are excluded
  const afterDismiss = extractInspectorBackgroundTasks(snapshot, {
    live: true,
    dismissedBackgroundIds: new Set(['exec-live']),
  });
  assert.deepEqual(afterDismiss.map((t) => t.id), ['exec-agent', 'sub-session-1']);
});

test('extractInspectorSubagents aggregates steps, active tool, changed files, tokens, and JSON summary status', () => {
  const timeline = [
    {
      kind: 'subagent',
      id: 'sub-running',
      sessionId: 'child-run',
      parent: null,
      title: 'Backend worker',
      description: 'Writes SQLite migration',
      state: 'running',
      stopReason: null,
      summary: '',
      cwd: null,
      additionalDirectories: null,
      capabilities: ['cancel'],
      plan: [],
      config: [],
      usage: { used: 4200, size: 128000, cost: null },
      turnId: 't1',
    },
    {
      kind: 'message',
      id: 'sub-thought-1',
      role: 'thought',
      text: 'Checking schema',
      truncated: false,
      turnId: 't1',
      subagent: 'child-run',
    },
    {
      kind: 'tool',
      id: 'sub-tool-1',
      callId: 'sc1',
      title: 'Edit migration.sql',
      toolKind: 'edit',
      status: 'in_progress',
      content: [{
        type: 'diff',
        path: 'src-tauri/migrations/01.sql',
        oldText: null,
        newText: 'CREATE TABLE t(id INT);\n',
        truncated: false,
        change: 'add',
        oldPath: null,
        isBinary: false,
        partial: false,
      }],
      locations: [],
      rawInput: null,
      capabilities: [],
      turnId: 't1',
      subagent: 'child-run',
      permission: null,
    },
    {
      kind: 'subagent',
      id: 'sub-done',
      sessionId: 'child-done',
      parent: null,
      title: 'Verifier',
      description: null,
      state: null,
      stopReason: null,
      summary: JSON.stringify({ status: 'completed', summary: 'All 12 tests passed' }),
      cwd: null,
      additionalDirectories: null,
      capabilities: [],
      plan: [],
      config: [],
      usage: null,
      turnId: 't1',
    },
  ];

  const subagents = extractInspectorSubagents(timeline);
  assert.equal(subagents.length, 2);

  assert.equal(subagents[0].status, 'running');
  assert.equal(subagents[0].stepCount, 2);
  assert.equal(subagents[0].changedFilesCount, 1);
  assert.equal(subagents[0].livePreview, 'Edit migration.sql');
  assert.equal(subagents[0].tokensUsed, 4200);
  assert.equal(subagents[0].canCancel, true);

  assert.equal(subagents[1].status, 'done');
  assert.equal(subagents[1].livePreview, 'All 12 tests passed');
  assert.equal(subagents[1].canCancel, false);
});

test('extractTurnOutline and extractInspectorChangedFiles track per-turn stats, statuses, and active viewport turn', () => {
  const timeline = [
    { kind: 'message', id: 'u1', role: 'user', text: '**Refactor** `Inspector` layout\nMore details here', truncated: false, turnId: 't1', subagent: null },
    {
      kind: 'tool',
      id: 'tool-t1',
      callId: 'c1',
      title: 'Edit a.ts',
      toolKind: 'edit',
      status: 'completed',
      content: [{
        type: 'diff',
        path: 'src/a.ts',
        oldText: 'old\n',
        newText: 'new1\nnew2\n',
        truncated: false,
        change: 'modify',
        oldPath: null,
        isBinary: false,
        partial: false,
      }],
      locations: [],
      rawInput: null,
      capabilities: [],
      turnId: 't1',
      subagent: null,
      permission: null,
    },
    { kind: 'message', id: 'a1', role: 'agent', text: 'Done refactor', truncated: false, turnId: 't1', subagent: null },
    { kind: 'turn', id: 'te1', turnId: 't1', reason: 'end_turn' },
    { kind: 'message', id: 'u2', role: 'user', text: 'Run failing check', truncated: false, turnId: 't2', subagent: null },
    { kind: 'turn', id: 'te2', turnId: 't2', reason: 'failed' },
    { kind: 'message', id: 'u3', role: 'user', text: 'Now fix b.ts', truncated: false, turnId: 't3', subagent: null },
    {
      kind: 'tool',
      id: 'tool-t3',
      callId: 'c3',
      title: 'Edit b.ts',
      toolKind: 'edit',
      status: 'in_progress',
      content: [{
        type: 'diff',
        path: 'src/b.ts',
        oldText: null,
        newText: 'export const b = 1;\n',
        truncated: false,
        change: 'add',
        oldPath: null,
        isBinary: false,
        partial: false,
      }],
      locations: [],
      rawInput: null,
      capabilities: [],
      turnId: 't3',
      subagent: null,
      permission: null,
    },
  ];

  const snapshot = baseSnapshot({ timeline, state: 'running' });
  const turns = extractTurnOutline(snapshot);
  assert.equal(turns.length, 3);

  assert.equal(turns[0].index, 1);
  assert.equal(turns[0].prompt, 'Refactor Inspector layout');
  assert.equal(turns[0].status, 'done');
  assert.equal(turns[0].changedFilesCount, 1);
  assert.equal(turns[0].addedLines, 2);
  assert.equal(turns[0].removedLines, 1);

  assert.equal(turns[1].index, 2);
  assert.equal(turns[1].status, 'failed');
  assert.equal(turns[1].changedFilesCount, 0);

  assert.equal(turns[2].index, 3);
  assert.equal(turns[2].status, 'running');
  assert.equal(turns[2].changedFilesCount, 1);

  // Viewport active item mapping
  assert.equal(resolveActiveTurnItemId(turns, 'tool-t1', null), 'u1');
  assert.equal(resolveActiveTurnItemId(turns, null, 't2'), 'u2');
  assert.equal(resolveActiveTurnItemId(turns, 'tool-t3', null), 'u3');

  // Latest turn slice & distinct file scope
  const latestSlice = latestTurnTimelineSlice(timeline);
  assert.equal(latestSlice.turnId, 't3');
  assert.equal(latestSlice.items.length, 2);

  const filesSection = extractInspectorChangedFiles(timeline);
  assert.equal(filesSection.all.length, 2);
  assert.equal(filesSection.currentTurn.length, 1);
  assert.equal(filesSection.currentTurn[0].path, 'src/b.ts');
  assert.equal(filesSection.hasDistinctTurnScope, true);

  const model = buildInspectorModel(snapshot, { live: true });
  assert.equal(model.hasContent, true);
  assert.equal(model.counts.turns, 3);
  assert.equal(model.counts.files, 2);
});

test('resolveInspectorDiffFiles live-updates current turn and segment files, using fallback only when segment has no live match', () => {
  const mkTool = (id, turnId, path, subagent = null) => ({
    kind: 'tool',
    id,
    callId: id,
    title: `Edit ${path}`,
    toolKind: 'edit',
    status: 'completed',
    content: [{
      type: 'diff',
      path,
      oldText: 'a\n',
      newText: 'b\n',
      truncated: false,
      change: 'modify',
      oldPath: null,
      isBinary: false,
      partial: false,
    }],
    locations: [],
    rawInput: null,
    capabilities: [],
    turnId,
    subagent,
    permission: null,
  });

  const turn1 = [
    { kind: 'message', id: 'u1', role: 'user', text: 'Turn 1', truncated: false, turnId: 't1', subagent: null },
    mkTool('tool-1', 't1', 'src/t1.ts'),
    { kind: 'turn', id: 'te1', turnId: 't1', reason: 'end_turn' },
  ];
  const turn2Initial = [
    { kind: 'message', id: 'u2', role: 'user', text: 'Turn 2', truncated: false, turnId: 't2', subagent: null },
    mkTool('tool-2a', 't2', 'src/t2a.ts'),
  ];

  // Live turn grows with a second changed file while Diff mode stays open in 'turn' scope
  const snapAfterGrow = baseSnapshot({
    state: 'running',
    timeline: [...turn1, ...turn2Initial, mkTool('tool-2b', 't2', 'src/t2b.ts')],
  });
  const filesAfterGrow = extractInspectorChangedFiles(snapAfterGrow.timeline);

  // Without segmentId, turn scope always reflects live currentTurn files (ignoring stale files snapshot)
  const liveTurn = resolveInspectorDiffFiles(snapAfterGrow, filesAfterGrow, {
    scope: 'turn',
    segmentId: null,
    files: [filesAfterGrow.currentTurn[0]],
  });
  assert.deepEqual(liveTurn.map((f) => f.path), ['src/t2a.ts', 'src/t2b.ts']);

  // With matching segmentId (process segment keyed as 'process:<firstItemId>'), live-resolves the segment
  const liveSegment = resolveInspectorDiffFiles(snapAfterGrow, filesAfterGrow, {
    scope: 'turn',
    segmentId: 'process:tool-2a',
    files: [filesAfterGrow.currentTurn[0]],
  });
  assert.deepEqual(liveSegment.map((f) => f.path), ['src/t2a.ts', 'src/t2b.ts']);

  // With a non-existent segmentId, uses explicit fallback files
  const fallbackOnly = resolveInspectorDiffFiles(snapAfterGrow, filesAfterGrow, {
    scope: 'turn',
    segmentId: 'missing-segment',
    files: [filesAfterGrow.all[0]],
  });
  assert.deepEqual(fallbackOnly.map((f) => f.path), ['src/t1.ts']);

  // All scope always returns full live session files
  const allLive = resolveInspectorDiffFiles(snapAfterGrow, filesAfterGrow, {
    scope: 'all',
    segmentId: 'missing-segment',
    files: [filesAfterGrow.all[0]],
  });
  assert.deepEqual(allLive.map((f) => f.path), ['src/t1.ts', 'src/t2a.ts', 'src/t2b.ts']);
});

test('width helpers smoothly widen from overview to diff and clamp within container bounds', () => {
  assert.equal(defaultInspectorWidth('overview', 1360), INSPECTOR_OVERVIEW_DEFAULT_WIDTH);
  const diffDefault = defaultInspectorWidth('diff', 1360);
  assert.ok(diffDefault >= 520, `expected diff default >= 520, got ${diffDefault}`);
  assert.ok(diffDefault <= Math.round(1360 * 0.68));

  assert.equal(clampInspectorWidth(100, 'overview', 1360), INSPECTOR_OVERVIEW_MIN_WIDTH);
  assert.equal(clampInspectorWidth(999, 'overview', 1360), 440);
  assert.equal(clampInspectorWidth(200, 'diff', 1360), INSPECTOR_DIFF_MIN_WIDTH);
  assert.equal(clampInspectorWidth(2000, 'diff', 1200), Math.round(1200 * 0.68));
});

test('shouldClearStaleDiff purges zombie diffState when files empty while preserving initial worktree load', () => {
  assert.equal(shouldClearStaleDiff({
    hasDiff: false,
    scope: 'worktree',
    resolvedFilesCount: 0,
    worktreeLoading: false,
    worktreeLoaded: true,
  }), false);

  // Active diff with remaining files stays open
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'worktree',
    resolvedFilesCount: 1,
    worktreeLoading: false,
    worktreeLoaded: true,
  }), false);

  // Initial worktree fetch still in flight should not prematurely close diff
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'worktree',
    resolvedFilesCount: 0,
    worktreeLoading: true,
    worktreeLoaded: false,
  }), false);

  // After reverting last file or refreshing a clean/unavailable worktree, stale diffState must clear
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'worktree',
    resolvedFilesCount: 0,
    worktreeLoading: false,
    worktreeLoaded: true,
  }), true);
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'worktree',
    resolvedFilesCount: 0,
    worktreeLoading: true,
    worktreeLoaded: true,
  }), true);

  // Empty all/turn diff scopes always clear
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'all',
    resolvedFilesCount: 0,
    worktreeLoading: false,
    worktreeLoaded: false,
  }), true);
  assert.equal(shouldClearStaleDiff({
    hasDiff: true,
    scope: 'turn',
    resolvedFilesCount: 0,
    worktreeLoading: false,
    worktreeLoaded: false,
  }), true);
});

test('T3 component contracts: default-collapsed inspector, 2-Tab drawer, focused Diff overlay, zombie diff cleanup, focus restore, and synced ask-dock cap', () => {
  const root = new URL('../../', import.meta.url);
  const convTsx = readFileSync(new URL('src/features/sessions/AcpConversation.tsx', root), 'utf8');
  const convCss = readFileSync(new URL('src/features/sessions/AcpConversation.module.css', root), 'utf8');
  const inspectorTsx = readFileSync(new URL('src/features/sessions/acp/AcpInspector.tsx', root), 'utf8');
  const inspectorCss = readFileSync(new URL('src/features/sessions/acp/AcpInspector.module.css', root), 'utf8');
  const diffDrawerTsx = readFileSync(new URL('src/features/sessions/acp/AcpDiffDrawer.tsx', root), 'utf8');

  // Default-collapsed right-hand drawer aligned strictly with inspectorShowingDiff (never auto-pops or leaks zombie diffState)
  assert.match(convTsx, /worktreeChanges\?\.available\s*&&\s*worktreeChanges\.files\.length\s*>\s*0/);
  assert.match(convTsx, /resolveInspectorOpen\(explicitInspectorPref,\s*inspectorShowingDiff\)/);
  assert.match(convTsx, /data-diff-open=\{inspectorShowingDiff\s*\?\s*''\s*:\s*undefined\}/);
  assert.doesNotMatch(convTsx, /!inSplit\s*&&\s*!narrowBody\s*&&\s*hasInspectorContent/);

  // Cross-task alignment with T2: expanded Action Dock max-height synced to min(40%, 340px)
  assert.match(convCss, /\.acpMain\s*>\s*\[data-acp-ask-dock='expanded'\][\s\S]*?max-height:\s*min\(40%,\s*340px\);/);

  // 2-Tab segmented Inspector drawer, focused Diff overlay, stale diff cleanup, and pre-drawer opener focus capture
  assert.match(inspectorTsx, /data-acp-inspector-tab="changes"/);
  assert.match(inspectorTsx, /data-acp-inspector-tab="activity"/);
  assert.match(inspectorTsx, /data-acp-diff-overlay-frame=/);
  assert.match(inspectorTsx, /data-diff-overlay=\{inDiffMode\s*\|\|\s*undefined\}/);
  assert.match(inspectorTsx, /shouldClearStaleDiff\([\s\S]*?updateDiff\(null\)/);
  assert.match(inspectorTsx, /useLayoutEffect\(\(\)\s*=>\s*\{[\s\S]*?diffOpenerRef\.current\s*=\s*active;/);
  assert.match(inspectorCss, /\.inspector\[data-mode='diff'\][\s\S]*?position:\s*absolute;/);
  assert.match(inspectorCss, /@container\s+acp-inspector\s*\(max-width:\s*680px\)/);

  // Escape in focused Diff overlay triggers lossless close instead of forcing overview drawer open
  assert.match(diffDrawerTsx, /if\s*\(event\.key\s*===\s*'Escape'\)[\s\S]*?onClose\(\);/);
});
