import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const SECRET_TOKEN_A = '{{cliora-secret:11111111-1111-4111-8111-111111111111}}';
const SECRET_TOKEN_B = '{{cliora-secret:22222222-2222-4222-8222-222222222222}}';
const SECRET_TOKEN_C = '{{cliora-secret:33333333-3333-4333-8333-333333333333}}';

const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const inputOf = (panel: ReturnType<typeof panelOf>) => panel.locator('[data-acp-composer] textarea');
const stageOf = (page: Page) => page.getByRole('region', { name: '当前会话' });
const moreMenuBtn = (page: Page) => stageOf(page).getByRole('button', { name: '更多终端操作', exact: true });

function userMessage(id: string, text: string, turnId = 'turn-1', extra: Record<string, unknown> = {}) {
  return { kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null, ...extra };
}

function turnEnd(id: string, turnId: string, reason = 'end_turn') {
  return { kind: 'turn' as const, id, turnId, reason };
}

function buildLargeMultiHunkDiff() {
  const baseLines = Array.from({ length: 440 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
  const oldLines = [...baseLines];
  const newLines = [...baseLines];
  // Hunk 1 near top
  oldLines[4] = 'const alpha = "old-1";';
  newLines[4] = 'const alpha = "new-1";';
  // Hunk 2 in middle
  oldLines[60] = 'const beta = "old-2";';
  newLines[60] = 'const beta = "new-2";';
  // Hunk 3 past ROW_LIMIT (400) so jumping to it verifies automatic rowLimit expansion
  oldLines[424] = 'const gamma = "old-3";';
  newLines[424] = 'const gamma = "new-3";';
  return { oldText: `${oldLines.join('\n')}\n`, newText: `${newLines.join('\n')}\n` };
}

test('R1: stage more menu compresses to <=8 top-level items, flips submenu left near right edge, supports full keyboard navigation, and promotes single-item groups', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const richAgent = {
    ...snapshot({ id: 'x' }).agent,
    sessionCapabilities: { list: true, resume: true, delete: true, close: false, fork: true },
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        state: 'running',
        directory: 'C:/work/app',
        agent: richAgent,
        diagnostics: ['stderr warning 1', 'stderr warning 2'],
        timeline: [
          userMessage('u1', '正在排查构建问题'),
          agentMessage('m1', '正在检查中…'),
        ] as never,
      }),
    ],
    sessions: [
      { id: 't1', toolId: 'codex', projectId: null, directory: 'C:/work/term', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 30_000 },
    ],
  });
  await openWorkbench(page);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(panelOf(page, 'a1')).toBeVisible();
  // Wait for deferred focus-on-select to settle so it cannot steal focus mid-menu navigation under load.
  await expect(inputOf(panelOf(page, 'a1'))).toBeFocused();

  const trigger = moreMenuBtn(page);
  await trigger.click();

  const rootMenu = page.locator('[data-workbench-menu="root"]');
  await expect(rootMenu).toBeVisible();
  // The menu starts off-screen for measurement and transitions onto screen in one frame.
  await expect.poll(async () => (await rootMenu.boundingBox())?.x ?? -10000).toBeGreaterThanOrEqual(8);
  const topItems = rootMenu.locator('[role="menuitem"]');
  const topCount = await topItems.count();
  expect(topCount).toBeLessThanOrEqual(8);
  expect(topCount).toBeGreaterThanOrEqual(6);

  // All four logical groups exist, and diagnostics count surfaces on the level-1 group trigger.
  await expect(rootMenu.locator('[data-submenu-id="new-and-branch"]')).toBeVisible();
  await expect(rootMenu.locator('[data-submenu-id="session-and-diagnostics"]')).toContainText('2 条');
  await expect(rootMenu.locator('[data-submenu-id="directory-and-code"]')).toBeVisible();
  const organizeTrigger = rootMenu.locator('[data-submenu-id="organize-and-view"]');
  await expect(organizeTrigger).toBeVisible();

  // Keyboard navigation: walk down to "整理与视图" and open submenu via ArrowLeft (left-flipped near right edge).
  for (let step = 0; step < 8; step += 1) {
    const focusedSubmenu = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.submenuId ?? '');
    if (focusedSubmenu === 'organize-and-view') break;
    await page.keyboard.press('ArrowDown');
  }
  await expect(organizeTrigger).toBeFocused();
  await page.keyboard.press('ArrowLeft');

  const submenu = page.locator('[data-workbench-menu="submenu"][data-submenu-for="organize-and-view"]');
  await expect(submenu).toBeVisible();
  await expect(submenu).toHaveAttribute('data-submenu-side', 'left');
  await expect(submenu.getByRole('menuitem', { name: '重命名会话', exact: true })).toBeFocused();

  // Geometry: submenu flips cleanly to the left of root menu and stays inside viewport bounds.
  await expect.poll(async () => (await submenu.boundingBox())?.x ?? -10000).toBeGreaterThanOrEqual(8);
  const rootBox = (await rootMenu.boundingBox())!;
  const subBox = (await submenu.boundingBox())!;
  expect(subBox.x).toBeGreaterThanOrEqual(8);
  expect(subBox.x + subBox.width).toBeLessThanOrEqual(rootBox.x + 2);
  expect(subBox.y).toBeGreaterThanOrEqual(8);
  expect(subBox.y + subBox.height).toBeLessThanOrEqual(820 - 4);

  // Navigate inside submenu with ArrowDown / End / Home, then close submenu back to parent trigger.
  await page.keyboard.press('ArrowDown');
  await expect(submenu.getByRole('menuitem', { name: '置顶', exact: true })).toBeFocused();
  await page.keyboard.press('End');
  await expect(submenu.getByRole('menuitem', { name: '键盘快捷键', exact: true })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(submenu.getByRole('menuitem', { name: '重命名会话', exact: true })).toBeFocused();

  // Right arrow returns to parent trigger when flipped left.
  await page.keyboard.press('ArrowRight');
  await expect(submenu).toHaveCount(0);
  await expect(organizeTrigger).toBeFocused();

  // Escape on root closes the menu and restores focus to the trigger button.
  await page.keyboard.press('Escape');
  await expect(rootMenu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // Single-item promotion & empty-group pruning: on a terminal session, "新建与分支" only has "再开一个"
  // so it promotes directly to level 1, and empty "会话与诊断" is omitted.
  await page.locator('[role="tab"][data-session-id="t1"]').click();
  await moreMenuBtn(page).click();
  await expect(rootMenu).toBeVisible();
  await expect(rootMenu.locator('[data-submenu-id="new-and-branch"]')).toHaveCount(0);
  await expect(rootMenu.locator('[data-submenu-id="session-and-diagnostics"]')).toHaveCount(0);
  await expect(rootMenu.getByRole('menuitem', { name: '再开一个', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(rootMenu).toHaveCount(0);
});

test('R2: find panel searches across all open ACP conversations, jumps and highlights across sessions, preserves secret tokens, and links to Records', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/auth',
        info: { title: '认证排查', updatedAt: null, usage: null },
        timeline: [
          userMessage('u1', '检查令牌刷新逻辑'),
          agentMessage('m1', `已在认证模块确认令牌刷新逻辑，凭据保持 ${SECRET_TOKEN_A} 原样。`),
          turnEnd('t1-end', 'turn-1'),
        ] as never,
      }),
      snapshot({
        id: 'a2',
        directory: 'C:/work/pay',
        info: { title: '支付网关', updatedAt: null, usage: null },
        timeline: [
          userMessage('u2', '梳理支付回调和令牌刷新逻辑', 'turn-1'),
          { kind: 'message', id: 'th2', role: 'thought', text: '内部思考提到 跨会话定位目标-8842 需要重点核对。', truncated: false, turnId: 'turn-1', subagent: null },
          agentMessage('m2', '支付网关复用令牌刷新逻辑，重点定位标记 跨会话定位目标-8842 已核对完毕。', { turnId: 'turn-1' }),
          turnEnd('t2-end', 'turn-1'),
        ] as never,
      }),
    ],
  });
  await openWorkbench(page);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(panelOf(page, 'a1')).toBeVisible();
  // Wait for deferred focus-on-select to settle so it cannot steal focus mid-menu navigation under load.
  await expect(inputOf(panelOf(page, 'a1'))).toBeFocused();

  // Open Find bar: default scope remains "当前对话".
  await stageOf(page).getByRole('button', { name: '查找对话内容', exact: true }).click();
  const findPanel = stageOf(page).getByRole('search');
  await expect(findPanel).toBeVisible();
  await expect(findPanel.locator('[data-find-scope="current"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(findPanel.locator('[data-find-scope="all"]')).toContainText('2');

  const searchInput = findPanel.getByRole('searchbox');
  await searchInput.fill('跨会话定位目标-8842');
  await expect(findPanel).toContainText('无匹配');

  // Switch to "全部已开对话" -> results list shows match inside session a2 with highlighted mark.
  await findPanel.locator('[data-find-scope="all"]').click();
  await expect(findPanel.locator('[data-find-scope="all"]')).toHaveAttribute('aria-pressed', 'true');
  const groupA2 = findPanel.locator('[data-cross-find-group="a2"]');
  await expect(groupA2).toBeVisible();
  const targetHit = groupA2.locator('[data-cross-find-hit][data-item-id="m2"]').first();
  await expect(targetHit).toBeVisible();
  await expect(targetHit.locator('mark')).toHaveText('跨会话定位目标-8842');

  // Clicking the cross-session hit switches to a2 and reveals + highlights the matched message.
  await targetHit.click();
  await expect(panelOf(page, 'a2')).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="a2"]')).toHaveAttribute('aria-selected', 'true');
  const highlightedInA2 = panelOf(page, 'a2').locator('[data-item-id="m2"] mark').first();
  await expect(highlightedInA2).toBeVisible();
  await expect(highlightedInA2).toHaveText('跨会话定位目标-8842');

  // Common query matches across both open sessions simultaneously.
  await searchInput.fill('令牌刷新逻辑');
  await expect(findPanel.locator('[data-cross-find-group="a1"]')).toBeVisible();
  await expect(findPanel.locator('[data-cross-find-group="a2"]')).toBeVisible();

  // Secret placeholder matches verbatim without regex issues or expansion.
  await searchInput.fill(SECRET_TOKEN_A);
  await expect(findPanel.locator('[data-cross-find-group="a1"]')).toBeVisible();
  await expect(findPanel.locator('[data-cross-find-group="a1"] mark').first()).toHaveText(SECRET_TOKEN_A);

  // Empty cross-session search offers direct Records page link.
  await searchInput.fill('绝对不存在的查询关键词-999');
  await expect(findPanel.locator('[data-cross-find-empty]')).toBeVisible();
  await findPanel.locator('[data-cross-find-records]').click();
  await expect(page.getByRole('heading', { name: '记录', level: 1 })).toBeVisible();
});

