import type { Page } from '@playwright/test';
import { installPromptFixtureBridge, installRichPromptFixtures } from '../../scripts/capture-prompt-fixtures.mjs';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { expect, freshPage, test } from './sharedPage';

// Every page that starts or resumes sessions follows the launch settings of the home page: a change is
// taken from its event, and a failed read means normal mode, never the YOLO that was set before.
// Synthetic data only.

type Settings = { mode: 'normal' | 'yolo'; interaction: 'terminal' | 'acp'; selected: string; missing: boolean; fails: boolean; slow: boolean; status: string; warnings: string[]; launched: Array<{ command: string; mode: string }> };

async function open(page: Page) {
  await page.setViewportSize({ width: 1160, height: 900 });
  await page.addInitScript(mock as (theme: any) => Promise<void>, { home: true, theme: 'light' });
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installRichPromptFixtures);
  await page.addInitScript(() => {
    localStorage.setItem('cliora:remote-target', 'local');
    const state = { mode: 'yolo', interaction: 'terminal', selected: 'terminal', missing: false, fails: false, slow: false, waiting: [] as Array<() => void>, status: 'terminal_requested', warnings: [] as string[], launched: [] as unknown[] };
    (window as any).launchState = state;
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = async (command: string, args: any) => {
      if (command === 'copy_history_resume_command') return `codex resume ${args.id} ${args.mode}`;
      if (command === 'get_launch_settings') {
        if (state.slow) await new Promise<void>((resolve) => { state.waiting.push(resolve); });
        if (state.fails) throw { message: '读取失败' };
        return { selected: state.selected, terminals: [], cliMode: state.mode, projectMode: state.mode, interaction: state.interaction };
      }
      if (command === 'launch_cli' || command === 'resume_history_session') {
        const mode = args.request?.mode ?? args.mode;
        state.launched.push({ command, mode, interaction: args.request?.interaction ?? 'terminal', directory: args.request?.directory ?? args.directoryOverride ?? null });
        return { toolId: 'codex', projectId: null, mode, terminal: 'auto', status: state.status, warnings: state.warnings };
      }
      if (command === 'plugin:dialog|open') return '/work/picked';
      if (command === 'recreate_history_directory') return null;
      const value = await invoke(command, args);
      if (command === 'list_cli_adapters') for (const tool of value.registered) Object.assign(tool, { yoloAvailable: true, acp: { state: 'ready', entry: { capabilities: { resume: true }, yolo: { available: true, reason: '' } } } });
      if (command === 'get_history_session' && state.missing) return { ...value, originalCwdMissing: true, effectiveCwd: null, resumeReason: '原项目目录不存在，请先关联有效目录' };
      return value;
    };
  });
  await page.goto('/');
  await expect(page.locator('.nav button').first()).toBeVisible();
}
const go = (page: Page, name: string) => page.locator('.nav').getByRole('button', { name, exact: true }).click();
const set = (page: Page, next: Partial<Settings>, told = false) => page.evaluate(({ next, told }) => {
  const state = (window as any).launchState;
  Object.assign(state, next);
  if (told) window.dispatchEvent(new CustomEvent('cliora:launch-settings-changed', { detail: { selected: 'terminal', terminals: [], cliMode: state.mode, projectMode: state.mode, interaction: 'terminal' } }));
}, { next, told });
const launched = (page: Page) => page.evaluate(() => (window as any).launchState.launched.map((item: any) => item.mode));
/** YOLO was in effect here; elsewhere the user turned it off, and since then the settings cannot be read. */
async function turnedOffAndUnread(page: Page, name: string, told: boolean) {
  await go(page, '首页');
  await set(page, { mode: 'normal', fails: true }, told);
  await go(page, name);
}

