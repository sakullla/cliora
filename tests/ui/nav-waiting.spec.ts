import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installWorkbenchMock } from './workbenchMock';
import { expectReadable } from './text-fit';

const navigation = (page: Page) => page.getByRole('navigation', { name: /^(页面|Pages)$/ });
const entry = (page: Page) => navigation(page).getByRole('button', { name: /^(工作台|Workbench)$/ });
const pill = (page: Page) => page.locator('[data-nav-waiting]');
const output = (page: Page, text: string, session: string) => page.evaluate(([text, session]) => (window as any).__output(text, session), [text, session]);
/** A command ran to its end: OSC 133 C, then D. */
const finish = (page: Page, session: string) => output(page, '\x1b]133;C\x07npm test ok\r\n\x1b]133;D;0\x07', session);

async function open(page: Page, extra = 0) {
  await page.addInitScript((extra) => {
    Object.assign(window, { __moreSessions: ['s-bg', 's-bell', ...Array.from({ length: extra }, (_, index) => `s-more-${index}`)].map((id, index) => (
      { id, toolId: index % 2 ? 'codex' : 'claude_code', projectId: null, directory: `C:/work/${id}`, mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 25_000 }
    )) });
  }, extra);
  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    const app = window as any;
    const invoke = app.__TAURI_INTERNALS__.invoke;
    app.__replayed = [];
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'replay_workbench_session') app.__replayed.push(args?.sessionId);
      const value = await invoke(command, args);
      return command === 'get_bootstrap' && app.__shellVariant ? { ...value, preferences: { ...value.preferences, language: app.__shellVariant.locale } } : value;
    };
    if (app.__shellVariant) app.__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } };
  });
  await page.goto('/');
  await expect(page.locator('[data-session-id="s1"]')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => page.evaluate(() => (window as any).__replayed)).toEqual(expect.arrayContaining(['s1', 's-bg', 's-bell']));
}

test('another page shows how many sessions wait, apart from the running count, until each has been seen', async ({ page }) => {
  await open(page);
  const nav = navigation(page);
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expect(pill(page)).toHaveCount(0);
  await finish(page, 's-bg');
  await expect(pill(page)).toHaveText('1');
  await expect(entry(page)).toHaveAccessibleName('工作台');
  await expect(entry(page)).toHaveAccessibleDescription(/1 个会话待查看.*个会话运行中/);
  // It needs an answer: counted on every other page too.
  await output(page, '\x07', 's-bell');
  await expect(pill(page)).toHaveText('2');
  for (const name of ['工具', '资料库', '记录']) {
    await nav.getByRole('button', { name, exact: true }).click();
    await expect(pill(page), name).toHaveText('2');
  }
  // The session that was open when the user left finishes unseen as well.
  await finish(page, 's1');
  await expect(pill(page)).toHaveText('3');
  const live = page.locator('.nav-live-pill');
  const [waiting, running] = await Promise.all([pill(page), live].map((node) => node.evaluate((el) => ({ box: el.getBoundingClientRect().toJSON(), color: getComputedStyle(el).backgroundColor }))));
  expect(waiting.color).not.toBe(running.color);
  // On the unified horizontal row, both pills sit cleanly to the right of the label, distinct in tone and clear of the glyph.
  const parts = await entry(page).evaluate((button) => Object.fromEntries(['.nav-glyph svg', '.nav-text'].map((name) => [name, button.querySelector(name)!.getBoundingClientRect().toJSON()])));
  expect(waiting.box.left).toBeGreaterThanOrEqual(parts['.nav-text'].right - 1);
  expect(running.box.left).toBeGreaterThanOrEqual(waiting.box.right - 1);
  expect(waiting.box.left).toBeGreaterThan(parts['.nav-glyph svg'].right);
  expect(Math.abs((waiting.box.top + waiting.box.height / 2) - (parts['.nav-text'].top + parts['.nav-text'].height / 2))).toBeLessThanOrEqual(4);
  expect(Math.abs((running.box.top + running.box.height / 2) - (parts['.nav-text'].top + parts['.nav-text'].height / 2))).toBeLessThanOrEqual(4);

  // Folded, the numbers stand above and below the glyph, clear of it.
  await page.getByRole('button', { name: '折叠侧栏', exact: true }).click();
  await expect(entry(page)).toHaveAccessibleDescription(/3 个会话待查看.*个会话运行中/);
  const marks = await entry(page).evaluate((button) => {
    const glyph = button.querySelector('.nav-glyph svg')!.getBoundingClientRect();
    const frame = button.getBoundingClientRect();
    return [...button.querySelectorAll('.nav-wait-pill, .nav-live-pill')].map((node) => {
      const box = node.getBoundingClientRect();
      const width = Math.max(0, Math.min(box.right, glyph.right) - Math.max(box.left, glyph.left));
      const height = Math.max(0, Math.min(box.bottom, glyph.bottom) - Math.max(box.top, glyph.top));
      return { covered: width * height / (glyph.width * glyph.height), inside: box.left >= frame.left && box.right <= frame.right && box.top >= frame.top && box.bottom <= frame.bottom, middle: box.top + box.height / 2 < frame.top + frame.height / 2, size: box.width };
    });
  });
  expect(marks.map((mark) => mark.middle)).toEqual([true, false]);
  for (const mark of marks) { expect(mark.covered).toBeLessThan(.05); expect(mark.inside).toBe(true); expect(mark.size).toBeGreaterThan(5); }
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();

  // Back on the workbench its list takes over; the open session is seen, the others still wait.
  await entry(page).click();
  await expect(pill(page)).toHaveCount(0);
  await expect(page.locator('[data-session-id="s1"]')).toHaveAttribute('aria-selected', 'true');
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expect(pill(page)).toHaveText('2');
  await entry(page).click();
  await page.locator('[data-session-id="s-bg"]').click();
  await page.locator('[data-session-id="s-bell"]').click();
  await expect(page.locator('[data-session-id="s-bell"]')).toHaveAttribute('aria-selected', 'true');
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expect(entry(page)).toHaveAccessibleDescription(/个会话运行中/);
  await expect(pill(page)).toHaveCount(0);
});

