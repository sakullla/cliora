import { expect, test } from '@playwright/test';
import { installAcpMock, snapshot } from './acpMock';
import { openHome } from './loadApp';

async function dragCounters(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const host = (window as unknown as {
      __acpTest: {
        windowDragStarts: number;
        windowToggleMaximizes: number;
        windowMinimizes: number;
        windowCloses: number;
      };
    }).__acpTest;
    return {
      dragStarts: host.windowDragStarts,
      toggleMaximizes: host.windowToggleMaximizes,
      minimizes: host.windowMinimizes,
      closes: host.windowCloses,
    };
  });
}

test('Windows titlebar drag regions trigger window_start_dragging without locking and exclude interactive controls (ADR-11)', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 840 });
  await installAcpMock(page, {
    windowChrome: 'windows',
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/Projects/cliora',
        info: { title: '窗口拖动测试会话', updatedAt: null, usage: null },
      }),
    ],
    worktreeChanges: {
      available: true,
      branch: 'main',
      files: [{ path: 'src/App.tsx', status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 0 }],
      truncated: false,
    },
  });

  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-native', 'windows');
  await openHome(page);

  // Windows DOM must never emit active data-tauri-drag-region (only optional "false" opt-outs),
  // so Tauri's built-in drag.js never touches tao's broken dragging flag.
  await expect(page.locator('[data-tauri-drag-region]:not([data-tauri-drag-region="false"])')).toHaveCount(0);

  // Compact top chrome heights: --chrome-h = 40px, --window-bar-h = 40px.
  const brand = page.locator('.brand');
  const windowBar = page.locator('.window-bar');
  await expect(brand).toBeVisible();
  await expect(windowBar).toBeVisible();
  const brandBox = await brand.boundingBox();
  const windowBarBox = await windowBar.boundingBox();
  expect(brandBox).not.toBeNull();
  expect(windowBarBox).not.toBeNull();
  expect(Math.round(brandBox!.height)).toBe(40);
  expect(Math.round(windowBarBox!.height)).toBe(40);

  // 1. Non-workbench page: clicking .window-bar blank area and .brand blank area triggers dragging.
  // Use distinct coordinates across consecutive clicks so Chromium keeps detail=1 (consecutive single clicks).
  await page.mouse.click(windowBarBox!.x + 40, windowBarBox!.y + windowBarBox!.height / 2);
  let counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(1);

  await page.mouse.click(brandBox!.x + brandBox!.width - 8, brandBox!.y + brandBox!.height / 2);
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(2);

  // Repeated single clicks without dragging never lock up.
  await page.mouse.click(windowBarBox!.x + 90, windowBarBox!.y + windowBarBox!.height / 2);
  await page.mouse.click(brandBox!.x + 8, brandBox!.y + brandBox!.height / 2);
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(4);
  expect(counts.toggleMaximizes).toBe(0);

  // Double-clicking a drag region triggers toggleMaximize, and dragging still works afterwards.
  await page.mouse.dblclick(windowBarBox!.x + 140, windowBarBox!.y + windowBarBox!.height / 2);
  counts = await dragCounters(page);
  expect(counts.toggleMaximizes).toBe(1);
  const dragsAfterDblClick = counts.dragStarts;

  await page.mouse.click(brandBox!.x + brandBox!.width - 12, brandBox!.y + brandBox!.height / 2);
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsAfterDblClick + 1);

  // Window controls on the Home top bar must NOT trigger dragging.
  const dragsBeforeControls = counts.dragStarts;
  await windowBar.locator('.window-control').nth(0).click();
  await windowBar.locator('.window-control').nth(1).click();
  await windowBar.locator('.window-control[data-action="close"]').click();
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsBeforeControls);
  expect(counts.minimizes).toBe(1);
  expect(counts.toggleMaximizes).toBe(2);
  expect(counts.closes).toBe(1);

  // 2. Workbench with active session: .stageBar and .brand drag cleanly, interactive controls do not.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stageBar = page.locator('header[data-window-titlebar="windows"]').first();
  await expect(stageBar).toBeVisible();
  const stageBox = await stageBar.boundingBox();
  expect(stageBox).not.toBeNull();
  expect(Math.round(stageBox!.height)).toBe(40);

  // Still no active data-tauri-drag-region in Windows mode on the workbench.
  await expect(page.locator('[data-tauri-drag-region]:not([data-tauri-drag-region="false"])')).toHaveCount(0);

  const dragsBeforeStage = (await dragCounters(page)).dragStarts;
  // Click blank space / title text inside .stageBar (to the right of title, left of toolbar).
  await page.mouse.click(stageBox!.x + stageBox!.width * 0.45, stageBox!.y + stageBox!.height / 2);
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsBeforeStage + 1);

  // Click .brand blank area while on workbench.
  const wbBrandBox = (await brand.boundingBox())!;
  expect(Math.round(wbBrandBox.height)).toBe(40);
  await page.mouse.click(wbBrandBox.x + wbBrandBox.width - 8, wbBrandBox.y + wbBrandBox.height / 2);
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsBeforeStage + 2);

  // The session panel's head is title bar too; its fold button is not.
  const panelHead = page.locator('.session-panel-head');
  const panelBox = (await panelHead.boundingBox())!;
  expect(Math.round(panelBox.height)).toBe(40);
  await page.mouse.click(panelBox.x + panelBox.width / 2, panelBox.y + panelBox.height / 2);
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsBeforeStage + 3);
  await page.locator('.sidebar-toggle').click();
  await expect(page.locator('.shell')).toHaveAttribute('data-panel', 'slim');
  await page.locator('.sidebar-toggle').click();
  await expect(page.locator('.shell')).toHaveAttribute('data-panel', 'open');
  expect((await dragCounters(page)).dragStarts).toBe(dragsBeforeStage + 3);

  // Double-click .stageBar triggers toggleMaximize (and does NOT toggle browser focus mode).
  const maxBeforeStageDbl = counts.toggleMaximizes;
  await page.mouse.dblclick(stageBox!.x + stageBox!.width * 0.5, stageBox!.y + stageBox!.height / 2);
  counts = await dragCounters(page);
  expect(counts.toggleMaximizes).toBe(maxBeforeStageDbl + 1);
  await expect(page.locator('.shell')).not.toHaveAttribute('data-focus', 'true');

  // Exclude stageIcon, path/Git capsule, toolbar buttons, and portaled caption buttons.
  const dragsBeforeStageControls = counts.dragStarts;
  const minimizesBeforeStageControls = counts.minimizes;
  await stageBar.locator('[data-stage-icon]').click();
  const pathOrGitCapsule = stageBar.locator('[data-stage-git-chip], button[title*="路径"], button[title*="path"]').first();
  await expect(pathOrGitCapsule).toBeVisible();
  await pathOrGitCapsule.click();
  await stageBar.locator('[data-tool="inspector"]').click();
  await stageBar.locator('[data-tool="inspector"]').click();
  await stageBar.locator('.window-control').nth(0).click();
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsBeforeStageControls);
  expect(counts.minimizes).toBe(minimizesBeforeStageControls + 1);

  // 3. Workbench launcher top bar: draggable on blank space, double-click maximizes, back button excluded.
  await page.getByRole('button', { name: '新建会话' }).first().click();
  const launcherBar = page.locator('header[data-window-titlebar="windows"]').filter({ has: page.locator('[data-launcher-back]') });
  await expect(launcherBar).toBeVisible();
  const launcherBox = (await launcherBar.boundingBox())!;
  expect(Math.round(launcherBox.height)).toBe(40);

  const dragsBeforeLauncher = (await dragCounters(page)).dragStarts;
  await page.mouse.click(launcherBox.x + launcherBox.width * 0.5, launcherBox.y + launcherBox.height / 2);
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsBeforeLauncher + 1);

  const maxBeforeLauncherDbl = counts.toggleMaximizes;
  await page.mouse.dblclick(launcherBox.x + launcherBox.width * 0.55, launcherBox.y + launcherBox.height / 2);
  counts = await dragCounters(page);
  expect(counts.toggleMaximizes).toBe(maxBeforeLauncherDbl + 1);

  const dragsBeforeBack = counts.dragStarts;
  await launcherBar.locator('[data-launcher-back]').click();
  await expect(stageBar).toBeVisible();
  counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(dragsBeforeBack);
});