for (const told of [true, false]) {
  const how = told ? 'the change is known' : 'the change was missed';
  test(`the library does not start YOLO from settings it can no longer read (${how})`, async ({ page }) => {
    await open(page);
    await go(page, '资料库');
    const start = page.locator('main').getByRole('button', { name: '启动会话', exact: true }).first();
    const dialog = page.getByRole('dialog', { name: '用这条提示词启动' });
    const mode = dialog.getByRole('radiogroup', { name: '启动模式' });
    const chosen = mode.getByRole('radio', { checked: true });
    await start.click();
    await expect(chosen).toHaveText(/YOLO/);
    await page.keyboard.press('Escape');
    await turnedOffAndUnread(page, '资料库', told);
    await start.click();
    await expect(chosen).not.toHaveText(/YOLO/);
    await expect(dialog.getByText('无法读取启动设置，已默认普通模式；启动前可以更改。')).toBeVisible();
    await dialog.getByRole('button', { name: '在外部终端启动' }).click();
    await expect.poll(() => launched(page)).toEqual(['normal']);
    await expect(page.getByText('无法读取启动设置：已按普通模式启动', { exact: false }).first()).toBeAttached();
    // YOLO picked by hand is still the user's choice.
    await start.click();
    await mode.getByRole('radio', { name: 'YOLO' }).click();
    await dialog.getByRole('button', { name: '在外部终端启动' }).click();
    await expect.poll(() => launched(page)).toEqual(['normal', 'yolo']);
  });

  test(`a record does not resume in YOLO from settings that can no longer be read (${how})`, async ({ page }) => {
    await open(page);
    await go(page, '记录');
    const resume = page.locator('[data-row-resume]').first();
    await expect(resume).toBeAttached();
    await resume.dispatchEvent('click');
    await expect.poll(() => launched(page)).toEqual(['yolo']);
    await turnedOffAndUnread(page, '记录', told);
    await resume.dispatchEvent('click');
    await expect.poll(() => launched(page)).toEqual(['yolo', 'normal']);
    await expect(page.getByText('无法读取启动设置，已按普通模式启动。', { exact: false }).first()).toBeAttached();
  });

  test(`the workbench offers normal mode when the settings can no longer be read (${how})`, async ({ page }) => {
    await open(page);
    await go(page, '工作台');
    const mode = page.getByRole('radiogroup', { name: '启动模式' }).getByRole('radio', { checked: true });
    await expect(mode).toHaveText(/YOLO/);
    await turnedOffAndUnread(page, '工作台', told);
    await expect(mode).not.toHaveText(/YOLO/);
  });
}

const release = (page: Page) => page.evaluate(() => { const state = (window as any).launchState; state.slow = false; for (const go of state.waiting.splice(0)) go(); });
const detailResume = (page: Page) => page.locator('button[data-resume-interaction]');

const sent = (page: Page) => page.evaluate(() => (window as any).launchState.launched.map((item: any) => [item.mode, item.interaction]));
const openRecord = async (page: Page) => {
  await page.locator('button[data-session-id]').first().click();
  await expect(detailResume(page)).toBeVisible();
};
const resumeMode = (page: Page) => page.getByRole('combobox', { name: '恢复模式' });
/** Picks a mode in the options of the open record and closes them again. */
async function pickMode(page: Page, ...modes: string[]) {
  await page.locator('[data-reader-more] > summary').click();
  for (const mode of modes) await resumeMode(page).selectOption(mode);
  await page.locator('[data-reader-more] > summary').click();
}
/** The settings shown on this page are known; from now on they are read again and the answer is held back. */
async function readAgain(page: Page, name: string, next: Partial<Settings>) {
  await go(page, '首页');
  await set(page, { ...next, slow: true });
  await go(page, name);
}

for (const interaction of ['terminal', 'acp'] as const) test(`the button of an open record waits for settings that are still being read, then starts what it shows, once (${interaction})`, async ({ page }) => {
  await open(page);
  await set(page, { slow: true, interaction });
  await go(page, '记录');
  await openRecord(page);
  // Before the settings are known it says why it cannot be used, and a click starts nothing.
  await expect(detailResume(page)).toBeDisabled();
  await expect(detailResume(page)).toHaveText('正在读取启动设置…');
  await expect(detailResume(page)).toHaveAttribute('title', /正在读取启动设置，读到后才能确定启动模式和位置/);
  await detailResume(page).evaluate((button: HTMLButtonElement) => button.click());
  await release(page);
  await expect(detailResume(page)).toBeEnabled();
  await expect(detailResume(page)).toHaveAccessibleName(interaction === 'acp' ? /以 ACP 对话继续.*YOLO/ : /外部终端.*YOLO/);
  await expect(detailResume(page)).toHaveAttribute('data-resume-interaction', interaction);
  await page.locator('[data-reader-more] > summary').click();
  await expect(resumeMode(page)).toHaveValue('yolo');
  await expect(page.getByLabel('原生恢复命令')).toHaveText(/yolo/);
  expect(await sent(page)).toEqual([]);
  // Two clicks before the page can draw the first one.
  await detailResume(page).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect.poll(() => sent(page)).toEqual([['yolo', interaction]]);
  await expect(detailResume(page)).toBeEnabled();
  expect(await sent(page)).toEqual([['yolo', interaction]]);
});

for (const [picked, saved] of [['normal', 'yolo'], ['yolo', 'normal']] as const) test(`${picked} picked in the record waits for the settings and wins over ${saved}`, async ({ page }) => {
  await open(page);
  await set(page, { slow: true, mode: saved });
  await go(page, '记录');
  await openRecord(page);
  await pickMode(page, 'yolo', picked);
  await expect(detailResume(page)).toBeDisabled();
  await release(page);
  await expect(detailResume(page)).toBeEnabled();
  await expect(detailResume(page)).toHaveText(picked === 'yolo' ? /YOLO/ : /^((?!YOLO).)*$/);
  await detailResume(page).click();
  await expect.poll(() => launched(page)).toEqual([picked]);
});

