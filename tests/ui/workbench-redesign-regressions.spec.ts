import type { Locator, Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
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

  // R2: No kind/status filter pills, stale localStorage filters do not hide any session, and the navigation has the theme entry.
  await expect(page.locator('[data-rail-kind-filter]')).toHaveCount(0);
  await expect(page.locator('[data-rail-status-filter]')).toHaveCount(0);
  await expect(page.locator('[data-session-id="a1"]')).toBeVisible();
  await expect(page.locator('[data-session-id="pty-1"]')).toBeVisible();
  const themeEntry = page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: /切换主题/ });
  await expect(themeEntry).toBeVisible();

  // Other pages have the same entry.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(themeEntry).toBeVisible();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator('[data-session-id="a1"]').click();
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // R3: 0 changes -> inspector button stays reachable with 0 count and no change dot.
  const changesBtn = page.locator('[data-stage-changes]');
  await expect(changesBtn).toBeVisible();
  await expect(changesBtn).toHaveAttribute('data-stage-changes-count', '0');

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
  expect((await changesBtn.innerText()).trim()).toBe('2');

  // R3: Clicking opens 2-view Inspector; clearing changes (2 -> 0) drops the change count to 0 while keeping inspector reachable.
  await changesBtn.click();
  await expect(page.locator('[data-acp-inspector]')).toBeVisible();
  await page.evaluate(() => {
    (window as any).__dynamicChanges = [];
    (window as any).__acpEmit('cliora:acp-worktree-changed', { sessionId: 'a1', reason: 'git_clean' });
  });
  await expect(changesBtn).toHaveAttribute('data-stage-changes-count', '0');

  // R6: Messages, inspector, and shortcuts modal have no bookmark or outline controls.
  const body = page.locator('[data-acp-body="a1"]');
  await body.locator('[data-item-id="u1"]').hover();
  await expect(body.locator('[data-acp-bookmark]')).toHaveCount(0);
  await expect(body.locator('[data-bookmarked]')).toHaveCount(0);

  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector.getByRole('tab')).toHaveCount(2);
  await expect(inspector.locator('[data-acp-outline]')).toHaveCount(0);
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

  // Blocking subagent and its pending approval remain directly visible inside the parallel subagentGroup (never hidden in AcpProcess)!
  const group = log.locator('[data-acp-subagent-group]').first();
  await expect(group).toBeVisible();
  const blockingSub = group.locator('[data-acp-subagent="child-block"]');
  await expect(blockingSub).toBeVisible();
  await expect(body.locator('[data-acp-ask-dock]')).toBeVisible();

  // sub:normal stays in its fixed timeline position outside AcpProcess (before dispatch-2's process),
  // with dispatch-1 merged into subagent:temp-1 and zero route-ID or raw end_turn noise.
  const mergedSub = log.locator('[data-acp-subagent="subagent:temp-1"]');
  await expect(mergedSub).toBeVisible();
  await expect(mergedSub).not.toHaveAttribute('data-open', 'true');
  await expect(log.locator('[data-item-id="dispatch-1"]')).toHaveCount(0); // merged into subagent, not duplicated!
  await expect(mergedSub).not.toContainText('end_turn');
  await expect(mergedSub).not.toContainText('27 → 27');
  await expect(mergedSub).not.toContainText('27 -> 27');

  const proc = log.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  await expect(proc).not.toContainText('01a27e63');
  const cancelledSub = group.locator('[data-acp-subagent="child-cancel"]');
  await expect(cancelledSub).toBeVisible();
  await cancelledSub.locator('button[aria-expanded]').first().click();
  await expect(cancelledSub).toContainText('已取消');
  await expect(cancelledSub).not.toContainText('end_turn');

  // Use Find (Ctrl+F) for text inside folded subagent's merged dispatch -> auto-expands sub:normal and highlights!
  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
  const findBox = page.locator('[role="search"][data-find-mode] input[type="search"]');
  await findBox.fill('NEEDLE_FOLDED_SUBAGENT');
  await expect(mergedSub).toHaveAttribute('data-open', 'true');
  await expect(mergedSub.locator('mark')).toContainText('NEEDLE_FOLDED_SUBAGENT');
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

  const heightBefore = (await logMetrics(page, 'a1'))!.scrollHeight;
  // Drive rapid streaming chunks while user is scrolled up, then click "回到最新" ONCE mid-stream.
  await page.evaluate(() => {
    let seq = 100;
    const emitChunk = () => {
      seq += 1;
      (window as any).__acpEvent({
        sessionId: 'a1',
        seq,
        kind: 'chunk',
        messageId: 'a-26',
        role: 'agent',
        turnId: 'turn-26',
        subagent: null,
        truncated: false,
        text: `\n第 ${seq} 段持续流式输出内容：验证高频刷新期间首击回到最新立即跟底。`,
      });
    };
    emitChunk();
    emitChunk();
    (window as any).__streamTimer = window.setInterval(emitChunk, 45);
  });

  await expect.poll(async () => (await logMetrics(page, 'a1'))!.scrollHeight).toBeGreaterThan(heightBefore);
  await expect(jumpBtn).toBeVisible();
  await jumpBtn.click();

  // Single click immediately jumps to bottom, hides Jump to Latest, and stays pinned while streaming continues!
  await expect(jumpBtn).toHaveCount(0);
  await expect.poll(async () => (await logMetrics(page, 'a1'))?.gapToBottom ?? 999).toBeLessThanOrEqual(40);

  // The followed output really grows on screen.
  const followed = (await logMetrics(page, 'a1'))!.scrollHeight;
  await expect.poll(async () => (await logMetrics(page, 'a1'))!.scrollHeight).toBeGreaterThan(followed);
  await expect(logA.getByText(/第 1\d\d 段持续流式输出内容/).last()).toBeInViewport();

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

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async (value: string) => { (window as any).__historyCopy = value; } },
    });
  });
  // R8 UI: No raw "ID: <uuid>" text clutters rows, while data-acp-history-native-id and copy-id button remain intact.
  const currentRow = history.locator(`[data-acp-history-native-id="${currentNativeId}"]`);
  await expect(currentRow).toBeVisible();
  await expect(currentRow).not.toContainText(`ID: ${currentNativeId}`);
  await expect(currentRow.locator(`[data-acp-history-copy-id="${currentNativeId}"]`)).toBeVisible();
  await expect(currentRow.locator('[data-acp-history-action]')).toHaveCount(0);
  const idleRow = history.locator(`[data-acp-history-native-id="${idleNativeId}"]`);
  const idleTitle = idleRow.getByText('空闲历史条目', { exact: true });
  const copy = idleRow.locator('[data-acp-history-copy-id]');
  const leftEdge = async (row: Locator) => (await row.locator('strong').boundingBox())!.x;
  await expect.poll(async () => Math.abs(await leftEdge(idleRow) - await leftEdge(currentRow))).toBeLessThanOrEqual(1);
  await expect(idleRow.getByRole('button', { name: /恢复.*空闲历史条目/ })).toBeVisible();
  await copy.focus();
  await expect(copy.locator('..')).toHaveCSS('opacity', '1');
  await copy.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__historyCopy)).toBe(idleNativeId);
  await expect(history).toBeVisible();
  expect(await page.evaluate(() => (window as any).__resumeLaunchNativeIds)).toEqual([]);

  // Search filter still matches by native UUID.
  const filterInput = history.locator('[data-acp-history-filter] input');
  await filterInput.fill('333333333333');
  await expect(history.locator(`[data-acp-history-native-id="${idleNativeId}"]`)).toBeVisible();
  await expect(history.locator(`[data-acp-history-native-id="${currentNativeId}"]`)).toHaveCount(0);
  await history.locator('[data-acp-history-filter]').getByRole('button').click();

  // Cross-tab deduplication: otherOpenNativeId shows open badge & switch action; clicking focuses a2 without calling launch_cli!
  const openRow = history.locator(`[data-acp-history-native-id="${otherOpenNativeId}"]`);
  await expect(openRow.locator('[data-acp-history-open-badge]')).toBeVisible();
  await expect(openRow.locator('[data-acp-history-action="switch"]')).toBeVisible();
  await openRow.getByText('另一标签已打开会话', { exact: true }).click();
  await expect(history).toHaveCount(0);
  await expect(page.locator('[data-session-id="a2"]')).toHaveAttribute('aria-selected', 'true');
  expect(await page.evaluate(() => (window as any).__resumeLaunchNativeIds)).toEqual([]);

  // Return to a1, reopen history, and fork the current conversation -> succeeds and opens forked session without lock error.
  await page.locator('[data-session-id="a1"]').click();
  history = await openHistory();
  await history.locator(`[data-acp-history-native-id="${currentNativeId}"] [aria-haspopup="menu"]`).click();
  await history.page().locator('dialog[open] [role="menu"] [data-acp-history-fork]').click();
  await expect(history).toHaveCount(0);
  await expect(page.locator('[data-acp-body="fork-3"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.forks)).toEqual([['a1', currentNativeId, null]]);

  // Return to a1, reopen history, and resume an idle history entry -> launches with resumeNativeId.
  await page.locator('[data-session-id="a1"]').click();
  history = await openHistory();
  await idleTitle.click();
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
  await launcher.locator('[data-launcher-attachments] [data-launcher-attach-remove]').first().click();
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

test('narrow launcher keeps quick prompts in a keyboard menu and returns to the editable draft', async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 760 });
  await installAcpMock(page, {
    conversations: [],
    promptFixtures: [
      { id: 'first', title: '审阅生成的发布说明和测试报告', body: '核对发布说明' },
      { id: 'last', title: '检查启动时与远程主机的连接状态', body: '核对连接状态' },
    ],
  });
  await openWorkbench(page);
  const launcher = page.locator('[data-workbench-launcher]');
  const input = launcher.locator('[data-launcher-input]');
  await input.fill('只读检查');
  const more = launcher.getByRole('button', { name: '更多提示词' });
  await expect(more).toBeInViewport({ ratio: 1 });
  await expect(launcher.getByRole('button', { name: '查找提示词' })).toBeInViewport({ ratio: 1 });
  await more.press('Enter');
  const item = page.getByRole('menuitem', { name: /检查启动时/ });
  await item.press('Enter');
  await expect(input).toHaveValue('只读检查\n核对连接状态');
  await expect(input).toBeFocused();
  await page.keyboard.type('!');
  await expect(input).toHaveValue('只读检查\n核对连接状态!');
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
});