test('macOS keeps native data-tauri-drag-region attributes and does not invoke custom Windows drag IPC', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 840 });
  await installAcpMock(page, {
    windowChrome: 'macos',
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/Projects/cliora',
        info: { title: 'macOS 原生拖动', updatedAt: null, usage: null },
      }),
    ],
  });

  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-native', 'macos');
  await expect(page.locator('.brand')).toHaveAttribute('data-tauri-drag-region', 'deep');
  await expect(page.locator('.window-bar')).toHaveAttribute('data-tauri-drag-region', 'deep');
  await expect(page.locator('[data-window-drag-region="deep"]')).toHaveCount(0);

  // Away from the workbench the band is only as high as the traffic lights need.
  await openHome(page);
  const windowBarBox = (await page.locator('.window-bar').boundingBox())!;
  expect(Math.round(windowBarBox.height)).toBe(32);
  await expect(page.locator('main.content')).toHaveCSS('background-image', /linear-gradient/);
  // The page follows it closely, and the band reaches the right edge although the scroller keeps room there.
  expect(await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.content-inner')!).paddingTop))).toBeLessThanOrEqual(8);
  const { width, height } = page.viewportSize()!;
  const strip = await page.screenshot({ clip: { x: width - 24, y: 4, width: 24, height: 60 } });
  expect(height).toBeGreaterThan(64);
  const colours = await page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const row = (y: number) => Array.from({ length: image.width }, (_, x) => [...context.getImageData(x, y, 1, 1).data]);
    return [2, 12, 27, 40].map((y) => { const pixels = row(y); return Math.max(...[0, 1, 2].map((channel) => Math.max(...pixels.map((pixel) => pixel[channel])) - Math.min(...pixels.map((pixel) => pixel[channel])))); });
  }, strip.toString('base64'));
  // Rounding of a translucent edge is one step; the gap was six.
  expect(Math.max(...colours), JSON.stringify(colours)).toBeLessThanOrEqual(1);
  await page.mouse.click(windowBarBox.x + 60, windowBarBox.y + windowBarBox.height / 2);
  const counts = await dragCounters(page);
  expect(counts.dragStarts).toBe(0);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();

  // The traffic lights occupy x <= 76px and y <= 40px, wider than the navigation: nothing to press or
  // read may lie under them, whether the session panel is open, folded or hidden.
  const underLights = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('button, h1, h2, .session-panel-title, [data-stage-icon]')].filter((node) => {
    const box = node.getBoundingClientRect();
    return node.checkVisibility() && box.width > 1 && box.left < 76 && box.top < 40 && box.right > 0 && box.bottom > 0;
  }).map((node) => node.outerHTML.slice(0, 90)));
  const shell = page.locator('.shell');
  const stageBar = page.locator('header[data-window-titlebar="macos"]').first();
  await expect(stageBar).toBeVisible();
  expect(Math.round((await stageBar.boundingBox())!.height)).toBe(40);
  await expect(page.locator('.session-panel-head')).toHaveAttribute('data-tauri-drag-region', 'deep');
  await expect(shell).toHaveAttribute('data-panel', 'open');
  expect(await underLights()).toEqual([]);
  const navWidth = (await page.locator('.sidebar').boundingBox())!.width;
  await page.locator('.sidebar-toggle').click();
  await expect(shell).toHaveAttribute('data-panel', 'slim');
  expect((await page.locator('.sidebar').boundingBox())!.width).toBe(navWidth);
  expect(await underLights()).toEqual([]);
  await stageBar.getByRole('button', { name: '专注模式（隐藏侧栏）' }).click();
  await expect(shell).toHaveAttribute('data-focus', 'true');
  expect(await underLights()).toEqual([]);
  await stageBar.getByRole('button', { name: '退出专注模式（显示侧栏）' }).click();
  // The new-session page has a title bar of its own.
  await page.locator('.session-panel').getByRole('button', { name: '新建会话' }).first().click();
  await expect(page.locator('[data-launcher-back]')).toBeVisible();
  expect(await underLights()).toEqual([]);
  await openHome(page);
  expect(await underLights()).toEqual([]);
  await page.setViewportSize({ width: 720, height: 560 });
  expect(await underLights()).toEqual([]);
});
