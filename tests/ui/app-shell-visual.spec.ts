import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, snapshot } from './acpMock';

async function assertCleanViewport(page: import('@playwright/test').Page, label: string) {
  const metrics = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    hasRawI18nKey: /\b(?:common|sessions|tools|home|library|records|settings)\.[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+/.test(document.body.innerText),
  }));
  expect(metrics.overflowX, `horizontal overflow on ${label}`).toBeLessThanOrEqual(0);
  expect(metrics.hasRawI18nKey, `raw i18n key leak on ${label}`).toBe(false);
}

test('app shell renders cleanly across light and dark themes, 1360px and 720px widths, and primary routes with zero overflow or page errors', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/cliora',
        info: { title: '外观检查会话', updatedAt: null, usage: null },
        timeline: [agentMessage('m1', 'Shell visual regression check ready.')],
      }),
    ],
  });
  await page.goto('/');

  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next;
    }, theme);
    for (const viewport of [{ width: 1360, height: 840 }, { width: 720, height: 720 }]) {
      await page.setViewportSize(viewport);
      for (const navName of ['工作台', '首页', '工具', '资料库', '记录']) {
        const navBtn = page.locator(`.nav button[aria-label="${navName}"]`);
        await expect(navBtn).toBeVisible();
        await navBtn.click();
        await assertCleanViewport(page, `${theme}-${viewport.width}-${navName}`);
      }
    }
  }

  expect(pageErrors).toEqual([]);
});

test('sidebar collapses cleanly to 48px icon rail and respects prefers-reduced-motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1360, height: 840 });
  await installAcpMock(page, { conversations: [] });
  await page.goto('/');

  const shell = page.locator('.shell');
  const sidebar = page.locator('.sidebar');
  const expandedBox = (await sidebar.boundingBox())!;
  expect(Math.round(expandedBox.width)).toBe(216);

  await page.locator('.sidebar-toggle').click();
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'true');
  const collapsedBox = (await sidebar.boundingBox())!;
  expect(Math.round(collapsedBox.width)).toBe(48);

  await assertCleanViewport(page, 'collapsed-sidebar');
  await page.locator('.sidebar-toggle').click();
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'false');
});

test('English locale renders navigation and workbench shell without raw i18n keys or overflow', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
  });
  await page.setViewportSize({ width: 1360, height: 840 });
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/cliora',
        info: { title: 'Locale check', updatedAt: null, usage: null },
        timeline: [agentMessage('m1', 'Ready in English.')],
      }),
    ],
  });
  await page.goto('/');

  await expect(page.locator('.nav button[aria-label="Home"]')).toBeVisible();
  await expect(page.locator('.nav button[aria-label="Workbench"]')).toBeVisible();
  await assertCleanViewport(page, 'en-workbench');
  await page.locator('.nav button[aria-label="Home"]').click();
  await assertCleanViewport(page, 'en-home');
});

test('macOS native chrome maintains 40px top bar, 48px folded rail, and zero traffic-light overlap across expanded, collapsed, and focus modes', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.setViewportSize({ width: 1360, height: 840 });
  await installAcpMock(page, {
    windowChrome: 'macos',
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/cliora',
        info: { title: 'macOS 顶栏几何验证', updatedAt: null, usage: null },
        timeline: [agentMessage('m1', 'macOS chrome geometry verified.')],
      }),
    ],
  });
  await page.goto('/');

  await expect(page.locator('html')).toHaveAttribute('data-native', 'macos');

  const vars = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return {
      chromeH: cs.getPropertyValue('--chrome-h').trim(),
      sidebarHeadH: cs.getPropertyValue('--sidebar-head-h').trim(),
      railFoldedW: cs.getPropertyValue('--rail-folded-w').trim(),
      macLightsW: cs.getPropertyValue('--mac-lights-w').trim(),
    };
  });
  expect(vars).toEqual({ chromeH: '40px', sidebarHeadH: '40px', railFoldedW: '48px', macLightsW: '76px' });

  // 1. Expanded sidebar: stage bar height is 40px, sidebar brand keeps 76px left offset for traffic lights.
  const stageBar = page.locator('header[data-window-titlebar="macos"]').first();
  await expect(stageBar).toBeVisible();
  expect(Math.round((await stageBar.boundingBox())!.height)).toBe(40);
  await assertCleanViewport(page, 'macos-expanded');

  // 2. Collapsed sidebar: rail is 48px wide and stage bar content clears traffic lights (x >= 76px).
  await page.locator('.sidebar-toggle').click();
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', 'true');
  expect(Math.round((await page.locator('.sidebar').boundingBox())!.width)).toBe(48);

  const stageIconCollapsed = (await stageBar.locator('[data-stage-icon]').boundingBox())!;
  expect(stageIconCollapsed.x).toBeGreaterThanOrEqual(76);
  await assertCleanViewport(page, 'macos-collapsed');

  // 3. WorkbenchLauncher while collapsed: launcher back button also clears traffic lights (x >= 76px).
  await page.getByRole('button', { name: '新建会话' }).first().click();
  const launcherBar = page.locator('header[data-window-titlebar="macos"]').filter({ has: page.locator('[data-launcher-back]') });
  await expect(launcherBar).toBeVisible();
  expect(Math.round((await launcherBar.boundingBox())!.height)).toBe(40);
  const backBtnBox = (await launcherBar.locator('[data-launcher-back]').boundingBox())!;
  expect(backBtnBox.x).toBeGreaterThanOrEqual(76);
  await assertCleanViewport(page, 'macos-launcher-collapsed');

  // Return to session and unconditionally verify focus mode clearance (x >= 76px).
  await launcherBar.locator('[data-launcher-back]').click();
  await expect(stageBar).toBeVisible();
  const focusBtn = stageBar.getByRole('button', { name: '专注模式（隐藏侧栏）', exact: true });
  await expect(focusBtn).toBeVisible();
  await focusBtn.click();
  await expect(page.locator('.shell')).toHaveAttribute('data-focus', 'true');
  const stageIconFocus = (await stageBar.locator('[data-stage-icon]').boundingBox())!;
  expect(stageIconFocus.x).toBeGreaterThanOrEqual(76);
  await assertCleanViewport(page, 'macos-focus');

  expect(pageErrors).toEqual([]);
});
