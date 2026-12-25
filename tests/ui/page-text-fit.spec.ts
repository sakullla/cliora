import type { Page } from '@playwright/test';
import { installPromptFixtureBridge, installRichPromptFixtures } from '../../scripts/capture-prompt-fixtures.mjs';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { installWorkspaceFixtures } from '../../scripts/capture-workspace-fixtures.mjs';
import { agentMessage, installAcpMock, snapshot, toolItem } from './acpMock';
import { expect, test } from './sharedPage';
import { textProblems } from './text-fit';

// Every page with long names, in the narrow window, the reported one and a 1080p screen, in both
// languages. Tools has its own check in tools-density.spec.ts. Synthetic data only.

// English is the wider language, so it takes every width and the tightest and roomiest rows; Chinese, which wraps
// between any two characters, takes the narrow window and the reported one.
const views = {
  en: [[720, ['relaxed']], [1160, ['compact', 'relaxed']], [1920, ['standard']]],
  zh: [[720, ['standard']], [1160, ['relaxed']]],
} as const;
const tail = 'with a considerably longer description than any ordinary example would ever carry';
const names = { zh: { home: '首页', library: '资料库', records: '记录' }, en: { home: 'Home', library: 'Library', records: 'Records' } };
type Locale = keyof typeof names;

/** The capture fixture with long names, titles, paths and descriptions. */
async function open(page: Page, locale: Locale) {
  await page.setViewportSize({ width: 1160, height: 900 });
  await page.addInitScript(mock as (theme: any) => Promise<void>, { home: true, theme: 'light' });
  await page.addInitScript(installWorkspaceFixtures);
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installRichPromptFixtures);
  await page.addInitScript(({ locale, tail }) => {
    localStorage.setItem('cliora:language', locale);
    localStorage.setItem('cliora:remote-target', 'local');
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    const longer = (value: any): any => Array.isArray(value) ? value.map(longer) : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item !== 'string' || !item ? longer(item)
        : ['name', 'label', 'description', 'title'].includes(key) ? `${item} ${tail}` : key === 'path' || key === 'cwd' ? `${item}${item.includes('\\') ? '\\' : '/'}${tail.replaceAll(' ', '-')}` : item]))
      : value;
    internals.invoke = async (command: string, args: any) => {
      const value = await invoke(command === 'set_language' ? 'get_bootstrap' : command, args);
      if (command === 'get_bootstrap' || command === 'set_language') return { ...value, preferences: { ...value.preferences, language: locale } };
      return /^(list_projects|list_business_workspaces|list_history_sessions|get_history_session|list_library_items|list_prompts|query_prompts|get_usage_report|list_mcp_definitions|list_skill_packages|list_remote_targets|list_portable_items|list_accounts)$/.test(command) ? longer(value) : value;
    };
  }, { locale, tail });
  await page.goto('/');
  await expect(page.locator('.nav button').first()).toBeVisible();
}
const go = (page: Page, label: string) => page.locator('.nav').getByRole('button', { name: label, exact: true }).click();

type Place = { where: string; open?: () => Promise<void> };
/** Measures every place at every width; the window changes its size once per width, not once per place. */
async function check(page: Page, locale: Locale, places: Place[], target = page.locator('main.content')) {
  const found: Record<string, string[]> = {};
  for (const [width, densities] of views[locale]) {
    await page.setViewportSize({ width, height: 900 });
    for (const { where, open } of places) {
      await open?.();
      // Row actions that show under the pointer are not part of the resting page.
      await page.mouse.move(0, 0);
      for (const density of densities) {
        await page.evaluate((value) => new Promise((resolve) => {
          document.documentElement.dataset.density = value;
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        }), density);
        await expect(target.locator('[aria-busy="true"], [class*="skeleton"]').filter({ visible: true })).toHaveCount(0);
        await page.evaluate(() => Promise.all(document.getAnimations().filter((item) => item.effect?.getComputedTiming().iterations !== Infinity).map((item) => item.finished.catch(() => null))));
        const problems = await textProblems(target, { ignore: '.cm-editor, pre, code, .xterm' });
        if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) problems.push('the page scrolls sideways');
        if (problems.length) found[`${where} ${width} ${density}`] = problems;
      }
    }
  }
  return found;
}

