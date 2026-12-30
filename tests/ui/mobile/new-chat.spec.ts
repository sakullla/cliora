import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, openPairedPwa, test } from './fixtures';
import type { createHarness } from './harness';

/** One transparent pixel. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const openOptions = (page: Page) => page.getByTestId('new-chat-more-options-btn').click();
const back = (page: Page) => page.getByTestId('new-chat-back-btn').click();
const toolRows = (page: Page) => page.locator('[data-testid^="new-chat-tool-"]');
const pickTool = async (page: Page, id: string) => {
  await page.getByTestId('new-chat-tool').click();
  await page.getByTestId(`new-chat-tool-${id}`).click();
};
const pickMode = async (page: Page, mode: 'acp' | 'terminal') => {
  await page.getByTestId('new-chat-mode').click();
  await page.getByTestId(`new-chat-mode-${mode}`).click();
};
const launches = (page: Page) => page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
  .filter((call: any) => call.method === 'launch_session').map((call: any) => call.params.request));

for (const runtime of ['native bridge', 'standalone PWA'] as const) {
  test.describe(runtime, () => {
    let hostId: string;
    let desktop: ReturnType<typeof createHarness>;
    test.beforeEach(async ({ page }) => {
      if (runtime === 'standalone PWA') {
        ({ hostId, desktop } = await openPairedPwa(page));
      } else {
        hostId = 'host-studio';
        await installBridge(page);
        await page.goto(baseUrl);
      }
    });

    const emit = async (page: Page, event: unknown) => {
      if (desktop) desktop.emitRemote(event);
      else await page.evaluate(({ hostId, event }) => (window as any).__MOBILE_TEST__.emitEvent({
        kind: 'remote_event', payload: { host_id: hostId, seq: 1, event },
      }), { hostId, event });
    };

    test('terminal launch filters tools, obeys desktop policy, replays and writes to the selected host', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      const yolo = page.getByTestId('new-chat-yolo');
      const notice = page.getByTestId('new-chat-yolo-notice');
      const policy = (allowed: boolean) => emit(page, {
        event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: allowed },
      });
      await openOptions(page);
      await expect(yolo).toBeDisabled();
      await policy(true);
      await yolo.click();
      await expect(yolo).toBeChecked();
      await back(page);
      await expect(notice).toContainText('YOLO 已开启');
      await pickMode(page, 'terminal');
      await expect(notice).toHaveCount(0);
      await page.getByTestId('new-chat-tool').click();
      await expect(toolRows(page)).toHaveText(['Terminal', 'Claude Code']);
      await page.getByTestId('new-chat-tool-claude').click();
      await openOptions(page);
      await expect(yolo).toBeDisabled();
      await back(page);
      await pickTool(page, 'terminal');
      await openOptions(page);
      await expect(yolo).not.toBeChecked();
      await yolo.click();
      await policy(false);
      await expect(yolo).toBeDisabled();
      await expect(yolo).not.toBeChecked();
      await policy(true);
      await expect(yolo).toBeEnabled();
      await expect(yolo).not.toBeChecked();
      await yolo.click();
      await back(page);
      await page.getByTestId('new-chat-submit-btn').click();
      const input = page.getByTestId('terminal-input');
      await expect(input).toBeEnabled();
      const rows = page.locator('.xterm-rows');
      await expect(rows).toContainText('ready>');
      await emit(page, { event: 'pty_output', data: {
        session_id: 'pty-hidden', offset: 5, data_base64: btoa('> live'),
      } });
      await expect(rows).toContainText('ready> live');
      await emit(page, { event: 'pty_output', data: {
        session_id: 'pty-hidden', offset: 50, data_base64: btoa('gap'),
      } });
      await expect(rows).not.toContainText('live');
      await expect(rows).toContainText('ready>');
      await expect(rows).not.toContainText('gap');
      await input.fill('你好');
      await page.getByTestId('terminal-send').click();
      await expect(input).toHaveValue('');
      await assertNoHorizontalOverflow(page, 'terminal');
      const calls = desktop ? desktop.getRpcLog() : await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog());
      expect(calls.filter((c: any) => c.method === 'launch_session')).toEqual([expect.objectContaining({
        hostId, params: { request: expect.objectContaining({ interaction: 'terminal', mode: 'yolo', tool_id: 'terminal' }) },
      })]);
      expect(calls.filter((c: any) => c.method === 'pty_write_input')).toEqual([{
        hostId, method: 'pty_write_input', params: { session_id: 'pty-hidden', data_base64: Buffer.from('你好\r').toString('base64') },
      }]);
      await page.getByTestId('terminal-back').click();
      await page.getByTestId('terminal-row-pty-hidden').click();
      await expect(input).toBeEnabled();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'readonly', allow_persistent_rules: false } });
      await expect(input).toHaveCount(0);
      await expect(page.getByTestId('terminal-key-ctrl_c')).toHaveCount(0);
      await emit(page, { event: 'pty_exit', data: { session_id: 'pty-hidden', exit_code: 0 } });
      await expect(page.getByTestId('terminal-screen')).toContainText('进程已退出');
    });

    test('ACP client approval can be enabled independently of terminal flags', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: true } });
      await openOptions(page);
      await page.getByTestId('new-chat-yolo').click();
      await back(page);
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(page.getByTestId('new-chat-sheet')).toBeHidden();
      const calls = desktop ? desktop.getRpcLog() : await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog());
      expect(calls.filter((c: any) => c.method === 'launch_session')).toEqual([expect.objectContaining({
        hostId, params: { request: expect.objectContaining({ interaction: 'acp', mode: 'yolo', tool_id: 'claude' }) },
      })]);
    });

    test('ACP failure allows an explicit terminal switch with the same prompt and tool', async ({ page }) => {
      if (desktop) desktop.failAcp = true;
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.failAcp = true; });
      await page.getByTestId('home-new-chat-fab').click();
      await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(page.getByTestId('new-chat-problem')).toContainText('Bridge unavailable');
      await page.getByRole('button', { name: '改用终端' }).click();
      await expect(page.getByTestId('new-chat-tool')).toHaveText('Claude Code');
      await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
      await expect(page.getByTestId('new-chat-submit-btn')).toHaveText('启动终端');
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(page.getByTestId('terminal-input')).toBeEnabled();
    });

    test('new chat refreshes the enabled tools and never retains a disabled selection', async ({ page }) => {
      const open = page.getByTestId('home-new-chat-fab');
      const tool = page.getByTestId('new-chat-tool');
      await open.click();
      await tool.click();
      await expect(toolRows(page)).toHaveText(['Claude Code', 'Test Agent']);
      await page.getByTestId('new-chat-tool-custom-test').click();
      await expect(tool).toHaveText('Test Agent');
      // With text the choice is part of the draft; it still may not bring back a tool that is gone.
      await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
      await back(page);
      await open.click();
      await expect(tool).toHaveText('Test Agent');
      await back(page);
      if (desktop) desktop.launchTools.pop();
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.launchTools.pop(); });
      await open.click();
      await expect(tool).toHaveText('Claude Code');
      await tool.click();
      await expect(toolRows(page)).toHaveCount(1);
      await page.goBack();
      await back(page);
      if (desktop) desktop.launchTools = [];
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.launchTools = []; });
      await open.click();
      await expect(page.getByTestId('new-chat-sheet')).toContainText('暂无可用工具');
      await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
      await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
    });

    test('new chat browses folders on the selected desktop and launches in the confirmed directory', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      const sheet = page.getByTestId('new-chat-sheet');
      const project = page.getByTestId('new-chat-project');
      const path = page.getByTestId('new-chat-custom-path');
      const folder = page.getByTestId('new-chat-folder-path');
      await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
      await project.click();
      await page.getByTestId('new-chat-path-btn').click();
      await path.clear();
      await expect(page.getByTestId('new-chat-path-use')).toBeDisabled();
      await path.fill('/denied');
      await page.getByTestId('new-chat-path-use').click();
      await expect(project).toContainText('/denied');
      await project.click();
      await page.getByTestId('new-chat-browse-btn').click();
      await expect(sheet.getByRole('alert')).toContainText('Access denied');
      await expect(page.getByTestId('new-chat-folder-use')).toBeDisabled();
      await sheet.getByRole('button', { name: '主目录', exact: true }).click();
      await sheet.getByRole('button', { name: 'Other', exact: true }).click();
      await expect(folder).toHaveText('/srv/project/Other');
      await expect(sheet.getByText('没有子文件夹')).toBeVisible();
      await page.getByTestId('new-chat-folder-up').click();
      await expect(sheet.getByRole('button', { name: 'Other', exact: true })).toBeVisible();
      await page.getByTestId('new-chat-drive').click();
      await page.getByTestId('new-chat-drive-D:\\').click();
      await sheet.getByRole('button', { name: 'My Projects', exact: true }).click();
      await expect(folder).toHaveText('D:\\My Projects');
      await assertNoHorizontalOverflow(page, 'directory picker');
      await page.getByTestId('new-chat-folder-use').click();
      await expect(project).toContainText('D:\\My Projects');
      await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(sheet).toBeHidden();
      const calls = desktop ? desktop.getRpcLog() : await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog());
      expect(calls.filter((c: any) => c.method === 'launch_session')).toEqual([expect.objectContaining({
        hostId,
        params: { request: expect.objectContaining({
          tool_id: 'claude', directory: 'D:\\My Projects', project_id: null, initial_prompt: 'Keep my draft',
        }) },
      })]);
    });
  });
}

test('R5: NewChat worktree & SSH target, prompt templates preserving secret placeholders, queue edit/reorder, and voice dictation', async ({
  page,
}) => {
  await installBridge(page, {
    pendingMode: 'none',
    sessionState: 'running',
    includeRemoteAndWorktree: true,
    initialQueue: [
      { id: 'q-1', text: 'First queued step' },
      { id: 'q-2', text: 'Second queued step' },
    ],
  });
  await page.addInitScript(() => {
    class MockSpeechRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult: ((e: any) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        setTimeout(() => {
          this.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: true, 0: { transcript: 'dictated from mic' }, length: 1 }],
          });
        }, 20);
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }
    (window as any).SpeechRecognition = MockSpeechRecognition;
    (window as any).webkitSpeechRecognition = MockSpeechRecognition;
  });
  await page.goto(baseUrl);

  // 1. New session: worktree preview, a prompt with {{cliora-secret:...}}, dictation and an SSH target
  await page.getByTestId('home-new-chat-fab').click();
  await openOptions(page);
  await expect(page.getByTestId('new-chat-advanced-panel')).toBeVisible();
  await page.getByTestId('new-chat-worktree').click();
  await page.getByTestId('new-chat-worktree-create').click();
  await expect(page.getByTestId('new-chat-worktree-preview')).toContainText('feat/mobile-wt-1');
  await back(page);
  await expect(page.getByTestId('new-chat-changed')).toHaveText('新建工作树');

  // The placeholder arrives as it is, and dictation adds to the draft without sending it.
  await page.getByTestId('new-chat-prompt-picker-btn').click();
  await page.getByTestId('new-chat-prompt-tpl-tpl-sec').click();
  const message = page.getByTestId('new-chat-prompt-input');
  await expect(message).toHaveValue('Run deploy with token {{cliora-secret:uuid-prod-1}} safely.');
  await page.getByTestId('new-chat-voice-btn').click();
  await expect(message).toHaveValue(/safely\. dictated from mic$/);
  await expect(page.getByTestId('new-chat-voice-status')).toBeVisible();
  await page.getByTestId('new-chat-voice-btn').click();
  await expect(page.getByTestId('new-chat-voice-status')).toHaveCount(0);

  // The SSH target drops the worktree and is named on the page.
  await openOptions(page);
  await page.getByTestId('new-chat-target').click();
  await page.getByTestId('new-chat-target-ssh-prod-box').click();
  await back(page);
  await expect(page.getByTestId('new-chat-changed')).toHaveText('Prod Build SSH');
  await expect(page.getByTestId('new-chat-project')).toContainText('Remote API');
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeHidden();
  const launchCall = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().find((c: any) => c.method === 'launch_session'),
  );
  expect(launchCall.params.request).toMatchObject({ target_id: 'ssh-prod-box', worktree_mode: null, mode: 'normal' });

  // 2. ChatComposer voice dictation -> populates draft only, NEVER auto-sends
  await page.getByTestId('composer-add-btn').click();
  await page.getByTestId('composer-add-voice-btn').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue(/dictated from mic/);
  await page.getByTestId('voice-stop-btn').click();
  const autoSends = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'acp_send_prompt'),
  );
  expect(autoSends).toHaveLength(0);

  // 3. Queue drawer: inline edit + reorder
  await page.getByTestId('composer-queue-strip').click();
  await page.getByTestId('queue-open-q-1').click();
  await page.getByTestId('queue-edit-q-1').click();
  await page.getByTestId('queue-edit-input-q-1').fill('Updated first step');
  await page.getByTestId('queue-save-q-1').click();
  await page.getByTestId('queue-down-q-1').click();

  const queueMethods = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__
      .getRpcLog()
      .filter((c: any) => c.method === 'acp_queue_update' || c.method === 'acp_queue_reorder')
      .map((c: any) => c.method),
  );
  expect(queueMethods).toEqual(['acp_queue_update', 'acp_queue_reorder']);
});

const project = (id: string, path: string, lastOpened: number, extra = {}) => ({
  id, path, lastOpened, name: path.split('/').pop(), available: true, preferredTool: null, worktrees: [], ...extra,
});
const tool = (id: string, extra = {}) => ({ id, name: id, installed: true, acpSupported: true, yoloSupported: true, ...extra });
const catalog = (extra: Record<string, unknown> = {}) => ({ launch_catalog: { kind: 'launch_catalog', payload: {
  generated_at: 1, workspaces: [], presets: [], remote_targets: [], home_directory: '/home/dev',
  projects: [project('older', '/srv/older', 10), project('newer', '/srv/newer', 20)],
  adapters: [tool('alpha'), tool('beta')],
  ...extra,
} } });

test('new session, text, start: the second time the last project and tool are there, YOLO is not', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', allowPersistentRules: true, rpcResults: catalog() });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-prompt-input')).toBeFocused();
  await expect(page.getByTestId('new-chat-project')).toContainText('newer');
  await page.getByTestId('new-chat-project').click();
  await page.getByTestId('new-chat-project-older').click();
  await pickTool(page, 'beta');
  await openOptions(page);
  await page.getByTestId('new-chat-yolo').click();
  await back(page);
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();

  await page.reload();
  await page.getByTestId('home-new-chat-fab').click();
  await page.keyboard.type('Second task');
  await expect(page.getByTestId('new-chat-yolo-notice')).toHaveCount(0);
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  expect(await launches(page)).toEqual([expect.objectContaining({
    project_id: 'older', tool_id: 'beta', mode: 'normal', interaction: 'acp', initial_prompt: 'Second task',
  })]);
});

test('a last tool that was uninstalled gives way to one that is there', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', rpcResults: catalog({
    adapters: [tool('alpha'), tool('beta', { installed: false })],
  }) });
  await page.addInitScript(() => localStorage.setItem('cliora.mobile.launcher.mru.host-studio', JSON.stringify({
    targetId: 'local', locationKind: 'project', projectId: 'older', toolId: 'beta', interaction: 'acp', updatedAt: 1,
  })));
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-project')).toContainText('older');
  await expect(page.getByTestId('new-chat-tool')).toHaveText('alpha');
});

test('a hundred projects: last used first, only the visible ones drawn, found by path, twins told apart', async ({ page }) => {
  const projects = Array.from({ length: 100 }, (_, i) => project(`p${i}`, `/srv/project/app-${i}`, i));
  projects.push(project('twin-a', '/srv/customers/north/site', 1000), project('twin-b', '/srv/customers/south/site', 999));
  await installBridge(page, { pendingMode: 'none', rpcResults: catalog({ projects }) });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-project').click();
  const rows = page.getByTestId('new-chat-places').locator('[data-index] > button');
  await expect(rows.first()).toContainText('/srv/customers/north/site');
  await expect(rows.nth(1)).toContainText('/srv/customers/south/site');
  await expect(rows.nth(2)).toContainText('app-99');
  expect(await rows.count()).toBeLessThan(40);

  await page.getByTestId('new-chat-places').evaluate((el) => { el.parentElement!.scrollTop = 1e6; });
  await expect(page.getByTestId('new-chat-project-p0')).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId('new-chat-browse-btn')).toBeInViewport({ ratio: 1 });

  await page.getByTestId('new-chat-project-search').fill('site south');
  await expect(rows).toHaveCount(1);
  await expect(rows).toBeInViewport({ ratio: 1 });
  await expect(rows.locator('mark').filter({ hasText: 'south' })).toHaveCount(1);
  await page.getByTestId('new-chat-project-search-clear').click();
  await expect(rows.first()).toContainText('/srv/customers/north/site');
  const query = page.getByTestId('new-chat-project-search');
  await query.dispatchEvent('compositionstart');
  await query.fill('site south');
  await query.press('Enter');
  await expect(query).toBeVisible();
  await query.dispatchEvent('compositionend');
  await query.press('Enter');
  await expect(page.getByTestId('new-chat-project')).toContainText('/srv/customers/south/site');
});

test('keyboard room, editing a selection with a template, tool lookup and changing the launch directory', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const adapters = Array.from({ length: 12 }, (_, i) => tool(`cli-${i}`, { name: `Agent ${i}`, acpYoloSupported: true }));
  await installBridge(page, { pendingMode: 'none', mockVisualViewport: true, allowPersistentRules: true, rpcResults: catalog({ adapters }) });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  const input = page.getByTestId('new-chat-prompt-input');
  await expect(page.getByTestId('new-chat-tool')).toBeVisible();
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(320));
  await expect.poll(async () => (await page.getByTestId('new-chat-submit-btn').boundingBox())!.y).toBeLessThan(280);
  await expect(page.getByTestId('new-chat-resume-quick')).toBeInViewport({ ratio: 1 });
  await expect(input).toBeInViewport({ ratio: 1 });
  const compactHeight = (await input.boundingBox())!.height;
  await page.getByTestId('new-chat-expand').click();
  await expect.poll(async () => (await input.boundingBox())!.height).toBeGreaterThan(compactHeight + 32);
  await input.fill('Before replace after');
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(7, 14));
  await page.getByTestId('new-chat-prompt-picker-btn').click();
  await page.getByTestId('new-chat-prompt-tpl-tpl-sec').click();
  await expect(input).toHaveValue(/^Before Run deploy .* safely\. after$/);
  await expect(input).toBeFocused();
  await back(page);
  await expect(page.getByTestId('new-chat-tool')).toBeVisible();
  await page.evaluate(() => (window as any).__SET_VISUAL_VIEWPORT__(640));
  await page.getByTestId('new-chat-tool').click();
  const search = page.getByTestId('new-chat-tool-search');
  await search.fill('cli-11');
  await expect(page.getByTestId('new-chat-tool-cli-11').locator('mark')).toHaveText('cli-11');
  await search.press('Enter');
  await expect(page.getByTestId('new-chat-tool')).toContainText('Agent 11');
  await openOptions(page);
  await page.getByTestId('new-chat-yolo').click();
  await back(page);
  await expect(page.getByTestId('new-chat-yolo-notice')).toBeVisible();
  await page.getByTestId('new-chat-project').click();
  await page.getByTestId('new-chat-project-older').click();
  await expect(page.getByTestId('new-chat-yolo-notice')).toHaveCount(0);
  await expect(input).toHaveValue(/^Before Run deploy .* safely\. after$/);
  expect(await launches(page)).toHaveLength(0);
});

test('folder search uses the current listing, retries an error and accepts a single quoted Windows path', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', rpcResults: catalog() });
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    let failOnce = true;
    bridge.invoke = async (cmd: string, args: any) => {
      const result = await invoke(cmd, args);
      if (cmd === 'mobile_send_rpc' && args.request.method === 'list_directories') {
        if (failOnce) {
          failOnce = false;
          throw { code: 'invalid_request', message: 'Directory unavailable' };
        }
        const parent = result.payload.parent;
        if (parent === '/home/dev') result.payload.items = Array.from({ length: 10 }, (_, i) => parent + '/app-' + i);
      }
      return result;
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  const project = page.getByTestId('new-chat-project');
  await project.click();
  await page.getByTestId('new-chat-browse-btn').click();
  await page.getByTestId('new-chat-folder-retry').click();
  const query = page.getByTestId('new-chat-folder-search');
  await query.fill('app-6');
  await expect(page.getByTestId('new-chat-folders').locator('mark')).toHaveText('app-6');
  await query.press('Enter');
  await expect(page.getByTestId('new-chat-folder-path')).toHaveText('/home/dev/app-6');
  await page.getByTestId('new-chat-folder-up').click();
  await expect(query).toHaveValue('');
  await back(page);
  await page.getByTestId('new-chat-path-btn').click();
  const field = page.getByTestId('new-chat-custom-path');
  const use = page.getByTestId('new-chat-path-use');
  const paste = (value: string) => field.evaluate((el: HTMLInputElement, value) => {
    el.select();
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, value);
  await paste('one\ntwo');
  await expect(use).toBeDisabled();
  await paste('"D:\\Project Files"');
  await expect(field).toHaveValue('D:\\Project Files');
  await use.click();
  await expect(project).toContainText('D:\\Project Files');
});

test('resume from the compose page keeps the draft, reads beyond fifty items and goes back one level', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = async (cmd: string, args: any) => {
      const result = await invoke(cmd, args);
      if (cmd === 'mobile_send_rpc' && args.request.method === 'overview_history_list') {
        const { offset, limit } = args.request.params;
        const first = result.payload.items[0];
        result.payload.items = Array.from({ length: 58 }, (_, i) => ({
          ...first, id: 'hist-' + i, nativeId: 'past-' + i, title: 'Previous session ' + i,
        })).slice(offset, offset + limit);
      }
      return result;
    };
  });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  const input = page.getByTestId('new-chat-prompt-input');
  await input.fill('Continue the review');
  const resume = page.getByTestId('new-chat-resume-quick');
  await resume.click();
  await back(page);
  await expect(input).toHaveValue('Continue the review');
  await resume.click();
  await page.getByTestId('new-chat-resume-more').click();
  await page.getByTestId('new-chat-resume-item-hist-57').click();
  await expect(page.getByTestId('new-chat-resume-banner')).toContainText('Previous session 57');
  await expect(input).toHaveValue('Continue the review');
  expect(await launches(page)).toHaveLength(0);
});

test('each desktop keeps its own draft, also after a reload', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  const text = page.getByTestId('new-chat-prompt-input');
  const change = async (host: string) => {
    await page.getByTestId('host-switcher-pill').click();
    await page.getByTestId(`host-switch-${host}`).click();
  };
  await page.getByTestId('home-new-chat-fab').click();
  await text.fill('For the studio');
  await page.getByTestId('new-chat-image-input').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PIXEL });
  await expect(page.getByTestId('new-chat-attachment-list').locator('img')).toHaveCount(1);
  await change('host-macmini');
  await expect(text).toHaveValue('');
  await expect(page.getByTestId('new-chat-attachment-list')).toHaveCount(0);
  await text.fill('For the mini');
  await change('host-studio');
  await expect(text).toHaveValue('For the studio');
  await expect(page.getByTestId('new-chat-attachment-list').locator('img')).toHaveCount(1);
  await page.reload();
  await page.getByTestId('home-new-chat-fab').click();
  await expect(text).toHaveValue('For the studio');
});

test('images are sent with a chat and never dropped in silence for a terminal', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-image-input').setInputFiles([
    { name: 'a.png', mimeType: 'image/png', buffer: PIXEL }, { name: 'b.png', mimeType: 'image/png', buffer: PIXEL },
  ]);
  const thumbs = page.getByTestId('new-chat-attachment-list').locator('img');
  await expect(thumbs).toHaveCount(2);
  await page.getByTestId('new-chat-attachment-remove-0').click();
  await expect(thumbs).toHaveCount(1);
  await pickMode(page, 'terminal');
  await expect(page.getByTestId('new-chat-blocker')).toContainText('终端不支持图片');
  await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
  await expect(thumbs).toHaveCount(1);
  await pickMode(page, 'acp');
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  const [request] = await launches(page);
  expect(request.initial_prompt).toBeNull();
  expect(request.initial_attachments).toEqual([expect.objectContaining({ type: 'image' })]);
});

test('an older desktop: starting without the options needs a second tap, and a change withdraws the offer', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', includeRemoteAndWorktree: true, rpcErrors: {
    launch_session: { code: 'invalid_request', message: 'Invalid wire request payload: unknown field' },
  } });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await openOptions(page);
  await page.getByTestId('new-chat-worktree').click();
  await page.getByTestId('new-chat-worktree-create').click();
  await expect(page.getByTestId('new-chat-worktree-preview')).toContainText('feat/mobile-wt-1');
  await back(page);
  const text = page.getByTestId('new-chat-prompt-input');
  await text.fill('Keep my draft');
  const submit = page.getByTestId('new-chat-submit-btn');
  const compat = page.getByTestId('new-chat-basic-compat-btn');
  await submit.click();
  await expect(compat).toBeVisible();
  expect(await launches(page)).toHaveLength(1);
  await text.fill('Another draft');
  await expect(compat).toHaveCount(0);
  await submit.click();
  await compat.click();
  await expect(page.getByTestId('new-chat-problem')).toBeVisible();
  await expect(compat).toHaveCount(0);
  const requests = await launches(page);
  expect(requests).toHaveLength(3);
  expect(requests[1].worktree_mode).toBe('create');
  expect(requests[2]).toMatchObject({ initial_prompt: 'Another draft', mode: 'normal' });
  expect(requests[2].worktree_mode).toBeUndefined();
  await expect(text).toHaveValue('Another draft');
});

test('no answer to a start says that it may have worked and offers no second start', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', rpcErrors: {
    launch_session: { code: 'rpc_timeout', message: 'Desktop RPC request timed out', retryable: true },
  } });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('new-chat-problem')).toContainText('会话可能已经启动');
  await expect(page.getByTestId('new-chat-problem').getByRole('button')).toHaveText(['查看会话', '已查看']);
  await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
  expect(await launches(page)).toHaveLength(1);
});

test('a past session is continued with a message, in its own place and without YOLO', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', includeRemoteAndWorktree: true, allowPersistentRules: true });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await openOptions(page);
  await page.getByTestId('new-chat-yolo').click();
  await page.getByTestId('new-chat-resume-open').click();
  await page.getByTestId('new-chat-resume-item-hist-1').click();
  await expect(page.getByTestId('new-chat-resume-banner')).toContainText('Authz Migration Session');
  await expect(page.getByTestId('new-chat-yolo-notice')).toHaveCount(0);
  await expect(page.getByTestId('new-chat-project')).toHaveCount(0);
  await openOptions(page);
  await expect(page.getByTestId('new-chat-worktree')).toHaveCount(0);
  await back(page);
  await page.getByTestId('new-chat-prompt-input').fill('Go on');
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  expect(await launches(page)).toEqual([expect.objectContaining({
    resume_native_id: 'nat-hist-1', tool_id: 'claude', mode: 'normal', initial_prompt: 'Go on', directory: '/srv/project/cliora',
  })]);
});

test('a read-only phone keeps the text and cannot start', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
  await expect(page.getByTestId('new-chat-submit-btn')).toBeEnabled();
  await page.evaluate(() => (window as any).__MOBILE_TEST__.emitEvent({ kind: 'remote_event', payload: {
    host_id: 'host-studio', seq: 1,
    event: { event: 'device_policy_changed', data: { permission: 'readonly', allow_persistent_rules: false } },
  } }));
  await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
  await expect(page.getByTestId('new-chat-blocker')).toContainText('只能查看');
  await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
});

test('the search stays on top of a scrolled project list', async ({ page }) => {
  const projects = Array.from({ length: 60 }, (_, i) => project(`p${i}`, `/srv/project/app-${i}`, i));
  await installBridge(page, { pendingMode: 'none', rpcResults: catalog({ projects }) });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-project').click();
  const search = page.getByTestId('new-chat-project-search');
  await expect(search).toBeVisible();
  await page.getByTestId('new-chat-places').evaluate((el) => { el.parentElement!.scrollTop = 900; });
  await expect(page.getByTestId('new-chat-project-p59')).toHaveCount(0);
  await expect(search).toBeInViewport({ ratio: 1 });
  expect((await search.boundingBox())!.y).toBeLessThan(80);
});

/**
 * Lets a test hold back or replace the answers of single methods. `sent` also counts requests without an answer,
 * `release` answers everything that is held.
 */
