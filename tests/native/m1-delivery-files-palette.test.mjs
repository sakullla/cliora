import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  extractLatestAgentEditedPath,
  initialFollowModeState,
  pauseFollowMode,
  reduceFollowOnAgentEdit,
  resumeFollowMode,
} from '../../src/features/sessions/acp/followModeModel.ts';
import {
  filterWorkbenchPaletteItems,
  formatLineReference,
  parseAgentCommitReply,
  scoreWorkbenchPaletteItem,
  shouldOpenWorkbenchPalette,
  splitRunsByLine,
} from '../../src/features/sessions/acp/m1Models.ts';

function diffTool(id, path, newText = 'updated\n') {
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
      oldText: 'old\n',
      newText,
      truncated: false,
      change: 'modify',
      oldPath: null,
      isBinary: false,
      partial: false,
    }],
    locations: [{ path, line: 1 }],
    rawInput: null,
    capabilities: [],
    turnId: 't1',
    subagent: null,
    permission: null,
  };
}

test('R4 Follow Mode auto-tracks a.ts -> b.ts, yields on manual switch, queues c.ts, and resumes cleanly', () => {
  let state = initialFollowModeState(true);

  const editA = extractLatestAgentEditedPath([diffTool('t1', 'src/a.ts')]);
  assert.equal(editA?.path, 'src/a.ts');
  const step1 = reduceFollowOnAgentEdit(state, editA);
  state = step1.state;
  assert.equal(step1.autoSwitchTo, 'src/a.ts');

  const editB = extractLatestAgentEditedPath([diffTool('t1', 'src/a.ts'), diffTool('t2', 'src/b.ts')]);
  const step2 = reduceFollowOnAgentEdit(state, editB);
  state = step2.state;
  assert.equal(step2.autoSwitchTo, 'src/b.ts');

  // User manually switches back to a.ts -> Follow Mode pauses.
  state = pauseFollowMode(state);
  assert.equal(state.paused, true);

  // Agent edits c.ts -> Follow Mode MUST NOT steal focus, only record pendingLatestPath.
  const editC = extractLatestAgentEditedPath([
    diffTool('t1', 'src/a.ts'),
    diffTool('t2', 'src/b.ts'),
    diffTool('t3', 'src/c.ts'),
  ]);
  const step3 = reduceFollowOnAgentEdit(state, editC);
  state = step3.state;
  assert.equal(step3.autoSwitchTo, null);
  assert.equal(state.paused, true);
  assert.equal(state.pendingLatestPath, 'src/c.ts');

  // User clicks "Resume follow" -> jumps straight to c.ts and clears paused state.
  const resumed = resumeFollowMode(state, editC);
  assert.equal(resumed.jumpTo, 'src/c.ts');
  assert.equal(resumed.state.paused, false);
  assert.equal(resumed.state.pendingLatestPath, null);
});

test('R3 formatLineReference and splitRunsByLine format single/range references and syntax lines accurately', () => {
  assert.equal(formatLineReference('src/app.ts', 12), '@src/app.ts:L12');
  assert.equal(formatLineReference('src/app.ts', 12, 25), '@src/app.ts:L12-L25');
  assert.equal(formatLineReference('src\\nested\\file.rs', 25, 12), '@src/nested/file.rs:L12-L25');
  assert.equal(formatLineReference('/leading/slash.ts', 1, 1), '@leading/slash.ts:L1');

  const lines = splitRunsByLine([
    { text: 'const a = 1;\nconst ', className: 'tok-keyword' },
    { text: 'b = 2;\n', className: 'tok-variableName' },
    { text: 'return a + b;', className: 'tok-keyword' },
  ]);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], [{ text: 'const a = 1;', className: 'tok-keyword' }]);
  assert.deepEqual(lines[1], [
    { text: 'const ', className: 'tok-keyword' },
    { text: 'b = 2;', className: 'tok-variableName' },
  ]);
  assert.deepEqual(lines[2], [{ text: 'return a + b;', className: 'tok-keyword' }]);
});

test('R1 parseAgentCommitReply extracts title and body from plain or fenced assistant replies', () => {
  const fenced = '```text\nfeat(git): add safe worktree merge\n\n- Abort cleanly on conflict\n- Offer agent handoff\n```';
  const parsed = parseAgentCommitReply(fenced);
  assert.deepEqual(parsed, {
    title: 'feat(git): add safe worktree merge',
    body: '- Abort cleanly on conflict\n- Offer agent handoff',
  });
  assert.equal(parseAgentCommitReply('   \n  '), null);
});

