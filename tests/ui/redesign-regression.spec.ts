import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, snapshot, toolItem } from './acpMock';
import { openHome } from './loadApp';

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const userMessage = (id: string, text: string, turnId = 'turn-1') => ({ kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null });

test('R2: default landing is Workbench, sessions lead the workbench sidebar, collapsed icons are distinct and toggle focus is inset', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        toolId: 'codex',
        directory: 'C:/work/cliora',
        info: { title: '默认工作台着陆', updatedAt: null, usage: null },
        timeline: [userMessage('u1', '你好'), agentMessage('m1', '已就绪')],
      }),
    ],
  });
  await page.addInitScript(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const orig = internals.invoke;
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_bootstrap') {
        const res = await orig(command, args);
        return { ...res, preferences: { ...res.preferences, theme: 'system', remote_ssh_enabled: true } };
      }
      if (command === 'list_remote_targets') {
        return [{ id: 'dev-box', name: '开发机', host: '10.0.0.8', user: 'dev', port: 22, enabled: true, authMethod: 'key', createdAt: 1, updatedAt: 1 }];
      }
      return orig(command, args);
    };
  });

  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });
  await expect(nav.getByRole('button', { name: '工作台', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(panelOf(page, 'a1')).toBeVisible();

  // On the workbench the session list comes first (0.4.253 structure) and the pages follow as one
  // row of icons at the foot of the sidebar, in the 0.4.254 order. The sidebar is narrower (248px).
  await expect(page.locator('.sidebar > .sidebar-context')).toHaveCount(1);
  expect(await page.locator('.sidebar').evaluate((aside) => {
    const children = [...aside.children];
    return children.findIndex((node) => node.classList.contains('sidebar-context')) < children.findIndex((node) => node.classList.contains('sidebar-primary'));
  })).toBe(true);
  const navLabels = await nav.locator(':scope > .nav-group > button').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
  expect(navLabels).toEqual(['工作台', '首页', '工具', '资料库', '记录', '设置']);
  const wbNavBox = (await nav.boundingBox())!;
  const railBox = (await page.getByRole('complementary', { name: '会话列表' }).boundingBox())!;
  expect(wbNavBox.y).toBeGreaterThan(railBox.y + railBox.height - 2);
  expect(wbNavBox.height).toBeLessThanOrEqual(34);
  expect(Math.round((await page.locator('.sidebar').boundingBox())!.width)).toBe(248);

  // Other pages keep the vertical page list at the top of a 216px sidebar.
  await openHome(page);
  await expect(nav.getByRole('button', { name: '首页', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.sidebar-context')).toBeHidden();
  const homeNavBox = (await nav.boundingBox())!;
  expect(homeNavBox.y).toBeLessThan(railBox.y + 60);
  expect(homeNavBox.height).toBeGreaterThan(150);
  expect(Math.round((await page.locator('.sidebar').boundingBox())!.width)).toBe(216);
  // The suite runs with reduced motion. That must not turn the context switch into a transition:
  // the column has to change in the same frame, or the page-icon row is measured against the old
  // width and a read right after a page switch still sees 248px.
  expect(await page.locator('.shell').evaluate((shell) => {
    const sidebar = shell.querySelector('.sidebar')!;
    shell.setAttribute('data-context', 'workbench');
    const docked = Math.round(sidebar.getBoundingClientRect().width);
    shell.removeAttribute('data-context');
    return [docked, Math.round(sidebar.getBoundingClientRect().width)];
  })).toEqual([248, 216]);

  // Collapsed sidebar uses distinct SVG icons for local host (laptop) vs system theme (contrast),
  // and the sidebar toggle uses an inset focus ring so the edge is never clipped.
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  const toggle = page.locator('.sidebar-toggle');
  await toggle.click();
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', 'true');

  const hostIcon = page.locator('.sidebar-host .host-switcher-trigger [data-icon]').first();
  const themeIcon = page.locator('.theme-cycle [data-icon]').first();
  await expect(hostIcon).toHaveAttribute('data-icon', 'laptop');
  await expect(themeIcon).toHaveAttribute('data-icon', 'contrast');
  expect(await hostIcon.innerHTML()).not.toBe(await themeIcon.innerHTML());

  await toggle.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(toggle).toBeFocused();
  const toggleRing = await toggle.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      outlineStyle: style.outlineStyle,
      boxShadow: style.boxShadow,
      left: rect.left,
      top: rect.top,
    };
  });
  expect(toggleRing.left).toBeGreaterThanOrEqual(0);
  expect(toggleRing.top).toBeGreaterThanOrEqual(0);
  expect(toggleRing.boxShadow).toContain('inset');
  expect(toggleRing.outlineStyle).toBe('none');
});

test('the update offer stays inside the sidebar foot, expanded and collapsed, on the workbench and other pages', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 892 });
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', toolId: 'codex', directory: 'C:/work/cliora', info: { title: '更新提示', updatedAt: null, usage: null }, timeline: [agentMessage('m1', '已就绪')] })],
  });
  await page.addInitScript(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const orig = internals.invoke;
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_bootstrap') {
        const res = await orig(command, args);
        return { ...res, preferences: { ...res.preferences, remote_ssh_enabled: true } };
      }
      if (command === 'list_remote_targets') return [{ id: 'dev-box', name: '开发机', host: '10.0.0.8', user: 'dev', port: 22, enabled: true, authMethod: 'key', createdAt: 1, updatedAt: 1 }];
      return orig(command, args);
    };
  });
  await page.goto('/');
  await expect(panelOf(page, 'a1')).toBeVisible();
  await page.evaluate(() => (window as any).__acpEmit('cliora:update-available', { version: '0.5.0', notes: null }));
  const chip = page.getByRole('button', { name: '栖点 0.5.0 已发布，点击查看更新内容' });
  await expect(chip).toBeVisible();

  // The chip sits in the sidebar column, on its own row, and overlaps neither the host switcher, the theme
  // button nor the main pane. Collapsed, the foot used to wrap it into a second column 110px tall that hung
  // over the session pane.
  const contained = () => page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const sidebar = box('.sidebar');
    const chip = box('.sidebar-update');
    const overlaps = (other: DOMRect) => chip.left < other.right && other.left < chip.right && chip.top < other.bottom && other.top < chip.bottom;
    return {
      inside: chip.left >= sidebar.left && chip.right <= sidebar.right + 0.5,
      height: Math.round(chip.height),
      hitsHost: overlaps(box('.sidebar-host')),
      hitsTheme: getComputedStyle(document.querySelector('.theme-cycle')!).display !== 'none' && overlaps(box('.theme-cycle')),
      hitsMain: overlaps(box('main')),
    };
  });
  const expected = { inside: true, hitsHost: false, hitsTheme: false, hitsMain: false };
  expect(await contained()).toMatchObject(expected);
  await page.locator('.sidebar-toggle').click();
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', 'true');
  const collapsed = await contained();
  expect(collapsed).toMatchObject(expected);
  expect(collapsed.height).toBeLessThanOrEqual(36);
  // Other pages keep their own collapse preference: expanded first, then collapsed.
  await openHome(page);
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', 'false');
  expect(await contained()).toMatchObject(expected);
  await page.locator('.sidebar-toggle').click();
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', 'true');
  expect(await contained()).toMatchObject(expected);
  await chip.click();
  await expect(page.locator('#app-update')).toBeVisible();
});