async function controlRpc(page: Page) {
  await page.addInitScript(() => {
    const bridge = (window as any).__CLIORA_MOBILE_BRIDGE__;
    const answer = bridge.invoke;
    const control: any = { hold: {}, errors: {}, sent: [], held: [] };
    (window as any).__RPC_CONTROL__ = control;
    bridge.invoke = async (cmd: string, args: any) => {
      const method = cmd === 'mobile_send_rpc' ? args.request.method : '';
      if (method) control.sent.push({ method, hostId: args.hostId });
      if (control.hold[method]) await new Promise<void>((resolve) => control.held.push(resolve));
      if (control.errors[method]) throw control.errors[method];
      return answer(cmd, args);
    };
  });
  const set = (field: 'hold' | 'errors', method: string, value: unknown) =>
    page.evaluate(([f, m, v]) => { (window as any).__RPC_CONTROL__[f as string][m as string] = v; }, [field, method, value]);
  return {
    hold: (method: string, on = true) => set('hold', method, on),
    fail: (method: string, error: { code: string; message: string; retryable?: boolean } | null) => set('errors', method, error),
    release: () => page.evaluate(() => {
      for (const go of (window as any).__RPC_CONTROL__.held.splice(0)) go();
    }),
    sent: (method: string) => page.evaluate((m) =>
      (window as any).__RPC_CONTROL__.sent.filter((call: any) => call.method === m).length, method),
  };
}