test('R3: parallel subagents stay in fixed subagentGroup position across completion, support nested tree Inspector & auto-close without losing history', async ({ page }) => {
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
          toolItem('child-diff-1', {
            title: '编辑 src/sub.rs',
            toolKind: 'edit',
            status: 'completed',
            turnId: 'turn-1',
            subagent: 'child-live-1',
            content: [{ type: 'diff', path: 'src/sub.rs', oldText: 'old\n', newText: 'new\n', truncated: false, change: 'modify', oldPath: null, isBinary: false, partial: false }],
          }),
          // Nested grandchild via `parent: 'child-live-1'`
          {
            kind: 'subagent',
            id: 'sub:nested-1',
            sessionId: 'grandchild-1',
            parent: 'child-live-1',
            title: '协议契约核对子代理',
            description: '核对 Rust/TS 字段',
            state: 'completed',
            stopReason: 'end_turn',
            summary: '字段完全一致',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          agentMessage('gc-reply', '已确认 12 个契约结构全部匹配。', { turnId: 'turn-1', subagent: 'grandchild-1' }),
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
  const body = page.locator('[data-acp-body="codex-sub-ui"]');
  const log = body.getByRole('log');

  // Running AcpProcess collapses by default into 1 quiet summary line; click expands inline.
  const proc = log.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  await expect(proc).not.toHaveAttribute('data-open', 'true');

  // R3: All 3 top-level subagents stay grouped in fixed position inside subagentGroup (never swallowed into AcpProcess),
  // and inline AcpChangedFilesStrip is absent from the main timeline card.
  const group = log.locator('[data-acp-subagent-group]').first();
  await expect(group).toBeVisible();
  await expect(group).toHaveAttribute('data-open', 'true');
  await expect(group).toHaveAttribute('data-count', '3');
  await expect(group.locator('[data-acp-subagent="child-live-1"]')).toBeVisible();
  await expect(group.locator('[data-acp-subagent="child-fresh-2"]')).toBeVisible();
  await expect(group.locator('[data-acp-subagent="child-done-3"]')).toHaveCount(0);
  await group.locator('[data-acp-subagent-done-toggle="1"]').click();
  await expect(group.locator('[data-acp-subagent="child-done-3"]')).toBeVisible();
  await expect(group.locator('[data-acp-subagent="child-live-1"] [data-acp-changed-files]')).toHaveCount(0);

  // Open right-hand AcpSubagentInspector for running child-live-1: check changed files & nested tree drill-down!
  await group.locator('[data-acp-subagent-inspect="child-live-1"]').click();
  const inspector = body.locator('[data-acp-subagent-inspector]');
  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveAttribute('data-selected-subagent', 'child-live-1');
  await expect(inspector.locator('[data-acp-subagent-files]')).toContainText('sub.rs');
  await expect(inspector.locator('[data-acp-subagent-tree-item="grandchild-1"]')).toBeVisible();

  // Drill into nested grandchild via tree, verify breadcrumb, and jump back to parent!
  await inspector.locator('[data-acp-subagent-tree-item="grandchild-1"]').click();
  await expect(inspector).toHaveAttribute('data-selected-subagent', 'grandchild-1');
  await expect(inspector.locator('[data-acp-subagent-breadcrumb]')).toContainText('后端单测子任务');
  await expect(inspector).toContainText('已确认 12 个契约结构全部匹配。');
  await inspector.locator('[data-acp-subagent-crumb="child-live-1"]').click();
  await expect(inspector).toHaveAttribute('data-selected-subagent', 'child-live-1');

  // Blur focus out of the inspector (simulating watching passively while task runs),
  // then complete all subagents & finish turn -> group auto-collapses AND Inspector auto-closes!
  await log.focus();
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'codex-sub-ui');
    const settled = conv.timeline.map((item: any) => (
      item.kind === 'subagent' ? { ...item, state: 'completed', stopReason: 'end_turn' } : item
    ));
    settled.push(
      { kind: 'message', id: 'final-reply', role: 'agent', text: '所有并行子任务已完成。', truncated: false, turnId: 'turn-1', subagent: null },
      { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' },
    );
    (window as any).__acpSessionState('codex-sub-ui', { state: 'ready', timeline: settled, seq: 2 });
  });

  // R14: Inspector auto-closed, process auto-folded, and completed parallel subagents folded cleanly inside AcpProcess!
  await expect(inspector).toHaveCount(0);
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await expect(log.locator('[data-acp-subagent-group]')).toHaveCount(0);

  // History is zero-loss: expanding AcpProcess reveals all 3 completed subagents with unified "已完成" copy, and Inspect re-opens Inspector!
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc.locator('[data-acp-subagent="child-live-1"]')).toBeVisible();
  await expect(proc.locator('[data-acp-subagent="child-live-1"]')).toContainText('已完成');
  await expect(proc.locator('[data-acp-subagent="child-live-1"]')).not.toContainText('已停下');
  await proc.locator('[data-acp-subagent-inspect="child-live-1"]').click();
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('[data-acp-subagent-files]')).toContainText('sub.rs');
  // Manual close works immediately.
  await body.getByRole('button', { name: '关闭子任务详情' }).click();
  await expect(inspector).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('a file link stays independent of a long code fold and wide reply content scrolls locally in a split', async ({ page }) => {
  const path = 'src/features/settings/components/longFolderName/WorkspacePreferencePanel.ts';
  const code = Array.from({ length: 18 }, (_, i) => `const option${i} = '${'workspace'.repeat(12)}';`);
  const reply = [
    '| Version | Previously configured directory | Current working directory | Owner |',
    '| --- | --- | --- | --- |',
    '| v2 | src/previous-project/ | src/current-project/ | local |',
    '',
    '```ts:' + path, ...code, '```',
  ].join('\n');
  await installAcpMock(page, { conversations: [snapshot({
    id: 'named-code',
    directory: 'C:/work',
    timeline: [userMessage('user-1', '核对设置'), agentMessage('reply-1', reply)],
  })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="named-code"]');
  // Constrain the width only. The pane's flex growth is what gives the timeline its height.
  await body.evaluate((node) => { (node as HTMLElement).style.maxWidth = '320px'; });
  await expect(body).toHaveCSS('width', '320px');
  const block = body.locator('[data-acp-code]');
  const open = block.locator('[data-code-path-open]');
  const fold = block.locator('[data-code-fold]');
  await expect(open).toHaveAccessibleName(path);
  await expect(block.locator('button button')).toHaveCount(0);
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(fold).toContainText('18 行');
  expect(await body.locator('table').evaluate((table) => table.scrollWidth > table.parentElement!.clientWidth)).toBe(true);
  const log = body.getByRole('log');
  expect(await log.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  expect(await block.locator('pre').evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await block.locator('[data-code-wrap]').click();
  await expect.poll(() => block.locator('pre').evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await fold.press('Enter');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Tab');
  await expect(open).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.opens)).toContainEqual(['named-code', path]);
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await fold.press('Space');
  await expect(block.locator('pre')).toBeVisible();
  await expect(block.locator('[data-code-wrap]')).toHaveAttribute('aria-pressed', 'true');
});

test('R2: CodeBlock line numbers & workspace path header, Mermaid zoom lightbox & search toggle fix, and long-reply fold across light/dark themes and 1360/720 widths', async ({ page }) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  const longParagraph = Array.from({ length: 50 }, (_, i) => `第 ${i + 1} 行长回复详细分析内容，用于验证超长回复折叠与展开能力。`).join('\n');
  const replyText = [
    '下面是带路径声明的代码块与架构图：',
    '',
    '```ts:src/utils/cache.ts',
    'export function readCache(key: string) {',
    '  return key.trim();',
    '}',
    '```',
    '',
    '```mermaid',
    'graph TD',
    '  Client --> Relay',
    '  Relay --> Host',
    '```',
    '',
    longParagraph,
  ].join('\n');

  await installAcpMock(page, {
    theme: 'dark',
    conversations: [
      snapshot({
        id: 'r2-read',
        directory: 'C:/work',
        info: { title: 'R2 阅读与图表验证', updatedAt: null, usage: null },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '展示代码、流程图与详细报告', truncated: false, turnId: 't1', subagent: null },
          { kind: 'message', id: 'a1', role: 'agent', text: replyText, truncated: false, turnId: 't1', subagent: null },
          { kind: 'turn', id: 'te1', turnId: 't1', reason: 'end_turn' },
        ],
      }),
    ],
  });

  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 1360) {
      await openWorkbench(page);
    }
    const body = page.locator('[data-acp-body="r2-read"]');
    await expect(body).toBeVisible();

    // 1. CodeBlock renders line numbers and clickable safe workspace path header.
    const codeBlock = body.locator('[data-acp-code][data-language="ts"]').first();
    await expect(codeBlock).toBeVisible();
    await expect(codeBlock.locator('[data-code-line-numbers="true"]')).toBeVisible();
    const pathBtn = codeBlock.locator('[data-code-path-open]');
    await expect(pathBtn).toHaveAttribute('data-code-path', 'src/utils/cache.ts');
    if (width === 1360) {
      await pathBtn.click();
      await expect.poll(() => page.evaluate(() => (window as any).__acpTest.opens)).toContainEqual(['r2-read', 'src/utils/cache.ts']);
    }

    // 2. Mermaid renders diagram, supports click-to-open zoom lightbox, and allows switching back to Diagram during search!
    const mermaid = body.locator('[data-acp-mermaid]').first();
    await expect(mermaid).toBeVisible();
    await expect(mermaid).toHaveAttribute('data-mermaid-mode', 'diagram');

    if (width === 1360) {
      await mermaid.locator('[data-mermaid-diagram]').click();
      const lightbox = page.locator('[data-mermaid-lightbox]');
      await expect(lightbox).toBeVisible();
      await lightbox.locator('[data-mermaid-zoom-in]').click();
      await expect(lightbox.locator('[data-mermaid-zoom-reset]')).toHaveText('125%');
      await lightbox.locator('[data-mermaid-lightbox-close]').click();
      await expect(lightbox).toHaveCount(0);

      // Open in-page find matching inside Mermaid source -> switches to source, then user can still toggle back to Diagram!
      await page.locator('[data-tool="more"]').click();
      await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
      const findInput = page.locator('[role="search"][data-find-mode] input[type="search"]');
      await expect(findInput).toBeVisible();
      await findInput.fill('Relay');
      await expect(mermaid).toHaveAttribute('data-mermaid-mode', 'source');
      await mermaid.locator('[data-mermaid-view="diagram"]').click();
      await expect(mermaid).toHaveAttribute('data-mermaid-mode', 'diagram');
      await findInput.focus();
      await page.keyboard.press('Escape');
      await expect(findInput).toHaveCount(0);
    }

    // 3. Long agent reply exposes fold/expand toggle and turn metadata bar.
    const agentMsg = body.locator('[data-item-id="a1"]');
    const foldBtn = agentMsg.locator('[data-acp-agent-fold]');
    await expect(foldBtn).toBeVisible();
    if (width === 1360) {
      await foldBtn.click();
      await expect(agentMsg.locator('[data-agent-folded="true"]')).toBeVisible();
      await foldBtn.click();
      await expect(agentMsg.locator('[data-agent-folded="true"]')).toHaveCount(0);
    }

    // Toggle theme to light on 720px pass to cover both light & dark themes cleanly.
    if (width === 720) {
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
      await expect(codeBlock).toBeVisible();
    }
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test.describe('touch history', () => {
  test.use({ hasTouch: true, isMobile: true });
  test('touch rows keep the secondary actions next to long titles and open only the requested history', freshPage('touch context options'), async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 480 });
    const title = '审阅桌面应用工作台历史会话中的改动并保留备注'.repeat(8);
    await installAcpMock(page, {
      conversations: [snapshot({ id: 'a1', agent: HISTORY_AGENT, timeline: [agentMessage('m1', '已完成。')] })],
      nativeSessions: [[{
        nativeId: 'long-title', cwd: 'C:/project/work', title, updatedAt: '2026-12-18T10:00:00Z', current: false,
      }]],
    });
    await openWorkbench(page);
    await page.locator('[data-tool="more"]').tap();
    await page.locator('[data-workbench-menu="root"] [role="menuitem"]', { hasText: '历史会话' }).tap();
    const row = page.locator('[data-native-id="long-title"]');
    const trigger = row.locator('[aria-haspopup="menu"]');
    const copy = row.locator('[data-acp-history-copy-id]');
    await expect(copy.locator('..')).toHaveCSS('opacity', '1');
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await expect(row.locator('strong')).toHaveAttribute('title', title);
    expect(await row.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await trigger.tap();
    await expect(page.getByRole('menuitem', { name: '删除' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await row.locator('strong').tap();
    await expect(row).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.at(-1)?.resumeNativeId)).toBe('long-title');
  });
});

