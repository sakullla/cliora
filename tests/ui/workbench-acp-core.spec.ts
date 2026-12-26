import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, planItem, snapshot, toolItem } from './acpMock';

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

test('narrow process keeps the command, failure, stop action and long input fields legible', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 820 });
  const command = 'npm run dev -- --mode local --port 6991';
  const field = 'longParameterName'.repeat(7);
  const path = 'C:/work/src/features/sessions/acp/ProjectWorkspaceBrowser.tsx';
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'running', directory: 'C:/work',
    timeline: [
      agentMessage('question', '检查命令。', { role: 'user' }),
      agentMessage('think', '核对命令。', { role: 'thought' }),
      toolItem('failed', { title: 'npm test', status: 'failed', toolKind: 'execute', locations: [{ path, line: 84 }],
        content: [{ type: 'text', text: 'Command exited with code 3.\nCommand output:\nError: Invalid port.', truncated: false }],
        rawInput: JSON.stringify({ command: 'npm test', [field]: path }) }),
      toolItem('serve', { title: command, status: 'in_progress', toolKind: 'execute', capabilities: ['cancel'],
        content: [{ type: 'terminal', terminalId: 'web' }] }),
    ] as never,
    terminals: [{ terminalId: 'web', command, cwd: 'C:/work', output: 'Ready', truncated: false, exitStatus: null, released: false }],
  })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await body.evaluate((node) => { node.style.maxWidth = '320px'; });
  const process = body.locator('[data-acp-process]');
  await process.locator('button[aria-expanded]').first().click();
  const failed = process.locator('[data-item-id="tool:failed"]');
  const serve = process.locator('[data-item-id="tool:serve"]');
  const toggle = serve.locator('button[aria-expanded]').first();
  const cancel = serve.locator('[data-work-cancel="tool"]');
  await expect(serve).toBeVisible();
  await expect.soft(failed.locator('[data-failed-hint]')).toHaveText('Error: Invalid port.');
  expect.soft(await failed.locator('[data-failed-hint]').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect(failed.locator('[data-acp-tool-exit="3"]')).toBeVisible();
  expect.soft(await toggle.locator('[data-mono]').evaluate((node) => node.clientWidth)).toBeGreaterThan(100);
  await failed.locator('button[aria-expanded]').first().click();
  await failed.locator('[data-acp-raw-input] button').first().click();
  const fields = failed.locator('dl');
  await expect(fields.locator('dt').last()).toHaveText(field);
  await expect(fields.locator('dd').last()).toHaveText(path);
  expect.soft(await fields.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  expect.soft(await fields.locator('dd').last().evaluate((node) => node.clientWidth)).toBeGreaterThan(120);
  await toggle.click();
  await expect(serve.locator('[data-acp-tool-title] code')).toHaveText(command);
  await expect(serve.locator('[data-terminal-id="web"]')).toContainText('Ready');
  await cancel.focus();
  await expect(cancel).toHaveAccessibleName('停止此项');
  await cancel.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.workItemCancels)).toEqual([['a1', 'tool', 'serve', null]]);
  await process.locator('[data-acp-process-jump="failed"]').click();
  await expect(serve).toHaveCount(0);
  await expect(failed).toBeVisible();
  await process.locator('[data-acp-process-filter-clear]').click();
  await expect(serve).toBeVisible();
  expect(await process.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});

test('a descriptive step title and its terminal copy the actual command', async ({ page }) => {
  const title = '启动本地开发服务，检查工作台的窄窗显示和交互';
  const command = 'npm run dev -- --port 6991';
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'running',
    timeline: [toolItem('serve', { title, status: 'in_progress', toolKind: 'execute', content: [{ type: 'terminal', terminalId: 'web' }] })] as never,
    terminals: [{ terminalId: 'web', command, cwd: 'C:/work', output: 'Ready', truncated: false, exitStatus: null, released: false }],
  })] });
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async (text: string) => { copied.push(text); } },
    });
    (window as any).__copiedText = copied;
  });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await body.evaluate((node) => { node.style.maxWidth = '320px'; });
  const step = body.locator('[data-item-id="tool:serve"]');
  const toggle = step.locator('button[aria-expanded]').first();
  await toggle.click();
  const label = toggle.getByText(title, { exact: true });
  await expect(label).toBeVisible();
  expect(await label.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect(step.locator('[data-acp-tool-title]')).toHaveCount(0);
  const shown = step.locator('[data-terminal-id="web"] code');
  await expect(shown).toHaveText(command);
  for (const target of [label, shown]) {
    await target.click({ button: 'right' });
    await page.locator('[data-acp-ctx-item="copy-command"]').click();
  }
  await expect.poll(() => page.evaluate(() => (window as any).__copiedText)).toEqual([command, command]);
});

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