test('R3: a confirmed prompt is edited in place and resent on a fork; an unconfirmed one or a non-fork agent keeps the prior-context summary without auto-sending', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const forkAgent = {
    ...snapshot({ id: 'x' }).agent,
    sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true },
  };
  const noForkAgent = {
    ...snapshot({ id: 'x' }).agent,
    sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: false },
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'c-fork',
        nativeSessionId: 'native-main',
        directory: 'C:/work/app',
        agent: forkAgent,
        timeline: [
          // u1 keeps a host-made id; the agent named u2 itself (ADR-4).
          userMessage('u1', '第一轮背景：初始化路由', 'turn-1'),
          agentMessage('m1', '已完成路由初始化。', { turnId: 'turn-1' }),
          turnEnd('t1-end', 'turn-1'),
          userMessage('u2', '第二轮需求：加上灰度开关', 'turn-2', { protocolBound: true }),
          agentMessage('m2', '已加上灰度开关。', { turnId: 'turn-2' }),
          turnEnd('t2-end', 'turn-2'),
        ] as never,
      }),
      snapshot({
        id: 'c-nofork',
        nativeSessionId: 'native-plain',
        directory: 'C:/work/app',
        agent: noForkAgent,
        timeline: [
          userMessage('nu1', '先排查慢查询与索引', 'turn-1'),
          agentMessage('nm1', '已确认缺少联合索引。', { turnId: 'turn-1' }),
          turnEnd('nt1-end', 'turn-1'),
          userMessage('nu2', `请基于索引方案改写查询并保留 ${SECRET_TOKEN_B}`, 'turn-2'),
          agentMessage('nm2', '已输出改写后的查询。', { turnId: 'turn-2' }),
          turnEnd('nt2-end', 'turn-2'),
        ] as never,
      }),
    ],
  });
  await openWorkbench(page);
  const forkPanel = panelOf(page, 'c-fork');
  await expect(forkPanel).toBeVisible();

  // Agent replies expose neither action.
  await expect(forkPanel.locator('[data-item-id="m2"] [data-acp-branch]')).toHaveCount(0);
  await expect(forkPanel.locator('[data-item-id="m2"] [data-acp-edit-resend]')).toHaveCount(0);

  // A prompt the agent never named cannot be a fork point: it keeps the summary continuation.
  const u1 = forkPanel.locator('[data-item-id="u1"]');
  await u1.hover();
  await expect(u1.locator('[data-acp-branch]')).toHaveAttribute('title', /附前置摘要创建新对话/);
  await expect(u1.locator('[data-acp-edit-resend]')).toHaveCount(0);

  // A confirmed prompt offers "edit and resend" in the branch slot, edited in place.
  const u2 = forkPanel.locator('[data-item-id="u2"]');
  await u2.hover();
  await expect(u2.locator('[data-acp-branch]')).toHaveCount(0);
  const editBtn = u2.locator('[data-acp-edit-resend]');
  await expect(editBtn).toBeVisible();
  await editBtn.click();
  const editor = u2.locator('[data-acp-edit-input]');
  await expect(editor).toHaveValue('第二轮需求：加上灰度开关');
  await editor.fill('第二轮需求：改为按用户比例灰度');
  await editor.press('Enter');

  // Enter forks at the message and the new branch sends the edit; no confirmation dialog.
  await expect.poll(async () => (await testState(page)).forks).toEqual([['c-fork', 'native-main', 'u2']]);
  expect((await testState(page)).forkPrompts).toEqual([{ text: '第二轮需求：改为按用户比例灰度', attachments: [] }]);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const forkedPanel = panelOf(page, 'fork-3');
  await expect(forkedPanel).toBeVisible();
  await expect(forkedPanel.locator('[data-role="user"]').last()).toContainText('第二轮需求：改为按用户比例灰度');
  await expect(inputOf(forkedPanel)).toHaveValue('');

  // Original conversation remains untouched and has no polluted draft.
  await page.locator('[role="tab"][data-session-id="c-fork"]').click();
  await expect(forkPanel.locator('[data-acp-edit-input]')).toHaveCount(0);
  await expect(u2).toContainText('第二轮需求：加上灰度开关');
  await expect(inputOf(forkPanel)).toHaveValue('');

  // Fork failure path (R3 AC3): the editor keeps the edit with the reason, the active
  // session stays c-fork, and the original messages and any unsent draft are preserved.
  await inputOf(forkPanel).fill('未发送的原会话草稿内容');
  await page.evaluate(() => { (window as any).__acpTest.failFork = '远端分叉服务不可用'; });
  await u2.hover();
  await editBtn.click();
  await editor.fill('分叉失败也要保留的编辑');
  await editor.press('Enter');
  await expect(u2.locator('[data-acp-edit-error]')).toContainText('远端分叉服务不可用');
  await expect(editor).toHaveValue('分叉失败也要保留的编辑');
  await expect(forkPanel).toBeVisible();
  await expect(page.locator('[role="tab"][data-session-id="c-fork"]')).toHaveAttribute('aria-selected', 'true');
  await expect(forkPanel.locator('[data-item-id="u1"]')).toContainText('第一轮背景：初始化路由');
  await expect(forkPanel.locator('[data-item-id="m2"]')).toContainText('已加上灰度开关。');
  await expect(inputOf(forkPanel)).toHaveValue('未发送的原会话草稿内容');
  await editor.press('Escape');
  await expect(forkPanel.locator('[data-acp-edit-input]')).toHaveCount(0);
  await page.evaluate(() => { (window as any).__acpTest.failFork = null; });

  // Degraded path (fork === false): launches fresh conversation with prior-only summary + original message, no auto-send.
  await page.locator('[role="tab"][data-session-id="c-nofork"]').click();
  const noForkPanel = panelOf(page, 'c-nofork');
  await expect(noForkPanel).toBeVisible();
  const nu2 = noForkPanel.locator('[data-item-id="nu2"]');
  await nu2.hover();
  await nu2.locator('[data-acp-branch]').click();

  await expect.poll(async () => (await testState(page)).launches.length).toBe(1);
  expect((await testState(page)).launches[0]).toMatchObject({
    interaction: 'acp',
    directory: 'C:/work/app',
    initialPrompt: null,
  });
  const degradedPanel = panelOf(page, 'a1');
  await expect(degradedPanel).toBeVisible();
  const prefilled = await inputOf(degradedPanel).inputValue();
  expect(prefilled).toContain('先排查慢查询与索引');
  expect(prefilled).toContain(`请基于索引方案改写查询并保留 ${SECRET_TOKEN_B}`);
  // Original message appears once as the editable tail rather than duplicated inside the prior summary.
  expect(prefilled.split(SECRET_TOKEN_B).length - 1).toBe(1);
  await expect(page.getByRole('status').filter({ hasText: '不支持协议分叉' }).first()).toBeVisible();
  // Only the edited prompt the fork sent; the summary continuation sends nothing.
  expect((await testState(page)).prompts).toEqual([['fork-3', '第二轮需求：改为按用户比例灰度']]);
});