test('R12 history: search and footer stay put, a directory is named once, and the row menu holds fork and delete', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const sessions = Array.from({ length: 30 }, (_, index) => ({
    nativeId: `native-${index}`, cwd: index % 3 === 2 ? 'C:/repos/demo-worktree' : 'C:/repos/demo', title: `历史条目 ${index}`, updatedAt: '2026-12-18T10:00:00Z', current: false,
  }));
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', agent: HISTORY_AGENT, timeline: [agentMessage('m1', '已完成。')] })],
    nativeSessions: [sessions, [{ ...sessions[0], nativeId: 'native-more', title: '第二页条目' }]],
  });
  await openWorkbench(page);
  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [role="menuitem"]', { hasText: '历史会话' }).click();
  const dialog = page.locator('dialog[open]');
  const rows = dialog.locator('[data-acp-history-native-id]');
  await expect(rows).toHaveCount(30);

  // Before the redesign ten rows fitted this window.
  const fitting = () => rows.evaluateAll((nodes) => {
    let box = nodes[0].parentElement!;
    while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement!;
    const frame = box.getBoundingClientRect();
    return nodes.filter((node) => { const row = node.getBoundingClientRect(); return row.top >= frame.top && row.bottom <= frame.bottom; }).length;
  });
  expect(await fitting()).toBeGreaterThanOrEqual(15);
  await expect(dialog.getByText('C:/repos/demo', { exact: true })).toHaveCount(1);
  await expect(dialog.getByText('C:/repos/demo-worktree', { exact: true })).toHaveCount(1);

  // Only the list scrolls.
  const filter = dialog.locator('[data-acp-history-filter]');
  const refresh = dialog.locator('[data-acp-history-retry]');
  const fixed = async () => [(await filter.boundingBox())!.y, (await refresh.boundingBox())!.y];
  // The dialog opens with a 3% scale and a 10px slide: positions read during it are not where things stay.
  await dialog.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
  const before = await fixed();
  await rows.last().scrollIntoViewIfNeeded();
  await expect(rows.last()).toBeInViewport({ ratio: 1 });
  await expect(rows.first()).not.toBeInViewport();
  expect(await fixed()).toEqual(before);

  // Arrows follow the order on screen, directory by directory, and stay clear of the headings.
  await filter.locator('input').press('ArrowDown');
  await filter.locator('input').press('ArrowDown');
  await filter.locator('input').press('ArrowDown');
  await expect(dialog.locator('[data-active]')).toHaveAttribute('data-native-id', 'native-3');
  await expect(dialog.locator('[data-active]')).toBeInViewport({ ratio: 1 });

  // Keys inside the row menu stay there; delete asks first and Escape does not lose the dialog.
  const row = dialog.locator('[data-native-id="native-4"]');
  const trigger = row.locator('[aria-haspopup="menu"]');
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  const menu = dialog.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveCount(2);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(row).toContainText('删除后无法恢复');
  await expect(row.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(row).not.toContainText('删除后无法恢复');
  await expect(trigger).toBeFocused();
  await trigger.click();
  await menu.getByRole('menuitem', { name: '删除' }).click();
  await row.getByRole('button', { name: '确认删除' }).click();
  await expect(row).toHaveCount(0);

  await dialog.getByRole('button', { name: '加载更多' }).click();
  await expect(rows).toHaveCount(30);
  await expect(dialog.getByText('C:/repos/demo', { exact: true })).toHaveCount(1);

  // The narrow window keeps every control inside the dialog.
  await page.setViewportSize({ width: 720, height: 720 });
  expect(await dialog.evaluate((node) => [...node.querySelectorAll('*')].every((child) => child.scrollWidth <= child.clientWidth + 1 || getComputedStyle(child).overflowX !== 'visible' || getComputedStyle(child).display === 'inline'))).toBe(true);
  await expect(refresh).toBeInViewport({ ratio: 1 });

  // Enter resumes the marked row.
  await filter.locator('input').press('ArrowDown');
  const chosen = await dialog.locator('[data-active]').getAttribute('data-native-id');
  await filter.locator('input').press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(chosen).toBe('native-0');
});

