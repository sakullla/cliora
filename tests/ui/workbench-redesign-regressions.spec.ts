import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const HISTORY_AGENT = {
  protocolVersion: 1,
  agentInfo: { name: 'codex-acp', title: 'Codex', version: '0.2.0' },
  promptCapabilities: { image: true, audio: false, embeddedContext: true },
  sessionCapabilities: { list: true, resume: true, delete: true, close: true, fork: true },
  loadSession: true,
  authMethods: [],
  systemPrompt: { append: false, override: false },
  logout: false,
};

function userMessage(id: string, text: string, turnId = 'turn-1') {
  return { kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null };
}

function makeLongConversation(id: string, title: string, turns = 26, state: 'ready' | 'running' = 'ready') {
  const timeline = [];
  for (let i = 1; i <= turns; i += 1) {
    const turnId = `turn-${i}`;
    timeline.push(userMessage(`u-${i}`, `第 ${i} 轮问题：请核对工作台滚动与虚拟列表行为。`, turnId));
    timeline.push(agentMessage(
      `a-${i}`,
      `第 ${i} 轮正式回复：` + `这是足够长的一段对话正文用于撑开虚拟滚动视口，确保滚动高度远大于容器可视高度（轮次 ${i}）。`.repeat(4),
      { turnId },
    ));
    if (i < turns || state !== 'running') {
      timeline.push({ kind: 'turn' as const, id: `end-${i}`, turnId, reason: 'end_turn' as const });
    }
  }
  return snapshot({
    id,
    state,
    info: { title, updatedAt: null, usage: null },
    timeline,
  });
}

async function logMetrics(page: Page, sessionId: string) {
  return page.evaluate((sid) => {
    const log = document.querySelector(`[data-acp-body="${sid}"] [role="log"]`) as HTMLElement | null;
    if (!log) return null;
    return {
      scrollTop: log.scrollTop,
      scrollHeight: log.scrollHeight,
      clientHeight: log.clientHeight,
      gapToBottom: log.scrollHeight - (log.scrollTop + log.clientHeight),
    };
  }, sessionId);
}

