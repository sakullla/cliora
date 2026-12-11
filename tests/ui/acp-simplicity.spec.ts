import type { Locator, Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * R10 / R11 (T8-integration):
 * - Baseline simplicity: default ACP session header toolbar, composer tool row,
 *   unhovered Diff drawer toolbar, launcher, and Settings page add no new resident
 *   controls.
 * - High-frequency flows (send, approve, view Diff, switch session, launch) keep
 *   unchanged step counts without extra dialogs or mandatory choices.
 * - Cross-cutting R10 checks across zh-CN / en locales, light / dark themes, and
 *   1360px / 720px viewports: zero page errors and zero horizontal overflow.
 *
 * All tests use synthetic IPC; native platform, real CLI, and screen reader behavior
 * are unverified here (R14).
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const tabOf = (page: Page, id: string) => page.locator(`[role="tab"][data-session-id="${id}"]`);
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);

const BASE = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\n';
const CURRENT = 'line 1\nline 2 edited\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8 edited\nline 9\nline 10\n';

const userMessage = (id: string, text: string, turnId = 'turn-1', extra: Record<string, unknown> = {}) => ({
  kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null, ...extra,
});

function diffTimeline(options: { protocolBound?: boolean } = {}) {
  const mark = options.protocolBound ? { protocolBound: true } : {};
  return [
    userMessage('u1', '把工作台样式改用共享令牌', 'turn-1', mark),
    toolItem('edit-1', {
      title: 'Edit src/app.ts',
      toolKind: 'edit',
      status: 'completed',
      locations: [{ path: 'src/app.ts', line: 2 }],
      content: [{ type: 'diff', path: 'src/app.ts', oldText: BASE, newText: CURRENT, truncated: false }],
    }),
    agentMessage('m1', '已完成 src/app.ts 两处修改。', { turnId: 'turn-1' }),
    { kind: 'turn' as const, id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' as const },
  ];
}

const checkpoints = {
  available: true,
  reason: null,
  items: [{ turnId: 'turn-1', promptPreview: '把工作台样式改用共享令牌', createdAtMs: 1700000000000, changedFiles: 1, paths: ['src/app.ts'] }],
};

const agentWithFork = () => ({
  ...snapshot({ id: 'x' }).agent,
  sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true },
});