for (const chrome of ['macos', 'windows'] as const) test(`the folded sidebar shows both counts as numbers clear of the icon, their neighbours and the window buttons (${chrome})`, async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.addInitScript((chrome) => {
    localStorage.setItem('cliora:sidebar-collapsed', 'true');
    const agent = { macos: 'Macintosh; Intel Mac OS X 10_15_7', windows: 'Windows NT 10.0; Win64; x64' }[chrome];
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: `Mozilla/5.0 (${agent}) AppleWebKit/537.36 Chrome/140 Safari/537.36` });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: { macos: 'MacIntel', windows: 'Win32' }[chrome] });
    (window as any).__shellVariant = { locale: 'zh', chrome };
  }, chrome);
  await open(page);
  await expect(page.locator('html')).toHaveAttribute('data-native', chrome);
  await page.keyboard.press('ControlOrMeta+2');
  await expect(page.locator('.shell')).not.toHaveAttribute('data-page', 'sessions');
  await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', 'true');
  const live = page.locator('.nav-live-pill');
  await expect(live).toHaveText(/^\d$/);
  await finish(page, 's-bg');
  await expect(pill(page)).toHaveText('1');
  // The widest the markers get; what a hundred sessions really show is checked below. Every number at every density in
  // one read: only text and an attribute change, so the page needs no render of its own in between.
  const variants = ['1', '12', '99+'].flatMap((waiting) => ['compact', 'standard', 'relaxed'].map((density) => ({ waiting, density })));
  const seen = await entry(page).evaluate((button, variants) => {
    const marks = ['.nav-wait-pill', '.nav-live-pill'].map((name) => button.querySelector(name)!);
    [...marks[1].childNodes].find((item) => item.nodeType === Node.TEXT_NODE)!.textContent = '99+';
    return variants.map(({ waiting, density }) => {
      marks[0].textContent = waiting;
      document.documentElement.dataset.density = density;
      const cross = (a: DOMRect, b: DOMRect) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > .5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > .5;
      const frame = button.getBoundingClientRect();
      const others = [button.querySelector('.nav-glyph svg')!, button.nextElementSibling!, document.querySelector('.sidebar-toggle')!, ...document.querySelectorAll('.window-control')].map((node) => node.getBoundingClientRect());
      return { waiting, density, marks: marks.map((node, index) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const text = range.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return {
          size: parseFloat(getComputedStyle(node).fontSize), number: text.width >= 6 && text.height >= 10,
          inside: box.left >= frame.left && box.right <= frame.right && box.top >= frame.top && box.bottom <= frame.bottom && text.left >= box.left - .5 && text.right <= box.right + .5,
          clear: ![...others, marks[1 - index].getBoundingClientRect()].some((other) => cross(box, other)),
          filled: getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)',
        };
      }) };
    });
  }, variants);
  const good = { size: 12, number: true, inside: true, clear: true };
  expect(seen).toEqual(variants.map((variant) => ({ ...variant, marks: [{ ...good, filled: true }, { ...good, filled: false }] })));
});