test('auto-follow scroll stays pinned while streaming, yields when scrolled up, and jumps back to latest', async ({ page }) => {
  const longTimeline = Array.from({ length: 24 }, (_, idx) => ([
    { kind: 'message' as const, id: `u-${idx}`, role: 'user' as const, text: `问题 ${idx + 1}`, truncated: false, turnId: `turn-${idx}`, subagent: null },
    agentMessage(`a-${idx}`, `第 ${idx + 1} 轮回答：\n\n` + '这是用于验证虚拟化滚动和自动跟底行为的正文段落。'.repeat(6), { turnId: `turn-${idx}` }),
  ])).flat();

  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', state: 'running', timeline: longTimeline })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  await expect(body).toBeVisible();
  await expect(body.getByText('第 24 轮回答')).toBeVisible();

  // Scroll manually upward via wheel: follow pauses and jump-to-latest appears.
  const log = body.getByRole('log');
  await expect(log).toBeVisible();
  const box = (await log.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1200);
  await log.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });

  const jumpBtn = page.locator('[data-acp-jump-latest]');
  await expect(jumpBtn).toBeVisible();

  // Incoming streamed message does not steal the user's reading position.
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    const nextTimeline = [
      ...conv.timeline,
      { kind: 'message', id: 'a-25', role: 'agent', text: '流式新增的最新回复 STREAM_TAIL_MARKER', truncated: false, turnId: 'turn-24', subagent: null },
    ];
    (window as any).__acpSessionState('a1', { timeline: nextTimeline, seq: 2 });
  });
  await expect(jumpBtn).toBeVisible();

  // Clicking jump-to-latest scrolls smoothly to the bottom and shows the latest reply.
  await jumpBtn.click();
  await expect(body.getByText('STREAM_TAIL_MARKER')).toBeVisible();
  await expect(jumpBtn).toBeHidden();
});

test('message actions quote into composer, reuse prompt, and edit-fork when supported', async ({ page }) => {
  const conv = snapshot({
    id: 'a1',
    agent: {
      protocolVersion: 1,
      agentInfo: null,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true },
      loadSession: true,
      authMethods: [],
      systemPrompt: { append: false, override: false },
      logout: false,
    },
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '优化登录重试策略', truncated: false, turnId: 'turn-1', subagent: null, protocolBound: true },
      agentMessage('m1', '建议采用指数退避并限制最大重试次数。', { turnId: 'turn-1' }),
    ],
  });
  await installAcpMock(page, { conversations: [conv] });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const input = page.locator('[data-acp-input-wrap] textarea');
  await expect(body.getByText('建议采用指数退避')).toBeVisible();

  // Tab can reveal the hidden actions without changing the height of the reply.
  const reply = body.locator('[data-role="agent"]').first();
  const actions = reply.locator('[data-acp-message-actions]');
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS('opacity', '0');
  const previous = await reply.boundingBox();
  await actions.locator('[data-acp-quote]').focus();
  await expect(actions).toHaveCSS('opacity', '1');
  await expect(actions).toBeInViewport({ ratio: 1 });
  expect(await reply.boundingBox()).toEqual(previous);
  await page.keyboard.press('Tab');
  await expect(actions.getByRole('button', { name: '复制这条消息' })).toBeFocused();
  await input.focus();

  // Quote assistant message into composer draft.
  await reply.hover();
  await body.locator('[data-acp-quote]').first().click();
  await expect(input).toHaveValue(/> 建议采用指数退避/);

  // Reuse user prompt populates composer.
  await body.locator('[data-acp-reuse]').first().click();
  await expect(input).toHaveValue(/优化登录重试策略/);

  // Legacy Edit-and-Fork inline editor is intentionally removed; protocol branch stays clean.
  await expect(body.locator('[data-acp-edit-resend]')).toHaveCount(0);
  await expect(body.locator('[data-acp-message-side-chat]')).toHaveCount(0);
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

  // Redesigned stage menu (R13): <= 8 level-1 items, 2 concise submenus (New & derive, View & settings), no duplicate controls.
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  const rootMenu = page.locator('[data-workbench-menu="root"]');
  await expect(rootMenu).toBeVisible();
  const topLevelCount = await rootMenu.getByRole('menuitem').count();
  expect(topLevelCount).toBeLessThanOrEqual(8);
  await expect(rootMenu.locator('[aria-haspopup="menu"]')).toHaveCount(2);
  await expect(rootMenu.getByRole('menuitem', { name: /自动批准|删除历史会话|结束本轮|整理与视图|标记已审阅|折叠会话|分屏|全局待办|大纲|管理工作树|重命名|归档/ })).toHaveCount(0);
  await rootMenu.locator('[data-workbench-menu-more]').click();
  const subMenu = page.locator('[data-workbench-menu="submenu"]');
  await expect(subMenu).toBeVisible();
  await expect(subMenu.getByRole('menuitem', { name: /导出 Markdown/ })).toBeVisible();
  await expect(subMenu.getByRole('menuitem', { name: /诊断/ })).toBeVisible();
  await subMenu.getByRole('menuitem', { name: /导出 Markdown/ }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('in-session find highlights matches, steps through hits, and closes cleanly with Escape', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '检查 token 刷新逻辑', truncated: false, turnId: 'turn-1', subagent: null },
          agentMessage('m1', '已经确认 token 过期前 5 分钟会自动刷新 token。', { turnId: 'turn-1' }),
        ],
      }),
    ],
  });
  await openWorkbench(page);

  await expect(page.locator('[data-acp-body="a1"]')).toContainText('自动刷新 token');
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage.getByRole('button', { name: /查找|搜索/ })).toHaveCount(0);
  await stage.locator('[data-tool="more"]').click();
  const stageMenu = page.locator('[data-workbench-menu="root"]');
  await expect(stageMenu).toBeVisible();
  await stageMenu.locator('[data-stage-menu-find]').click();

  const findInput = page.locator('[data-acp-find] input, input[aria-label*="会话内查找"], input[placeholder*="查找"]').first();
  await expect(findInput).toBeVisible();
  await findInput.fill('token');
  await expect(page.locator('[data-acp-body="a1"] mark').first()).toBeVisible();

  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await expect(findInput).toBeHidden();
});