test('R3: empty launcher shows recent projects and sessions, and settings popover does not occlude composer or submit', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installAcpMock(page, { interaction: 'acp', conversations: [] });
  await page.addInitScript(() => {
    localStorage.setItem('cliora:acp-config-catalog', JSON.stringify([
      {
        toolId: 'codex',
        protocol: 'v1',
        updatedAt: Date.now(),
        selectors: [
          { selector: 'mode', configId: 'agent-mode', options: [{ value: 'plan', name: '规划' }, { value: 'build', name: '构建' }] },
          { selector: 'model', configId: 'pick', options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 Mini' }] },
          { selector: 'thought_level', configId: 'effort', options: [{ value: 'low', name: '低' }, { value: 'high', name: '高' }] },
        ],
      },
    ]));
    const internals = (window as any).__TAURI_INTERNALS__;
    const orig = internals.invoke;
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'list_projects') {
        return [
          { id: 'proj-1', name: 'cliora', path: 'C:/work/cliora', available: true, preferredTool: 'codex', lastOpened: 200, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} },
          { id: 'proj-2', name: 'docs-site', path: 'C:/work/docs-site', available: true, preferredTool: 'claude_code', lastOpened: 100, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} },
        ];
      }
      if (command === 'list_history_sessions') {
        return [
          { id: 'hist-1', toolId: 'codex', nativeId: 'native-1', title: '修复启动台布局', cwd: 'C:/work/cliora', model: 'gpt-5', projectId: 'proj-1', startedAt: 1000, updatedAt: 2000, favorite: false, partial: false, stale: false, messageCount: 4, usageCount: 1 },
        ];
      }
      return orig(command, args);
    };
  });

  await page.goto('/');
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();

  // Empty workbench integrates recent projects and recent sessions shortcuts.
  const quickEntry = launcher.locator('[data-launcher-quick-entry]');
  await expect(quickEntry).toBeVisible();
  await expect(quickEntry.locator('[data-launcher-quick-project="proj-1"]')).toBeVisible();
  await expect(quickEntry.locator('[data-launcher-quick-session="hist-1"]')).toContainText('修复启动台布局');

  // Opening the launch settings popover never covers the composer textarea or submit button.
  const settingsTrigger = launcher.locator('[data-launcher-settings-trigger]');
  await expect(settingsTrigger).toBeVisible();
  await settingsTrigger.click();
  const panel = launcher.locator('[data-launcher-settings-panel]');
  await expect(panel).toBeVisible();

  const overlap = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>('[data-launcher-settings-panel]')?.getBoundingClientRect();
    const input = document.querySelector<HTMLElement>('[data-launcher-input]')?.getBoundingClientRect();
    const submit = document.querySelector<HTMLElement>('[data-launcher-submit]')?.getBoundingClientRect();
    if (!p || !input || !submit) return { missing: true, hitsInput: true, hitsSubmit: true };
    const intersects = (a: DOMRect, b: DOMRect) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
      && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    return {
      missing: false,
      hitsInput: intersects(p, input),
      hitsSubmit: intersects(p, submit),
    };
  });
  expect(overlap).toEqual({ missing: false, hitsInput: false, hitsSubmit: false });
});