const catalogFixture = JSON.stringify([
  {
    toolId: 'codex',
    protocol: 'v1',
    updatedAt: 1700000000000,
    selectors: [
      { selector: 'mode', configId: 'agent-mode', options: [{ value: 'plan', name: '规划' }, { value: 'build', name: '构建' }] },
      { selector: 'model', configId: 'pick', options: [{ value: 'm1', name: 'Model One' }, { value: 'm2', name: 'Model Two' }] },
      { selector: 'thought_level', configId: 'effort', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    ],
  },
]);

/** Names of every visibly painted button inside `scope` (excluding opacity:0 or zero-box controls). */
async function visibleButtonNames(scope: Locator): Promise<string[]> {
  return scope.locator('button').evaluateAll((nodes) => nodes
    .filter((node) => {
      if (!node.getClientRects().length) return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
      const box = node.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    })
    .map((node) => (node.getAttribute('aria-label') || node.textContent || '').replace(/\s+/g, ' ').trim()));
}

async function openWorkbenchInLocale(page: Page, english: boolean) {
  await page.goto('/');
  await page.getByRole('navigation', { name: english ? 'Pages' : '页面' })
    .getByRole('button', { name: english ? 'Workbench' : '工作台', exact: true }).click();
}

test('R11: default session header, composer tool row, unhovered Diff toolbar, launcher and Settings match the baseline button set', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  const pageErrors: string[] = [];
  const onError = (error: Error) => pageErrors.push(error.message);
  page.on('pageerror', onError);
  try {
    await installAcpMock(page, {
      interaction: 'acp',
      conversations: [
        snapshot({
          id: 'a1',
          directory: 'C:/work/repo',
          nativeSessionId: 'native-a1',
          autoApprove: false,
          autoApproveToggle: true,
          agent: agentWithFork(),
          commands: [{ name: 'compact', description: 'Compact context', hint: null }],
          info: { title: '默认视图检查', updatedAt: null, usage: { used: 80000, size: 200000, cost: null } },
          timeline: diffTimeline({ protocolBound: true }) as never,
        }),
        snapshot({
          id: 'a2',
          toolId: 'claude_code',
          directory: 'C:/work/other',
          timeline: [agentMessage('m2', '另一个会话')],
        }),
      ],
      checkpoints: { a1: checkpoints },
      reviewFiles: { 'src/app.ts': { baseText: BASE, currentText: CURRENT } },
    });
    await openWorkbench(page);
    const panel = panelOf(page, 'a1');
    await expect(panel).toBeVisible();
    await page.mouse.move(1, 1);

    // 1. Session header toolbar: exact baseline 5 controls, no auto-approve badge or detail button.
    const stage = page.getByRole('region', { name: '当前会话' });
    const headerToolbar = stage.locator('header [role="toolbar"]');
    await expect(headerToolbar).toBeVisible();
    expect(await visibleButtonNames(headerToolbar)).toEqual([
      '查找对话内容',
      '打开控制台',
      '分屏',
      '专注模式（隐藏侧栏）',
      '更多终端操作',
    ]);
    await expect(stage.locator('[data-acp-auto-approve-badge]')).toHaveCount(0);

    // 2. Composer tool row: only '+' context menu button on the left, 1 primary Send button on the right,
    // no near-limit notice below 80%, no resident auto-approve switch, no force-stop button.
    const composerActions = panel.locator('[data-acp-composer] [data-acp-actions]');
    await expect(composerActions).toBeVisible();
    expect(await visibleButtonNames(composerActions)).toEqual(['添加上下文或附件', '发送']);
    await expect(panel.locator('[data-acp-context-notice]')).toHaveCount(0);
    await expect(panel.locator('[data-acp-auto-approve-switch]')).toHaveCount(0);
    await expect(panel.locator('[data-variant="force-stop"]')).toHaveCount(0);

    // Running state keeps strictly one primary Stop button in the same slot.
    await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'running', seq: 10 }));
    await expect(panel.locator('[data-acp-primary] button[data-variant="stop"]')).toBeVisible();
    await expect(panel.locator('[data-acp-primary] button')).toHaveCount(1);
    expect(await visibleButtonNames(composerActions)).toEqual(['添加上下文或附件', '停止']);
    await expect(panel.locator('[data-variant="force-stop"]')).toHaveCount(0);
    await page.evaluate(() => (window as any).__acpSessionState('a1', { state: 'ready', seq: 11 }));
    await expect(panel.locator('[data-acp-primary] button[data-variant="primary"]')).toBeVisible();

    // 3. Diff drawer default (unhovered) view: no visible hunk/file/scope reject or keep buttons,
    // and drawer header actions match the baseline set.
    await panel.locator('[data-acp-process-files-link]').first().click();
    const drawer = panel.locator('[data-acp-diff-drawer]');
    await expect(drawer).toBeVisible();
    const net = drawer.locator('[data-acp-diff-net]');
    await expect(net).toBeVisible();
    await expect(net.locator('[data-diff-hunk-group]')).toHaveCount(2);
    await page.mouse.move(1, 1);

    // All new hunk/file/scope review buttons stay hidden at rest.
    for (const control of await drawer.locator('[data-diff-hunk-reject], [data-diff-hunk-keep], [data-diff-file-actions], [data-acp-diff-scope-actions]').all()) {
      await expect(control).toBeHidden();
    }

    // Drawer header actions contain only the baseline buttons (no new resident buttons).
    // ADR-8 groups them: the scope switch sits in the center group, the actions on the right.
    const drawerHeaderScope = drawer.locator('[data-acp-diff-toolbar-group="center"]');
    expect(await visibleButtonNames(drawerHeaderScope)).toEqual([
      '本轮',
      '全部 (1)',
    ]);
    const drawerHeaderActions = drawer.locator('[data-acp-diff-toolbar-group="end"]');
    expect(await visibleButtonNames(drawerHeaderActions)).toEqual([
      '回退该文件',
      '在 Twiglane 中审查',
      '定位到步骤',
      '在外部打开',
      '关闭改动预览（Esc）',
    ]);

    // Diff toolbar inside the net diff shows only baseline hunk-nav/view/wrap/copy controls
    // (the file-level Keep/Reject actions stay hidden at rest).
    const diffToolbar = net.locator('[class*="diffHeadTools"]').first();
    expect(await visibleButtonNames(diffToolbar)).toEqual([
      '上一处改动 ([ / Shift+F7)',
      '下一处改动 (] / F7)',
      '单栏',
      '双栏',
      '自动换行',
      '复制 Patch',
      '复制修改后内容',
    ]);
    await drawer.locator('[data-acp-diff-drawer-close]').click();
    await expect(drawer).toHaveCount(0);

    // 4. Launcher without remembered catalog: only the 4 baseline option pills.
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    const launcher = page.locator('[data-workbench-launcher]');
    await expect(launcher).toBeVisible();
    await expect(launcher.locator('[data-launcher-interaction], [data-launcher-mode], [data-launcher-place], [data-launcher-advanced]')).toHaveCount(4);
    await expect(launcher.locator('[data-launcher-settings]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(launcher).toHaveCount(0);

    // 5. Settings page: Advanced group collapsed by default (keep-awake + permission rules hidden).
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
    const advanced = page.locator('#settings-advanced');
    await expect(advanced).toBeVisible();
    await expect(advanced).not.toHaveAttribute('open', /.*/);
    await expect(page.getByRole('switch', { name: '生成时阻止系统休眠' })).toBeHidden();

    expect(pageErrors).toEqual([]);
  } finally {
    page.off('pageerror', onError);
  }
});