test('stage menu opens ACP history dialog and diagnostics dialog', async ({ page }) => {
  const conv = snapshot({
    id: 'a1',
    agent: {
      protocolVersion: 1,
      agentInfo: null,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: true, resume: true, delete: true, close: false, fork: false },
      loadSession: true,
      authMethods: [],
      systemPrompt: { append: false, override: false },
      logout: false,
    },
    diagnostics: ['[info] connected via stdio'],
    timeline: [agentMessage('m1', 'Ready to help.')],
  });
  await installAcpMock(page, {
    conversations: [conv],
    nativeSessions: [[{ sessionId: 'hist-1', title: '历史会话一', updatedAt: '2026-12-10T10:00:00Z', cwd: 'C:/work' }]],
  });
  await openWorkbench(page);

  await openPaneMenuItem(page, /历史会话|历史记录/);
  const historyDialog = page.getByRole('dialog');
  await expect(historyDialog).toBeVisible();
  await expect(historyDialog).toContainText('历史会话一');
  await page.keyboard.press('Escape');
  await expect(historyDialog).toHaveCount(0);

  await openPaneMenuItem(page, /诊断/);
  const diagDialog = page.getByRole('dialog');
  await expect(diagDialog).toBeVisible();
  await expect(diagDialog).toContainText('connected via stdio');
  await page.keyboard.press('Escape');
});

test('ACP v1 snapshot.plan renders unclipped at single fixed anchor above timeline when folded and expanded', async ({ page }) => {
  const completedPlan = [
    { content: '检查工作区配置', priority: 'high' as const, status: 'completed' as const },
    { content: '整理增量变更列表', priority: 'medium' as const, status: 'completed' as const },
    { content: '验证核心回归测试', priority: 'low' as const, status: 'completed' as const },
  ];
  const activePlan = [
    { content: '检查工作区配置', priority: 'high' as const, status: 'completed' as const },
    { content: '修复布局边界条件', priority: 'high' as const, status: 'in_progress' as const },
    { content: '验证核心回归测试', priority: 'medium' as const, status: 'pending' as const },
  ];

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        plans: [],
        plan: completedPlan,
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '帮我确认发布前检查计划', truncated: false, turnId: 'turn-1', subagent: null },
          agentMessage('m1', '已完成当前轮次的全部检查项。', { turnId: 'turn-1' }),
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const lastRow = body.locator('[data-acp-row]').last();
  const plan = body.locator('[data-acp-plan-anchor] > [data-acp-plan]');

  await expect(body).toBeVisible();
  await expect(body.getByText('已完成当前轮次的全部检查项。')).toBeVisible();
  await expect(lastRow).toBeVisible();
  await expect(plan).toBeVisible();

  const readLayout = () => body.evaluate((root) => {
    const logEl = root.querySelector<HTMLElement>('[role="log"]');
    const planEl = root.querySelector<HTMLDetailsElement>('[data-acp-plan-anchor] > [data-acp-plan]');
    if (!logEl || !planEl) return null;
    const toBox = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom };
    };
    return {
      log: toBox(logEl),
      plan: toBox(planEl),
      scrollHeight: planEl.scrollHeight,
      clientHeight: planEl.clientHeight,
      items: Array.from(planEl.querySelectorAll('ol > li'), (li) => toBox(li)),
    };
  });

  // 1. Plan defaults to folded at the single fixed anchor above the log, unclipped.
  await expect(plan).toHaveJSProperty('open', false);
  const foldedBox = await plan.boundingBox();
  expect(foldedBox).not.toBeNull();
  expect(foldedBox!.height).toBeGreaterThanOrEqual(24);

  const folded = await readLayout();
  expect(folded).not.toBeNull();
  expect(folded!.plan.height).toBeGreaterThanOrEqual(24);
  expect(folded!.scrollHeight).toBeLessThanOrEqual(folded!.clientHeight + 2);
  expect(folded!.plan.bottom).toBeLessThanOrEqual(folded!.log.y + 12);

  // 2a. Clicking the summary toggle expands naturally with every step visible inside bounds.
  await plan.locator('summary').click();
  await expect(plan).toHaveJSProperty('open', true);
  const items = plan.locator('ol > li');
  await expect(items).toHaveCount(completedPlan.length);
  for (let index = 0; index < completedPlan.length; index += 1) {
    await expect(items.nth(index)).toBeVisible();
    await expect(items.nth(index)).toContainText(completedPlan[index].content);
  }

  const expanded = await readLayout();
  expect(expanded).not.toBeNull();
  expect(expanded!.plan.height).toBeGreaterThanOrEqual(80);
  expect(expanded!.plan.height).toBeGreaterThan(folded!.plan.height);
  expect(expanded!.scrollHeight).toBeLessThanOrEqual(expanded!.clientHeight + 2);

  // 2b. Re-folding and transitioning to an active in-progress v1 plan stays compactly folded without auto-popping open (R4).
  await plan.locator('summary').click();
  await expect(plan).toHaveJSProperty('open', false);
  await page.evaluate((nextPlan) => {
    (window as any).__acpSessionState('a1', { seq: 2, state: 'running', plans: [], plan: nextPlan });
  }, activePlan);
  await expect(plan).toHaveJSProperty('open', false);
  await expect(plan.locator('[data-acp-plan-current]')).toContainText('修复布局边界条件');
});

