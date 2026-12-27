import type { Locator, Page } from '@playwright/test';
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

/** Two directories; the second page belongs to the first one, so its rows land above rows already shown. */

/** Every delete waits for `__answerDelete(reason?)`. */

/** Sends a composition step and the keys that go with it in one task, as an input method does. */

/** A search in progress with a marked row, and the check that no key has touched either. */

/* Find reveals a match when the reader asks for it: a new search, a step, or find opened again. */

const FIND_FILLER = '用于撑开时间线高度的正文内容。'.repeat(14);

/** Matches of FIND_MARKER in `marked` turns near the top of a conversation that ends far below. */

const findBox = (page: Page) => page.locator('input[placeholder*="查找"]').first();