/** Files are read only once `__READ_FILES__` is called, like a large photo on a slow phone. */
const holdFiles = (page: Page) => page.addInitScript(() => {
  const read = FileReader.prototype.readAsDataURL;
  const held: Array<() => void> = [];
  FileReader.prototype.readAsDataURL = function (blob: Blob) { held.push(() => read.call(this, blob)); };
  (window as any).__READ_FILES__ = () => {
    const count = held.length;
    for (const go of held.splice(0)) go();
    return count;
  };
});
const readFiles = (page: Page) => page.evaluate(() => (window as any).__READ_FILES__());
const attach = (page: Page) => page.getByTestId('new-chat-image-input')
  .setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PIXEL });
const switchHost = async (page: Page, host: string) => {
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId(`host-switch-${host}`).click();
};

test('pasting into a new chat adds the image and a preview never removes or sends it', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  const input = page.getByTestId('new-chat-prompt-input');
  await input.fill('Keep this draft');
  await input.evaluate((node, bytes) => {
    const files = new DataTransfer();
    files.items.add(new File([new Uint8Array(bytes)], 'pasted.png', { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { cancelable: true, bubbles: true, clipboardData: files }));
  }, [...PIXEL]);
  await page.getByTestId('new-chat-attachment-preview-0').click();
  await expect(page.getByTestId('media-lightbox')).toContainText('pasted.png');
  await page.goBack();
  await expect(page.getByTestId('media-lightbox')).toHaveCount(0);
  await expect(input).toHaveValue('Keep this draft');
  await expect(page.getByTestId('new-chat-attachment-list')).toContainText('pasted.png');
  await page.getByTestId('new-chat-attachment-remove-0').click();
  await expect(page.getByTestId('new-chat-attachment-list')).toHaveCount(0);
  expect(await launches(page)).toHaveLength(0);
});