test('detailed process: Ctrl+O and the view menu switch open the work, a fold the reader makes holds, IME composition is ignored', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '检查缓存实现', truncated: false, turnId: 'turn-1', subagent: null },
        { kind: 'message', id: 'th1', role: 'thought', text: '先读取缓存模块', truncated: false, turnId: 'turn-1', subagent: null },
        toolItem('call-1', { title: '读取 cache.ts', toolKind: 'read', status: 'completed', content: [{ type: 'text', text: 'DETAIL_BODY_MARKER' }] }),
        toolItem('call-2', { title: '运行 npm test', toolKind: 'execute', status: 'completed', content: [{ type: 'text', text: 'ok' }] }),
        agentMessage('m1', '缓存实现已检查完毕。'),
        { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1', subagent: null },
      ],
    })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  await expect(body).toContainText('缓存实现已检查完毕');
  const process = body.locator('[data-acp-process]').first();
  const processToggle = process.getByRole('button', { name: /工作过程/ }).first();
  const readStep = body.locator('[data-item-id="tool:call-1"]');
  // Off by default: the ended process stays folded.
  await expect(body).not.toHaveAttribute('data-acp-detail', '');
  await expect(processToggle).toHaveAttribute('aria-expanded', 'false');

  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.focus();
  await page.keyboard.press('Control+o');
  await expect(body).toHaveAttribute('data-acp-detail', '');
  await expect(processToggle).toHaveAttribute('aria-expanded', 'true');
  // Completed tool steps and thoughts open too.
  await expect(readStep).toHaveAttribute('data-open', 'true');
  await expect(readStep).toContainText('DETAIL_BODY_MARKER');
  await expect(body.locator('[data-item-id="th1"]')).toHaveAttribute('data-open', 'true');

  // A fold the reader makes under the switch holds while the conversation updates.
  await readStep.locator('button[aria-expanded]').first().click();
  await expect(readStep).not.toHaveAttribute('data-open', 'true');
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    (window as any).__acpSessionState('a1', { info: { ...conv.info, title: '缓存检查' }, seq: 2 });
  });
  await expect(page.locator('[role="tab"][data-session-id="a1"]')).toContainText('缓存检查');
  await expect(readStep).not.toHaveAttribute('data-open', 'true');
  await expect(body.locator('[data-item-id="tool:call-2"]')).toHaveAttribute('data-open', 'true');

  // An input method composing keeps the key: nothing switches.
  await input.evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', code: 'KeyO', keyCode: 229, ctrlKey: true, bubbles: true, cancelable: true }));
  });
  await expect(body).toHaveAttribute('data-acp-detail', '');

  // The view group's checkable entry inside More submenu shows the state and switches it off; every fold
  // goes back to its default (the reader's choice is forgotten).
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  const root = page.locator('[data-workbench-menu="root"]');
  await root.locator('[data-workbench-menu-more]').click();
  const sub = page.locator('[data-workbench-menu="submenu"]');
  const detailItem = sub.getByRole('menuitem', { name: /显示详细过程/ });
  await expect(detailItem).toHaveAttribute('aria-pressed', 'true');
  await expect(detailItem.locator('kbd')).toHaveText('Ctrl+O');
  await detailItem.click();
  await expect(body).not.toHaveAttribute('data-acp-detail', '');
  await expect(processToggle).toHaveAttribute('aria-expanded', 'false');

  // On again: the fold made before the earlier switch is forgotten, the step opens.
  await input.focus();
  await page.keyboard.press('Control+o');
  await expect(readStep).toHaveAttribute('data-open', 'true');
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  await root.locator('[data-workbench-menu-more]').click();
  await expect(page.locator('[data-workbench-menu="submenu"]').getByRole('menuitem', { name: /显示详细过程/ })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // The shortcut table lists the chord.
  await openPaneMenuItem(page, /键盘快捷键/);
  const shortcuts = page.getByRole('dialog').filter({ hasText: '显示/隐藏详细过程' });
  await expect(shortcuts).toBeVisible();
});