test('R11: high-frequency flows (send, approve, view Diff, switch session, launch) require no extra steps or dialogs', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  const pageErrors: string[] = [];
  const onError = (error: Error) => pageErrors.push(error.message);
  page.on('pageerror', onError);
  try {
    await installAcpMock(page, {
      interaction: 'acp',
      conversations: [
        snapshot({
          id: 'a1',
          directory: 'C:/work/repo',
          timeline: diffTimeline() as never,
        }),
        snapshot({
          id: 'a2',
          toolId: 'claude_code',
          directory: 'C:/work/other',
          timeline: [agentMessage('m2', '第二个会话已就绪。')],
        }),
      ],
      checkpoints: { a1: checkpoints },
      reviewFiles: { 'src/app.ts': { baseText: BASE, currentText: CURRENT } },
    });
    await page.addInitScript((raw) => { localStorage.setItem('cliora:acp-config-catalog', raw); }, catalogFixture);
    await openWorkbench(page);
    const panel = panelOf(page, 'a1');
    await expect(panel).toBeVisible();

    // Flow 1 — Send: type + Enter (1 submit action, zero dialogs).
    const input = panel.locator('[data-acp-composer] textarea');
    await input.fill('请跑一次回归测试');
    await input.press('Enter');
    await expect.poll(async () => (await testState(page)).prompts).toEqual([['a1', '请跑一次回归测试']]);
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Flow 2 — Approve permission: 1 click on "允许一次" answers immediately (zero confirmation dialogs).
    await page.evaluate(() => (window as any).__acpAskPermission('a1', {
      callId: 'call-1', title: '运行 npm test', toolKind: 'execute', command: 'npm test', requestId: 'req-1',
    }));
    const card = panel.locator('[data-card="permission"][data-request-id="req-1"]');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: '允许一次', exact: true }).click();
    await expect.poll(async () => (await testState(page)).answers).toEqual([['a1', 'req-1', 'allow-once']]);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.evaluate(() => (window as any).__acpSessionState('a1', { pending: [], state: 'ready' }));
    await expect(card).toHaveCount(0);

    // Flow 3 — View Diff: 1 click on the changed files link opens the drawer directly.
    await panel.locator('[data-acp-process-files-link]').first().click();
    const drawer = panel.locator('[data-acp-diff-drawer]');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('[data-acp-diff-net]')).toBeVisible();
    await drawer.locator('[data-acp-diff-drawer-close]').click();

    // Flow 4 — Switch session: 1 click on tab switches active pane immediately.
    await tabOf(page, 'a2').click();
    await expect(tabOf(page, 'a2')).toHaveAttribute('aria-selected', 'true');
    await expect(panelOf(page, 'a2')).toBeVisible();
    await expect(panelOf(page, 'a2')).toContainText('第二个会话已就绪。');

    // Flow 5 — Launch session: even with a remembered catalog, the entry stays folded at "默认"
    // and launching takes 1 click on submit with no extra required step or initialSettings payload.
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    const launcher = page.locator('[data-workbench-launcher]');
    await expect(launcher).toBeVisible();
    await expect(launcher.locator('[data-launcher-settings-trigger]')).toHaveText('默认');
    await expect(launcher.locator('[data-launcher-settings-panel]')).toHaveCount(0);
    await launcher.locator('[data-launcher-submit]').click();
    await expect(launcher).toHaveCount(0);
    const launch = await page.evaluate(() => (window as any).__acpTest.launches.at(-1));
    expect(launch).toMatchObject({ interaction: 'acp', protocol: 'v1' });
    expect(launch).not.toHaveProperty('acpInitialSettings');

    expect(pageErrors).toEqual([]);
  } finally {
    page.off('pageerror', onError);
  }
});

const matrix = [
  { locale: 'zh-CN', english: false, theme: 'light' as const, width: 1360 },
  { locale: 'zh-CN', english: false, theme: 'dark' as const, width: 720 },
  { locale: 'en', english: true, theme: 'light' as const, width: 1360 },
  { locale: 'en', english: true, theme: 'dark' as const, width: 720 },
];

