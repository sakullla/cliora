import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addPaneToGrid,
  closePaneFromGrid,
  cycleSwapGridPane,
  focusAdjacentPane,
  openSessionsInGrid,
  paneGridPlacement,
  pruneGridSessions,
  remapGridSessionIds,
  resolveEffectiveGrid,
  setGridTopology,
  DEFAULT_GRID_STATE,
} from '../../src/features/sessions/grid/workbenchGridModel.ts';
import {
  formatSideChatFirstPrompt,
  planSideChatLaunch,
} from '../../src/features/sessions/acp/sideChatModel.ts';
import {
  buildCompareGroupTitle,
  compareGridTopology,
  computeCandidateMetrics,
  evaluateCompareEligibility,
  markCompareCandidateAdopted,
  markCompareCandidatesCleaned,
  planRejectedWorktreeCleanup,
  remapCompareGroupSessionIds,
  validateCompareLaunch,
} from '../../src/features/sessions/compare/compareGroupModel.ts';

// ── R10: Flexible 2–4 Pane Grid Layout ──────────────────────────────────────

test('R10 grid supports 1, 2h, 2v, 3c, 3m, 4g, and 4c placements and transitions', () => {
  const sessions = ['s1', 's2', 's3', 's4'];
  const g2v = setGridTopology(DEFAULT_GRID_STATE, '2v', 's1', sessions);
  assert.equal(g2v.topology, '2v');
  assert.deepEqual(g2v.panes, ['s1', 's2']);
  assert.deepEqual(paneGridPlacement('2v', 0), { gridColumn: 1, gridRow: 1 });
  assert.deepEqual(paneGridPlacement('2v', 1), { gridColumn: 1, gridRow: 2 });

  const g3m = setGridTopology(g2v, '3m', 's1', sessions);
  assert.deepEqual(g3m.panes, ['s1', 's2', 's3']);
  assert.deepEqual(paneGridPlacement('3m', 0), { gridColumn: 1, gridRow: '1 / span 2' });
  assert.deepEqual(paneGridPlacement('3m', 1), { gridColumn: 2, gridRow: 1 });
  assert.deepEqual(paneGridPlacement('3m', 2), { gridColumn: 2, gridRow: 2 });

  const g4g = setGridTopology(g3m, '4g', 's1', sessions);
  assert.deepEqual(g4g.panes, ['s1', 's2', 's3', 's4']);
  assert.deepEqual(paneGridPlacement('4g', 3), { gridColumn: 2, gridRow: 2 });

  const swapped = cycleSwapGridPane(g4g, 0);
  assert.deepEqual(swapped.panes, ['s2', 's1', 's3', 's4']);

  const added = addPaneToGrid(g2v, 's3', 's1');
  assert.equal(added.topology, '3m');
  assert.deepEqual(added.panes, ['s1', 's2', 's3']);

  const closed = closePaneFromGrid(g4g, 's2', 's2');
  assert.equal(closed.state.topology, '3m');
  assert.deepEqual(closed.state.panes, ['s1', 's3', 's4']);
  assert.equal(closed.nextFocusedId, 's3');
});

test('R10 grid collapses gracefully to 1-pane at 720px narrow width and auto-restores when widened', () => {
  const sessions = ['acp-1', 'pty-2', 'acp-3', 'pty-4'];
  const saved = openSessionsInGrid(sessions, '4c');
  assert.equal(saved.topology, '4c');

  // Wide desktop (1440px): full 4 columns rendered.
  const wide = resolveEffectiveGrid(saved, { stageWidth: 1440, focusedSessionId: 'acp-3', availableSessionIds: sessions });
  assert.equal(wide.effectiveTopology, '4c');
  assert.equal(wide.collapsedByWidth, false);
  assert.equal(wide.adaptedByWidth, false);
  assert.deepEqual(wide.visiblePanes, sessions);

  // Medium desktop (1080px): adapts 4c -> 4g (2x2) without mutating requested topology.
  const medium = resolveEffectiveGrid(saved, { stageWidth: 1080, focusedSessionId: 'acp-3', availableSessionIds: sessions });
  assert.equal(medium.effectiveTopology, '4g');
  assert.equal(medium.requestedTopology, '4c');
  assert.equal(medium.adaptedByWidth, true);
  assert.equal(medium.collapsedByWidth, false);

  // Narrow desktop (720px): collapses to 1-pane showing the focused session while preserving saved state.
  const narrow = resolveEffectiveGrid(saved, { stageWidth: 720, focusedSessionId: 'acp-3', availableSessionIds: sessions });
  assert.equal(narrow.effectiveTopology, '1');
  assert.equal(narrow.requestedTopology, '4c');
  assert.equal(narrow.collapsedByWidth, true);
  assert.equal(narrow.multiPane, false);
  assert.deepEqual(narrow.visiblePanes, ['acp-3']);

  // Widening back to 1440px automatically restores the exact 4-column grid.
  const restored = resolveEffectiveGrid(saved, { stageWidth: 1440, focusedSessionId: 'acp-3', availableSessionIds: sessions });
  assert.equal(restored.effectiveTopology, '4c');
  assert.equal(restored.collapsedByWidth, false);
  assert.deepEqual(restored.visiblePanes, sessions);
});