test('a step waiting on an outside-directory access card reads "awaiting approval" without a timer, and the dock alone carries the title', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'waiting_permission',
      pending: ['access-r1-request'],
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '对照共享目录的令牌定义', truncated: false, turnId: 'turn-1', subagent: null },
        toolItem('a1', { title: '读取 D:\\shared\\tokens.css', toolKind: 'read', status: 'in_progress', locations: [{ path: 'D:\\shared\\tokens.css', line: null }] }),
        { kind: 'access', id: 'access-r1', accessKind: 'read', path: 'D:\\shared\\tokens.css', detail: null, decision: 'pending', requestId: 'access-r1-request', diff: null, turnId: 'turn-1', subagent: null, userPath: null },
      ],
    })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const log = body.getByRole('log');
  // The timeline keeps a short receipt visible even while the turn process starts collapsed; the dock alone carries the title.
  const receipt = log.locator('[data-card="access-receipt"]');
  await expect(receipt).toContainText('等待你的批准');
  await expect(receipt.getByRole('button', { name: /查看/ })).toBeVisible();
  await expect(receipt).not.toContainText('需要你的审批');
  await expect(body.getByText('需要你的审批：读取会话目录外的文件')).toHaveCount(1);

  // Process starts collapsed into 1 quiet summary line by default; clicking expands it to show the awaiting step.
  const proc = log.locator('[data-acp-process]').first();
  await expect(proc).toHaveAttribute('data-state', 'waiting');
  await expect(proc).toContainText('工作过程 · 1 步');
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc).toHaveAttribute('data-open', 'true');
  const step = log.locator('[data-item-id="tool:a1"]');
  await expect(step).toBeVisible();
  await expect(step).toHaveAttribute('data-step-status', 'waiting');
  await expect(step.locator('[data-acp-step-awaiting]')).toHaveText('等待批准');
  await expect(step).not.toContainText('执行中');
  await expect(step.locator('[data-acp-took]')).toHaveCount(0);
  await expect(step.locator('[data-active]')).toHaveCount(0);
});

test('a batch approval counts its waiting cards in the work process instead of "0 steps"', async ({ page }) => {
  const options = [{ optionId: 'allow-once', name: '允许一次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }];
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'waiting_permission',
      pending: ['b1', 'b2', 'b3'],
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '并发运行三项检查', truncated: false, turnId: 'turn-1', subagent: null },
        agentMessage('m2', '即将执行 3 条检查命令，等待你的审批。'),
        ...['b1', 'b2', 'b3'].map((id, index) => toolItem(id, {
          title: ['运行 node --test', '运行 npm run test:unit', '运行 npm run build'][index],
          toolKind: 'execute',
          status: 'pending',
          permission: { requestId: id, turnId: 'turn-1', options },
        })),
      ],
    })],
  });
  await openWorkbench(page);

  const log = page.locator('[data-acp-body="a1"]').getByRole('log');
  const cards = log.locator('[data-item-id^="tool:b"]');
  await expect(cards).toHaveCount(3);
  const process = log.locator('[data-acp-process]').first();
  await expect(process).toHaveAttribute('data-state', 'waiting');
  await expect(process).toContainText('工作过程 · 3 步');
  await expect(process.locator('[data-acp-took]')).toHaveCount(0);
  // A card waiting for its answer has no running timer.
  await expect(log.locator('[data-acp-step-time]')).toHaveCount(0);

  // A single list in the dock, with inline receipts only when they help navigate.
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock.getByRole('tab')).toHaveCount(3);
  await expect(cards.filter({ visible: true })).toHaveCount(0);
  await dock.locator('[data-acp-ask-next]').click();
  await expect(dock).toHaveAttribute('data-active-request-id', 'b2');
  await dock.locator('[data-acp-ask-context]').click();
  await expect(cards.nth(1)).toBeInViewport();
  await expect(cards.nth(1)).toHaveAttribute('data-located', 'true');
  await expect(cards.last()).toBeHidden();
  await dock.locator('[data-acp-ask-minimize]').click();
  await expect(cards.filter({ visible: true })).toHaveCount(3);
  await cards.last().locator('[data-acp-receipt-focus]').click();
  await expect(dock).toHaveAttribute('data-active-request-id', 'b3');
  await expect(dock.locator('[data-permission-title]')).toHaveText('运行 npm run build');

  await page.keyboard.press('ControlOrMeta+Shift+F');
  const input = page.locator('[role="search"][data-find-mode]').getByRole('searchbox');
  await input.fill('node --test');
  await expect(cards.first().locator('mark')).toHaveText('node --test');
  await expect(cards.first()).toBeInViewport();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
});

test('a parallel command keeps its live status when another tool is awaiting approval', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'waiting_permission',
      pending: ['ask-build'],
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '运行检查并构建', truncated: false, turnId: 'turn-1', subagent: null },
        toolItem('test', { title: '运行 npm test', toolKind: 'execute', status: 'in_progress' }),
        toolItem('build', { title: '运行 npm run build', toolKind: 'execute', status: 'pending',
          permission: { requestId: 'ask-build', turnId: 'turn-1', options: [{ optionId: 'yes', name: '允许一次', kind: 'allow_once' }] } }),
      ],
    })],
  });
  await openWorkbench(page);
  const process = page.getByRole('log').locator('[data-acp-process]').first();
  await expect(process).toHaveAttribute('data-state', 'running');
  await expect(process).toContainText('正在执行 · 2 步');
});