const historyEntry = (cwd: string) => (index: number) => ({ nativeId: `n${index}`, cwd, title: `历史条目 ${index}`, updatedAt: null, current: false });

/** Two directories; the second page belongs to the first one, so its rows land above rows already shown. */
async function openTwoDirectoryHistory(page: Page) {
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', agent: HISTORY_AGENT, timeline: [agentMessage('m1', '已完成。')] }),
      snapshot({ id: 'a2', state: 'closed', nativeSessionId: 'n11', agent: HISTORY_AGENT, timeline: [agentMessage('m2', '已完成。')] }),
    ],
    nativeSessions: [
      [...[0, 1, 2, 3, 4, 5].map(historyEntry('C:/a')), ...[10, 11, 12, 13, 14, 15].map(historyEntry('C:/b'))],
      [50, 51].map(historyEntry('C:/a')),
    ],
  });
  await openWorkbench(page);
  await pickSession(page, 'a1');
  await page.getByRole('region', { name: '当前会话' }).locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [role="menuitem"]', { hasText: '历史会话' }).click();
  const dialog = page.locator('dialog[open]');
  const rows = dialog.locator('[data-native-id]');
  await expect(rows).toHaveCount(12);
  const search = dialog.locator('[data-acp-history-filter] input');
  await expect(search).toBeFocused();
  /** By keyboard, so the pointer never marks a row on the way. */
  const ask = async (id: string) => {
    await dialog.locator(`[data-native-id="${id}"] [aria-haspopup="menu"]`).press('Enter');
    await dialog.getByRole('menu').getByRole('menuitem', { name: '删除' }).press('Enter');
    const row = dialog.locator(`[data-native-id="${id}"]`);
    await expect(row).toContainText('删除后无法恢复');
    // The question takes the focus a frame later; a key sent before that would land on the other answer.
    await expect(row.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  };
  return {
    dialog, rows, search,
    marked: dialog.locator('[data-active]'),
    row: (id: string) => dialog.locator(`[data-native-id="${id}"]`),
    more: () => dialog.getByRole('button', { name: '加载更多' }).press('Enter'),
    refresh: () => dialog.locator('[data-acp-history-retry]').press('Enter'),
    down: async (times: number) => { for (let i = 0; i < times; i += 1) await search.press('ArrowDown'); },
    ask,
    remove: async (id: string) => {
      await ask(id);
      await dialog.locator(`[data-native-id="${id}"]`).getByRole('button', { name: '确认删除' }).press('Enter');
      await expect(dialog.locator(`[data-native-id="${id}"]`)).toHaveCount(0);
    },
  };
}