test('R4: retrying a failed turn with lost attachments refills text with missing names and blocks empty send for attachment-only turns', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        state: 'ready',
        lastTurnReason: 'failed',
        timeline: [
          userMessage('u1', '请对照截图与设计稿检查布局', 'turn-1', {
            attachments: [
              { type: 'image', name: 'layout-shot.png', delivery: null },
              { type: 'file', name: 'docs/spec.md', delivery: 'link' },
            ],
          }),
          turnEnd('t1-end', 'turn-1', 'failed'),
        ] as never,
      }),
      snapshot({
        id: 'a2',
        state: 'ready',
        lastTurnReason: 'failed',
        timeline: [
          userMessage('u2', '', 'turn-1', {
            attachments: [{ type: 'image', name: 'only-diagram.png', delivery: null }],
          }),
          turnEnd('t2-end', 'turn-1', 'failed'),
        ] as never,
      }),
    ],
  });
  await openWorkbench(page);

  // Case A: text + lost attachments -> refills text, focuses input, lists both lost attachment names, does not send.
  const panel1 = panelOf(page, 'a1');
  await expect(panel1).toBeVisible();
  await panel1.locator('[data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true }).click();
  await expect(inputOf(panel1)).toHaveValue('请对照截图与设计稿检查布局');
  await expect(inputOf(panel1)).toBeFocused();
  const notice1 = panel1.locator('[data-acp-attach-notice]');
  await expect(notice1).toContainText('layout-shot.png');
  await expect(notice1).toContainText('docs/spec.md');
  expect((await testState(page)).prompts).toEqual([]);

  // Case B: attachment-only lost turn -> never sends empty prompt, focuses composer, names missing file.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  const panel2 = panelOf(page, 'a2');
  await expect(panel2).toBeVisible();
  await panel2.locator('[data-acp-turn-retry]').getByRole('button', { name: '重试', exact: true }).click();
  await expect(inputOf(panel2)).toHaveValue('');
  await expect(inputOf(panel2)).toBeFocused();
  const notice2 = panel2.locator('[data-acp-attach-notice]');
  await expect(notice2).toContainText('only-diagram.png');
  await expect(notice2).toContainText('请重新添加附件');
  expect((await testState(page)).prompts).toEqual([]);
});

