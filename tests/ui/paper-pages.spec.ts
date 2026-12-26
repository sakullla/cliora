import type { Page } from '@playwright/test';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/** Row heights, frames and pointer-only actions of the settings, the palette and the workbench entries. */
const opacity = (page: Page, selector: string) => page.locator(selector).first().evaluate((node) => {
  let value = 1;
  for (let at: Element | null = node; at; at = at.parentElement) value *= Number(getComputedStyle(at).opacity);
  return value;
});

for (const platform of ['windows', 'linux', 'macos'] as const) test(`library and records headers clear the window drag region (${platform})`, async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.addInitScript(mock, 'dark');
  await page.addInitScript((system) => {
    (window as any).__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } };
    const os = { windows: 'Windows NT 10.0; Win64; x64', linux: 'X11; Linux x86_64', macos: 'Macintosh; Intel Mac OS X 10_15_7' }[system];
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: `Mozilla/5.0 (${os}) AppleWebKit/537.36 Chrome/140 Safari/537.36` });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: { windows: 'Win32', linux: 'Linux x86_64', macos: 'MacIntel' }[system] });
  }, platform);
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-native', platform);
  const nav = page.getByRole('navigation');
  const main = page.getByRole('main');
  const checkHeader = async () => {
    // Intersection with the viewport alone misses a transparent drag region over a button.
    const clipped = await main.evaluate((panel) => {
      const edge = Math.max(panel.getBoundingClientRect().top, panel.querySelector('.window-bar')!.getBoundingClientRect().bottom);
      return [...panel.querySelectorAll('header h1, header [role="tab"], header > button, [data-reader-bar] h2, [data-resume-interaction], [data-sides] aside h3')]
        .filter((element) => element.getClientRects().length && element.getBoundingClientRect().top < edge)
        .map((element) => element.textContent);
    });
    expect.soft(clipped).toEqual([]);
  };
  await nav.getByRole('button', { name: '资料库' }).click();
  await main.getByRole('tab', { name: /^MCP/ }).click();
  await expect(main.getByRole('button', { name: '新建 MCP' })).toBeVisible();
  await checkHeader();
  await nav.getByRole('button', { name: '记录' }).click();
  await main.locator('[data-session-id="s1"]').click();
  await expect(main.locator('[data-reader-bar] h2')).toBeVisible();
  await checkHeader();
  await main.getByRole('tab', { name: '用量' }).click();
  await expect(main.locator('header[data-view="usage"]')).toBeVisible();
  await checkHeader();
});

test('the last library tab and usage actions stay reachable just above the top-bar breakpoint', async ({ page }) => {
  await page.addInitScript(mock, 'light');
  await page.addInitScript(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (command: string, args: unknown) => {
      const value = await invoke(command, args);
      if (command === 'get_bootstrap') value.preferences.language = 'en';
      return value;
    };
  });
  await page.goto('/');
  const nav = page.getByRole('navigation');
  await nav.getByRole('button', { name: 'Library' }).click();
  const last = page.locator('#library-tab-secrets');
  await last.click();
  await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
  await page.setViewportSize({ width: 761, height: 520 });
  const header = page.locator('main header:has(h1)');
  const check = async () => {
    const lost = await header.evaluate(node => [...node.querySelectorAll('button')].filter(button => {
      const box = button.getBoundingClientRect();
      return box.width && !button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    }).map(button => button.id || button.ariaLabel || button.textContent));
    expect.soft(lost).toEqual([]);
  };
  await check();
  await expect.soft(last).toBeInViewport({ ratio: 1, timeout: 1200 });
  await nav.getByRole('button', { name: 'Records' }).click();
  const usage = page.locator('#records-tab-usage');
  const search = header.locator('input');
  const filter = header.locator('[aria-controls="records-more-filters"]');
  const middle = async (item: typeof search) => {
    const box = (await item.boundingBox())!;
    return box.y + box.height / 2;
  };
  expect.soft(Math.abs(await middle(search) - await middle(filter))).toBeLessThan(2);
  await usage.click();
  const prices = header.getByRole('button', { name: 'Set estimated prices' });
  await expect(prices).toBeVisible();
  await check();
  await prices.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await usage.press('ArrowLeft');
  await expect(page.locator('#records-tab-sessions')).toHaveAttribute('aria-selected', 'true');
});