test('the folded workbench menu names the host whose connection broke, until it answers again', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.addInitScript(() => {
    localStorage.setItem('cliora:remote-target', 'host-a');
    localStorage.setItem('cliora:workbench-rail-slim', 'true');
    Object.assign(window, {
      __sshEnabled: true,
      __remoteTargets: [{ id: 'host-a', name: 'Orchard server', host: 'orchard.test', user: 'demo', port: 22, authMethod: 'key', enabled: true, defaultPath: '/srv/demo', updatedAt: 1 }],
      __moreSessions: [{ id: 'far', toolId: 'codex', projectId: 'remote:rp', directory: '/srv/demo', mode: 'normal', running: true, exitCode: null, startedAt: Date.now(), remoteSessionId: 'cliora-far', connectionState: 'connected' }],
    });
  });
  await installWorkbenchMock(page);
  await page.addInitScript(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (command: string, args: any) => command === 'list_remote_projects' ? [{ id: 'rp', targetId: 'host-a', name: 'demo', path: '/srv/demo', preferredTool: null, updatedAt: 1 }] : invoke(command, args);
  });
  await page.goto('/');
  await expect(page.locator('[data-session-id="far"]')).toBeVisible();
  const menu = page.locator('.nav-menu');
  const mark = menu.locator('[data-notice="danger"]');
  const state = (patch: object) => page.evaluate((value) => (window as any).__sessionState('far', value), patch);
  await expect(menu).toHaveAccessibleName('菜单');
  await expect(mark).toHaveCount(0);
  await state({ running: false, connectionState: 'disconnected', exitReason: 'connection_lost', reattachable: true, exitCode: 255 });
  await expect(mark).toBeVisible();
  await expect(menu).toHaveAccessibleName('菜单 · Orchard server · 连接异常');
  await menu.click();
  const popup = page.getByRole('menu', { name: /^菜单/ });
  await expect(popup.locator('[data-host-issue="host-a"]')).toHaveText('Orchard server连接异常');
  await expect(popup).toContainText('SSH 连接中断，远程会话仍可继续');
  await page.keyboard.press('Escape');
  await state({ running: true, connectionState: 'connected', exitReason: 'running', reattachable: false, exitCode: null });
  await expect(mark).toHaveCount(0);
  await expect(menu).toHaveAccessibleName('菜单');
});

test('three-digit counts leave the workbench glyph recognisable at every density', async ({ page }) => {
  await open(page, 105);
  await navigation(page).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.locator('.nav-live-pill')).toHaveText('99+');
  await finish(page, 's-bg');
  await expect(pill(page)).toHaveText('1');
  // The widest the marker gets.
  await pill(page).evaluate((node) => { node.textContent = '99+'; });
  for (const density of ['compact', 'standard', 'relaxed']) {
    await page.evaluate((value) => new Promise((resolve) => { document.documentElement.dataset.density = value; requestAnimationFrame(() => requestAnimationFrame(resolve)); }), density);
    const covered = await entry(page).evaluate((button) => {
      const glyph = button.querySelector('.nav-glyph svg')!.getBoundingClientRect();
      return [...button.querySelectorAll('.nav-live-pill, .nav-wait-pill')].map((node) => {
        const box = node.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(node);
        const width = Math.max(0, Math.min(box.right, glyph.right) - Math.max(box.left, glyph.left));
        const height = Math.max(0, Math.min(box.bottom, glyph.bottom) - Math.max(box.top, glyph.top));
        return { share: width * height / (glyph.width * glyph.height), cut: text.getBoundingClientRect().width > box.width + .5 };
      });
    });
    expect(covered).toHaveLength(2);
    // Neither count takes any of the icon.
    for (const one of covered) { expect(one.share, density).toBe(0); expect(one.cut, density).toBe(false); }
  }
});