test('R4 shouldOpenWorkbenchPalette respects macOS Cmd+K, Win/Linux PTY Ctrl+K boundary, and open modals', () => {
  const baseEvent = { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false };

  // macOS Cmd+K works even when terminal focused (readline uses Ctrl+K on macOS)
  assert.equal(shouldOpenWorkbenchPalette({ ...baseEvent, metaKey: true }, { mac: true, terminalFocused: true, modalOpen: false }), true);
  // Blocked when a modal dialog is already open
  assert.equal(shouldOpenWorkbenchPalette({ ...baseEvent, metaKey: true }, { mac: true, terminalFocused: false, modalOpen: true }), false);

  // Win/Linux: Ctrl+K opens outside PTY terminal
  assert.equal(shouldOpenWorkbenchPalette({ ...baseEvent, ctrlKey: true }, { mac: false, terminalFocused: false, modalOpen: false }), true);
  // Win/Linux: bare Ctrl+K yields to focused PTY terminal, while Ctrl+Shift+K opens palette
  assert.equal(shouldOpenWorkbenchPalette({ ...baseEvent, ctrlKey: true }, { mac: false, terminalFocused: true, modalOpen: false }), false);
  assert.equal(shouldOpenWorkbenchPalette({ ...baseEvent, ctrlKey: true, shiftKey: true }, { mac: false, terminalFocused: true, modalOpen: false }), true);
});

test('R4 WorkbenchCommandPalette fuzzy matching ranks cross-host sessions, projects, and actions cleanly', () => {
  const items = [
    { id: 's1', category: 'sessions', label: 'Fix auth token refresh', subtitle: '/srv/app', hostLabel: 'prod-ssh', keywords: 'ssh claude' },
    { id: 's2', category: 'sessions', label: 'Refactor UI layout', subtitle: '/home/dev/cliora', hostLabel: 'Local', keywords: 'codex' },
    { id: 'a1', category: 'actions', label: 'Toggle Inspector Follow Mode', keywords: 'follow track' },
    { id: 'p1', category: 'projects', label: 'Cliora Desktop', subtitle: '/srv/project/cliora', hostLabel: 'Local' },
  ];

  const sshMatches = filterWorkbenchPaletteItems(items, 'prod auth', 'all');
  assert.equal(sshMatches[0]?.id, 's1');

  const fuzzyMatches = filterWorkbenchPaletteItems(items, 'tifm', 'all');
  assert.equal(fuzzyMatches[0]?.id, 'a1');

  const scopedProjects = filterWorkbenchPaletteItems(items, '', 'projects');
  assert.deepEqual(scopedProjects.map((i) => i.id), ['p1']);

  assert.ok(scoreWorkbenchPaletteItem(items[0], 'fix auth') > scoreWorkbenchPaletteItem(items[0], 'fatr'));
});

test('M1 zh/en sessions i18n keys stay completely synchronized', () => {
  const zh = readFileSync('src/i18n/locales/zh/sessions.ts', 'utf8');
  const en = readFileSync('src/i18n/locales/en/sessions.ts', 'utf8');
  const keysOf = (src) => new Set([...src.matchAll(/^\s+([a-zA-Z0-9_]+):/gm)].map((m) => m[1]));
  const zhKeys = keysOf(zh);
  const enKeys = keysOf(en);
  const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k));
  const missingInZh = [...enKeys].filter((k) => !zhKeys.has(k));
  assert.deepEqual(missingInEn, []);
  assert.deepEqual(missingInZh, []);
});

test('companion terminals stay with their owner session and compare cleanup always leaves its busy state', () => {
  // CompanionTerminalDrawer: owner-bound cache without cross-session useEffect pollution
  const companionSrc = readFileSync('src/features/sessions/CompanionTerminalDrawer.tsx', 'utf8');
  assert.doesNotMatch(companionSrc, /companionSessionCache\.set\(ownerSessionId,\s*\{\s*terminals,\s*activeId\s*\}\)/);
  assert.match(companionSrc, /displayedOwnerRef\.current !== activeOwnerRef\.current/);

  // CompareSummaryDrawer: single-candidate retry and cleanup state always reset cleanly
  const compareDrawerSrc = readFileSync('src/features/sessions/compare/CompareSummaryDrawer.tsx', 'utf8');
  assert.match(compareDrawerSrc, /async function handleRetrySingleCleanup[\s\S]*?finally\s*\{\s*setRetryingCandidateId\(null\);\s*\}/);
  assert.match(compareDrawerSrc, /async function runCleanupTargets[\s\S]*?finally\s*\{\s*setCleaning\(false\);\s*setRetryingCandidateId\(null\);\s*\}/);
});