/** Every delete waits for `__answerDelete(reason?)`. */
const holdDeletes = (page: Page) => page.evaluate(() => {
  const internals = (window as any).__TAURI_INTERNALS__;
  const invoke = internals.invoke.bind(internals);
  internals.invoke = (command: string, args: unknown) => command === 'acp_delete_native_session'
    ? new Promise((resolve, reject) => { (window as any).__answerDelete = (reason?: string) => (reason ? reject({ message: reason }) : resolve(null)); })
    : invoke(command, args);
});

const resumedIds = (page: Page) => page.evaluate(() => (window as any).__acpTest.launches.map((entry: any) => entry.resumeNativeId ?? null));

test('R12 history: Enter resumes the marked session after another page lands above it', async ({ page }) => {
  const history = await openTwoDirectoryHistory(page);
  await history.down(8);
  await expect(history.marked).toHaveAttribute('data-native-id', 'n11');
  await history.more();
  await expect(history.rows).toHaveCount(14);
  await expect(history.marked).toHaveAttribute('data-native-id', 'n11');
  await history.search.press('Enter');
  await expect(history.dialog).toHaveCount(0);
  expect(await resumedIds(page)).toEqual(['n11']);
});

test('R12 history: the mark stays on its session through every list change and is dropped with it', async ({ page }) => {
  const history = await openTwoDirectoryHistory(page);
  const { marked, rows, search } = history;
  await history.down(8);
  await history.more();
  await expect(rows).toHaveCount(14);

  // A refresh takes the second page away again, above the marked row.
  await history.refresh();
  await expect(rows).toHaveCount(12);
  await expect(marked).toHaveAttribute('data-native-id', 'n11');

  // Filtering keeps a row that still matches.
  await search.fill('C:/b');
  await expect(rows).toHaveCount(6);
  await expect(marked).toHaveAttribute('data-native-id', 'n11');
  await search.fill('');
  await expect(rows).toHaveCount(12);
  await expect(marked).toHaveAttribute('data-native-id', 'n11');

  // Another row deleted above it.
  await history.remove('n0');
  await expect(marked).toHaveAttribute('data-native-id', 'n11');

  // The session opens, then closes, in another tab.
  for (const [state, count] of [['ready', 1], ['closed', 0]] as const) {
    await page.evaluate((next) => (window as any).__acpSessionState('a2', { state: next }), state);
    await expect(history.row('n11').locator('[data-acp-history-open-badge]')).toHaveCount(count);
    await expect(marked).toHaveAttribute('data-native-id', 'n11');
  }

  // Filtered out: dropped, and not brought back with the row.
  await search.fill('C:/a');
  await expect(rows).toHaveCount(5);
  await expect(marked).toHaveCount(0);
  await search.press('Enter');
  await search.fill('');
  await expect(rows).toHaveCount(11);
  await expect(marked).toHaveCount(0);

  // Deleted: the row that takes its place is not marked.
  await history.down(1);
  await expect(marked).toHaveAttribute('data-native-id', 'n1');
  await history.remove('n1');
  await expect(marked).toHaveCount(0);
  await search.press('Enter');

  // Gone after a refresh, and still unmarked when the next page returns it.
  await history.more();
  await expect(rows).toHaveCount(12);
  await search.fill('n50');
  await expect(rows).toHaveCount(1);
  await history.down(1);
  await search.fill('');
  await expect(marked).toHaveAttribute('data-native-id', 'n50');
  await history.refresh();
  await expect(rows).toHaveCount(12);
  await expect(history.row('n50')).toHaveCount(0);
  await expect(marked).toHaveCount(0);
  await search.press('Enter');
  await history.more();
  await expect(rows).toHaveCount(14);
  await expect(marked).toHaveCount(0);

  await expect(history.dialog).toBeVisible();
  expect(await resumedIds(page)).toEqual([]);
});