// English takes the most room, beside the window buttons of either side; Chinese stands in on Linux.
for (const [locale, chrome] of [['en', 'macos'], ['en', 'windows'], ['zh', 'linux']] as const) {
  test(`every page stays in the narrow top row with host, phone and update beside it (${locale}, ${chrome})`, async ({ page }) => {
    await page.setViewportSize({ width: 1160, height: 780 });
    await page.addInitScript(({ locale, chrome }) => {
      localStorage.setItem('cliora:language', locale);
      const agent = { macos: 'Macintosh; Intel Mac OS X 10_15_7', windows: 'Windows NT 10.0; Win64; x64', linux: 'X11; Linux x86_64' }[chrome];
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: `Mozilla/5.0 (${agent}) AppleWebKit/537.36 Chrome/140 Safari/537.36` });
      Object.defineProperty(navigator, 'platform', { configurable: true, value: { macos: 'MacIntel', windows: 'Win32', linux: 'Linux x86_64' }[chrome] });
      (window as any).__shellVariant = { locale, chrome };
    }, { locale, chrome });
    await open(page);
    await expect(page.locator('html')).toHaveAttribute('data-native', chrome);
    await page.setViewportSize({ width: 720, height: 780 });
    const pages = navigation(page).locator('[data-group="pages"]');
    await pages.getByRole('button').nth(1).click();
    await finish(page, 's-bg');
    await expect(pill(page)).toHaveText('1');
    // The three optional entries, as wide as the app draws them.
    await page.evaluate(() => {
      const group = document.querySelector('.nav [data-group="app"]')!;
      const model = group.querySelector('.theme-cycle')!;
      for (const name of ['sidebar-host', 'sidebar-remote', 'sidebar-update']) if (!group.querySelector(`.${name}`)) {
        const copy = model.cloneNode(true) as HTMLElement;
        copy.className = name; copy.dataset.stand = ''; group.append(copy);
      }
    });
    for (const density of ['compact', 'standard', 'relaxed']) {
      await page.evaluate((value) => new Promise((resolve) => { document.documentElement.dataset.density = value; requestAnimationFrame(() => requestAnimationFrame(resolve)); }), density);
      for (const index of [0, 4]) {
        await pages.getByRole('button').nth(index).click();
        await expect(pages.getByRole('button').nth(index)).toHaveAttribute('aria-current', 'page');
        const where = `${density} ${index}`;
        const row = await page.evaluate(() => {
          const pages = document.querySelector('.nav [data-group="pages"]')!.getBoundingClientRect();
          const all = [...document.querySelectorAll('.nav button')].map((node) => node.getBoundingClientRect());
          const buttons = [...document.querySelectorAll('.nav [data-group="pages"] button')].map((node) => node.getBoundingClientRect());
          const bar = document.querySelector('.sidebar')!;
          return { inside: buttons.every((box) => box.left >= pages.left - .5 && box.right <= pages.right + .5), last: Math.max(...all.map((box) => box.right)), room: bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight), glyphs: [...document.querySelectorAll('.nav [data-group="pages"] .nav-glyph')].filter((node) => (node as HTMLElement).checkVisibility()).length };
        });
        expect(row.inside, where).toBe(true);
        expect(row.last, where).toBeLessThanOrEqual(row.room + .5);
        expect(row.glyphs, where).toBe(5);
        await expect(pages.getByRole('button').nth(index).locator('.nav-text'), where).toBeVisible();
        await expectReadable(navigation(page), where);
      }
    }
    // With room again every page has its name back.
    await page.setViewportSize({ width: 760, height: 780 });
    await page.evaluate(() => document.querySelectorAll('.nav [data-stand]').forEach((node) => node.remove()));
    if (locale === 'zh') await expect(pages.locator('.nav-text:visible')).toHaveCount(5);
  });
}

test('a session is called by a title that says something, or by its CLI and place, everywhere alike', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await page.addInitScript(() => {
    const row = (id: string, toolId: string, directory: string, extra = {}) => ({ id, toolId, projectId: null, directory, mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000, ...extra });
    Object.assign(window, {
      __sshEnabled: true,
      __moreSessions: [
        row('mark', 'pi', 'C:/work/orchard'), row('named', 'pi', 'C:/work/orchard'), row('tool', 'codex', 'C:/work/quarry'),
        row('letter', 'codex', 'C:/work/meadow'), row('folder', 'codex', 'C:/work/harbor'), row('chinese', 'codex', 'C:/work/harbor'),
      ],
    });
  });
  await installWorkbenchMock(page);
  await page.goto('/');
  const name = (id: string) => page.locator(`[role="tab"][data-session-id="${id}"] strong`);
  await expect(name('chinese')).toBeVisible();
  for (const [id, title] of [['mark', 'π - orchard'], ['named', 'π - 检查失效链接 - orchard'], ['tool', 'Codex'], ['letter', 'x'], ['folder', 'harbor'], ['chinese', '整理发布说明']]) await output(page, `\x1b]0;${title}\x07`, id);
  await expect(name('named')).toHaveText('检查失效链接');
  await expect(name('chinese')).toHaveText('整理发布说明');
  // Nothing but a mark, the CLI, one letter or the folder: the CLI names it, never the mark alone.
  await expect(name('mark')).toHaveText(/^(?!π)\S.*/);
  for (const id of ['mark', 'letter']) expect((await name(id).innerText()).length, id).toBeGreaterThan(1);
  for (const id of ['tool', 'letter', 'folder']) await expect(name(id), id).toHaveText(/^Codex/);
  // The title bar says the same as the list.
  for (const id of ['named', 'mark', 'chinese']) {
    const text = await name(id).innerText();
    await page.locator(`[role="tab"][data-session-id="${id}"]`).click();
    await expect(page.getByRole('region', { name: '当前会话' }).locator('header h2').first()).toHaveText(text);
  }
});