test('R3: the launcher has no separate back bar or eyebrow pill and its form starts near the top', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await installAcpMock(page, {
    conversations: [
      snapshot({ id: 'a1', toolId: 'codex', directory: 'C:/work/cliora', info: { title: '启动器留白', updatedAt: null, usage: null }, timeline: [userMessage('u1', '你好')] }),
    ],
  });
  await page.goto('/');
  await expect(panelOf(page, 'a1')).toBeVisible();
  await page.getByRole('complementary', { name: '会话列表' }).getByRole('button', { name: '新建会话' }).first().click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const back = launcher.locator('[data-launcher-back]');
  await expect(back).toBeVisible();

  // The back button is a small control in the top band; the band floats over the stage instead of taking a row.
  const band = launcher.locator('header:has([data-launcher-back])');
  expect(await band.evaluate((node) => getComputedStyle(node).position)).toBe('absolute');
  const launcherBox = (await launcher.boundingBox())!;
  const backBox = (await back.boundingBox())!;
  expect(backBox.height).toBeLessThanOrEqual(28);
  expect(backBox.y - launcherBox.y).toBeLessThan(40);
  const title = launcher.getByRole('heading', { level: 2 }).first();
  const titleBox = (await title.boundingBox())!;
  const bandBox = (await band.boundingBox())!;
  // The title sits right below the drag band, never inside it, and the form still starts near the top.
  expect(titleBox.y).toBeGreaterThanOrEqual(bandBox.y + bandBox.height);
  expect(titleBox.y - launcherBox.y).toBeLessThan(80);
  // No eyebrow pill above the title.
  expect(await title.evaluate((node) => node.previousElementSibling)).toBeNull();
  // The title never runs under the back button.
  const intersects = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 0 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 0;
  expect(intersects(backBox, titleBox)).toBe(false);

  // A narrower stage moves the column below the band so the title still clears the back button.
  await page.setViewportSize({ width: 960, height: 760 });
  await expect.poll(async () => {
    const nextBack = (await back.boundingBox())!;
    const nextTitle = (await title.boundingBox())!;
    return nextTitle.y >= nextBack.y + nextBack.height;
  }).toBe(true);

  // A short window scrolls the stage below the band: scrolled content is clipped at the band's lower
  // edge, so the band never covers a control.
  await page.setViewportSize({ width: 1360, height: 320 });
  const scroller = launcher.locator('[data-launcher-scroll]');
  await expect.poll(() => scroller.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeGreaterThan(40);
  await scroller.evaluate((node) => { node.scrollTop = 120; });
  await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  const clipTop = await scroller.evaluate((node) => node.getBoundingClientRect().top);
  const wideBand = (await band.boundingBox())!;
  expect(clipTop).toBeGreaterThanOrEqual(wideBand.y + wideBand.height - 0.5);
  const hitUnderBand = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-launcher-scroll]') != null, {
    x: wideBand.x + wideBand.width / 2,
    y: wideBand.y + wideBand.height / 2,
  });
  expect(hitUnderBand).toBe(false);
  const hitBelowBand = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-launcher-scroll]') != null, {
    x: wideBand.x + wideBand.width / 2,
    y: clipTop + 4,
  });
  expect(hitBelowBand).toBe(true);
  await back.click();
  await expect(launcher).toHaveCount(0);
});