test('R10 grid keyboard navigation, pruning, and workbench_restore session remapping', () => {
  const panes = ['p1', 'p2', 'p3', 'p4'];
  assert.equal(focusAdjacentPane(panes, 'p1', 'right', '4g'), 'p2');
  assert.equal(focusAdjacentPane(panes, 'p1', 'down', '4g'), 'p3');
  assert.equal(focusAdjacentPane(panes, 'p4', 'up', '4g'), 'p2');
  assert.equal(focusAdjacentPane(panes, 'p4', 'left', '4g'), 'p3');
  assert.equal(focusAdjacentPane(panes, 'p4', 'next', '4g'), 'p1');
  assert.equal(focusAdjacentPane(['m', 't', 'b'], 'm', 'right', '3m'), 't');
  assert.equal(focusAdjacentPane(['m', 't', 'b'], 't', 'down', '3m'), 'b');
  assert.equal(focusAdjacentPane(['m', 't', 'b'], 'b', 'left', '3m'), 'm');

  const grid = openSessionsInGrid(panes, '4g');
  const remapped = remapGridSessionIds(grid, { p1: 'live-1', p3: 'live-3' });
  assert.deepEqual(remapped.panes, ['live-1', 'p2', 'live-3', 'p4']);

  const pruned = pruneGridSessions(remapped, new Set(['live-1', 'p4']));
  assert.equal(pruned.topology, '2h');
  assert.deepEqual(pruned.panes, ['live-1', 'p4']);
});

// ── R12: Side-chat (Fork vs Fallback) ───────────────────────────────────────

test('R12 Side-chat uses native session/fork when declared and falls back cleanly with summary seed when unsupported', () => {
  const baseSnapshot = {
    directory: '/srv/repo',
    nativeSessionId: 'native-42',
    info: { title: 'Refactor grid', updatedAt: null, usage: null },
    timeline: [
      { kind: 'message', id: 'm1', role: 'user', text: 'Explain the layout bug', truncated: false, turnId: 't1', subagent: null, protocolBound: true },
      { kind: 'message', id: 'm2', role: 'agent', text: 'The grid collapsed without restoring.', truncated: false, turnId: 't1', subagent: null },
    ],
  };

  // Native fork declared -> mode: 'fork', protocol-bound anchor preserved, no fallback seed.
  const forkPlan = planSideChatLaunch(
    {
      ...baseSnapshot,
      agent: { sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true } },
    },
    { messageId: 'm1', snippet: 'The grid collapsed', snippetLabel: 'Reply' },
  );
  assert.equal(forkPlan.mode, 'fork');
  assert.equal(forkPlan.usesNativeFork, true);
  assert.equal(forkPlan.anchorMessageId, 'm1');
  assert.equal(forkPlan.fallbackSeed, null);
  assert.match(formatSideChatFirstPrompt(forkPlan, 'Why did it happen?'), /Why did it happen\?/);

  // Native fork NOT declared -> mode: 'fallback', anchorMessageId null, seeded with summary + snippet.
  const fallbackPlan = planSideChatLaunch(
    {
      ...baseSnapshot,
      agent: { sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: false } },
    },
    { messageId: 'm1', snippet: 'Error: EACCES on /tmp/foo', snippetLabel: 'bash' },
  );
  assert.equal(fallbackPlan.mode, 'fallback');
  assert.equal(fallbackPlan.usesNativeFork, false);
  assert.equal(fallbackPlan.anchorMessageId, null);
  assert.ok(fallbackPlan.fallbackSeed?.includes('Error: EACCES on /tmp/foo'));
  const firstPrompt = formatSideChatFirstPrompt(fallbackPlan, 'Is this safe to ignore?');
  assert.match(firstPrompt, /Context from main session/);
  assert.match(firstPrompt, /Is this safe to ignore\?/);
});

// ── R13: Multi-Agent Parallel Worktree Compare ──────────────────────────────