test('R2 & R3 & R4 & R6: sidebar removes kind/status filters, stage bar hides 0-change and shows icon-only changes, launcher removes session-params, messages/outline/shortcuts remove bookmarks', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    // Seed stale filter, bookmark, and config-catalog keys from prior versions.
    localStorage.setItem('cliora:workbench-rail-kind', 'terminal');
    localStorage.setItem('cliora:workbench-rail-status', 'failed');
    localStorage.setItem('cliora:acp-bookmarks', JSON.stringify({ a1: ['u1', 'a1-msg'] }));
    localStorage.setItem('cliora:acp-config-catalog', JSON.stringify([{
      toolId: 'codex',
      protocol: 'v1',
      selectors: [
        { selector: 'mode', configId: 'mode', options: [{ value: 'code', name: 'Code' }, { value: 'plan', name: 'Plan' }] },
        { selector: 'model', configId: 'model', options: [{ value: 'gpt-5-codex', name: 'GPT-5 Codex' }] },
      ],
      updatedAt: Date.now(),
    }]));
  });

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/repos/demo',
        info: { title: '主对话会话', updatedAt: null, usage: null },
        timeline: [
          userMessage('u1', '先核对顶栏变更入口与消息动作条'),
          agentMessage('a1-msg', '已整理完毕，请核对。'),
          { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
        ],
      }),
    ],
    sessions: [
      { id: 'pty-1', toolId: 'codex', projectId: null, directory: 'C:/repos/demo', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 5000 },
    ],
  });

  // Override acp_worktree_changes dynamically so we can verify 0 -> 2 -> 0 real-time visibility.
  await page.addInitScript(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const origInvoke = internals.invoke.bind(internals);
    (window as any).__dynamicChanges = [];
    internals.invoke = async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'acp_worktree_changes') {
        return {
          available: true,
          reason: null,
          branch: 'feat/redesign',
          files: (window as any).__dynamicChanges,
          truncated: false,
        };
      }
      return origInvoke(cmd, args);
    };
  });

  await openWorkbench(page);

  // R2: No kind/status filter pills, stale localStorage filters do not hide any session, footer fuses theme-cycle into primary nav.
  await expect(page.locator('[data-rail-kind-filter]')).toHaveCount(0);
  await expect(page.locator('[data-rail-status-filter]')).toHaveCount(0);
  await expect(page.locator('[data-session-id="a1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="pty-1"]')).toBeVisible();
  await expect(page.locator('.sidebar-primary > .theme-cycle')).toBeVisible();
  await expect(page.locator('.theme-switch')).toHaveCount(0);

  // Non-workbench page preserves 3-state .theme-switch.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.locator('.theme-switch')).toBeVisible();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator('[data-session-id="a1"]').click();
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // R3: 0 changes -> stage changes button completely hidden.
  const changesBtn = page.locator('[data-stage-changes]');
  await expect(changesBtn).toHaveCount(0);

  // R3: When changes appear (0 -> 2), stage changes button appears icon-only with no "变更" text label and tooltip naming count.
  await page.evaluate(() => {
    (window as any).__dynamicChanges = [
      { path: 'src/App.tsx', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 5, deletions: 2 },
      { path: 'src/styles/shell.css', oldPath: null, status: 'modify', staged: true, unstaged: false, additions: 3, deletions: 1 },
    ];
    (window as any).__acpEmit('cliora:acp-worktree-changed', { sessionId: 'a1', reason: 'git_modified' });
  });
  await expect(changesBtn).toBeVisible();
  await expect(changesBtn).toHaveAttribute('data-stage-changes-count', '2');
  await expect(changesBtn).toHaveAttribute('title', /2/);
  await expect(changesBtn).toHaveAttribute('aria-label', /2/);
  await expect(changesBtn).not.toContainText('变更');
  expect((await changesBtn.innerText()).trim()).toBe('');

  // R3: Clicking opens Changes inspector; clearing changes (2 -> 0) hides the button again.
  await changesBtn.click();
  await expect(page.locator('[data-acp-inspector]')).toBeVisible();
  await page.evaluate(() => {
    (window as any).__dynamicChanges = [];
    (window as any).__acpEmit('cliora:acp-worktree-changed', { sessionId: 'a1', reason: 'git_clean' });
  });
  await expect(changesBtn).toHaveCount(0);

  // R6: Messages, outline, and shortcuts modal have no bookmark controls or copy; stale bookmarks ignored cleanly.
  const body = page.locator('[data-acp-body="a1"]');
  await body.locator('[data-item-id="u1"]').hover();
  await expect(body.locator('[data-acp-bookmark]')).toHaveCount(0);
  await expect(body.locator('[data-bookmarked]')).toHaveCount(0);

  const inspector = page.locator('[data-acp-inspector]');
  await inspector.getByRole('tab', { name: '大纲' }).click();
  await expect(inspector.locator('[data-acp-outline-bookmarks]')).toHaveCount(0);
  await page.keyboard.press('Control+Shift+E');

  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-workbench-menu-more]').click();
  await page.locator('[data-workbench-menu="submenu"] [data-workbench-menu-shortcuts]').click();
  const shortcutsDialog = page.getByRole('dialog').filter({ hasText: '显示/隐藏详细过程' });
  await expect(shortcutsDialog).toBeVisible();
  await expect(shortcutsDialog).not.toContainText('收藏');
  await expect(shortcutsDialog).not.toContainText('Alt+B');
  await page.keyboard.press('Escape');

  // R4: New workthread launcher omits session-parameters card & mode/model dropdowns even with catalog seeded.
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.locator('[data-launcher-inline-settings]')).toHaveCount(0);
  await expect(launcher).not.toContainText('会话参数');
  await launcher.locator('[data-launcher-back]').click();
  await expect(body).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R5: merges dispatch & subagent into folded process, strips route-ID and end_turn noise, keeps blocking subagent visible, and find auto-expands folded subagent', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const permOptions = [
    { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
    { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
  ];

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['sub-perm-1'],
        timeline: [
          userMessage('u1', '并行分析日志模块并检查权限边界'),
          // Same-round session dispatch with noisy self-route IDs matching sub-normal.
          {
            kind: 'message',
            id: 'dispatch-1',
            role: 'session',
            text: '审计日志模块并输出隐藏关键词 NEEDLE_FOLDED_SUBAGENT',
            sender: '27',
            recipient: '27',
            truncated: false,
            turnId: 'turn-1',
            subagent: null,
          },
          {
            kind: 'subagent',
            id: 'sub:normal',
            sessionId: 'subagent:temp-1',
            parent: null,
            title: '日志审计子任务',
            description: '检查日志脱敏',
            state: 'completed',
            stopReason: 'end_turn',
            summary: '日志脱敏已通过验证。',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          // Unmatched session dispatch with hex route IDs should fold into process without showing 01a27e63 -> 01a27e63.
          {
            kind: 'message',
            id: 'dispatch-2',
            role: 'session',
            text: '补充边界检查结果',
            sender: '01a27e63aaaa',
            recipient: '01a27e63aaaa',
            truncated: false,
            turnId: 'turn-1',
            subagent: null,
          },
          // Abnormal terminated subagent shows human-readable stop reason instead of raw code.
          {
            kind: 'subagent',
            id: 'sub:cancelled',
            sessionId: 'child-cancel',
            parent: null,
            title: '超时探测子任务',
            description: null,
            state: 'cancelled',
            stopReason: 'cancelled',
            summary: '',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          // Blocking subagent carrying a live pending permission MUST remain visible outside collapsed process!
          {
            kind: 'subagent',
            id: 'sub:blocking',
            sessionId: 'child-block',
            parent: null,
            title: '部署脚本子任务',
            description: '等待用户审批执行命令',
            state: 'requires_action',
            stopReason: null,
            summary: '',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          toolItem('sub-tool-1', {
            title: '执行 scripts/deploy.sh',
            toolKind: 'execute',
            status: 'pending',
            turnId: 'turn-1',
            subagent: 'child-block',
            permission: { requestId: 'sub-perm-1', turnId: 'turn-1', options: permOptions },
          }),
          agentMessage('reply-1', '主 Agent 总结：日志脱敏已确认，等待你审批部署脚本。', { turnId: 'turn-1' }),
        ],
      }),
    ],
  });

  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const log = body.getByRole('log');

  // Main prompt & main reply are immediately prominent.
  await expect(log.locator('[data-item-id="u1"]')).toBeVisible();
  await expect(log.locator('[data-item-id="reply-1"]')).toBeVisible();

  // Blocking subagent and its pending approval remain visible outside the collapsed process!
  const blockingSub = log.locator('[data-acp-subagent="child-block"]');
  await expect(blockingSub).toBeVisible();
  await expect(body.locator('[data-acp-ask-dock]')).toBeVisible();

  // Normal subagent & dispatches are folded inside the turn's process by default.
  const proc = log.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  await expect(log.locator('[data-acp-subagent="subagent:temp-1"]')).toHaveCount(0);

  // Expand process -> inspect merged subagent & unmatched dispatch: zero route chips or raw end_turn noise!
  await proc.locator('button').first().click();
  const mergedSub = proc.locator('[data-acp-subagent="subagent:temp-1"]');
  await expect(mergedSub).toBeVisible();
  await expect(proc.locator('[data-item-id="dispatch-1"]')).toHaveCount(0); // merged into subagent, not duplicated!
  await mergedSub.locator('button').first().click();
  await expect(mergedSub).toContainText('NEEDLE_FOLDED_SUBAGENT');
  await expect(mergedSub).not.toContainText('end_turn');
  await expect(mergedSub).not.toContainText('27 → 27');
  await expect(mergedSub).not.toContainText('27 -> 27');

  await expect(proc).not.toContainText('01a27e63');
  const cancelledSub = proc.locator('[data-acp-subagent="child-cancel"]');
  await expect(cancelledSub).toBeVisible();
  await cancelledSub.locator('button').first().click();
  await expect(cancelledSub).toContainText('已取消');
  await expect(cancelledSub).not.toContainText('end_turn');

  // Collapse process again, then use Find (Ctrl+F) for text inside folded subagent -> auto-expands and highlights!
  await proc.locator('button').first().click();
  await expect(proc.locator('[data-acp-subagent="subagent:temp-1"]')).toHaveCount(0);

  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
  const findBox = page.locator('[role="search"][data-find-mode] input[type="search"]');
  await findBox.fill('NEEDLE_FOLDED_SUBAGENT');
  await expect(proc.locator('[data-acp-subagent="subagent:temp-1"]')).toBeVisible();
  await expect(proc.locator('mark')).toContainText('NEEDLE_FOLDED_SUBAGENT');
  expect(pageErrors).toEqual([]);
});