/** Sends a composition step and the keys that go with it in one task, as an input method does. */
const imeKeys = (search: Locator, step: 'compositionstart' | 'compositionend', keys: string[], init: KeyboardEventInit) => search.evaluate((node, input) => {
  node.dispatchEvent(new CompositionEvent(input.step, { bubbles: true, data: '条目' }));
  return input.keys.map((key) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...input.init });
    node.dispatchEvent(event);
    return event.defaultPrevented;
  });
}, { step, keys, init });

/** A search in progress with a marked row, and the check that no key has touched either. */
async function searchMarkedHistory(page: Page) {
  const history = await openTwoDirectoryHistory(page);
  await history.search.fill('条目');
  await history.down(2);
  const untouched = async () => {
    await expect(history.dialog).toBeVisible();
    await expect(history.search).toHaveValue('条目');
    await expect(history.marked).toHaveAttribute('data-native-id', 'n1');
    expect(await resumedIds(page)).toEqual([]);
  };
  return { ...history, untouched };
}

test('R12 history: keys pressed while composing neither move the mark, resume, nor clear the search', async ({ page }) => {
  const { search, untouched } = await searchMarkedHistory(page);
  // Whether or not the key itself says so.
  for (const init of [{ isComposing: true }, { keyCode: 229 }, {}]) {
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
      await imeKeys(search, 'compositionstart', [key], init);
      await untouched();
    }
  }
});

test('R12 history: a key that confirms a composition is not also an answer, the next one is', async ({ page }) => {
  const { dialog, marked, search, untouched } = await searchMarkedHistory(page);
  // WKWebView ends the composition first, then sends the confirming key as an ordinary one.
  await imeKeys(search, 'compositionstart', [], {});
  await imeKeys(search, 'compositionend', ['Enter'], { isComposing: false, keyCode: 13 });
  await untouched();
  await imeKeys(search, 'compositionstart', [], {});
  // Prevented, or the browser would go on to close the dialog.
  expect(await imeKeys(search, 'compositionend', ['Escape'], { isComposing: false, keyCode: 27 })).toEqual([true]);
  await untouched();

  // Deliberate wait: the guard after a composition is a time window (60 ms), with nothing to observe.
  await page.waitForTimeout(100);
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(dialog).toBeVisible();
  await expect(marked).toHaveAttribute('data-native-id', 'n1');
  await search.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await resumedIds(page)).toEqual(['n1']);
});