for (const { locale, english, theme, width } of matrix) {
  test(`R10/R11: ${locale} / ${theme} / ${width}px renders gap-closing surfaces without page errors or horizontal overflow`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    const pageErrors: string[] = [];
    const onError = (error: Error) => pageErrors.push(error.message);
    page.on('pageerror', onError);
    try {
      const checkNoOverflow = async (label: string) => {
        const measure = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(measure.scrollWidth, `${label}: horizontal overflow`).toBeLessThanOrEqual(measure.clientWidth);
      };

      await installAcpMock(page, {
        interaction: 'acp',
        theme,
        conversations: [
          snapshot({
            id: 'a1',
            directory: 'C:/work/repo',
            nativeSessionId: 'native-a1',
            mode: 'yolo',
            autoApprove: true,
            autoApproveToggle: true,
            agent: agentWithFork(),
            commands: [{ name: 'compact', description: 'Compact conversation', hint: null }],
            info: { title: 'Gap closing check', updatedAt: null, usage: { used: 170000, size: 200000, cost: null } },
            timeline: diffTimeline({ protocolBound: true }) as never,
          }),
        ],
        checkpoints: { a1: checkpoints },
        reviewFiles: { 'src/app.ts': { baseText: BASE, currentText: CURRENT } },
        permissionRules: [
          { id: 'rule-1', projectKey: 'C:/work/repo', toolId: 'codex', toolKind: 'execute', commandPrefix: 'cargo test', label: 'cargo test', createdAt: 1700000000000 },
        ],
      });
      await page.addInitScript(({ lang, raw }) => {
        localStorage.setItem('cliora:language', lang);
        localStorage.setItem('cliora:acp-config-catalog', raw);
      }, { lang: locale, raw: catalogFixture });

      await openWorkbenchInLocale(page, english);
      const panel = panelOf(page, 'a1');
      await expect(panel).toBeVisible();

      // Context near-limit notice (R7) + Auto-approve badge (R9) render cleanly in locale.
      const notice = panel.locator('[data-acp-context-notice]');
      await expect(notice).toBeVisible();
      await notice.locator('[data-acp-context-chip]').click();
      await expect(notice.locator('[data-acp-context-compact]')).toHaveText(english ? 'Compact context' : '压缩上下文');
      const badge = page.locator('[data-acp-auto-approve-badge]');
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText(english ? 'Auto-approve' : '自动批准');
      await checkNoOverflow('conversation-notice-and-badge');

      // Inline edit-resend (R4) opens without overflow.
      const u1 = panel.locator('[data-item-id="u1"]');
      await u1.hover();
      await u1.locator('[data-acp-edit-resend]').click();
      await expect(u1.locator('[data-acp-edit-input]')).toBeVisible();
      await checkNoOverflow('edit-resend');
      await u1.locator('[data-acp-edit-input]').press('Escape');

      // Diff drawer with hunk hovered (R1) renders without overflow.
      await panel.locator('[data-acp-process-files-link]').first().click();
      const drawer = panel.locator('[data-acp-diff-drawer]');
      await expect(drawer).toBeVisible();
      const firstHunk = drawer.locator('[data-diff-hunk-group]').first();
      await expect(firstHunk).toBeVisible();
      await firstHunk.hover();
      await expect(firstHunk.locator('[data-diff-hunk-actions]')).toBeVisible();
      await checkNoOverflow('diff-hunk-hover');
      await drawer.locator('[data-acp-diff-drawer-close]').click();

      // Launcher with expanded settings entry (R3) renders without overflow.
      await page.getByRole('button', { name: english ? 'New session' : '新建会话', exact: true }).first().click();
      const launcher = page.locator('[data-workbench-launcher]');
      await expect(launcher).toBeVisible();
      await launcher.locator('[data-launcher-settings-trigger]').click();
      await expect(launcher.locator('[data-launcher-settings-panel]')).toBeVisible();
      await checkNoOverflow('launcher-settings-expanded');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');

      // Settings -> Advanced expanded (R8/R9) renders without overflow.
      await page.getByRole('navigation', { name: english ? 'Pages' : '页面' })
        .getByRole('button', { name: english ? 'Settings' : '设置', exact: true }).click();
      const advanced = page.locator('#settings-advanced');
      await expect(advanced).toBeVisible();
      await advanced.locator('summary').click();
      await expect(advanced).toHaveAttribute('open', '');
      await expect(advanced.locator('[data-permission-rules]')).toBeVisible();
      await checkNoOverflow('settings-advanced-expanded');

      expect(pageErrors).toEqual([]);
    } finally {
      page.off('pageerror', onError);
    }
  });
}