test('R1/R2/R7: archiving persists across reload, same-directory sessions merge, and More submenu navigates by keyboard', async ({ page }) => {
  const convA = snapshot({
    id: 'a1',
    toolId: 'codex',
    directory: '/work/repo-alpha/',
    info: { title: '主目录会话一', updatedAt: null, usage: null },
    timeline: [agentMessage('m1', 'Alpha 1')],
  });
  const convB = snapshot({
    id: 'a2',
    toolId: 'claude_code',
    directory: '/work/repo-alpha',
    info: { title: '归档目标会话', updatedAt: null, usage: null },
    timeline: [agentMessage('m2', 'Alpha 2')],
  });
  const convC = snapshot({
    id: 'a3',
    toolId: 'codex',
    directory: '/work/team-a/demo',
    info: { title: '同名目录 A', updatedAt: null, usage: null },
    timeline: [agentMessage('m3', 'Team A')],
  });
  const convD = snapshot({
    id: 'a4',
    toolId: 'claude_code',
    directory: '/work/team-b/demo',
    info: { title: '同名目录 B', updatedAt: null, usage: null },
    timeline: [agentMessage('m4', 'Team B')],
  });

  await installAcpMock(page, { conversations: [convA, convB, convC, convD] });
  await openWorkbench(page);

  // R2: convA ('/work/repo-alpha/') and convB ('/work/repo-alpha') merge into a single group with count 2.
  const alphaGroup = page.locator('[data-group="dir:/work/repo-alpha"]');
  await expect(alphaGroup).toHaveCount(1);
  await expect(alphaGroup.locator('[role="tab"]')).toHaveCount(2);
  // R2: distinct parent folders with same basename remain two disambiguated groups.
  await expect(page.locator('[data-group="dir:/work/team-a/demo"]')).toContainText('team-a/demo');
  await expect(page.locator('[data-group="dir:/work/team-b/demo"]')).toContainText('team-b/demo');

  // R1: Archive a2 via its rail row menu without killing it, and collapse team-a/demo group.
  const tabA2 = page.locator('[role="tab"][data-session-id="a2"]');
  await tabA2.click({ button: 'right' });
  const rowMenu = page.locator('[data-workbench-menu="root"]');
  await expect(rowMenu.locator('[data-session-menu-archive]')).toBeVisible();
  await rowMenu.locator('[data-session-menu-archive]').click();

  // Archived section is collapsed by default at the bottom; a2 leaves active alpha group.
  await expect(alphaGroup.locator('[role="tab"]')).toHaveCount(1);
  const archivedGroup = page.locator('[data-group="archived"]');
  await expect(archivedGroup).toBeVisible();
  await expect(archivedGroup.locator('[data-group-toggle="archived"]')).toHaveAttribute('aria-expanded', 'false');
  await expect(archivedGroup.locator('[role="tab"][data-session-id="a2"]')).toHaveCount(0);

  // Collapse team-a/demo directory group.
  const teamAToggle = page.locator('[data-group="dir:/work/team-a/demo"] button[aria-expanded]');
  await teamAToggle.click();
  await expect(teamAToggle).toHaveAttribute('aria-expanded', 'false');

  // Reload to simulate app restart: archive & group collapse persist.
  await openWorkbench(page);
  await expect(page.locator('[data-group="archived"] [data-group-toggle="archived"]')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('[data-group="archived"] [role="tab"][data-session-id="a2"]')).toHaveCount(0);
  await expect(page.locator('[data-group="dir:/work/team-a/demo"] button[aria-expanded]')).toHaveAttribute('aria-expanded', 'false');

  // Searching in the rail auto-expands archived matches so they are immediately reachable.
  const railSearch = page.locator('aside input[type="search"]').first();
  await railSearch.fill('归档目标');
  await expect(page.locator('[data-group="archived"] [role="tab"][data-session-id="a2"]')).toBeVisible();
  await railSearch.fill('');
  await expect(page.locator('[data-group="archived"] [role="tab"][data-session-id="a2"]')).toHaveCount(0);

  // Expand Archived group and unarchive a2 -> returns to repo-alpha group.
  await page.locator('[data-group="archived"] [data-group-toggle="archived"]').click();
  const archivedTabA2 = page.locator('[data-group="archived"] [role="tab"][data-session-id="a2"]');
  await expect(archivedTabA2).toBeVisible();
  await archivedTabA2.click({ button: 'right' });
  await page.locator('[data-workbench-menu="root"] [data-session-menu-archive]').click();
  await expect(page.locator('[data-group="archived"]')).toHaveCount(0);
  await expect(page.locator('[data-group="dir:/work/repo-alpha"] [role="tab"]')).toHaveCount(2);

  // R7: Keyboard navigation opens More submenu and closes cleanly with Escape.
  await page.getByRole('region', { name: '当前会话' }).getByRole('button', { name: '更多终端操作', exact: true }).click();
  const stageRoot = page.locator('[data-workbench-menu="root"]');
  await expect(stageRoot).toBeVisible();
  const moreTrigger = stageRoot.locator('[data-workbench-menu-more]');
  await moreTrigger.focus();
  await page.keyboard.press('Enter');
  const stageSub = page.locator('[data-workbench-menu="submenu"]');
  await expect(stageSub).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(stageSub).toHaveCount(0);
  await expect(stageRoot).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(stageRoot).toHaveCount(0);
});