test('an image that is still processed holds the start back and is then sent', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  await holdFiles(page);
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  const submit = page.getByTestId('new-chat-submit-btn');
  const busy = page.getByTestId('new-chat-images-processing');
  const thumbs = page.getByTestId('new-chat-attachment-list').locator('img');
  await expect(submit).toBeEnabled();
  await attach(page);
  await expect(busy).toContainText('正在处理图片');
  await expect(submit).toBeDisabled();
  await page.getByTestId('new-chat-prompt-input').press('Control+Enter');
  await expect.poll(() => readFiles(page)).toBe(1);
  await expect(thumbs).toHaveCount(1);
  await expect(busy).toHaveCount(0);
  await submit.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  const requests = await launches(page);
  expect(requests).toHaveLength(1);
  expect(requests[0].initial_attachments).toHaveLength(1);
});

test('an image that was cancelled, or not ready when the desktop was switched, is in no draft', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none' });
  await holdFiles(page);
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  const submit = page.getByTestId('new-chat-submit-btn');
  const busy = page.getByTestId('new-chat-images-processing');
  const list = page.getByTestId('new-chat-attachment-list');
  // Long enough for a read that was let go to arrive: nothing may happen here.
  const settle = () => page.waitForTimeout(200);

  await expect(submit).toBeEnabled();
  await attach(page);
  await busy.getByRole('button', { name: '取消' }).click();
  await expect(submit).toBeEnabled();
  expect(await readFiles(page)).toBe(1);
  await settle();
  await expect(list).toHaveCount(0);

  const text = page.getByTestId('new-chat-prompt-input');
  await text.fill('For the studio');
  await attach(page);
  await expect(busy).toBeVisible();
  await switchHost(page, 'host-macmini');
  await expect(text).toHaveValue('');
  await expect(busy).toHaveCount(0);
  expect(await readFiles(page)).toBe(1);
  await settle();
  await expect(list).toHaveCount(0);
  await switchHost(page, 'host-studio');
  await expect(submit).toBeEnabled();
  await expect(busy).toHaveCount(0);
  await expect(list).toHaveCount(0);
});

