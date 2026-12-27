import type { Page } from '@playwright/test';
import { installPromptFixtureBridge, installRichPromptFixtures } from '../../scripts/capture-prompt-fixtures.mjs';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { expect, test } from './sharedPage';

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

const release = (page: Page) => page.evaluate(() => { const state = (window as any).launchState; state.slow = false; for (const go of state.waiting.splice(0)) go(); });
const detailResume = (page: Page) => page.locator('button[data-resume-interaction]');

const sent = (page: Page) => page.evaluate(() => (window as any).launchState.launched.map((item: any) => [item.mode, item.interaction]));
const openRecord = async (page: Page) => {
  await page.locator('button[data-session-id]').first().click();
  await expect(detailResume(page)).toBeVisible();
};
/** Picks a mode in the options of the open record and closes them again. */
/** The settings shown on this page are known; from now on they are read again and the answer is held back. */
async function readAgain(page: Page, name: string, next: Partial<Settings>) {
  await go(page, '首页');
  await set(page, { ...next, slow: true });
  await go(page, name);
}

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