test('cloning ACP and Endpoint sessions inherits protocol, mode, and config settings, preserves rail order, and supports clone beside', async ({ page }) => {
  await installAcpMock(page, {
    acp: { state: 'supported', evidence: 'interactive', reason: '', entry: { yolo: 'client' } },
    endpoints: [
      {
        id: 'ep-prod',
        name: 'Prod Endpoint',
        kind: 'http',
        url: 'https://agent.example.com/acp',
        host: 'agent.example.com',
        scheme: 'wss',
        secure: true,
        loopback: false,
        auth: 'none',
        credentialReference: null,
        http2PriorKnowledge: false,
      },
    ],
    conversations: [
      snapshot({
        id: 'a1',
        toolId: 'codex',
        directory: '/work/repo-clone',
        mode: 'normal',
        autoApprove: true,
        autoApproveToggle: true,
        connection: { preference: 'auto', requested: 2, version: 2, generation: 1, transport: 'stdio', target: 'local', downgrade: null, limits: [] },
        config: {
          modes: null,
          models: null,
          options: [
            { id: 'mode', name: 'Mode', description: null, category: 'mode', type: 'select', currentValue: 'code', options: [{ value: 'code', name: 'Code', description: null, group: null }] },
            { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', currentValue: 'gpt-5', options: [{ value: 'gpt-5', name: 'GPT-5', description: null, group: null }] },
            { id: 'effort', name: 'Effort', description: null, category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High', description: null, group: null }] },
          ],
        },
        info: { title: '源对话', updatedAt: null, usage: null },
      }),
      snapshot({
        id: 'a2',
        toolId: 'codex',
        directory: '/work/repo-clone',
        info: { title: '第二个对话', updatedAt: null, usage: null },
      }),
      snapshot({
        id: 'ep1',
        toolId: 'endpoint',
        directory: '',
        mode: 'normal',
        autoApprove: true,
        autoApproveToggle: true,
        connection: { preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'http', target: 'endpoint', downgrade: null, limits: ['endpointNoClientServices'] },
        transport: { kind: 'http', target: 'endpoint', endpointId: 'ep-prod', name: 'Prod Endpoint', host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'none', generation: 1, phase: 'ready', error: null },
        config: {
          modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan', description: null }] },
          models: null,
          options: [],
        },
        info: { title: '端点对话', updatedAt: null, usage: null },
      }),
    ],
  });
  await openWorkbench(page);

  // R13: Session row menu focuses strictly on organize/flow/close; cloning lives in Stage More -> New & derive.
  await page.locator('[role="tab"][data-session-id="a1"]').click({ button: 'right' });
  const rowMenu = page.locator('[data-workbench-menu="root"]');
  await expect(rowMenu.locator('[data-session-menu-clone]')).toHaveCount(0);
  await expect(rowMenu.locator('[data-session-menu-clone-beside]')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Clone a1 via Stage More -> New & derive -> New conversation -> inherits interaction='acp', worktreeIntent='given', protocol='auto', mode='yolo', and acpInitialSettings.
  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-create]').click();
  const createSub = page.locator('[data-workbench-menu="submenu"][data-submenu-for="stage-create-submenu"]');
  await expect(createSub.locator('[data-session-menu-clone]')).toHaveText('新建对话');
  await expect(createSub.locator('[data-session-menu-clone-beside]')).toHaveCount(0);
  await createSub.locator('[data-session-menu-clone]').click();

  await expect.poll(() => page.evaluate(() => (window as unknown as { __acpTest: { launches: Array<Record<string, unknown>> } }).__acpTest.launches.at(-1))).toMatchObject({
    toolId: 'codex',
    directory: '/work/repo-clone',
    interaction: 'acp',
    worktreeIntent: 'given',
    protocol: 'auto',
    mode: 'yolo',
    acpInitialSettings: [
      { selector: 'mode', configId: 'mode', value: 'code' },
      { selector: 'model', configId: 'model', value: 'gpt-5' },
      { selector: 'thought_level', configId: 'effort', value: 'high' },
    ],
  });

  // New clone sits directly after a1 (before a2) in the rail group.
  const groupIds = await page.locator('[data-group="dir:/work/repo-clone"] [role="tab"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-session-id')));
  expect(groupIds.indexOf('a-4')).toBe(groupIds.indexOf('a1') + 1);
  expect(groupIds.indexOf('a2')).toBeGreaterThan(groupIds.indexOf('a-4'));

  // Open beside from row menu opens existing sessions side by side in split view.
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await page.locator('[role="tab"][data-session-id="a-4"]').click({ button: 'right' });
  await page.locator('[data-workbench-menu="root"] [data-session-menu-open-beside]').click();
  await expect(page.locator('[data-pane-session="a1"]')).toBeVisible();
  await expect(page.locator('[data-pane-session="a-4"]')).toBeVisible();

  // Clone Endpoint conversation -> invokes acp_start_endpoint with exact endpointId and inherited options.
  await page.locator('[role="tab"][data-session-id="ep1"]').click();
  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-create]').click();
  await page.locator('[data-workbench-menu="submenu"] [data-session-menu-clone]').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __acpTest: { endpointStarts: unknown[] } }).__acpTest.endpointStarts.at(-1))).toEqual([
    'ep-prod',
    null,
    {
      protocol: 'v1',
      mode: 'yolo',
      sessionEnvironment: {
        initialSettings: [{ selector: 'mode', value: 'plan' }],
      },
    },
  ]);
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