for (const [shown, next, picked, starts] of [
  ['yolo', 'normal', false, 'normal'],
  ['normal', 'yolo', false, 'normal'],
  ['normal', 'normal', true, 'yolo'],
  ['yolo', 'yolo', true, 'normal'],
] as const) test(`a record started while the settings are read again does no more than it showed (${shown}, then ${next}${picked ? `, ${starts} picked` : ''})`, async ({ page }) => {
  await open(page);
  await set(page, { mode: shown });
  await go(page, '记录');
  await openRecord(page);
  await expect(detailResume(page)).toBeEnabled();
  // The way it continues changes as well; the button still says terminal at the click.
  await readAgain(page, '记录', { mode: next, interaction: 'acp' });
  if (picked) await pickMode(page, starts);
  await expect(detailResume(page)).toBeEnabled();
  const label = await detailResume(page).getAttribute('aria-label');
  expect(label).toContain('外部终端');
  expect(/YOLO/.test(label!)).toBe((picked ? starts : shown) === 'yolo');
  await detailResume(page).click();
  expect(await sent(page)).toEqual([]);
  await release(page);
  await expect.poll(() => sent(page)).toEqual([[starts, 'terminal']]);
});

test('a record does not open in another place than its button said', async ({ page }) => {
  await open(page);
  await go(page, '记录');
  await openRecord(page);
  await expect(detailResume(page)).toHaveAccessibleName(/外部终端/);
  await readAgain(page, '记录', { selected: 'workbench' });
  await expect(detailResume(page)).toBeEnabled();
  await detailResume(page).click();
  await release(page);
  await expect(page.getByText('现在会在工作台继续', { exact: false }).first()).toBeAttached();
  await expect(detailResume(page)).toHaveAccessibleName(/工作台/);
  await expect(detailResume(page)).toBeEnabled();
  expect(await sent(page)).toEqual([]);
  await detailResume(page).click();
  await expect.poll(() => launched(page)).toEqual(['yolo']);
});

test('settings that never answer count as unread after a while, and a late answer is still taken', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  await open(page);
  await set(page, { slow: true });
  await go(page, '记录');
  await openRecord(page);
  await expect(detailResume(page)).toBeDisabled();
  await page.clock.runFor(8_100);
  await expect(detailResume(page)).toBeEnabled();
  await expect(detailResume(page)).toHaveText('继续对话');
  await expect(detailResume(page)).toHaveAttribute('title', /无法读取启动设置，已默认普通模式/);
  // The launch tries once more, for as long, and then starts in normal mode.
  await detailResume(page).click();
  await expect(detailResume(page)).toBeDisabled();
  await page.clock.runFor(8_100);
  await expect.poll(() => launched(page)).toEqual(['normal']);
  await expect(page.getByText('无法读取启动设置，已按普通模式启动。', { exact: false }).first()).toBeAttached();
  await release(page);
  await expect(detailResume(page)).toHaveAccessibleName(/外部终端.*YOLO/);
});

for (const [what, selector, directory] of [['pick another directory', '[data-missing-dir-pick]', '/work/picked'], ['recreate the directory', '[data-missing-dir-recreate]', null]] as const) {
  test(`the button to ${what} follows the same rules`, async ({ page }) => {
    await open(page);
    await set(page, { slow: true, missing: true, mode: 'normal' });
    await go(page, '记录');
    await page.locator('button[data-session-id]').first().click();
    const recover = page.locator(selector);
    await expect(recover).toBeDisabled();
    await expect(page.locator('[data-missing-dir-recovery]').getByRole('status')).toContainText('正在读取启动设置');
    await release(page);
    await expect(recover).toBeEnabled();
    // Normal mode is shown; YOLO that arrives after the click is not taken.
    await readAgain(page, '记录', { mode: 'yolo', interaction: 'acp' });
    await expect(recover).toBeEnabled();
    await recover.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await release(page);
    await expect.poll(() => sent(page)).toEqual([['normal', 'terminal']]);
    if (directory) expect(await page.evaluate(() => (window as any).launchState.launched[0].directory)).toBe(directory);
    await expect(recover).toBeEnabled();
    // YOLO is shown now; turned off meanwhile, it stays off. The conversation shown is kept.
    await readAgain(page, '记录', { mode: 'normal', interaction: 'terminal' });
    await expect(recover).toBeEnabled();
    await recover.click();
    await release(page);
    await expect.poll(() => sent(page)).toEqual([['normal', 'terminal'], ['normal', 'acp']]);
    // Unread settings: normal mode, and it is said.
    await set(page, { fails: true });
    await go(page, '首页');
    await go(page, '记录');
    await expect(recover).toBeEnabled();
    await recover.click();
    await expect.poll(async () => (await sent(page)).length).toBe(3);
    expect((await launched(page))[2]).toBe('normal');
    await expect(page.getByText('已按普通模式启动', { exact: false }).first()).toBeAttached();
  });
}

