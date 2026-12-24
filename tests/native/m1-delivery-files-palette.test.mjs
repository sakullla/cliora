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

test('R1/R2/R3/R13 workbench contracts: single-track Cmd+K, single-source theme, smartphone icon, high-contrast tokens, and panel mutual exclusion', () => {
  const appSrc = readFileSync('src/App.tsx', 'utf8');
  assert.match(appSrc, /shouldOpenWorkbenchPalette/);
  assert.match(appSrc, /onRegisterPaletteCommands=\{registerWorkbenchPaletteCommands\}/);
  assert.match(appSrc, /const registerWorkbenchPaletteCommands = useCallback\([\s\S]*?prev\.length === 0 && items\.length === 0/);
  assert.match(appSrc, /theme=\{bootstrap\.preferences\.theme\}/);
  assert.match(appSrc, /const handleThemeChange = useCallback\(\(next: Theme\) => \{[\s\S]*?updateThemeRef\.current\(next\)/);
  assert.match(appSrc, /onThemeChange=\{handleThemeChange\}/);
  assert.match(appSrc, /const changeRemoteTarget = useCallback\(/);
  assert.match(appSrc, /onOpenHome=\{openHomePage\}/);
  assert.match(appSrc, /onOpenRecords=\{openRecordsPage\}/);
  assert.match(appSrc, /onOpenLibrary=\{openLibraryPage\}/);
  assert.match(appSrc, /mobile:\s*'smartphone'/);
  assert.match(appSrc, /<Icon name="smartphone" size=\{14\} \/>/);
  assert.match(appSrc, /onOpenConnections=\{\(toolId\) => \{ if \(toolId\) openTool\(toolId\); else void go\('connections'\); \}\}/);
  assert.match(appSrc, /<RecentSessions[^>]*remoteTargetId=\{remoteTargetId\}/);

  const wbSrc = readFileSync('src/features/sessions/SessionWorkbench.tsx', 'utf8');
  assert.doesNotMatch(wbSrc, /<WorkbenchCommandPalette\b/);
  assert.doesNotMatch(wbSrc, /document\.documentElement\.dataset\.theme\s*=(?!=)/);
  for (const preset of ['1', '2h', '2v', '3c', '3m', '4g', '4c']) {
    assert.match(wbSrc, new RegExp(`topology:\\s*'${preset}'`), `grid preset ${preset} must be registered in unified palette`);
  }
  assert.match(wbSrc, /id:\s*'action:open-steps'/);
  assert.match(wbSrc, /const nextCompact = width <= 720;/);
  assert.match(wbSrc, /const EMPTY_COMMAND_ITEMS:\s*CommandItem\[\]\s*=\s*\[\];/);
  assert.match(wbSrc, /if \(!active \|\| !paletteOpen\) return EMPTY_COMMAND_ITEMS;/);
  assert.match(wbSrc, /onThemeChangeRef\.current\?\.\(/);
  assert.match(wbSrc, /onRegisterPaletteCommandsRef\.current\?\.\(workbenchCommandItems\);/);

  const menuSrc = readFileSync('src/features/sessions/workbenchMenuModel.ts', 'utf8');
  assert.match(menuSrc, /id:\s*'mobile-handoff'[\s\S]*?icon:\s*'smartphone'/);
  assert.match(menuSrc, /id:\s*'continue-on-mobile'[\s\S]*?icon:\s*'smartphone'/);

  const inboxCss = readFileSync('src/features/sessions/GlobalInboxPopover.module.css', 'utf8');
  assert.match(inboxCss, /\.badge\[data-urgent\]\s*\{[^}]*color:\s*var\(--on-warning\);/);

  const inspectorCss = readFileSync('src/features/sessions/acp/AcpInspector.module.css', 'utf8');
  assert.match(inspectorCss, /\.followResumeBtn\s*\{[^}]*color:\s*var\(--on-accent\);/);
  assert.match(inspectorCss, /\.viewTabs\s*\{[^}]*width:\s*100%;/);
  assert.doesNotMatch(inspectorCss, /--text-soft|--radius-md/);

  const inspectorSrc = readFileSync('src/features/sessions/acp/AcpInspector.tsx', 'utf8');
  assert.match(inspectorSrc, /sessions\.acpChangesTab/);
  assert.match(inspectorSrc, /sessions\.acpInspectorStepsTab/);
  assert.match(inspectorSrc, /className=\{styles\.viewTabs\}/);

  const gridSrc = readFileSync('src/features/sessions/grid/WorkbenchGrid.tsx', 'utf8');
  assert.match(gridSrc, /createPortal\(/);

  const launcherSrc = readFileSync('src/features/sessions/WorkbenchLauncher.tsx', 'utf8');
  assert.match(launcherSrc, /data-launcher-compare-toggle=/);
  assert.match(launcherSrc, /canSubmitCompare/);

  const handoffSrc = readFileSync('src/features/sessions/TaskCenter.tsx', 'utf8');
  assert.match(handoffSrc, /data-handoff-select-all=/);
  assert.match(handoffSrc, /data-handoff-clear=/);

  // CompanionTerminalDrawer: owner-bound cache without cross-session useEffect pollution
  const companionSrc = readFileSync('src/features/sessions/CompanionTerminalDrawer.tsx', 'utf8');
  assert.doesNotMatch(companionSrc, /companionSessionCache\.set\(ownerSessionId,\s*\{\s*terminals,\s*activeId\s*\}\)/);
  assert.match(companionSrc, /type OwnedTerminalState\s*=\s*\{[\s\S]*?ownerId:\s*string;/);
  assert.match(companionSrc, /function writeCompanionCache\(/);
  assert.match(companionSrc, /displayedOwnerRef\.current !== activeOwnerRef\.current/);

  // CompareSummaryDrawer: single-candidate retry and cleanup state always reset cleanly
  const compareDrawerSrc = readFileSync('src/features/sessions/compare/CompareSummaryDrawer.tsx', 'utf8');
  assert.match(compareDrawerSrc, /async function handleRetrySingleCleanup[\s\S]*?finally\s*\{\s*setRetryingCandidateId\(null\);\s*\}/);
  assert.match(compareDrawerSrc, /async function runCleanupTargets[\s\S]*?finally\s*\{\s*setCleaning\(false\);\s*setRetryingCandidateId\(null\);\s*\}/);

  // Remaining --accent-soft text contrast rules use --accent-ink
  const wbCss = readFileSync('src/features/sessions/SessionWorkbench.module.css', 'utf8');
  assert.match(wbCss, /\.inspectorToggleBadge\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent-ink\);/);
  assert.match(wbCss, /\.narrowSwitcherBtn\[aria-expanded='true'\]\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent-ink\);/);
  assert.match(wbCss, /\.stageChangesBtn\[data-active='true'\],\s*\.inspectorToggle\[data-active='true'\]\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent-ink\);/);

  const launcherCss = readFileSync('src/features/sessions/WorkbenchLauncher.module.css', 'utf8');
  assert.match(launcherCss, /\.advancedTrigger\[aria-expanded='true'\]\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent-ink\);/);
  // The launcher base dropdown moved to the shared GitRefSelect, whose rows live in FilterSelect's portalled
  // panel: the accent-soft/accent-ink pairing is asserted where it is now written, and the hand-written combo is gone.
  const gitRefCss = readFileSync('src/features/sessions/GitRefSelect.module.css', 'utf8');
  assert.match(gitRefCss, /\.panel \[role='option'\]\[aria-selected='true'\]\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent-ink\);/);
  assert.doesNotMatch(launcherCss, /baseCombo/);

  const composerCss = readFileSync('src/features/sessions/acp/acpComposer.module.css', 'utf8');
  assert.match(composerCss, /\.contextRingAction\[data-variant='primary'\]\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent-ink\);/);
  assert.match(composerCss, /\.settingPill\[data-active='true'\]\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent-ink\);/);
});