test('R2 & R14: running process expands in place, deduplicates AcpRunStatus, folds on turn completion, and RunningSend renders pill mode switcher', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      foreground: { ...snapshot({ id: 'a1' }).foreground, actionTurnId: 'turn-1' },
      agent: { ...snapshot({ id: 'a1' }).agent!, sessionCapabilities: { ...snapshot({ id: 'a1' }).agent!.sessionCapabilities, steer: true } },
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '运行单元测试并检查构建', truncated: false, turnId: 'turn-1', subagent: null },
        toolItem('r1', { title: '读取 package.json', toolKind: 'read', status: 'completed', turnId: 'turn-1' }),
        toolItem('x1', { title: 'npm run test:unit', toolKind: 'execute', status: 'in_progress', turnId: 'turn-1' }),
      ],
    })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const proc = body.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  // Running process collapses by default into 1 quiet summary line naming the active command; click expands inline.
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await expect(proc).toContainText('npm run test:unit');
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc).toHaveAttribute('data-open', 'true');
  await expect(proc.locator('[data-item-id="tool:x1"]')).toBeVisible();
  // AcpRunStatus deduplicates the running command while live process is visibly expanded!
  await expect(body.locator('[data-acp-status="output"] [data-acp-activity="running"]')).toHaveCount(0);
  await expect(body.locator('[data-acp-status-layer]')).toBeHidden();

  // RunningSend capsule pill renders when typing while running, and switches cleanly between queue & guide.
  const input = body.locator('[data-acp-input-wrap] textarea');
  await input.fill('顺便检查一下类型');
  const enqueueBtn = body.locator('[data-acp-enqueue]');
  const switchBtn = body.locator('[data-acp-switch-send]');
  await expect(enqueueBtn).toBeVisible();
  await expect(enqueueBtn).toHaveAttribute('data-send-mode', 'queue');
  await switchBtn.click();
  await expect(enqueueBtn).toHaveAttribute('data-send-mode', 'guide');

  // Once the turn finishes normally, the completed process remains folded cleanly to its single-line summary.
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a1');
    const doneTimeline = [
      ...conv.timeline.map((item: any) => (item.id === 'tool:x1' ? { ...item, status: 'completed' } : item)),
      { kind: 'message', id: 'reply-1', role: 'agent', text: '测试与构建均已通过。', truncated: false, turnId: 'turn-1', subagent: null },
      { kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' },
    ];
    (window as any).__acpSessionState('a1', { state: 'ready', timeline: doneTimeline, seq: 2 });
  });
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await expect(proc).toContainText('工作过程 · 2 步');
  await expect(body.getByText('测试与构建均已通过。')).toBeVisible();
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

test('a failed step in the conversation keeps its title, reason and place readable at 1160px and 1920px', async ({ page }) => {
  const LONG = 'npm run harvest -- --orchard=north --reporter=line --rows="one two three four five six seven" --workers=4 --retries=0 --timeout=90000 --output=build/harvest/report';
  const place = 'C:/work/packages/orchard/application/services/irrigation/northern-terrace/schedule.ts';
  const failed = (id: string, title: string, reason: string) => toolItem(id, {
    title, toolKind: 'execute', status: 'failed', locations: [{ path: place, line: 12 }],
    content: [{ type: 'text', text: `Exit code: 7\nOutput:\n${reason}`, truncated: false }],
  });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: [
    { kind: 'message', id: 'u1', role: 'user', text: 'Water the rows', truncated: false, turnId: 'turn-1', subagent: null },
    failed('short', 'make water', 'Error: valve is closed'), failed('long', LONG, 'Error: pump is offline'),
    agentMessage('m1', 'Stopped'), { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
  ] as never })] });
  await page.setViewportSize({ width: 1160, height: 900 });
  await openWorkbench(page);
  await page.locator('[data-tool="inspector"]').click();
  await expect(page.locator('[data-acp-inspector]')).toBeVisible();
  await page.locator('[data-acp-process] button[aria-expanded]').first().click();
  const steps = page.locator('[data-acp-process] [data-step-status="failed"]');
  await expect(steps).toHaveCount(2);
  const read = (index: number) => steps.nth(index).evaluate((step) => {
    const toggle = step.querySelector('button')!;
    const whole = (node: Element) => node.scrollWidth <= node.clientWidth;
    const hint = toggle.querySelector('[data-failed-hint]')!;
    const title = toggle.querySelector('[data-mono]')!;
    const path = hint.nextElementSibling!;
    const edge = toggle.getBoundingClientRect().right;
    return {
      titleWhole: whole(title), titleWidth: title.clientWidth, reasonWhole: whole(hint), reason: hint.textContent,
      pathWidth: path.clientWidth, beside: Math.abs(path.getBoundingClientRect().top - hint.getBoundingClientRect().top) < 2, inside: [hint, title, path].every((node) => node.getBoundingClientRect().right <= edge + 0.5),
    };
  });
  for (const width of [1160, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => read(0), `${width}px`).toMatchObject({ titleWhole: true, reasonWhole: true, reason: 'Error: valve is closed', beside: true, inside: true });
    const [short, long] = [await read(0), await read(1)];
    expect(long, `${width}px`).toMatchObject({ titleWhole: false, reasonWhole: true, reason: 'Error: pump is offline', beside: true, inside: true });
    expect(long.titleWidth, `${width}px`).toBeGreaterThan(200);
    for (const step of [short, long]) expect(step.pathWidth, `${width}px`).toBeGreaterThanOrEqual(80);
  }
  await expect(steps.nth(1)).toContainText('退出码 7');
});