/** A name may be cut, but not to a few letters because its neighbours keep their room: at widths where columns are about to change. */
async function checkNames(page: Page, names: string) {
  const found: Record<string, string[]> = {};
  for (const width of [800, 840, 880, 1240, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const problems = await page.locator('main.content').evaluate((root, names) => {
      const before = document.documentElement.dataset.density;
      const short = ['compact', 'standard', 'relaxed'].flatMap((density) => {
        document.documentElement.dataset.density = density;
        const shown = [...root.querySelectorAll<HTMLElement>(names)].filter((node) => node.checkVisibility());
        if (!shown.length) return [`${density}: no names`];
        return shown.filter((node) => node.clientWidth < Math.min(node.scrollWidth, 140)).map((node) => `${density}: ${node.clientWidth} of ${node.scrollWidth}px of "${node.textContent?.slice(0, 20)}"`);
      });
      if (before) document.documentElement.dataset.density = before;
      return short;
    }, names);
    if (problems.length) found[`names at ${width}`] = problems;
  }
  return found;
}

for (const locale of ['zh', 'en'] as const) {
  // One page each: every page is measured at all widths, which together is too much for one test on a slow machine.
  test(`home keeps long names readable (${locale})`, async ({ page }) => {
    await open(page, locale);
    await go(page, names[locale].home);
    await expect(page.locator('[data-repository-id]').first()).toBeVisible();
    expect(await check(page, locale, [{ where: 'home' }])).toEqual({});
    // The columns beside a name are widest in English.
    if (locale === 'en') expect(await checkNames(page, '[data-business-workspaces] strong[title], [class*="projectTitle"] strong, [data-home-section="recent"] [class*="title"]')).toEqual({});
  });

  test(`records keep long names readable (${locale})`, async ({ page }) => {
    await open(page, locale);
    await go(page, names[locale].records);
    await expect(page.locator('button[data-session-id]').first()).toBeVisible();
    await page.locator('button[data-session-id]').first().click();
    await expect(page.locator('[data-reader-root] [data-message-id]').first()).toBeVisible();
    expect(await check(page, locale, [{ where: 'records' }])).toEqual({});
    if (locale === 'en') expect(await checkNames(page, '[class*="detailHead"] h2, [class*="rowTitle"]')).toEqual({});
    await page.setViewportSize({ width: 1160, height: 900 });
    await page.locator('main').getByRole('tab').nth(1).click();
    expect(await check(page, locale, [{ where: 'usage' }])).toEqual({});
  });

  test(`the library keeps long names readable (${locale})`, async ({ page }) => {
    await open(page, locale);
    await go(page, names[locale].library);
    const tabs = page.locator('main').getByRole('tablist').first().getByRole('tab');
    await expect(tabs.nth(4)).toBeVisible();
    // The prompt cards; the other lists stand beside an open entry or use the same row.
    if (locale === 'en') expect(await checkNames(page, '[data-card-title]')).toEqual({});
    expect(await check(page, locale, (await tabs.all()).map((tab, index) => ({ where: `library ${index}`, open: () => tab.click() })))).toEqual({});
  });

  test(`every settings section keeps its text readable (${locale})`, async ({ page }) => {
    await open(page, locale);
    await page.locator('.nav [aria-haspopup="dialog"][aria-expanded]').last().click();
    const dialog = page.getByRole('dialog').first();
    const tabs = dialog.getByRole('tab');
    await expect(tabs.first()).toBeVisible();
    expect(await check(page, locale, (await tabs.all()).map((tab, index) => ({ where: `settings ${index}`, open: () => tab.click() })), dialog)).toEqual({});
  });

  test(`the workbench keeps long titles, paths and steps readable (${locale})`, async ({ page }) => {
    const states = ['ready', 'prompting', 'waiting_permission', 'failed', 'ready'] as const;
    await installAcpMock(page, { conversations: states.map((state, index) => snapshot({
      id: `long-${index}`, state, directory: `/work/${tail.replaceAll(' ', '-')}/project-${index}`,
      info: { title: `Session ${index} ${tail}`, updatedAt: null, usage: null },
      timeline: [agentMessage(`m${index}`, `Reply ${tail}`), toolItem(`t${index}`, { title: `run ${tail}`, status: index ? 'completed' : 'failed' } as never)],
    } as never)) });
    await page.addInitScript((locale) => {
      localStorage.setItem('cliora:language', locale);
      const app = window as any;
      const invoke = app.__TAURI_INTERNALS__.invoke;
      app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
        const value = await invoke(command, args);
        return command === 'get_bootstrap' ? { ...value, preferences: { ...value.preferences, language: locale } } : value;
      };
    }, locale);
    await page.setViewportSize({ width: 1160, height: 900 });
    await page.goto('/');
    await expect(page.locator('[data-session-id="long-0"]')).toBeVisible();
    for (const id of ['long-0', 'long-2']) {
      await page.setViewportSize({ width: 1160, height: 900 });
      await page.locator(`[role="tab"][data-session-id="${id}"]`).click();
      expect(await check(page, locale, [{ where: `workbench ${id}` }], page.locator('.shell'))).toEqual({});
    }
  });
}