test('R4, R5, R6: short stage title has tight spacing, rail subtitle deduplicates group name, approval & diff stay deduplicated, and inspector resizer works via keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  const permission = {
    requestId: 'perm-1',
    turnId: 'turn-1',
    options: [
      { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    ],
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        toolId: 'codex',
        projectId: 'p-work',
        directory: 'C:/work',
        state: 'waiting_permission',
        pending: ['perm-1'],
        info: { title: 'work', updatedAt: null, usage: null },
        timeline: [
          userMessage('u1', '改一下 app.ts'),
          toolItem('edit-1', {
            title: '编辑 src/app.ts',
            toolKind: 'edit',
            status: 'completed',
            locations: [{ path: 'src/app.ts', line: 1 }],
            content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n', truncated: false }],
          }),
          toolItem('perm-tool', {
            title: '执行测试命令',
            toolKind: 'execute',
            status: 'pending',
            permission,
          }),
        ] as never,
      }),
    ],
    checkpoints: {
      a1: { available: true, reason: null, items: [{ turnId: 'turn-1', promptPreview: '改一下 app.ts', createdAtMs: 1700000000000, changedFiles: 1, paths: ['src/app.ts'] }] },
    },
    reviewFiles: {
      'src/app.ts': { baseText: 'const a = 1;\n', currentText: 'const a = 2;\n' },
    },
  });
  await page.addInitScript(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const orig = internals.invoke;
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'list_projects') {
        return [{ id: 'p-work', name: 'work', path: 'C:/work', available: true, preferredTool: 'codex', lastOpened: 100, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
      }
      return orig(command, args);
    };
  });

  await page.goto('/');
  const stage = page.getByRole('region', { name: '当前会话' });
  const panel = panelOf(page, 'a1');
  await expect(panel).toBeVisible();

  // R4: Short stage title ("work") does not force a wide 160px empty gap before its next sibling.
  const titleMetrics = await stage.locator('header h2').evaluate((heading) => {
    const row = heading.parentElement!;
    return {
      minWidth: getComputedStyle(row).minWidth,
      headingWidth: Math.round(heading.getBoundingClientRect().width),
    };
  });
  expect(titleMetrics.minWidth).toBe('0px');
  expect(titleMetrics.headingWidth).toBeLessThan(120);

  // R4: Under project group "work", rail subtitle displays CLI name ("Codex") instead of repeating "work".
  const railTab = page.getByRole('tablist', { name: '会话列表' }).getByRole('tab', { name: /work/ });
  await expect(railTab.locator('[class*="sessionPlace"]')).toHaveText('Codex');

  // R5: Approval waiting state never duplicates AcpRunStatus in expanded or minimized dock.
  await expect(panel.locator('[data-acp-ask-dock="expanded"]')).toBeVisible();
  await expect(panel.locator('[data-acp-status]')).toHaveCount(0);
  await panel.locator('[data-acp-ask-minimize]').click();
  await expect(panel.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  await expect(panel.locator('[data-acp-status]')).toHaveCount(0);

  // Transition turn to ready so checkpoint file-revert controls are active in the Diff drawer.
  await page.evaluate(() => (window as any).__acpSessionState('a1', {
    state: 'ready',
    pending: [],
    lastTurnReason: 'end_turn',
    seq: 2,
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '改一下 app.ts', truncated: false, turnId: 'turn-1', subagent: null },
      { kind: 'tool', id: 'tool:edit-1', callId: 'edit-1', title: '编辑 src/app.ts', toolKind: 'edit', status: 'completed', locations: [{ path: 'src/app.ts', line: 1 }], rawInput: null, content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n', truncated: false }], capabilities: [], turnId: 'turn-1', subagent: null, permission: null },
      { kind: 'turn', id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' },
    ],
  }));

  // R6: Opening Diff shows single +N -N stats, single locate, single file-revert, and keyboard-resizable inspector.
  await page.locator('[data-tool="inspector"]').click();
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  const resizer = inspector.locator('[data-acp-inspector-resizer]');
  await expect(resizer).toHaveAttribute('role', 'separator');
  await expect(resizer).toHaveAttribute('tabindex', '0');
  const beforeWidth = Math.round((await inspector.boundingBox())!.width);
  await resizer.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Math.round((await inspector.boundingBox())!.width)).toBeGreaterThan(beforeWidth);

  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator('[data-acp-inspector-file="src/app.ts"]').click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-acp-diff-drawer-stats]')).toHaveCount(1);
  await expect(drawer.locator('[data-acp-diff-drawer-locate]')).toHaveCount(1);
  await expect(drawer.locator('[data-acp-diff-drawer-revert-file]')).toHaveCount(1);
  await expect(drawer.locator('[data-diff-file-reject]')).toHaveCount(0);
  await expect(drawer.locator('[data-acp-diff-entry-path]')).toHaveCount(0);
});

