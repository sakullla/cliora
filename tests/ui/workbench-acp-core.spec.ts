import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, planItem, snapshot, toolItem } from './acpMock';

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

test('empty launcher starts a direct-prompt ACP session and opens the single-panel advanced modal', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [],
    endpoints: [{ id: 'ep-1', name: 'Local Bridge', url: 'http://127.0.0.1:4312', auth: 'none', enabled: true }],
  });
  await openWorkbench(page);

  const input = page.locator('[data-launcher-input]');
  await expect(input).toBeVisible();
  await expect(page.locator('[data-launcher-interaction]')).toBeVisible();

  // Single-panel advanced options modal replaces the legacy 5-tab AcpAdvancedConfig drawer.
  await page.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('tablist')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  await input.fill('Summarize the current architecture');
  await page.locator('[data-launcher-submit]').click();
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  const launches = await page.evaluate(() => (window as any).__acpTest.launches);
  expect(launches).toHaveLength(1);
  expect(launches[0].interaction).toBe('acp');
  expect(launches[0].initialPrompt).toBe('Summarize the current architecture');
});

test('conversation-first reading column renders Markdown, code copy, tables, images, and compact expandable process pills without legacy chrome', async ({ page }) => {
  const sample = snapshot({
    id: 'a1',
    directory: 'C:/work',
    info: { title: '架构梳理', updatedAt: null, usage: null },
    media: [
      { id: 'media-1', kind: 'image', mimeType: 'image/png', size: 68, messageId: 'm1', toolCallId: null, source: 'inbound', available: true, reason: null },
    ],
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '请帮我检查缓存实现并输出对比表', truncated: false, turnId: 'turn-1', subagent: null },
      { kind: 'message', id: 'th1', role: 'thought', text: '先检查缓存模块和对应测试文件', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('call-1', {
        title: '读取 cache.ts',
        toolKind: 'read',
        status: 'completed',
        content: [{ type: 'text', text: 'export const TTL_MS = 60_000;' }],
        locations: [{ path: 'C:/work/src/cache.ts', line: 1 }],
      }),
      toolItem('call-2', {
        title: '编辑 cache.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/cache.ts', oldText: 'const TTL = 10;\n', newText: 'const TTL = 60;\n' }],
      }),
      planItem('p1', [
        { content: '检查缓存 TTL', priority: 'high', status: 'completed' },
        { content: '补充单元测试', priority: 'medium', status: 'in_progress' },
      ]),
      agentMessage('m1', [
        '## 缓存检查结论',
        '',
        '```ts',
        'export const TTL_MS = 60_000;',
        '```',
        '',
        '| 模块 | 当前值 | 建议 |',
        '| --- | --- | --- |',
        '| cache.ts | 10s | 60s |',
      ].join('\n')),
    ],
  });

  await installAcpMock(page, {
    conversations: [sample],
    mediaData: { 'media-1': PNG_1X1_BASE64 },
  });
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied.push(text); } },
    });
    (window as any).__copiedText = copied;
  });

  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await expect(body).toBeVisible();

  // Conversation-first: assistant Markdown heading, code block, table, and inbound image render cleanly.
  await expect(body.getByRole('heading', { name: '缓存检查结论' })).toBeVisible();
  await expect(body.locator('table')).toContainText('cache.ts');
  await expect(body.locator('pre code')).toContainText('export const TTL_MS = 60_000;');
  const inboundImg = body.locator('img').first();
  await expect(inboundImg).toBeVisible();
  await expect.poll(() => inboundImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  // Legacy heavy chrome is gone: no AcpCollapseRail and no inline detail toggle (the detailed
  // process is a menu switch and Ctrl+O, covered below).
  await expect(page.locator('[data-acp-collapse-rail]')).toHaveCount(0);
  await expect(page.locator('[data-acp-detail-toggle]')).toHaveCount(0);

  // Compact process pill starts folded and expands cleanly on click to reveal tool details.
  const process = body.locator('[data-acp-process]').first();
  await expect(process).toBeVisible();
  await expect(process.getByText('export const TTL_MS = 60_000;')).toHaveCount(0);
  await process.locator('button[aria-expanded]').first().click();
  await expect(process.locator('button[aria-expanded="true"]').first()).toBeVisible();
  await expect(process).toContainText('读取 cache.ts');

  // Code block copy button writes exact source text.
  await body.locator('pre').locator('..').getByRole('button', { name: /复制/ }).first().click();
  await expect.poll(() => page.evaluate(() => (window as any).__copiedText)).toEqual(['export const TTL_MS = 60_000;']);

  // Changed files are said once, inline in the turn's process row: no floating total above the input (D13).
  await expect(page.locator('[data-acp-session-files]')).toHaveCount(0);
});

