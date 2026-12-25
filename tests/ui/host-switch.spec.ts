import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import type { Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';

type Call = { command: string; targetId: string };
type Probe = {
  calls: Call[];
  /** How a host answers list_remote_sessions: at once, not until released, or with an error. */
  answers: Record<string, 'ready' | 'held' | 'refused'>;
  release: (targetId: string, sessions?: unknown[]) => void;
  refuse: (targetId: string) => void;
};
const probe = <T,>(page: Page, read: (state: Probe) => T) => page.evaluate(`(${read})(window.__hostSwitch)`) as Promise<T>;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(() => {
    localStorage.removeItem('cliora:remote-target');
    const host = (id: string, name: string) => ({ id, name, host: `${id}.example`, port: 22, user: 'dev', authMethod: 'key', identityFile: '', sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: 1, updatedAt: 1 });
    const hosts = [host('alpha', '甲机'), host('beta', '乙机')];
    const facet = { state: 'available', reason: '' };
    const waiting: Record<string, Array<{ resolve: (value: unknown) => void; reject: (reason: unknown) => void }>> = {};
    const state = {
      calls: [] as Array<{ command: string; targetId: string }>,
      answers: { alpha: 'held', beta: 'ready' } as Record<string, string>,
      release: (targetId: string, sessions: unknown[] = []) => waiting[targetId]?.splice(0).forEach((item) => item.resolve(sessions)),
      refuse: (targetId: string) => waiting[targetId]?.splice(0).forEach((item) => item.reject({ code: 'remote_error', message: `${targetId} 无法连接`, remote: { reason: 'connect', message: `${targetId} 无法连接`, action: '检查网络' } })),
    };
    let next = 0;
    Object.assign(window, {
      __hostSwitch: state,
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => ++next,
        invoke: async (command: string, args: { targetId?: string; operation?: { requestId: string; targetId: string } } = {}) => {
          const targetId = args.operation?.targetId ?? args.targetId ?? '';
          state.calls.push({ command, targetId });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', nativeConfig: facet, launch: facet, resume: facet, resources: facet, history: facet }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return hosts;
          if (command === 'list_remote_projects') return hosts.map((item) => ({ id: `project-${item.id}`, targetId: item.id, name: `project-${item.id}`, path: `/srv/${item.id}`, preferredTool: null, updatedAt: 1 }));
          if (command === 'list_remote_sessions') {
            if (state.answers[targetId] === 'ready') return [];
            return new Promise((resolve, reject) => { (waiting[targetId] ??= []).push({ resolve, reject }); });
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen') return ++next;
          return [];
        },
      },
    });
  });
});

const picker = (page: Page) => page.locator('.sidebar-host .host-switcher-trigger');
async function pick(page: Page, name: string) {
  await picker(page).click();
  await page.locator('[data-host-picker]').getByRole('option', { name: new RegExp(name) }).first().click();
  await expect(picker(page)).toContainText(name);
}
const discoveries = (page: Page, target: 'alpha' | 'beta') => target === 'alpha'
  ? probe(page, (state) => state.calls.filter((call) => call.command === 'list_remote_sessions' && call.targetId === 'alpha').length)
  : probe(page, (state) => state.calls.filter((call) => call.command === 'list_remote_sessions' && call.targetId === 'beta').length);

test('a silent host says it is connecting, blocks nothing and is joined again on the way back', async ({ page }) => {
  await page.goto('/');
  const launcher = page.locator('[data-workbench-launcher]');
  const connecting = launcher.locator('[data-host-connecting]');
  await expect(launcher).toBeVisible();

  await pick(page, '甲机');
  await expect(connecting).toHaveText(/正在连接 甲机/);
  await expect(launcher.locator('[data-launcher-input]')).toBeEditable();

  // Another host answers while the first one is still silent.
  await pick(page, '乙机');
  await expect.poll(() => discoveries(page, 'beta')).toBe(1);
  await expect(connecting).toHaveCount(0);

  // Straight back: the running request is used again instead of a second connection.
  await pick(page, '甲机');
  await expect(connecting).toHaveAttribute('data-host-connecting', 'alpha');
  expect(await discoveries(page, 'alpha')).toBe(1);

  // Its sessions are attached once it answers, each of them for this host.
  await page.evaluate(() => (window as unknown as { __hostSwitch: Probe }).__hostSwitch.release('alpha', [{ remoteSessionId: 'cliora-one', projectId: 'project-alpha', targetId: 'alpha', toolId: 'codex', mode: 'normal', directory: '/srv/alpha', controlled: false }]));
  await expect(connecting).toHaveCount(0);
  await expect.poll(() => probe(page, (state) => state.calls.filter((call) => call.command === 'launch_cli').map((call) => call.targetId))).toEqual(['alpha']);
});

test('an answer or a failure of the host left behind never reaches the current one', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  await pick(page, '甲机');
  await expect.poll(() => discoveries(page, 'alpha')).toBe(1);
  await pick(page, '乙机');
  await expect.poll(() => discoveries(page, 'beta')).toBe(1);
  await page.evaluate(() => (window as unknown as { __hostSwitch: Probe }).__hostSwitch.release('alpha', [{ remoteSessionId: 'cliora-one', projectId: 'project-alpha', targetId: 'alpha', toolId: 'codex', mode: 'normal', directory: '/srv/alpha', controlled: false }]));
  expect(await probe(page, (state) => state.calls.some((call) => call.command === 'launch_cli'))).toBe(false);

  // Shown on the host that failed, gone on the next one.
  await pick(page, '甲机');
  await expect.poll(() => discoveries(page, 'alpha')).toBe(2);
  await page.evaluate(() => (window as unknown as { __hostSwitch: Probe }).__hostSwitch.refuse('alpha'));
  const failure = page.getByRole('alert').filter({ hasText: 'alpha 无法连接' });
  await expect(failure).toBeVisible();
  await pick(page, '乙机');
  await expect(failure).toHaveCount(0);
});

test('a host left while connecting is let go after a short grace', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  const cancelled = () => probe(page, (state) => state.calls.filter((call) => call.command === 'cancel_remote_operation').length);
  await pick(page, '甲机');
  await expect.poll(() => discoveries(page, 'alpha')).toBe(1);
  await pick(page, '乙机');
  await expect.poll(() => discoveries(page, 'beta')).toBe(1);
  const before = await cancelled();
  await page.clock.fastForward(6_000);
  await expect.poll(cancelled).toBe(before + 1);
  // The next visit asks again.
  await pick(page, '甲机');
  await expect.poll(() => discoveries(page, 'alpha')).toBe(2);
});

test('of two picks in one frame the last one wins', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('[data-workbench-launcher]')).toBeVisible();
  await page.evaluate(async () => {
    const choose = async (name: string) => {
      document.querySelector<HTMLElement>('.sidebar-host .host-switcher-trigger')!.click();
      let option: HTMLElement | undefined;
      while (!option) { await Promise.resolve(); option = [...document.querySelectorAll<HTMLElement>('[data-host-picker] [role=option]')].find((item) => item.textContent?.includes(name)); }
      option.click();
    };
    await choose('甲机');
    await choose('乙机');
  });
  await expect.poll(() => discoveries(page, 'beta')).toBe(1);
  await expect(picker(page)).toContainText('乙机');
  expect(await discoveries(page, 'alpha')).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem('cliora:remote-target'))).toBe('beta');
});