test('R12 history: a search box that disappears while composing does not leave the keys blocked', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', agent: HISTORY_AGENT, timeline: [agentMessage('m1', '已完成。')] })],
    nativeSessions: [[0, 1, 2].map(historyEntry('C:/a'))],
  });
  await openWorkbench(page);
  await page.getByRole('region', { name: '当前会话' }).locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [role="menuitem"]', { hasText: '历史会话' }).click();
  const dialog = page.locator('dialog[open]');
  const search = dialog.locator('[data-acp-history-filter] input');
  await expect(search).toBeFocused();
  // Two sessions are too few for a search box: a delete answered mid-composition takes it away.
  await holdDeletes(page);
  await dialog.locator('[data-native-id="n2"] [aria-haspopup="menu"]').press('Enter');
  await dialog.getByRole('menu').getByRole('menuitem', { name: '删除' }).press('Enter');
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: '确认删除' }).press('Enter');
  await search.focus();
  await imeKeys(search, 'compositionstart', [], {});
  await page.evaluate(() => (window as any).__answerDelete());
  await expect(search).toHaveCount(0);
  await expect(dialog.locator('[data-acp-history]')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(dialog.locator('[data-active]')).toHaveAttribute('data-native-id', 'n0');
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await resumedIds(page)).toEqual(['n0']);
});

test('R12 history: a delete question leaves with its row and gives the keyboard back', async ({ page }) => {
  const history = await openTwoDirectoryHistory(page);
  const { dialog, marked, rows, search } = history;
  const asking = dialog.locator('[data-asking]');

  // Filtered out: the arrows work at once, and the question does not come back with the row.
  await history.ask('n0');
  await search.fill('C:/b');
  await expect(rows).toHaveCount(6);
  await history.down(1);
  await expect(marked).toHaveAttribute('data-native-id', 'n10');
  await search.fill('');
  await expect(rows).toHaveCount(12);
  await expect(asking).toHaveCount(0);

  // A question whose row stays in the list stays too.
  await history.ask('n0');
  await search.fill('C:/a');
  await expect(rows).toHaveCount(6);
  await expect(asking).toHaveAttribute('data-native-id', 'n0');
  await dialog.getByRole('button', { name: '取消', exact: true }).press('Enter');
  await expect(history.row('n0').locator('[aria-haspopup="menu"]')).toBeFocused();
  await search.fill('');
  await expect(rows).toHaveCount(12);
  await history.down(1);
  await expect(marked).toHaveAttribute('data-native-id', 'n0');

  // Gone after a refresh, with the keyboard on the question that disappears.
  await history.more();
  await expect(rows).toHaveCount(14);
  await page.evaluate(() => { (window as any).__acpTest.holdHistory = true; });
  await history.refresh();
  await history.ask('n50');
  await expect(asking.getByRole('button', { name: '取消' })).toBeFocused();
  await page.evaluate(() => (window as any).__acpReleaseHistory());
  await expect(rows).toHaveCount(12);
  await expect(search).toBeFocused();
  await expect(marked).toHaveAttribute('data-native-id', 'n0');
  await page.keyboard.press('ArrowDown');
  await expect(marked).toHaveAttribute('data-native-id', 'n1');
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await resumedIds(page)).toEqual(['n1']);
});

test('R12 history: a delete already sent keeps its question until it is answered', async ({ page }) => {
  const history = await openTwoDirectoryHistory(page);
  const { dialog, marked, rows, search } = history;
  const asking = dialog.locator('[data-asking]');
  await holdDeletes(page);

  // Out of sight and back while the request is on its way.
  await history.ask('n0');
  await asking.getByRole('button', { name: '确认删除' }).press('Enter');
  await search.fill('C:/b');
  await expect(rows).toHaveCount(6);
  await search.fill('');
  await expect(asking).toHaveAttribute('data-native-id', 'n0');
  await expect(asking.getByRole('button', { name: '确认删除' })).toBeDisabled();

  // Refused while out of sight: the reason shows and the keyboard is free.
  await search.fill('C:/b');
  await page.evaluate(() => (window as any).__answerDelete('正在使用'));
  await expect(dialog.locator('[data-acp-history-error]')).toContainText('正在使用');
  await history.down(1);
  await expect(marked).toHaveAttribute('data-native-id', 'n10');
  await search.fill('');
  await expect(rows).toHaveCount(12);
  await expect(asking).toHaveCount(0);

  // Accepted while out of sight: the row is gone.
  await history.ask('n0');
  await asking.getByRole('button', { name: '确认删除' }).press('Enter');
  await search.fill('C:/b');
  await page.evaluate(() => (window as any).__answerDelete());
  await expect(dialog.locator('[data-acp-history-filter-count]')).toContainText('11');
  await search.fill('');
  await expect(rows).toHaveCount(11);
  await expect(history.row('n0')).toHaveCount(0);
});

test('R12 history: rows moving under a resting pointer do not take the mark', async ({ page }) => {
  const history = await openTwoDirectoryHistory(page);
  await history.row('n1').hover();
  await expect(history.marked).toHaveAttribute('data-native-id', 'n1');
  await history.down(1);
  await expect(history.marked).toHaveAttribute('data-native-id', 'n2');
  // Desktop browsers re-send a mouse move without movement when content shifts under the
  // pointer; headless Chromium does not, so the event is sent here.
  await history.row('n4').dispatchEvent('mousemove', { bubbles: true, movementX: 0, movementY: 0 });
  await history.search.press('Enter');
  await expect(history.dialog).toHaveCount(0);
  expect(await resumedIds(page)).toEqual(['n2']);
});

test('R12 history: starting over with a summary keeps its actions in reach on a short window', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 600 });
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', agent: { ...HISTORY_AGENT, sessionCapabilities: { ...HISTORY_AGENT.sessionCapabilities, fork: false } }, timeline: [userMessage('u1', '整理历史'), agentMessage('m1', '已完成。')] })],
    nativeSessions: [Array.from({ length: 20 }, (_, index) => ({ nativeId: `native-${index}`, cwd: 'C:/repos/demo', title: `历史条目 ${index}`, updatedAt: null, current: false }))],
  });
  await openWorkbench(page);
  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [role="menuitem"]', { hasText: '历史会话' }).click();
  const dialog = page.locator('dialog[open]');
  await dialog.locator('[data-acp-history-summary-new]').click();
  await expect(dialog.locator('[data-acp-summary-editor]')).toBeVisible();
  const confirm = dialog.locator('[data-acp-summary-confirm]');
  await confirm.scrollIntoViewIfNeeded();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await expect(dialog.locator('[data-native-id]').first()).toBeInViewport();
});