test('R13 Compare eligibility, launch validation, metrics, adoption, and safe rejected Worktree cleanup', () => {
  assert.deepEqual(
    evaluateCompareEligibility({ isRemote: true, isGitRepo: true, baseAvailable: true, availableToolCount: 2 }),
    { allowed: false, reason: 'remote_target' },
  );
  assert.deepEqual(
    evaluateCompareEligibility({ isRemote: false, isGitRepo: false, baseAvailable: false, availableToolCount: 2 }),
    { allowed: false, reason: 'not_git_repo' },
  );
  assert.deepEqual(
    evaluateCompareEligibility({ isRemote: false, isGitRepo: true, baseAvailable: true, availableToolCount: 2 }),
    { allowed: true },
  );

  assert.equal(validateCompareLaunch('', []).valid, false);
  assert.equal(validateCompareLaunch('Fix auth', [{ id: 'a', toolId: 'claude_code', label: 'A', mode: 'normal', interaction: 'acp' }]).valid, false);
  assert.equal(
    validateCompareLaunch('Fix auth', [
      { id: 'a', toolId: 'claude_code', label: 'A', mode: 'normal', interaction: 'acp' },
      { id: 'b', toolId: 'codex', label: 'B', mode: 'normal', interaction: 'acp' },
    ]).valid,
    true,
  );

  assert.equal(compareGridTopology(2), '2h');
  assert.equal(compareGridTopology(3), '3c');
  assert.equal(compareGridTopology(4), '4g');
  assert.equal(buildCompareGroupTitle('Implement dark mode\nwith tests'), 'Implement dark mode');

  const group = {
    id: 'cmp-1',
    title: 'Implement dark mode',
    prompt: 'Implement dark mode',
    repositoryRoot: '/srv/repo',
    baseRef: 'origin/main',
    baseCommit: 'abc123',
    createdAt: 1000,
    adoptedCandidateId: null,
    candidates: [
      { id: 'c1', label: 'Claude #A', toolId: 'claude_code', mode: 'normal', interaction: 'acp', sessionId: 's1', worktreePath: '/srv/wt-a', branch: 'cliora/a', launchError: null, startedAt: 1000, finishedAt: 4000 },
      { id: 'c2', label: 'Codex #B', toolId: 'codex', mode: 'normal', interaction: 'acp', sessionId: 's2', worktreePath: '/srv/wt-b', branch: 'cliora/b', launchError: null, startedAt: 1000, finishedAt: 6000 },
      { id: 'c3', label: 'OpenCode #C', toolId: 'open_code', mode: 'normal', interaction: 'acp', sessionId: 's3', worktreePath: '/srv/wt-c', branch: 'cliora/c', launchError: null, startedAt: 1000, finishedAt: 5000 },
    ],
  };

  const m1 = computeCandidateMetrics(group.candidates[0], {
    snapshot: { state: 'ready', pending: [], lastTurnReason: 'end_turn', endReason: '', info: { title: null, updatedAt: null, usage: { used: 1500, size: 100000, cost: { amount: 0.012, currency: 'USD' } } } },
    changes: {
      available: true,
      reason: null,
      branch: 'cliora/a',
      truncated: false,
      files: [
        { path: 'a.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 14, deletions: 3 },
        { path: 'b.ts', oldPath: null, status: 'add', staged: false, unstaged: true, additions: 25, deletions: 0 },
      ],
    },
  });
  assert.equal(m1.status, 'completed');
  assert.equal(m1.changedFiles, 2);
  assert.equal(m1.additions, 39);
  assert.equal(m1.deletions, 3);
  assert.equal(m1.durationMs, 3000);
  assert.equal(m1.tokensUsed, 1500);
  assert.equal(m1.costUsd, 0.012);

  // Adopt candidate c2 -> cleanup plan MUST exclude c2, flag dirty c1, and allow clean c3.
  const [adoptedGroup] = markCompareCandidateAdopted([group], 'cmp-1', 'c2');
  assert.equal(adoptedGroup.adoptedCandidateId, 'c2');

  const cleanupPlan = planRejectedWorktreeCleanup(adoptedGroup, 'c2', {
    c1: { managed: true, worktreePath: '/srv/wt-a', mainCheckout: '/srv/repo', branch: 'cliora/a', missing: false, otherRunningSessions: [], dirtyFiles: ['a.ts'], unmergedCommits: ['1234'], cleanAndMerged: false, detail: null },
    c3: { managed: true, worktreePath: '/srv/wt-c', mainCheckout: '/srv/repo', branch: 'cliora/c', missing: false, otherRunningSessions: [], dirtyFiles: [], unmergedCommits: [], cleanAndMerged: true, detail: null },
  });
  assert.deepEqual(cleanupPlan.map((item) => item.candidateId), ['c1', 'c3']);
  assert.equal(cleanupPlan[0].requiresForceConfirm, true);
  assert.equal(cleanupPlan[0].blockedReason, null);
  assert.equal(cleanupPlan[1].requiresForceConfirm, false);
  assert.equal(cleanupPlan[1].blockedReason, null);

  const [cleanedGroup] = markCompareCandidatesCleaned([adoptedGroup], 'cmp-1', new Set(['c3']));
  assert.equal(cleanedGroup.candidates.find((item) => item.id === 'c3')?.cleanedUp, true);

  const [remappedGroup] = remapCompareGroupSessionIds([cleanedGroup], { s2: 'live-s2' });
  assert.equal(remappedGroup.candidates.find((item) => item.id === 'c2')?.sessionId, 'live-s2');
});