test('a line lost after sending: look first, no terminal instead, and the start waits for an answer', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  const rpc = await controlRpc(page);
  await page.goto(baseUrl);
  // What the native client reports for a request without an answer.
  await rpc.fail('launch_session', { code: 'internal_error', message: 'heartbeat timeout', retryable: true });
  await page.getByTestId('home-new-chat-fab').click();
  const text = page.getByTestId('new-chat-prompt-input');
  const submit = page.getByTestId('new-chat-submit-btn');
  const problem = page.getByTestId('new-chat-problem');
  await text.fill('Keep my draft');
  await submit.click();
  await expect(problem).toContainText('会话可能已经启动');
  await expect(problem).not.toContainText('heartbeat');
  await expect(page.getByRole('button', { name: '改用终端' })).toHaveCount(0);
  await expect(submit).toBeDisabled();
  // Neither another choice nor leaving the page answers the question.
  await pickMode(page, 'terminal');
  await expect(problem).toBeVisible();
  await problem.getByRole('button', { name: '查看会话' }).click();
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await page.getByTestId('home-new-chat-fab').click();
  await expect(problem).toContainText('会话可能已经启动');
  await expect(text).toHaveValue('Keep my draft');
  await expect(submit).toBeDisabled();
  await problem.getByRole('button', { name: '已查看' }).click();
  await expect(problem).toHaveCount(0);
  await expect(submit).toBeEnabled();
  expect(await rpc.sent('launch_session')).toBe(1);

  // An answer of the desktop with the same code is a plain failure.
  await pickMode(page, 'acp');
  await rpc.fail('launch_session', { code: 'internal_error', message: 'spawn failed', retryable: false });
  await submit.click();
  await expect(problem).toContainText('spawn failed');
  await expect(problem.getByRole('button', { name: '改用终端' })).toBeVisible();
  await expect(submit).toBeEnabled();
});