test('R7: 720px narrow window collapses workbench chrome to 2 compact layers with switcher popover and zero overflow', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 840 });
  await installAcpMock(page, {
    windowChrome: 'windows',
    conversations: [
      snapshot({ id: 'a1', toolId: 'codex', directory: 'C:/work/alpha', info: { title: 'Alpha 任务', updatedAt: null, usage: null }, timeline: [agentMessage('m1', 'A')] }),
      snapshot({ id: 'a2', toolId: 'claude_code', directory: 'C:/work/beta', info: { title: 'Beta 任务', updatedAt: null, usage: null }, timeline: [agentMessage('m2', 'B')] }),
    ],
  });

  await page.goto('/');
  await expect(panelOf(page, 'a1')).toBeVisible();

  const metrics = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('.sidebar')!.getBoundingClientRect();
    const stageBar = document.querySelector<HTMLElement>('main header')!.getBoundingClientRect();
    return {
      sidebarHeight: Math.round(sidebar.height),
      stageBarHeight: Math.round(stageBar.height),
      stageBarPaddingRight: Number.parseFloat(getComputedStyle(document.querySelector<HTMLElement>('main header')!).paddingRight),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(metrics.sidebarHeight).toBeLessThanOrEqual(48);
  expect(metrics.stageBarHeight).toBeLessThanOrEqual(48);
  // No bogus wide-window Windows caption reserve inside narrow stageBar.
  expect(metrics.stageBarPaddingRight).toBeLessThan(40);
  expect(metrics.overflow).toBeLessThanOrEqual(0);

  // Compact switcher trigger & + button switch sessions cleanly via popover.
  const trigger = page.locator('[data-narrow-session-trigger]');
  await expect(trigger).toBeVisible();
  await expect(page.locator('[data-narrow-new-session]')).toBeVisible();
  await trigger.click();
  const popover = page.locator('[data-narrow-session-popover]');
  await expect(popover).toBeVisible();
  await popover.getByRole('tab', { name: /Beta 任务/ }).click();
  await expect(popover).toHaveCount(0);
  await expect(panelOf(page, 'a2')).toBeVisible();
});