test('settings rows stay low, no line parts them, and the page behind is dimmed without a blur', async ({ page }) => {
  await installAcpMock(page, {});
  for (const width of [720, 1160, 1920]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto('/');
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.getByRole('tab', { name: '终端与启动', exact: true }).click();
    const row = dialog.locator('.setting-row').filter({ has: page.getByRole('switch') });
    await expect(row.first()).toBeVisible();
    const seen = await dialog.evaluate((node) => {
      const rows = [...node.querySelectorAll<HTMLElement>('.setting-row')].filter((item) => item.querySelector('[role="switch"]'));
      const backdrop = getComputedStyle(node, '::backdrop');
      return {
        tallest: Math.max(...rows.map((item) => item.getBoundingClientRect().height)),
        lines: [...node.querySelectorAll('.setting-row, .settings-group')].filter((item) => parseFloat(getComputedStyle(item).borderTopWidth) || parseFloat(getComputedStyle(item).borderBottomWidth)).length,
        widest: Math.max(...rows.map((item) => item.getBoundingClientRect().width)),
        blur: backdrop.backdropFilter || 'none',
        over: node.scrollWidth - node.clientWidth,
      };
    });
    expect(seen.tallest, `${width}`).toBeLessThanOrEqual(64);
    expect(seen.widest, `${width}`).toBeLessThanOrEqual(800);
    expect(seen, `${width}`).toMatchObject({ lines: 0, blur: 'none' });
    expect(seen.over, `${width}`).toBeLessThanOrEqual(1);
  }
});

test('without sessions the launcher is one page with one box, and what runs it is chosen inside that box', async ({ page }) => {
  await installAcpMock(page, { conversations: [] });
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.goto('/');
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  // The page's own card is the only frame around it.
  expect(await launcher.evaluate((node) => getComputedStyle(node, '::before').display)).toBe('none');
  const box = launcher.locator('[data-task-field]');
  await expect(box.getByRole('button', { name: /^选择项目|^项目|工作目录|工作区/ }).first()).toBeVisible();
  await expect(launcher.locator('[data-variant="primary"]')).toHaveCount(1);
  for (const width of [720, 1160, 1920]) {
    await page.setViewportSize({ width, height: 780 });
    const fits = await box.evaluate((node) => {
      const lead = node.querySelector('[data-launcher-composer-lead]')!.getBoundingClientRect();
      const tail = node.querySelector('[data-launcher-composer-tail]')!.getBoundingClientRect();
      return { over: node.scrollWidth - node.clientWidth, crossed: lead.right > tail.left + 1 && lead.bottom > tail.top + 1 && tail.bottom > lead.top + 1 };
    });
    expect(fits, `${width}`).toEqual({ over: 0, crossed: false });
  }
});

test('one entry in the session list opens the next waiting session and, at its end, the inbox', async ({ page }) => {
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'a1', info: { title: '整理筛选条件', updatedAt: null, usage: null } } as never),
    snapshot({ id: 'a2', state: 'waiting_permission', pending: ['ask-1'], timeline: [toolItem('c1', { title: 'make harvest', toolKind: 'execute', status: 'pending', permission: { requestId: 'ask-1', subject: 'make harvest', description: '', outcome: null, options: [{ optionId: 'yes', name: '允许', kind: 'allow_once' }] } })], info: { title: '核对导出文件', updatedAt: null, usage: null } } as never),
  ] });
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  const locate = page.locator('[data-rail-needs="1"]');
  await expect(locate).toHaveText('需要处理 1');
  const inbox = page.locator('aside [data-inbox-trigger]');
  await expect(inbox).toHaveCount(1);
  // One surface; the number is said once and stays in the accessible name of both parts.
  expect(await inbox.evaluate((node) => node.closest('span:has(> [data-rail-needs])') !== null)).toBe(true);
  expect(await inbox.locator('[data-inbox-count]').evaluate((node) => node.getBoundingClientRect().width)).toBeLessThanOrEqual(1);
  await expect(inbox).toHaveAccessibleName(/1 项/);
  await locate.focus();
  await page.keyboard.press('Tab');
  await expect(inbox).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-global-inbox]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-global-inbox]')).toHaveCount(0);
  await locate.click();
  await expect(page.locator('[role="tab"][data-session-id="a2"]')).toHaveAttribute('aria-selected', 'true');
});

test('a palette row shows its second action only while it is chosen, pointed at or focused', async ({ page }) => {
  await installAcpMock(page, {});
  await page.setViewportSize({ width: 1160, height: 780 });
  await openWorkbench(page);
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.locator('[data-command-palette]');
  await expect(palette.getByRole('option').first()).toBeVisible();
  const heights = await palette.locator('.command-option').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)));
  expect(Math.max(...heights)).toBeLessThanOrEqual(44);
  const second = palette.locator('.command-secondary');
  if (await second.count()) {
    await page.mouse.move(2, 2);
    const wrap = palette.locator('.command-item-wrap').filter({ has: page.locator('.command-secondary') }).first();
    if (await wrap.getAttribute('data-selected') !== 'true') await expect.poll(() => opacity(page, '.command-item-wrap:not([data-selected="true"]) > .command-secondary')).toBe(0);
    await wrap.locator('.command-secondary').focus();
    await expect(wrap.locator('.command-secondary')).toHaveCSS('opacity', '1');
  }
});