test('R7: first click on Jump to Latest during active high-frequency streaming immediately re-pins to bottom, and switching pages/sessions preserves bottom follow or mid-history reading position', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const convA = makeLongConversation('a1', '长对话 A（流式）', 26, 'running');
  const convB = makeLongConversation('a2', '长对话 B（对照）', 18, 'ready');

  await installAcpMock(page, { conversations: [convA, convB] });
  await openWorkbench(page);

  const bodyA = page.locator('[data-acp-body="a1"]');
  const logA = bodyA.getByRole('log');
  await expect(logA).toBeVisible();

  // Wait until initial render settles near bottom.
  await expect.poll(async () => (await logMetrics(page, 'a1'))?.gapToBottom ?? 999).toBeLessThanOrEqual(40);

  // User actively scrolls up via wheel/scrollTop to read history -> Jump to Latest button appears.
  await logA.hover();
  await page.evaluate(() => {
    const log = document.querySelector('[data-acp-body="a1"] [role="log"]') as HTMLElement;
    log.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }));
    log.scrollTop = Math.max(0, Math.floor(log.scrollHeight * 0.25));
    log.dispatchEvent(new Event('scroll'));
  });
  const jumpBtn = bodyA.locator('[data-acp-jump-latest]');
  await expect(jumpBtn).toBeVisible();

  // Drive rapid streaming chunks while user is scrolled up, then click "回到最新" ONCE mid-stream.
  await page.evaluate(() => {
    let seq = 100;
    const emitChunk = () => {
      seq += 1;
      (window as any).__acpEvent({
        sessionId: 'a1',
        seq,
        kind: 'message_chunk',
        itemId: 'a-26',
        role: 'agent',
        turnId: 'turn-26',
        subagent: null,
        delta: `\n第 ${seq} 段持续流式输出内容：验证高频刷新期间首击回到最新立即跟底。`,
      });
    };
    emitChunk();
    emitChunk();
    (window as any).__streamTimer = window.setInterval(emitChunk, 45);
  });

  await expect(jumpBtn).toBeVisible();
  await jumpBtn.click();

  // Single click immediately jumps to bottom, hides Jump to Latest, and stays pinned while streaming continues!
  await expect(jumpBtn).toHaveCount(0);
  await expect.poll(async () => (await logMetrics(page, 'a1'))?.gapToBottom ?? 999).toBeLessThanOrEqual(40);

  // Keep streaming briefly while switching away to Home and another session, then return to a1 -> must stay pinned at bottom!
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.locator('[data-acp-body="a1"]')).toBeHidden();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(bodyA).toBeVisible();
  await expect.poll(async () => (await logMetrics(page, 'a1'))?.gapToBottom ?? 999).toBeLessThanOrEqual(40);
  await expect(jumpBtn).toHaveCount(0);

  // Stop streaming timer and switch to session B then back to session A -> still cleanly at bottom!
  await page.evaluate(() => {
    window.clearInterval((window as any).__streamTimer);
  });
  await page.locator('[data-session-id="a2"]').click();
  await expect(page.locator('[data-acp-body="a2"]')).toBeVisible();
  await page.locator('[data-session-id="a1"]').click();
  await expect(bodyA).toBeVisible();
  await expect.poll(async () => (await logMetrics(page, 'a1'))?.gapToBottom ?? 999).toBeLessThanOrEqual(40);
  await expect(jumpBtn).toHaveCount(0);

  // Now intentionally scroll up to read mid-history in a1, switch to a2 and back -> preserves reading position (NOT pulled to bottom)!
  await page.evaluate(() => {
    const log = document.querySelector('[data-acp-body="a1"] [role="log"]') as HTMLElement;
    log.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }));
    log.scrollTop = Math.floor(log.scrollHeight * 0.35);
    log.dispatchEvent(new Event('scroll'));
  });
  await expect(jumpBtn).toBeVisible();
  const savedTop = (await logMetrics(page, 'a1'))!.scrollTop;
  expect(savedTop).toBeGreaterThan(100);

  await page.locator('[data-session-id="a2"]').click();
  await expect(page.locator('[data-acp-body="a2"]')).toBeVisible();
  await page.locator('[data-session-id="a1"]').click();
  await expect(bodyA).toBeVisible();
  await expect(jumpBtn).toBeVisible();
  const restored = (await logMetrics(page, 'a1'))!;
  expect(restored.gapToBottom).toBeGreaterThan(120);
  expect(Math.abs(restored.scrollTop - savedTop)).toBeLessThan(260);
  expect(pageErrors).toEqual([]);
});