test('R8: SessionReader aligns with ACP dialogue typography and Skills cross-links bidirectionally between Tools and Library', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.addInitScript(() => {
    const skillPkg = { id: 'pkg-lint', name: 'lint-helper', description: '代码检查技能', compatibility: null, source: '/lib/lint-helper', digest: 'd1', fileCount: 1, updatedAt: 100, inLibrary: true };
    const nativeSkill = { id: 'pkg-lint', packageId: 'pkg-lint', name: 'lint-helper', detail: '代码检查技能', path: 'C:/skills/lint-helper', source: 'library', state: 'current', digest: 'd1', inLibrary: true };
    const historyItem = {
      id: 'rec-1', toolId: 'codex', nativeId: 'nat-1', title: '阅读器样式核对', cwd: 'C:/work', model: 'gpt-5',
      projectId: null, startedAt: 1790668800, updatedAt: 1790668860, favorite: false, partial: false, stale: false, messageCount: 2, usageCount: 0,
    };
    const historyDetail = {
      session: historyItem,
      messages: [
        { id: 'm1', role: 'user', text: '请帮我核对阅读器排版', timestamp: 1790668800000 },
        { id: 'm2', role: 'assistant', text: '已按工作台 ACP 对话语言对齐。', timestamp: 1790668820000 },
      ],
      children: [],
    };
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: ['openai_responses'], management: { skills: true, mcp: true, accounts: false, agents: false, plugins: false, memory: false }, history: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'get_registered_tool_context') return { effectiveContextId: null, nativeContextError: null };
          if (command === 'get_registered_tool_workspace') return { probe: { tool: 'codex', selectedPath: 'C:/codex.cmd', installations: [{ path: 'C:/codex.cmd', version: '1.0.0', status: 'available' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: ['openai_responses'], providerPresets: [], dependencies: [] }, profiles: [], binding: null, snapshots: [], common: null, customPath: null, recoveryNeeded: [] };
          if (command === 'scan_native_skills') return [nativeSkill];
          if (command === 'read_native_skill') return { content: '# lint-helper\nCheck code style.' };
          if (command === 'list_skill_packages') return [skillPkg];
          if (command === 'list_skill_installations') return [{ packageId: 'pkg-lint', toolId: 'codex', scope: 'global', projectPath: null, targetPath: 'C:/skills/lint-helper', digest: 'd1', state: 'current' }];
          if (command === 'list_history_sessions') return [historyItem];
          if (command === 'get_history_session') return historyDetail;
          if (command.startsWith('plugin:event|')) return 1;
          if (command.startsWith('list_')) return [];
          return null;
        },
      },
    });
  });

  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '页面' });

  // 1. Records SessionReader uses right-aligned user bubble (no legacy green avatar or 3px left stripe).
  await nav.getByRole('button', { name: '记录', exact: true }).click();
  const reader = page.getByLabel('会话正文');
  await expect(reader).toContainText('请帮我核对阅读器排版');
  const userMessageMetrics = await reader.locator('article[data-role="user"]').first().evaluate((article) => ({
    alignItems: getComputedStyle(article).alignItems,
    borderLeftWidth: getComputedStyle(article).borderLeftWidth,
    hasUserBubble: Boolean(article.querySelector('[class*="userBubble"]')),
  }));
  expect(userMessageMetrics.alignItems).toBe('flex-end');
  expect(userMessageMetrics.borderLeftWidth).toBe('0px');
  expect(userMessageMetrics.hasUserBubble).toBe(true);

  // 2. Tools -> Skills -> jump to Library Skill section -> return back to Tools Skills tab.
  await nav.getByRole('button', { name: '工具', exact: true }).click();
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
  await expect(page.getByText('lint-helper').first()).toBeVisible();
  await page.getByRole('button', { name: '前往资料库 Skill', exact: true }).click();

  await expect(page.getByRole('heading', { name: '资料库', level: 1 })).toBeVisible();
  await expect(page.getByRole('tab', { name: /^Skill/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-skill-id="pkg-lint"]')).toBeVisible();

  // Return button in Library Skills jumps cleanly back to Tools on the Skill tab.
  await page.getByRole('button', { name: '返回工具', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工具', level: 1 })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Skill', exact: true })).toHaveAttribute('aria-selected', 'true');
});