test('session rail groups, searches, pins, renames, switches sessions, and removes legacy review-mark and collapsed group', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', directory: 'C:/work/alpha', info: { title: '重构路由', updatedAt: null, usage: null }, timeline: [agentMessage('m1', 'Alpha reply')] }),
      snapshot({ id: 'a2', directory: 'C:/work/beta', info: { title: '修复样式', updatedAt: null, usage: null }, timeline: [agentMessage('m2', 'Beta reply')] }),
      snapshot({ id: 'a3', directory: 'C:/work/gamma', info: { title: '性能调优', updatedAt: null, usage: null }, timeline: [agentMessage('m3', 'Gamma reply')] }),
      snapshot({ id: 'a4', directory: 'C:/work/delta', info: { title: '日志清理', updatedAt: null, usage: null }, timeline: [agentMessage('m4', 'Delta reply')] }),
    ],
  });
  await openWorkbench(page);

  await expect(page.locator('[data-acp-body="a1"]')).toContainText('Alpha reply');

  // Switch between sessions via rail tabs.
  const betaTab = page.locator('[role="tab"][data-session-id="a2"]');
  await betaTab.click();
  await expect(page.locator('[data-acp-body="a2"]')).toContainText('Beta reply');

  // Rail search filters sessions cleanly (visible once session count >= RAIL_SEARCH_MIN = 4).
  const railSearch = page.locator('aside input[type="search"]').first();
  await expect(railSearch).toBeVisible();
  await railSearch.fill('重构');
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toBeVisible();
  await expect(betaTab).toHaveCount(0);
  await railSearch.fill('');
  await expect(betaTab).toBeVisible();

  // Redesigned stage menu (R13): <= 9 level-1 items, 2 concise submenus (New & derive, View & settings), no duplicate controls.
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  const rootMenu = page.locator('[data-workbench-menu="root"]');
  await expect(rootMenu).toBeVisible();
  const topLevelCount = await rootMenu.getByRole('menuitem').count();
  expect(topLevelCount).toBeLessThanOrEqual(9);
  await expect(rootMenu.getByRole('menuitem', { name: '分屏布局', exact: true })).toBeVisible();
  await expect(rootMenu.locator('[aria-haspopup="menu"]')).toHaveCount(2);
  await expect(rootMenu.getByRole('menuitem', { name: /自动批准|删除历史会话|结束本轮|整理与视图|标记已审阅|折叠会话|全局待办|大纲|管理工作树|重命名|归档/ })).toHaveCount(0);
  await rootMenu.locator('[data-workbench-menu-more]').click();
  const subMenu = page.locator('[data-workbench-menu="submenu"]');
  await expect(subMenu).toBeVisible();
  await expect(subMenu.getByRole('menuitem', { name: /导出 Markdown/ })).toBeVisible();
  await expect(subMenu.getByRole('menuitem', { name: /诊断/ })).toBeVisible();
  await subMenu.getByRole('menuitem', { name: /导出 Markdown/ }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('5-state AcpPlan renders pending/in_progress/completed/skipped/failed with failure & skip badges, and reference-backed subagent lazily loads paginated history with error fallback', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      directory: 'C:/work',
      plan: [
        { content: 'Inspect handshake', priority: 'high', status: 'completed' },
        { content: 'Normalize subagent cards', priority: 'medium', status: 'in_progress' },
        { content: 'Skip deprecated hook', priority: 'low', status: 'skipped' },
        { content: 'Retry flaky probe', priority: 'high', status: 'failed' },
        { content: 'Finalize report', priority: 'medium', status: 'pending' },
      ],
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '审计 ACP 子会话并汇报计划', truncated: false, turnId: 'turn-1', subagent: null },
        {
          kind: 'subagent',
          id: 'sub:child-ok',
          sessionId: 'child-ok',
          parent: null,
          title: 'Protocol Auditor',
          description: 'Audit ACP wire frames',
          state: 'completed',
          stopReason: 'end_turn',
          summary: 'Verified 5 states safely',
          cwd: 'C:/work/sub',
          additionalDirectories: null,
          capabilities: [],
          plan: [],
          config: [],
          usage: { used: 3200, size: 128000, cost: null },
          turnId: 'turn-1',
          role: 'Protocol Auditor',
          agentType: 'researcher',
          model: 'gemini-2.5-pro',
          workspace: 'C:/work/sub',
          referenceSessionId: 'child-ok',
          loadState: 'idle',
        },
        {
          kind: 'subagent',
          id: 'sub:child-err',
          sessionId: 'child-err',
          parent: null,
          title: 'Flaky Explorer',
          description: null,
          state: 'failed',
          stopReason: 'failed',
          summary: '',
          cwd: null,
          additionalDirectories: null,
          capabilities: [],
          plan: [],
          config: [],
          usage: null,
          turnId: 'turn-1',
          role: 'Explorer',
          agentType: 'explorer',
          model: 'claude-sonnet-4-6',
          workspace: 'C:/work/other',
          referenceSessionId: 'child-err',
          loadState: 'idle',
        },
        agentMessage('m1', '已完成 5 态计划与子会话摘要。'),
      ],
    })],
    subagentHistory: {
      'child-ok': [
        {
          items: [
            { kind: 'message', id: 'c-t1', role: 'thought', text: 'Checking child transcript page 1', truncated: false, turnId: 'ct-1', subagent: 'child-ok' },
            agentMessage('c-a1', 'Child page 1 conclusion', { turnId: 'ct-1', subagent: 'child-ok' }),
          ],
          truncated: true,
          totalItems: 3,
          nextOffset: 30,
        },
        {
          items: [
            agentMessage('c-a2', 'Child page 2 extra detail', { turnId: 'ct-1', subagent: 'child-ok' }),
          ],
          truncated: false,
          totalItems: 3,
          nextOffset: null,
        },
      ],
      'child-err': '子会话历史不可用',
    },
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const plan = body.locator('[data-acp-plan-anchor] > [data-acp-plan]');
  await expect(plan).toBeVisible();
  // R4: Plan starts collapsed with fail/skip badges right on the summary line; clicking reveals all 5 states.
  await expect(plan).toHaveJSProperty('open', false);
  await expect(plan.locator('[data-acp-plan-failed]')).toBeVisible();
  await expect(plan.locator('[data-acp-plan-skipped]')).toBeVisible();
  await plan.locator('summary').click();
  await expect(plan).toHaveJSProperty('open', true);
  for (const status of ['completed', 'in_progress', 'skipped', 'failed', 'pending']) {
    await expect(plan.locator(`ol > li[data-status="${status}"]`)).toHaveCount(1);
  }

  // R3: Parallel subagents stay outside AcpProcess inside a compact subagentGroup and do NOT load history until expanded/inspected.
  expect(await page.evaluate(() => (window as any).__acpTest.subagentHistoryLoads)).toEqual([]);
  await expect(body.locator('[data-acp-process]')).toHaveCount(0);
  const group = body.locator('[data-acp-subagent-group]').first();
  await expect(group).toBeVisible();
  // Group stays open because child-err failed; lazy history still hasn't fetched yet.
  expect(await page.evaluate(() => (window as any).__acpTest.subagentHistoryLoads)).toEqual([]);
  const subOk = group.locator('[data-acp-subagent="child-ok"]');
  // The completed member waits in the folded line below the failed one (R16).
  await expect(subOk).toHaveCount(0);
  await group.locator('[data-acp-subagent-done-toggle="1"]').click();
  await expect(subOk).toBeVisible();
  await subOk.locator('button[aria-expanded]').first().click();

  // Inline expand shows compact trajectory & lazy history without heavy metadata wall; full metadata lives in AcpSubagentInspector.
  await expect(subOk).toContainText('Protocol Auditor');
  await expect(subOk).not.toContainText('end_turn');
  await expect(subOk.locator('[data-acp-subagent-children]')).toContainText('Child page 1 conclusion');
  await expect(subOk.locator('[data-acp-subagent-history-truncated]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.subagentHistoryLoads)).toEqual([['a1', 'child-ok', 0, 30]]);

  // Pagination: Load more fetches nextOffset and appends page 2.
  await subOk.locator('[data-acp-subagent-load-more]').click();
  await expect(subOk.locator('[data-acp-subagent-children]')).toContainText('Child page 2 extra detail');
  await expect(subOk.locator('[data-acp-subagent-load-more]')).toHaveCount(0);

  // Opening Inspector reveals full metadata facts (researcher, model, workspace) and supports closing.
  await subOk.locator('[data-acp-subagent-inspect="child-ok"]').click();
  const subInspector = body.locator('[data-acp-subagent-inspector]');
  await expect(subInspector).toBeVisible();
  await expect(subInspector.locator('[data-acp-subagent-fact="type"]')).toContainText('researcher');
  await expect(subInspector.locator('[data-acp-subagent-fact="model"]')).toContainText('gemini-2.5-pro');
  await expect(subInspector.locator('[data-acp-subagent-fact="workspace"]')).toContainText('sub');
  await body.getByRole('button', { name: '关闭子任务详情' }).click();
  await expect(subInspector).toHaveCount(0);

  // Error fallback renders alert and retry button cleanly.
  const subErr = group.locator('[data-acp-subagent="child-err"]');
  await subErr.locator('button[aria-expanded]').first().click();
  await expect(subErr.locator('[data-acp-subagent-history-error]')).toContainText('子会话历史不可用');
  await expect(subErr.locator('[data-acp-subagent-history-retry]')).toBeVisible();

  // If native subagent children arrive later, lazy-history truncation/pagination/error controls hide cleanly.
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    (window as any).__acpSessionState('a1', {
      seq: (conv?.seq ?? 1) + 1,
      timeline: [
        ...conv.timeline,
        { kind: 'message', id: 'native-child-msg', role: 'agent', text: 'Native live child update', truncated: false, turnId: 'turn-1', subagent: 'child-err' },
      ],
    });
  });
  await expect(subErr.locator('[data-acp-subagent-children]')).toContainText('Native live child update');
  await expect(subErr.locator('[data-acp-subagent-history-error]')).toHaveCount(0);
  await expect(subErr.locator('[data-acp-subagent-history-truncated]')).toHaveCount(0);
  await expect(subErr.locator('[data-acp-subagent-load-more]')).toHaveCount(0);
});