test('a start goes on while another desktop is open: it is not sent twice and uses up its draft', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none' });
  const rpc = await controlRpc(page);
  await page.goto(baseUrl);
  await rpc.hold('launch_session');
  await page.getByTestId('home-new-chat-fab').click();
  const text = page.getByTestId('new-chat-prompt-input');
  const submit = page.getByTestId('new-chat-submit-btn');
  await text.fill('Only once');
  await submit.click();
  await expect(submit).toHaveText('正在启动…');
  await switchHost(page, 'host-macmini');
  await expect(text).toHaveValue('');
  await expect(submit).toHaveText('开始对话');
  await switchHost(page, 'host-studio');
  await expect(text).toHaveValue('Only once');
  await expect(submit).toHaveText('正在启动…');
  await expect(submit).toBeDisabled();
  await text.press('Control+Enter');
  await rpc.release();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  expect(await rpc.sent('launch_session')).toBe(1);
  await page.getByTestId('home-new-chat-fab').click();
  await expect(submit).toBeEnabled();
  await expect(text).toHaveValue('');
});

test('a result that arrives while the page is closed or another desktop is open is still there', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none' });
  const rpc = await controlRpc(page);
  await page.goto(baseUrl);
  const open = page.getByTestId('home-new-chat-fab');
  const text = page.getByTestId('new-chat-prompt-input');
  const submit = page.getByTestId('new-chat-submit-btn');
  const problem = page.getByTestId('new-chat-problem');
  await rpc.hold('launch_session');
  await rpc.fail('launch_session', { code: 'invalid_request', message: 'Bridge unavailable' });
  await open.click();
  await text.fill('Keep my draft');
  await submit.click();
  await back(page);
  await expect(page.getByTestId('new-chat-sheet')).toHaveCount(0);
  await rpc.release();
  await open.click();
  await expect(problem).toContainText('Bridge unavailable');
  await expect(text).toHaveValue('Keep my draft');

  await rpc.fail('launch_session', { code: 'rpc_timeout', message: 'Desktop RPC request timed out' });
  await submit.click();
  await expect(submit).toHaveText('正在启动…');
  await switchHost(page, 'host-macmini');
  await expect(text).toHaveValue('');
  await expect(submit).toHaveText('开始对话');
  await rpc.release();
  await expect(problem).toHaveCount(0);
  await switchHost(page, 'host-studio');
  await expect(problem).toContainText('会话可能已经启动');
  await expect(submit).toBeDisabled();
  expect(await rpc.sent('launch_session')).toBe(2);
  // Only for as long as the app is open.
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('unknown');
  await page.reload();
  await open.click();
  await expect(submit).toBeEnabled();
  await expect(problem).toHaveCount(0);
});