test('R8: redesigned history dialog hides raw ID text while supporting ID search/copy, focuses already-open tab without re-launching, forks cleanly, and surfaces real external lock error', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const currentNativeId = '0195aabb-ccdd-4eee-8fff-111111111111';
  const otherOpenNativeId = '0195aabb-ccdd-4eee-8fff-222222222222';
  const idleNativeId = '0195aabb-ccdd-4eee-8fff-333333333333';
  const lockedNativeId = '0195aabb-ccdd-4eee-8fff-444444444444';

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        toolId: 'codex',
        directory: 'C:/repos/demo',
        nativeSessionId: currentNativeId,
        agent: HISTORY_AGENT,
        info: { title: '当前对话条目', updatedAt: null, usage: null },
        timeline: [userMessage('u1', '重构历史会话弹窗'), agentMessage('m1', '已完成。')],
      }),
      snapshot({
        id: 'a2',
        toolId: 'codex',
        directory: 'C:/repos/demo',
        nativeSessionId: otherOpenNativeId,
        agent: HISTORY_AGENT,
        info: { title: '另一标签已打开会话', updatedAt: null, usage: null },
        timeline: [userMessage('u2', '已在标签 2 打开'), agentMessage('m2', '保持存活。')],
      }),
    ],
    nativeSessions: [[
      { nativeId: currentNativeId, cwd: 'C:/repos/demo', title: '当前对话条目', updatedAt: '2026-12-18T10:00:00Z', current: true },
      { nativeId: otherOpenNativeId, cwd: 'C:/repos/demo', title: '另一标签已打开会话', updatedAt: '2026-12-18T09:30:00Z', current: false },
      { nativeId: idleNativeId, cwd: 'C:/repos/demo', title: '空闲历史条目', updatedAt: '2026-12-18T09:00:00Z', current: false },
      { nativeId: lockedNativeId, cwd: 'C:/repos/demo', title: '外部客户端占用条目', updatedAt: '2026-12-18T08:30:00Z', current: false },
    ]],
  });

  // Intercept launch_cli to simulate real external-lock error only for lockedNativeId while allowing idleNativeId resume.
  await page.addInitScript(({ lockedId }) => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const origInvoke = internals.invoke.bind(internals);
    (window as any).__resumeLaunchNativeIds = [];
    internals.invoke = async (cmd: string, args: Record<string, any> = {}) => {
      if (cmd === 'launch_cli' && args?.request?.resumeNativeId) {
        const nid = String(args.request.resumeNativeId);
        (window as any).__resumeLaunchNativeIds.push(nid);
        if (nid === lockedId) {
          throw { message: '原会话正被另一个客户端占用。请在该客户端关闭会话，然后重试恢复。原记录与环境已保留。' };
        }
      }
      return origInvoke(cmd, args);
    };
  }, { lockedId: lockedNativeId });

  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  const openHistory = async () => {
    await page.locator('[data-tool="more"]').click();
    await page.locator('[data-workbench-menu="root"] [role="menuitem"]', { hasText: '历史会话' }).click();
    const dialog = page.locator('[data-acp-history]');
    await expect(dialog).toBeVisible();
    return dialog;
  };

  let history = await openHistory();

  // R8 UI: No raw "ID: <uuid>" text clutters rows, while data-acp-history-native-id and copy-id button remain intact.
  const currentRow = history.locator(`[data-acp-history-native-id="${currentNativeId}"]`);
  await expect(currentRow).toBeVisible();
  await expect(currentRow).not.toContainText(`ID: ${currentNativeId}`);
  await expect(currentRow.locator(`[data-acp-history-copy-id="${currentNativeId}"]`)).toBeVisible();

  // Search filter still matches by native UUID.
  const filterInput = history.locator('[data-acp-history-filter] input');
  await filterInput.fill('333333333333');
  await expect(history.locator(`[data-acp-history-native-id="${idleNativeId}"]`)).toBeVisible();
  await expect(history.locator(`[data-acp-history-native-id="${currentNativeId}"]`)).toHaveCount(0);
  await history.locator('[data-acp-history-filter-clear]').click();

  // Cross-tab deduplication: otherOpenNativeId shows open badge & switch action; clicking focuses a2 without calling launch_cli!
  const openRow = history.locator(`[data-acp-history-native-id="${otherOpenNativeId}"]`);
  await expect(openRow.locator('[data-acp-history-open-badge]')).toBeVisible();
  await expect(openRow.locator('[data-acp-history-action="switch"]')).toBeVisible();
  await openRow.locator('[data-acp-history-action="switch"]').click();
  await expect(history).toHaveCount(0);
  await expect(page.locator('[data-session-id="a2"]')).toHaveAttribute('aria-selected', 'true');
  expect(await page.evaluate(() => (window as any).__resumeLaunchNativeIds)).toEqual([]);

  // Return to a1, reopen history, and fork the current conversation -> succeeds and opens forked session without lock error.
  await page.locator('[data-session-id="a1"]').click();
  history = await openHistory();
  await history.locator(`[data-acp-history-native-id="${currentNativeId}"] [data-acp-history-fork]`).click();
  await expect(history).toHaveCount(0);
  await expect(page.locator('[data-acp-body="fork-3"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.forks)).toEqual([['a1', currentNativeId, null]]);

  // Return to a1, reopen history, and resume an idle history entry -> launches with resumeNativeId.
  await page.locator('[data-session-id="a1"]').click();
  history = await openHistory();
  await history.locator(`[data-acp-history-native-id="${idleNativeId}"] [data-acp-history-action="resume"]`).click();
  await expect(history).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__resumeLaunchNativeIds)).toEqual([idleNativeId]);

  // Return to a1, reopen history, and attempt to resume genuinely externally-locked entry -> surfaces exact lock error and keeps a1 intact.
  await page.locator('[data-session-id="a1"]').click();
  history = await openHistory();
  await history.locator(`[data-acp-history-native-id="${lockedNativeId}"] [data-acp-history-action="resume"]`).click();
  const errorBanner = history.locator('[data-acp-history-error]');
  await expect(errorBanner).toBeVisible();
  await expect(errorBanner).toContainText('原会话正被另一个客户端占用');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R12: launcher composer footer omits attach button, keeps prompts + hint + submit on one row at regular desktop widths, preserves paste image guard, and avoids overflow on narrow viewports', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/repos/demo',
        info: { title: '主会话' },
        timeline: [userMessage('u1', '核对启动画布底栏排布'), agentMessage('m1', '收到。')],
      }),
    ],
    promptFixtures: [
      { id: 'p1', title: '代码审查清单', body: '请逐项审查本次变更的边界条件。', favorite: true },
      { id: 'p2', title: '生成变更说明', body: '总结本次提交的用户可见改动。' },
      { id: 'p3', title: '排查构建失败', body: '定位当前构建报错并给出最小修复。' },
    ],
  });

  await openWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();

  // Wait for quick prompt pills to render in the footer lead area.
  const foot = launcher.locator('[data-launcher-composer-foot]');
  const lead = launcher.locator('[data-launcher-composer-lead]');
  const tail = launcher.locator('[data-launcher-composer-tail]');
  const submit = launcher.locator('[data-launcher-submit]');
  await expect(lead.getByRole('button', { name: '代码审查清单' })).toBeVisible();
  await expect(lead.getByRole('button', { name: '查找提示词' })).toBeVisible();

  // R12: Visible "+ Attach file or image" button is removed in both Chat and Terminal modes.
  await expect(launcher.locator('[data-launcher-attach]')).toHaveCount(0);
  await expect(foot).not.toContainText('附加文件或图片');

  const assertSingleRowAtWidth = async (width: number) => {
    await page.setViewportSize({ width, height: 800 });
    await expect(lead).toBeVisible();
    await expect(tail).toBeVisible();
    const [footBox, leadBox, tailBox, overflow] = await Promise.all([
      foot.boundingBox(),
      lead.boundingBox(),
      tail.boundingBox(),
      page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ]);
    expect(footBox).not.toBeNull();
    expect(leadBox).not.toBeNull();
    expect(tailBox).not.toBeNull();
    expect(Math.abs(leadBox!.y - tailBox!.y)).toBeLessThanOrEqual(8);
    expect(tailBox!.x).toBeGreaterThanOrEqual(leadBox!.x + leadBox!.width - 1);
    expect(footBox!.height).toBeLessThanOrEqual(48);
    expect(overflow).toBeLessThanOrEqual(0);
  };

  // Chat mode: single row at regular desktop widths.
  await assertSingleRowAtWidth(1360);
  await assertSingleRowAtWidth(1100);

  // Switch to Terminal mode (adds Ctrl+Enter shortcut hint + "打开终端"): still no attach button and stays single row!
  await launcher.locator('[data-launcher-interaction]').getByRole('radio', { name: /终端/ }).click();
  await expect(launcher.locator('[data-launcher-attach]')).toHaveCount(0);
  await expect(tail).toContainText('打开终端');
  await assertSingleRowAtWidth(1360);
  await assertSingleRowAtWidth(1100);

  // Clipboard image paste remains functional and terminal mode still blocks with explicit warning (never silently drops).
  await launcher.locator('[data-launcher-interaction]').getByRole('radio', { name: /对话/ }).click();
  await launcher.locator('[data-launcher-input]').evaluate((el) => {
    const dt = new DataTransfer();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    dt.items.add(new File([pngBytes], 'paste-shot.png', { type: 'image/png' }));
    const pasteEvent = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    el.dispatchEvent(pasteEvent);
  });
  await expect(launcher.locator('[data-launcher-attachments]')).toBeVisible();
  await expect(launcher.locator('[data-launcher-attachments]')).toContainText('paste-shot.png');
  await expect(submit).toBeEnabled();

  await launcher.locator('[data-launcher-interaction]').getByRole('radio', { name: /终端/ }).click();
  await expect(launcher.locator('[data-launcher-attachments-blocked]')).toBeVisible();
  await expect(submit).toBeDisabled();
  await launcher.locator('[data-launcher-attachments] button').first().click();
  await expect(launcher.locator('[data-launcher-attachments-blocked]')).toHaveCount(0);
  await expect(submit).toBeEnabled();

  // Narrow viewports: graceful adaptation with zero horizontal page overflow and submit button fully inside viewport.
  for (const width of [560, 420]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(submit).toBeVisible();
    const [submitBox, overflow] = await Promise.all([
      submit.boundingBox(),
      page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ]);
    expect(submitBox).not.toBeNull();
    expect(submitBox!.x).toBeGreaterThanOrEqual(0);
    expect(submitBox!.x + submitBox!.width).toBeLessThanOrEqual(width);
    expect(overflow).toBeLessThanOrEqual(0);
  }
  expect(pageErrors).toEqual([]);
});