test('R2/R3/R4 regressions: subagent inline expand keeps summary & find highlights, plan search emits zero ghosts, and scrolling away from tail process restores AcpRunStatus', async ({ page }) => {
  // > FULL_RENDER_MAX_SEGMENTS (80) so scrolling to the top truly unmounts the virtualized tail AcpProcess.
  const historyTurns = Array.from({ length: 45 }, (_, idx) => ([
    { kind: 'message' as const, id: `hu-${idx}`, role: 'user' as const, text: `历史问题 ${idx + 1}`, truncated: false, turnId: `ht-${idx}`, subagent: null },
    agentMessage(`ha-${idx}`, `第 ${idx + 1} 轮详尽答复：\n\n` + '用于撑开虚拟滚动高度的历史对话正文段落。'.repeat(8), { turnId: `ht-${idx}` }),
  ])).flat();

  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      timeline: [
        ...historyTurns,
        { kind: 'message', id: 'u-last', role: 'user', text: '运行并行审查并执行构建', truncated: false, turnId: 'turn-last', subagent: null },
        planItem('p-hidden', [
          { content: 'PlanGhostMarkerOnly step', priority: 'high', status: 'in_progress' },
        ], { turnId: 'turn-last', subagent: null }),
        {
          kind: 'subagent',
          id: 'sub:audit-1',
          sessionId: 'child-audit-1',
          parent: null,
          title: 'Security Reviewer',
          description: 'Check SubDescNeedleToken in auth flow',
          state: 'completed',
          stopReason: 'end_turn',
          summary: 'SubSummaryNeedleToken passed all checks',
          cwd: null,
          additionalDirectories: null,
          capabilities: [],
          plan: [],
          config: [],
          usage: null,
          turnId: 'turn-last',
        },
        toolItem('sub-tool-1', {
          title: '读取 auth.ts',
          toolKind: 'read',
          status: 'completed',
          turnId: 'turn-last',
          subagent: 'child-audit-1',
        }),
        toolItem('tail-cmd-1', {
          title: 'npm run build:verify',
          toolKind: 'execute',
          status: 'in_progress',
          turnId: 'turn-last',
        }),
      ],
    })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  // 1. Expand the default-collapsed process to inspect the folded subagent card inline.
  const tailProc = body.locator('[data-acp-process]').last();
  await expect(tailProc).not.toHaveAttribute('data-open', 'true');
  await tailProc.locator('button[aria-expanded]').first().click();
  await expect(tailProc).toHaveAttribute('data-open', 'true');
  const subCard = body.locator('[data-acp-subagent="child-audit-1"]');
  await expect(subCard).toBeVisible();
  await subCard.locator('button[aria-expanded]').first().click();
  await expect(subCard.locator('[data-acp-subagent-summary]')).toContainText('SubSummaryNeedleToken passed all checks');
  await expect(subCard.locator('[data-acp-subagent-children]')).toContainText('读取 auth.ts');
  // Collapse again so Ctrl+Shift+F proves auto-expand & highlight on summary and description.
  await subCard.locator('button[aria-expanded]').first().click();
  await expect(subCard).not.toHaveAttribute('data-open', 'true');

  // 2. Mod+Shift+F on subagent description auto-expands card and renders highlighted <mark>.
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const findPanel = page.locator('[role="search"][data-find-mode]');
  await expect(findPanel).toBeVisible();
  const findInput = findPanel.getByRole('searchbox');
  await expect(findInput).toBeVisible();
  await findInput.fill('SubDescNeedleToken');
  await expect(subCard).toHaveAttribute('data-open', 'true');
  await expect(subCard.locator('[data-acp-subagent-desc] mark')).toContainText('SubDescNeedleToken');

  // 3. Ctrl+Shift+F on subagent summary also renders highlighted <mark>.
  await findInput.fill('SubSummaryNeedleToken');
  await expect(subCard.locator('[data-acp-subagent-summary] mark')).toContainText('SubSummaryNeedleToken');

  // 4. Ctrl+Shift+F on text that only exists in the Plan emits 0 ghost timeline hits.
  await findInput.fill('PlanGhostMarkerOnly');
  await expect(findPanel.locator('[data-empty="true"]')).toBeVisible();
  await page.keyboard.press('Escape');

  // 5. While tail AcpProcess is visibly expanded, AcpRunStatus deduplicates the running command.
  await expect(tailProc).toHaveAttribute('data-open', 'true');
  await expect(body.locator('[data-acp-status="output"] [data-acp-activity="running"]')).toHaveCount(0);

  // 6. Scrolling far up out of view restores AcpRunStatus so the running command stays visible.
  const log = body.getByRole('log');
  const box = (await log.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1200);
  await log.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(body.locator('[data-acp-status="output"] [data-acp-activity="running"]')).toContainText('npm run build:verify');
});