/* Find reveals a match when the reader asks for it: a new search, a step, or find opened again. */

const FIND_FILLER = '用于撑开时间线高度的正文内容。'.repeat(14);

/** Matches of FIND_MARKER in `marked` turns near the top of a conversation that ends far below. */
function findConversation(id: string, marked: number[], turns = 30) {
  const timeline = Array.from({ length: turns }, (_, index) => [
    userMessage(`u-${index}`, `提问 ${index + 1}`, `turn-${index}`),
    agentMessage(`a-${index}`, `${marked.includes(index) ? 'FIND_MARKER ' : ''}第 ${index + 1} 轮回复：${FIND_FILLER}`, { turnId: `turn-${index}` }),
  ]).flat();
  return snapshot({ id, timeline });
}

const findBox = (page: Page) => page.locator('input[placeholder*="查找"]').first();
const conversationLog = (page: Page, id: string) => page.locator(`[data-acp-body="${id}"]`).getByRole('log');
const currentMark = (page: Page, itemId: string) => conversationLog(page, 'a1').locator(`[data-item-id="${itemId}"] mark[data-find-current]`).first();
const pickSession = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`).click();

async function openFind(page: Page) {
  await page.getByRole('region', { name: '当前会话' }).locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
  await expect(findBox(page)).toBeVisible();
}

async function goLatest(page: Page) {
  const latest = page.locator('[data-pane-session="a1"] [data-acp-jump-latest]');
  await latest.click();
  await expect(latest).toBeHidden();
  await expectAtLatest(page);
}

async function expectAtLatest(page: Page) {
  await expect.poll(async () => (await logMetrics(page, 'a1'))?.gapToBottom ?? 999).toBeLessThanOrEqual(2);
}

test('R4 find: a refresh that moves the current match to another message leaves the view at the latest output', async ({ page }) => {
  await installAcpMock(page, { conversations: [findConversation('a1', [0, 4])] });
  await openWorkbench(page);
  await openFind(page);
  await findBox(page).fill('FIND_MARKER');
  await expect(currentMark(page, 'a-0')).toBeInViewport();
  await goLatest(page);

  // The host trims the oldest turn, so the first match is now another message.
  await page.evaluate(() => {
    const conversation = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    (window as any).__acpSessionState('a1', { timeline: conversation.timeline.slice(2), seq: 40 });
  });
  await expect(page.locator('[role="search"]').getByText('1 / 1')).toBeVisible();
  // Deliberate window: find refreshes on a delay; nothing may move the view within it.
  await page.waitForTimeout(400);
  await expectAtLatest(page);

  await findBox(page).press('Enter');
  await expect(currentMark(page, 'a-4')).toBeInViewport();
});

test('R4 find: closed in the other pane of a split, opening it again from this pane by keyboard goes to the match', async ({ page }) => {
  await installAcpMock(page, { conversations: [findConversation('a1', [0, 9]), findConversation('a2', [0])] });
  await openWorkbench(page);
  await pickSession(page, 'a1');
  await page.locator('[role="tab"][data-session-id="a2"]').click({ button: 'right' });
  await page.locator('[data-workbench-menu="root"] [data-session-menu-open-beside]').click();
  await expect(page.locator('[data-pane-session="a2"]')).toBeVisible();
  await pickSession(page, 'a1');
  await openFind(page);
  await findBox(page).fill('FIND_MARKER');
  await expect(currentMark(page, 'a-0')).toBeInViewport();
  await goLatest(page);
  await pickSession(page, 'a2');
  await expect(page.locator('[data-pane-session="a2"][data-focused]')).toBeVisible();
  await findBox(page).press('Escape');
  await expect(findBox(page)).toBeHidden();
  // The keyboard reaches the first pane without selecting it, and its menu opens find there.
  await page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea').focus();
  await page.keyboard.press('Shift+F10');
  await page.locator('[data-workbench-menu="root"]').getByRole('menuitem', { name: '会话操作…' }).click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-find]').click();
  await expect(page.locator('[data-pane-session="a1"][data-focused]')).toBeVisible();
  await expect(findBox(page)).toHaveValue('FIND_MARKER');
  await expect(currentMark(page, 'a-0')).toBeInViewport();
});

for (const state of ['ready', 'ended'] as const) {
  test(`R4 find: back in ${state === 'ready' ? 'a live' : 'an ended'} conversation without a match, the earlier search goes to its match`, async ({ page }) => {
    await installAcpMock(page, { conversations: [
      { ...findConversation('a1', [0, 9]), state },
      snapshot({ id: 'a2', timeline: [agentMessage('b-0', '只在这里出现 ONLY_HERE')] }),
    ] });
    await openWorkbench(page);
    await pickSession(page, 'a1');
    await openFind(page);
    await findBox(page).fill('FIND_MARKER');
    await expect(currentMark(page, 'a-0')).toBeInViewport();
    await findBox(page).press('Enter');
    await expect(currentMark(page, 'a-9')).toBeInViewport();
    await goLatest(page);
    await pickSession(page, 'a2');
    await expect(conversationLog(page, 'a1')).toBeHidden();
    await findBox(page).fill('ONLY_HERE');
    await expect(conversationLog(page, 'a2').locator('mark[data-find-current]')).toBeVisible();
    await pickSession(page, 'a1');
    await expect(conversationLog(page, 'a1')).toBeVisible();
    await expect(page.locator('[role="search"] [data-empty="true"]')).toBeVisible();
    await expectAtLatest(page);
    await findBox(page).fill('FIND_MARKER');
    await expect(currentMark(page, 'a-0')).toBeInViewport();
  });
}