test('the offer to start without the options survives leaving the page and sends what is shown', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  const rpc = await controlRpc(page);
  await page.goto(baseUrl);
  await rpc.fail('launch_session', { code: 'invalid_request', message: 'Invalid wire request payload: unknown field' });
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
  await attach(page);
  await expect(page.getByTestId('new-chat-attachment-list').locator('img')).toHaveCount(1);
  await page.getByTestId('new-chat-submit-btn').click();
  const compat = page.getByTestId('new-chat-basic-compat-btn');
  await expect(compat).toBeVisible();
  await back(page);
  await page.getByTestId('home-new-chat-fab').click();
  await expect(compat).toBeEnabled();
  await rpc.fail('launch_session', null);
  await compat.click();
  await expect(page.getByTestId('chat-screen')).toBeVisible();
  const [request] = await launches(page);
  expect(request).toMatchObject({ initial_prompt: 'Keep my draft', mode: 'normal' });
  expect(request.initial_attachments).toBeUndefined();
});

const repository = (available: boolean) => [{ id: 'w', name: 'Shop', repositories: [
  { id: 'r', name: 'api', locations: [{ path: '/srv/shop/api', available }] },
] }];
const rememberRepository = (page: Page) => page.addInitScript(() =>
  localStorage.setItem('cliora.mobile.launcher.mru.host-studio', JSON.stringify({
    targetId: 'local', locationKind: 'workspace', workspaceId: 'w', repositoryId: 'r', directory: '/srv/shop/api',
    toolId: 'alpha', interaction: 'acp', updatedAt: 1,
  })));

test('a last repository without its folder is named and not used', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', rpcResults: catalog({ workspaces: repository(false) }) });
  await rememberRepository(page);
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  const missing = page.getByTestId('new-chat-place-missing');
  await expect(missing).toContainText('/srv/shop/api');
  await expect(page.getByTestId('new-chat-project')).toContainText('/srv/newer');
  await page.getByTestId('new-chat-project').click();
  await page.getByTestId('new-chat-project-older').click();
  await expect(missing).toHaveCount(0);
  await expect(page.getByTestId('new-chat-project')).toContainText('/srv/older');
});

test('a last repository that is now listed as a project can be started at once', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', rpcResults: catalog({
    workspaces: repository(true), projects: [project('newer', '/srv/newer', 20), project('api', '/srv/shop/api', 1)],
  }) });
  await rememberRepository(page);
  await page.goto(baseUrl);
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-project')).toContainText('/srv/shop/api');
  await expect(page.getByTestId('new-chat-place-missing')).toHaveCount(0);
  await expect(page.getByTestId('new-chat-submit-btn')).toBeEnabled();
});