const homeStarts = {
  'a project card': (page: Page) => page.locator('[data-project-id]').first().getByRole('button', { name: '启动', exact: true }).click(),
  'a tool row': (page: Page) => page.locator('[data-tool-row]').first().getByRole('button', { name: /启动/ }).first().click(),
  'a recent session': (page: Page) => page.locator('[data-home-section="recent"]').getByRole('button', { name: /^继续会话/ }).first().click(),
  'resume by ID': async (page: Page) => {
    await page.getByRole('button', { name: '恢复指定会话', exact: true }).first().click();
    const section = page.locator('#home-resume-by-id');
    await section.getByRole('textbox').fill('synthetic-session');
    const action = section.locator('[data-resume-default]');
    await expect(action).toHaveText(await action.getAttribute('data-resume-default') === 'yolo' ? 'YOLO 恢复' : '恢复');
    await action.click();
  },
};
for (const [from, start] of Object.entries(homeStarts)) test(`${from} on the home page does not start YOLO that it did not show`, async ({ page }) => {
  await open(page);
  await set(page, { slow: true });
  await go(page, '首页');
  await start(page);
  await page.waitForTimeout(200); // Deliberate window: nothing starts before the settings answer.
  expect(await launched(page)).toEqual([]);
  await release(page);
  await expect.poll(() => launched(page)).toEqual(['normal']);
  // Shown and still wanted: YOLO starts as before.
  await go(page, '资料库');
  await go(page, '首页');
  await expect(page.locator('[data-launch-default="yolo"]').first()).toBeVisible();
  await start(page);
  await expect.poll(() => launched(page)).toEqual(['normal', 'yolo']);
});

for (const [what, selector] of [['project', '[data-launcher-quick-project]'], ['session', '[data-launcher-quick-session]']]) test(`a quick ${what} in the workbench names YOLO and starts no more than it names`, async ({ page }) => {
  await open(page);
  // The app starts on the workbench, which may have read the settings already: leave it, so coming back reads them again.
  await go(page, '首页');
  await set(page, { mode: 'normal' });
  await go(page, '工作台');
  const row = page.locator(selector).first();
  await expect(row).toBeVisible();
  await expect(row).not.toContainText('YOLO');
  await readAgain(page, '工作台', { mode: 'yolo' });
  await row.click();
  await release(page);
  await expect.poll(() => launched(page)).toEqual(['normal']);
  await go(page, '首页');
  await go(page, '工作台');
  await expect(row).toContainText('YOLO');
  await row.click();
  await expect.poll(() => launched(page)).toEqual(['normal', 'yolo']);
});

test('the button of an open record says when the settings cannot be read', async ({ page }) => {
  await open(page);
  await set(page, { fails: true });
  await go(page, '记录');
  await page.locator('button[data-session-id]').first().click();
  await expect(detailResume(page)).toBeEnabled();
  await detailResume(page).click();
  await expect.poll(() => launched(page)).toEqual(['normal']);
  await expect(page.getByText('无法读取启动设置，已按普通模式启动。', { exact: false }).first()).toBeAttached();
  // YOLO picked by hand is still the user's choice.
  await page.locator('[data-reader-more] > summary').click();
  await page.getByRole('combobox', { name: '恢复模式' }).selectOption('yolo');
  await expect(detailResume(page)).toBeEnabled();
  await detailResume(page).click();
  await expect.poll(() => launched(page)).toEqual(['normal', 'yolo']);
  await expect(page.getByText('已按你选择的 YOLO 模式启动', { exact: false }).first()).toBeAttached();
});

for (const [what, selector] of [['project', '[data-launcher-quick-project]'], ['session', '[data-launcher-quick-session]']]) test(`the workbench keeps the note about unread settings beside what the launch reports (quick ${what})`, async ({ page }) => {
  await open(page);
  // The app starts on the workbench, which may have read the settings already: leave it, so coming back reads them again.
  await go(page, '首页');
  await set(page, { fails: true, warnings: ['虚构的启动警告'] });
  await go(page, '工作台');
  await page.locator(selector).first().click();
  await expect.poll(() => launched(page)).toEqual(['normal']);
  const notice = page.locator('[data-workbench-notice] p');
  await expect(notice).toContainText('无法读取启动设置，已按普通模式启动。');
  await expect(notice).toContainText('虚构的启动警告');
  await expect(notice).toContainText('终端');
});