test('R15: running and newly announced subagents stay directly visible outside collapsed AcpProcess and fold smoothly once completed', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'codex-sub-ui',
        state: 'running',
        timeline: [
          userMessage('u1', '运行子任务并排查测试'),
          toolItem('root-read-1', { title: '读取 Cargo.toml', toolKind: 'read', status: 'completed', turnId: 'turn-1' }),
          {
            kind: 'subagent',
            id: 'sub:live-1',
            sessionId: 'child-live-1',
            parent: null,
            title: '后端单测子任务',
            description: '运行 cargo test',
            state: 'running',
            stopReason: null,
            summary: '正在执行 cargo test --lib acp',
            cwd: null,
            additionalDirectories: null,
            capabilities: ['cancel'],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          {
            kind: 'subagent',
            id: 'sub:fresh-2',
            sessionId: 'child-fresh-2',
            parent: null,
            title: '刚宣告的审阅子任务',
            description: null,
            state: null,
            stopReason: null,
            summary: '',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          {
            kind: 'subagent',
            id: 'sub:done-3',
            sessionId: 'child-done-3',
            parent: null,
            title: '已完成的检索子任务',
            description: null,
            state: 'idle',
            stopReason: 'end_turn',
            summary: '检索完成',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
        ],
      }),
    ],
  });

  await openWorkbench(page);
  const log = page.locator('[data-acp-body="codex-sub-ui"]').getByRole('log');

  // AcpProcess is collapsed by default, yet both live running and newly announced (state: null in open turn)
  // subagents MUST be directly visible outside AcpProcess without expanding it!
  const proc = log.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await expect(log.locator('[data-acp-subagent="child-live-1"]')).toBeVisible();
  await expect(log.locator('[data-acp-subagent="child-live-1"]')).toContainText('后端单测子任务');
  await expect(log.locator('[data-acp-subagent="child-fresh-2"]')).toBeVisible();
  await expect(log.locator('[data-acp-subagent="child-fresh-2"]')).toContainText('刚宣告的审阅子任务');

  // Already-finished subagent is folded smoothly inside collapsed AcpProcess with subagent badge visible.
  await expect(log.locator('[data-acp-subagent="child-done-3"]')).toHaveCount(0);
  await expect(proc.locator('[data-acp-process-subagents]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});