test('a worktree that could not be checked can be checked again; one that cannot be made stays refused', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  const rpc = await controlRpc(page);
  await page.goto(baseUrl);
  await rpc.fail('worktree_base_preview', { code: 'rpc_timeout', message: 'Desktop RPC request timed out', retryable: true });
  await page.getByTestId('home-new-chat-fab').click();
  await openOptions(page);
  await page.getByTestId('new-chat-worktree').click();
  await page.getByTestId('new-chat-worktree-create').click();
  const preview = page.getByTestId('new-chat-worktree-preview');
  await expect(preview).toContainText('暂时无法确认');
  await expect(page.getByTestId('new-chat-worktree-retry')).toBeVisible();
  await back(page);
  const notice = page.getByTestId('new-chat-worktree-check');
  const submit = page.getByTestId('new-chat-submit-btn');
  await expect(notice).toContainText('暂时无法确认');
  await expect(notice).not.toContainText('timed out');
  await expect(submit).toBeEnabled();
  await rpc.fail('worktree_base_preview', null);
  await notice.getByRole('button', { name: '重试' }).click();
  await expect(notice).toHaveCount(0);
  await openOptions(page);
  await expect(preview).toContainText('feat/mobile-wt-1');
  await back(page);

  // The line coming back asks again without a tap.
  await rpc.fail('worktree_base_preview', { code: 'reconnecting', message: 'connection closed', retryable: true });
  await openOptions(page);
  await expect(preview).toContainText('暂时无法确认');
  await back(page);
  await expect(notice).toBeVisible();
  const connection = (state: string) => page.evaluate(async (next) => {
    const status = await (window as any).__CLIORA_MOBILE_BRIDGE__.invoke('mobile_get_connection_status', { hostId: 'host-studio' });
    (window as any).__MOBILE_TEST__.emitEvent({ kind: 'connection_status_changed', payload: { ...status, state: next } });
  }, state);
  await connection('reconnecting');
  await expect(page.getByTestId('new-chat-blocker')).toContainText('电脑未连接');
  await rpc.fail('worktree_base_preview', null);
  await connection('connected');
  await expect(submit).toBeEnabled();
  await expect(notice).toHaveCount(0);

  await openOptions(page);
  await rpc.fail('worktree_base_preview', { code: 'invalid_request', message: 'Not a repository' });
  await page.getByTestId('new-chat-worktree-base').click();
  await page.getByTestId('new-chat-worktree-base-head').click();
  await expect(preview).toContainText('Not a repository');
  await expect(page.getByTestId('new-chat-worktree-retry')).toHaveCount(0);
  await back(page);
  await expect(page.getByTestId('new-chat-blocker')).toContainText('Not a repository');
  await expect(submit).toBeDisabled();
});

test('a start that succeeds after the page was left is offered, not opened', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none' });
  const rpc = await controlRpc(page);
  await page.goto(baseUrl);
  await rpc.hold('launch_session');
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('In the background');
  await page.getByTestId('new-chat-submit-btn').click();
  await back(page);
  await page.getByTestId('home-settings-btn').click();
  await page.getByTestId('settings-open-hosts').click();
  await rpc.release();
  const toast = page.getByTestId('mobile-toast');
  await expect(toast).toContainText('会话已启动');
  await expect(page.getByTestId('settings-host-host-studio')).toBeVisible();
  await expect(page.getByTestId('chat-screen')).toHaveCount(0);
  await page.getByTestId('mobile-toast-action').click();
  await expect(toast).toHaveCount(0);
  await expect(page.getByTestId('chat-screen')).toBeVisible();
});

test('"Show sessions" goes to the list, also from a page opened out of the settings or a chat', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await installBridge(page, { pendingMode: 'none' });
  const rpc = await controlRpc(page);
  await page.goto(baseUrl);
  await rpc.fail('launch_session', { code: 'rpc_timeout', message: 'Desktop RPC request timed out' });
  await page.getByTestId('conversation-row-acp-main').click();
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-prompt-input').fill('Maybe started');
  await page.getByTestId('new-chat-submit-btn').click();
  await page.getByTestId('new-chat-problem').getByRole('button', { name: '查看会话' }).click();
  await expect(page.getByTestId('wide-empty-canvas')).toBeVisible();
});

test('from all computers a session starts where the last one did, and what was written goes to another one', async ({ page }) => {
  await installBridge(page, { pendingMode: 'none', noTerminals: true, hostBSessions: 2, hostBPermission: 'control' });
  await page.goto(baseUrl);
  await expect(page.getByTestId('conversation-row-acp-main')).toBeVisible();
  await page.getByTestId('home-new-chat-fab').click();
  await expect(page.getByTestId('new-chat-submit-btn')).toBeEnabled();
  // With one computer in view the page offers no other.
  await expect(page.getByTestId('new-chat-computer')).toHaveCount(0);
  await page.goBack();
  await page.getByTestId('host-switcher-pill').click();
  await page.getByTestId('host-switch-all').click();
  await page.getByTestId('home-new-chat-fab').click();
  const computer = page.getByTestId('new-chat-computer');
  await expect(computer).toContainText('Studio-Linux');
  await page.getByTestId('new-chat-prompt-input').fill('Check the nightly build');
  await computer.click();
  await page.getByTestId('new-chat-computer-host-macmini').click();
  await expect(computer).toContainText('MacMini-Build');
  await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Check the nightly build');
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('new-chat-sheet')).toHaveCount(0);
  const launch = await page.evaluate(() => (window as any).__MOBILE_TEST__.getRpcLog()
    .filter((call: any) => call.method === 'launch_session').map((call: any) => call.hostId));
  expect(launch).toEqual(['host-macmini']);
  await page.reload();
  await page.evaluate(() => (window as any).__CLIORA_MOBILE_BRIDGE__.invoke('mobile_list_hosts'));
  await expect(page.getByTestId('host-switcher-pill')).toContainText('全部电脑');
  await page.getByTestId('home-new-chat-fab').click();
  await expect(computer).toContainText('MacMini-Build');
  await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('');
});