test('a long prompt title is cut before it adds a line to its row', async ({ page }) => {
  await open(page, 'zh');
  await go(page, names.zh.library);
  const heads = page.locator('main.content [class*="cardHead"]').filter({ has: page.locator('[data-card-title]') });
  await expect(heads.first()).toBeVisible();
  for (const width of [800, 840, 920, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    // Two lines: the title, and the facts, one of them with the actions.
    const tall = await heads.evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)).filter((height) => height > 72));
    expect(tall, `${width}`).toEqual([]);
  }
});

test('ordinary names, versions and hosts on the home page are never cut to a few letters', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 1000 });
  await page.addInitScript(mock as (theme: any) => Promise<void>, { home: true, theme: 'light' });
  await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
    localStorage.setItem('cliora:remote-target', 'local');
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = async (command: string, args: any) => {
      const value = await invoke(command === 'set_language' ? 'get_bootstrap' : command, args);
      return command === 'get_bootstrap' || command === 'set_language' ? { ...value, preferences: { ...value.preferences, language: 'en' } } : value;
    };
  });
  await page.goto('/');
  await go(page, 'Home');
  await expect(page.locator('main.content span[title$=" ago"]').first()).toBeVisible();
  await expect(page.locator('[data-tool-row]').first()).toContainText('Codex');
  await expect(page.locator('[data-tool-row]').first()).toContainText(/\d+\.\d+/);
  const found: Record<string, string[]> = {};
  for (const width of [1360, 1440, 2560]) for (const density of ['compact', 'standard', 'relaxed']) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate((value) => new Promise((resolve) => {
      document.documentElement.dataset.density = value;
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }), density);
    const problems = await textProblems(page.locator('main.content'), { lead: 5 });
    problems.push(...await page.locator('main.content span[title$=" ago"]').evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => `cut: ${node.textContent}`)));
    if (problems.length) found[`${width} ${density}`] = problems;
  }
  expect(found).toEqual({});
  // The actions of a record go below its title only when they would leave less than 180px of it.
  await go(page, 'Records');
  await page.locator('button[data-session-id]').first().click();
  const head = page.locator('[class*="detailHead"]');
  await expect(head).toBeVisible();
  const lines: number[] = [];
  for (let width = 1000; width <= 1480; width += 32) {
    await page.setViewportSize({ width, height: 900 });
    const { fits, lines: count } = await head.evaluate((node) => {
      const [title, actions] = [node.querySelector('h2')!, node.querySelector('[class*="detailActions"]')!];
      const range = document.createRange();
      range.selectNodeContents(title);
      const [a, b] = [title.getBoundingClientRect(), actions.getBoundingClientRect()];
      const gap = parseFloat(getComputedStyle(node).columnGap);
      return { fits: Math.min(180, range.getBoundingClientRect().width) + gap + b.width <= node.clientWidth, lines: b.top < a.bottom && b.bottom > a.top ? 1 : 2 };
    });
    expect(count, `${width}`).toBe(fits ? 1 : 2);
    lines.push(count);
  }
  expect(new Set(lines)).toEqual(new Set([1, 2]));
});

test('a waiting session says its reason in the session list in one line, in both languages', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'wait', state: 'waiting_permission', directory: '/work/project', info: { title: 'Session', updatedAt: null, usage: null } } as never)] });
  await page.goto('/');
  const row = page.locator('[role="tab"][data-session-id="wait"]');
  await expect(row).toBeVisible();
  const state = row.locator('[class*="sessionState_"]');
  await page.evaluate(() => { document.documentElement.dataset.density = 'relaxed'; });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  // The icon stands for the CLI; its name is in the row's accessible name.
  await expect(row).toHaveAccessibleName(/Codex/);
  // The words for each kind of waiting are short enough to stand whole beside the name.
  for (const words of ['等你确认', '等你回答', '等你登录', '等你处理', 'Approval', 'Question', 'Sign-in', 'Waiting']) {
    await state.evaluate((node, value) => { node.textContent = value; }, words);
    expect(await state.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight + 1), words).toBe(true);
  }
  await expect(row).toHaveAttribute('title', /\S/);
});