test('R5: batch approval enforces strict one-time permission boundaries and reports succeeded/expired/failed counts serially', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const onceOptions = [
    { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
    { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
    { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
  ];
  const alwaysOnlyOptions = [
    { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
  ];

  // Part A: Mixed pending items with only 1 eligible one-time permission -> batch bar stays hidden.
  const mixedTimeline = [
    userMessage('u1', '执行多项操作'),
    toolItem('c-once-1', { title: '运行单测 A', status: 'pending', permission: { requestId: 'p-once-1', turnId: 'turn-1', options: onceOptions } }),
    toolItem('c-always', { title: '永久授权工具', status: 'pending', permission: { requestId: 'p-always', turnId: 'turn-1', options: alwaysOnlyOptions } }),
    { kind: 'access', id: 'acc-1', accessKind: 'read', path: 'D:/outside/secret.txt', detail: null, decision: 'pending', requestId: 'req-acc-1', diff: null, turnId: 'turn-1', subagent: null, userPath: null },
    toolItem('c-q1', { title: 'AskUser', status: 'pending', permission: { requestId: 'req-q1', turnId: 'turn-1', userQuestion: true, options: [{ optionId: 'a', name: '方案 A', kind: 'allow_once' }] } }),
    { kind: 'elicitation', id: 'el-1', message: '补充版本', toolCallId: null, decision: 'pending', requestId: 'req-el-1', turnId: 'turn-1', subagent: null, requestedSchema: { type: 'object', properties: { tag: { type: 'string', title: 'Tag' } } } },
  ];

  await installAcpMock(page, {
    interaction: 'acp',
    holdPermission: true,
    failPermissionRequests: { 'p-once-3': 'simulated ipc failure' },
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['p-once-1', 'p-always', 'req-acc-1', 'req-q1', 'req-el-1'],
        timeline: mixedTimeline as never,
      }),
    ],
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'a1');
  const dock = panel.locator('[data-acp-action-dock="expanded"]');
  await expect(dock).toBeVisible();
  // Only 1 eligible one-time permission -> batch bar MUST NOT render.
  await expect(dock.locator('[data-acp-batch-bar]')).toHaveCount(0);

  // Add two more eligible one-time permissions -> now 3 eligible out of 7 pending items.
  await page.evaluate((base) => {
    const opts = [
      { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
      { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
      { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
    ];
    const nextTimeline = [
      ...base,
      { kind: 'tool', id: 'tool:c-once-2', callId: 'c-once-2', title: '运行单测 B', toolKind: 'execute', status: 'pending', content: [], locations: [], rawInput: null, capabilities: [], turnId: 'turn-1', subagent: null, permission: { requestId: 'p-once-2', turnId: 'turn-1', options: opts } },
      { kind: 'tool', id: 'tool:c-once-3', callId: 'c-once-3', title: '运行单测 C', toolKind: 'execute', status: 'pending', content: [], locations: [], rawInput: null, capabilities: [], turnId: 'turn-1', subagent: null, permission: { requestId: 'p-once-3', turnId: 'turn-1', options: opts } },
    ];
    (window as any).__acpSessionState('a1', {
      timeline: nextTimeline,
      pending: ['p-once-1', 'p-always', 'req-acc-1', 'req-q1', 'req-el-1', 'p-once-2', 'p-once-3'],
      seq: 2,
    });
  }, mixedTimeline);

  const batchBar = dock.locator('[data-acp-batch-bar]');
  await expect(batchBar).toBeVisible();
  await expect(batchBar).toHaveAttribute('data-batch-count', '3');
  const allowAllBtn = batchBar.locator('[data-acp-batch-allow]');
  const rejectAllBtn = batchBar.locator('[data-acp-batch-reject]');
  await expect(allowAllBtn).toContainText('全部允许本次 (3)');
  await expect(rejectAllBtn).toContainText('全部拒绝 (3)');
  // Batch buttons never bind single-key shortcuts.
  await expect(batchBar.locator('kbd')).toHaveCount(0);

  // Start serial batch allow: p-once-1 is held; expire p-once-2 asynchronously; p-once-3 will fail.
  await allowAllBtn.click();
  await expect(batchBar).toHaveAttribute('aria-busy', 'true');
  await expect(allowAllBtn).toBeDisabled();

  // While p-once-1 is in flight, withdraw p-once-2 from pending (simulating async expiry)
  // and wait for React to commit the new snapshot before releasing p-once-1.
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', {
      pending: ['p-once-1', 'p-always', 'req-acc-1', 'req-q1', 'req-el-1', 'p-once-3'],
      seq: 3,
    });
  });
  await expect(dock.locator('[data-ask-tab="p-once-2"]')).toHaveCount(0);
  await page.evaluate(() => {
    (window as any).__acpReleasePermission();
  });

  // Batch completes with exact summary: 1 succeeded (p-once-1), 1 expired/skipped (p-once-2), 1 failed (p-once-3).
  const resultBanner = dock.locator('[data-acp-batch-result]');
  await expect(resultBanner).toBeVisible();
  await expect(resultBanner).toHaveAttribute('data-batch-succeeded', '1');
  await expect(resultBanner).toHaveAttribute('data-batch-expired', '1');
  await expect(resultBanner).toHaveAttribute('data-batch-failed', '1');
  await expect(resultBanner).toContainText('已处理 1 项');
  await expect(resultBanner).toContainText('跳过 1 项已过期');
  await expect(resultBanner).toContainText('1 项失败');

  // Verify ONLY one-time permissions p-once-1 & p-once-3 were submitted with 'allow-once';
  // p-once-2 (expired), p-always (always-only), req-acc-1 (access), req-q1 (question), req-el-1 (elicitation) untouched.
  const state = await testState(page);
  expect(state.answers).toEqual([
    ['a1', 'p-once-1', 'allow-once'],
    ['a1', 'p-once-3', 'allow-once'],
  ]);
  expect(state.accessAnswers).toEqual([]);
  expect(state.elicitationAnswers).toEqual([]);
});

test('R6: Diff Hunk navigation auto-expands past ROW_LIMIT in Unified & Split views, inline comments persist across reload, and restore dismissal cleans storage', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  const largeDiff = buildLargeMultiHunkDiff();
  const savedRow = { id: 'saved-stale-1', toolId: 'codex', interaction: 'acp', directory: 'C:/work/stale', mode: 'normal' };

  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/app',
        timeline: [
          userMessage('u1', '修改多处代码'),
          agentMessage('m1', '已修改 src/large.ts 中的三处位置。'),
          turnEnd('t1-end', 'turn-1'),
        ] as never,
      }),
    ],
    worktreeChanges: {
      a1: {
        available: true,
        reason: null,
        branch: 'feat/hunk-nav',
        truncated: false,
        files: [{ path: 'src/large.ts', oldPath: null, status: 'modify', additions: 3, deletions: 3 }],
      },
    },
    worktreeDiffs: {
      'src/large.ts': {
        path: 'src/large.ts',
        oldPath: null,
        change: 'modify',
        oldText: largeDiff.oldText,
        newText: largeDiff.newText,
        isBinary: false,
        truncated: false,
      },
    },
    restoreFailures: [
      { session: savedRow, detail: '原会话已失效' },
    ],
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'a1');
  await expect(panel).toBeVisible();

  // Open Inspector -> Changes -> Diff Drawer for src/large.ts.
  const openLargeDiffDrawer = async () => {
    await page.locator('[data-tool="inspector"]').click();
    const inspector = panelOf(page, 'a1').locator('[data-acp-inspector]');
    await expect(inspector).toBeVisible();
    await inspector.locator('[data-acp-inspector-tab="changes"]').click();
    await inspector.locator('[data-acp-inspector-file="src/large.ts"]').click();
    const drawer = inspector.locator('[data-acp-diff-drawer]');
    await expect(drawer).toBeVisible();
    return drawer;
  };

  let drawer = await openLargeDiffDrawer();
  const diffCard = drawer.locator('[data-content="diff"]');
  const counter = diffCard.locator('[data-diff-hunk-counter]');
  await expect(counter).toHaveText('1 / 3');

  // Button click & keyboard navigation (], Shift+F7, [, F7) including auto-expansion past ROW_LIMIT for hunk 3.
  await diffCard.locator('[data-diff-hunk-next]').click();
  await expect(counter).toHaveText('2 / 3');
  await diffCard.focus();
  await page.keyboard.press(']');
  await expect(counter).toHaveText('3 / 3');
  await expect(diffCard.locator('[data-diff-hunk-index="2"][data-diff-hunk-active="true"]')).toBeVisible();
  await expect(diffCard).toContainText('const gamma = "new-3";');

  await page.keyboard.press('Shift+F7');
  await expect(counter).toHaveText('2 / 3');
  await page.keyboard.press('[');
  await expect(counter).toHaveText('1 / 3');
  await page.keyboard.press('F7');
  await expect(counter).toHaveText('2 / 3');

  // Switch to Split view and navigate hunks cleanly.
  await diffCard.locator('[data-diff-view-mode="split"]').click();
  await expect(diffCard).toHaveAttribute('data-view-mode', 'split');
  await diffCard.locator('[data-diff-hunk-next]').click();
  await expect(counter).toHaveText('3 / 3');
  await expect(diffCard.locator('[data-diff-hunk-index="2"][data-diff-hunk-active="true"]')).toBeVisible();

  // Add an inline diff comment containing a secret placeholder verbatim and verify localStorage persistence.
  await diffCard.locator('[data-diff-comment-add]').first().click();
  await diffCard.locator('[data-diff-comment-input]').fill(`检查边界并保留 ${SECRET_TOKEN_C}`);
  await diffCard.locator('[data-diff-comment-save]').click();
  await expect(diffCard.locator('[data-diff-comment-card]')).toHaveCount(1);

  const storedBeforeReload = await page.evaluate(() => localStorage.getItem('cliora:acp-diff-comments'));
  expect(storedBeforeReload).toContain(SECRET_TOKEN_C);

  // Seed a stale persisted comment for the failed restore row to verify forgetRestoreRow cleans it up too.
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('cliora:acp-diff-comments') || '{}');
    raw['saved-stale-1'] = [{
      id: 'diff-comment-99',
      path: 'src/stale.ts',
      side: 'new',
      line: 3,
      lineKind: 'add',
      codeExcerpt: 'const stale = true;',
      body: '过期恢复项批注',
      createdAt: 1,
    }];
    localStorage.setItem('cliora:acp-diff-comments', JSON.stringify(raw));
  });

  // Reload the page and re-open the Diff Drawer: comment must survive reload verbatim!
  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(panelOf(page, 'a1')).toBeVisible();
  drawer = await openLargeDiffDrawer();
  const restoredCard = drawer.locator('[data-content="diff"]');
  await expect(restoredCard.locator('[data-diff-comment-card]')).toHaveCount(1);
  await expect(restoredCard.locator('[data-diff-comment-card]').first()).toContainText(SECRET_TOKEN_C);

  // Adding a second comment after reload produces a unique ID (no collision).
  await restoredCard.locator('[data-diff-comment-add]').nth(1).click();
  await restoredCard.locator('[data-diff-comment-input]').fill('刷新后新增的第二条批注');
  await restoredCard.locator('[data-diff-comment-save]').click();
  await expect(restoredCard.locator('[data-diff-comment-card]')).toHaveCount(2);

  // Deleting both comments removes a1's persisted entry; dismissing restore row removes saved-stale-1 -> storage cleaned.
  await restoredCard.locator('[data-diff-comment-delete]').first().click();
  await restoredCard.locator('[data-diff-comment-delete]').first().click();
  await expect(restoredCard.locator('[data-diff-comment-card]')).toHaveCount(0);
  await drawer.locator('[data-acp-diff-drawer-close]').click();

  const restoreRow = page.locator('[data-restore-row="saved-stale-1"]');
  await expect(restoreRow).toBeVisible();
  await restoreRow.getByRole('button', { name: '不再恢复' }).click();
  await expect(restoreRow).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora:acp-diff-comments'))).toBeNull();
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [720, 1360] as const) {
    test(`R7 visual check: no horizontal overflow or clipped submenu/search/batch bar at ${width}px (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 820 });
      const onceOptions = [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ];
      const multiHunkOld = [
        '.head { gap: 4px; }',
        '.row-1 { margin: 0; }',
        '.row-2 { margin: 0; }',
        '.row-3 { margin: 0; }',
        '.row-4 { margin: 0; }',
        '.row-5 { margin: 0; }',
        '.row-6 { margin: 0; }',
        '.body { padding: 6px; }',
        '.row-7 { margin: 0; }',
        '.row-8 { margin: 0; }',
        '.row-9 { margin: 0; }',
        '.row-10 { margin: 0; }',
        '.row-11 { margin: 0; }',
        '.row-12 { margin: 0; }',
        '.foot { border-radius: 4px; }',
      ].join('\n') + '\n';
      const multiHunkNew = multiHunkOld
        .replace('gap: 4px;', 'gap: var(--space-1);')
        .replace('padding: 6px;', 'padding: var(--space-1_5);')
        .replace('border-radius: 4px;', 'border-radius: var(--radius-sm);');
      await installAcpMock(page, {
        theme,
        interaction: 'acp',
        conversations: [
          snapshot({
            id: 'a1',
            state: 'waiting_permission',
            directory: 'C:/work/app',
            pending: ['p1', 'p2'],
            diagnostics: ['notice 1'],
            timeline: [
              userMessage('u1', '并发检查两条工具权限'),
              toolItem('c1', { title: '执行检查 1', status: 'pending', permission: { requestId: 'p1', turnId: 'turn-1', options: onceOptions } }),
              toolItem('c2', { title: '执行检查 2', status: 'pending', permission: { requestId: 'p2', turnId: 'turn-1', options: onceOptions } }),
            ] as never,
          }),
          snapshot({
            id: 'a2',
            directory: 'C:/work/other',
            timeline: [agentMessage('m2', '另一条会话里的关键词布局检测')] as never,
          }),
        ],
        worktreeChanges: {
          a1: {
            available: true,
            reason: null,
            branch: 'feat/daily-ux',
            truncated: false,
            files: [{ path: 'src/toolbar.css', oldPath: null, status: 'modify', additions: 3, deletions: 3 }],
          },
        },
        worktreeDiffs: {
          'src/toolbar.css': {
            path: 'src/toolbar.css',
            oldPath: null,
            change: 'modify',
            oldText: multiHunkOld,
            newText: multiHunkNew,
            isBinary: false,
            truncated: false,
          },
        },
      });
      await openWorkbench(page);
      const panel = panelOf(page, 'a1');
      await expect(panel).toBeVisible();

      const assertNoOverflow = async (label: string) => {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `${label} overflow at ${width}px (${theme})`).toBeLessThanOrEqual(1);
      };

      // 1. Batch approval bar is visible and stays inside viewport with zero overflow.
      const batchBar = panel.locator('[data-acp-batch-bar]');
      await expect(batchBar).toBeVisible();
      const batchBox = (await batchBar.boundingBox())!;
      expect(batchBox.x).toBeGreaterThanOrEqual(0);
      expect(batchBox.x + batchBox.width).toBeLessThanOrEqual(width + 1);
      await assertNoOverflow('initial + batch bar');

      // 2. Stage two-level menu + submenu stay strictly inside viewport at both 720px and 1360px.
      await moreMenuBtn(page).click();
      const rootMenu = page.locator('[data-workbench-menu="root"]');
      await expect(rootMenu).toBeVisible();
      await rootMenu.locator('[data-submenu-id="organize-and-view"]').click();
      const submenu = page.locator('[data-workbench-menu="submenu"][data-submenu-for="organize-and-view"]');
      await expect(submenu).toBeVisible();
      for (const [name, locator] of [['root menu', rootMenu], ['submenu', submenu]] as const) {
        await expect.poll(async () => ((await locator.boundingBox())?.x ?? -1000)).toBeGreaterThanOrEqual(4);
        const box = (await locator.boundingBox())!;
        expect(box.x, `${name} left`).toBeGreaterThanOrEqual(4);
        expect(box.y, `${name} top`).toBeGreaterThanOrEqual(4);
        expect(box.x + box.width, `${name} right`).toBeLessThanOrEqual(width - 4);
        expect(box.y + box.height, `${name} bottom`).toBeLessThanOrEqual(820 - 4);
      }
      await assertNoOverflow('two-level menu open');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await expect(rootMenu).toHaveCount(0);

      // 3. Cross-session search overlay stays inside viewport without horizontal overflow.
      await stageOf(page).getByRole('button', { name: '查找对话内容', exact: true }).click();
      const findPanel = stageOf(page).getByRole('search');
      await findPanel.locator('[data-find-scope="all"]').click();
      await findPanel.getByRole('searchbox').fill('关键词布局检测');
      await expect(findPanel.locator('[data-cross-find-group="a2"]')).toBeVisible();
      const findBox = (await findPanel.boundingBox())!;
      expect(findBox.x).toBeGreaterThanOrEqual(0);
      expect(findBox.x + findBox.width).toBeLessThanOrEqual(width + 1);
      await assertNoOverflow('cross-session find open');
      await page.keyboard.press('Escape');

      // 4. Diff Hunk navigation toolbar stays visible and unclipped at both 720px and 1360px.
      await page.locator('[data-tool="inspector"]').click();
      const inspector = panel.locator('[data-acp-inspector]');
      await expect(inspector).toBeVisible();
      await inspector.locator('[data-acp-inspector-tab="changes"]').click();
      await inspector.locator('[data-acp-inspector-file="src/toolbar.css"]').click();
      const drawer = inspector.locator('[data-acp-diff-drawer]');
      await expect(drawer).toBeVisible();
      const hunkNav = drawer.locator('[data-diff-hunk-nav]');
      const hunkCounter = drawer.locator('[data-diff-hunk-counter]');
      await expect(hunkNav).toBeVisible();
      await expect(hunkCounter).toHaveText('1 / 3');
      const hunkBox = (await hunkNav.boundingBox())!;
      expect(hunkBox.x, 'hunk nav left').toBeGreaterThanOrEqual(0);
      expect(hunkBox.x + hunkBox.width, 'hunk nav right').toBeLessThanOrEqual(width + 1);
      expect(hunkBox.y, 'hunk nav top').toBeGreaterThanOrEqual(0);
      expect(hunkBox.y + hunkBox.height, 'hunk nav bottom').toBeLessThanOrEqual(820 + 1);
      await drawer.locator('[data-diff-hunk-next]').click();
      await expect(hunkCounter).toHaveText('2 / 3');
      await assertNoOverflow('diff hunk nav open');
      await drawer.locator('[data-acp-diff-drawer-close]').click();
    });
  }
}
