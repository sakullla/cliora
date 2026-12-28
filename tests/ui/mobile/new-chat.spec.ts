import type { Page } from '@playwright/test';
import { assertNoHorizontalOverflow, baseUrl, expect, installBridge, openPairedPwa, test } from './fixtures';
import type { createHarness } from './harness';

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
      await expect(yolo).toBeDisabled();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: true } });
      await yolo.click();
      await page.getByTestId('new-chat-mode-terminal').click();
      await expect(page.locator('[data-testid^="new-chat-tool-"]')).toHaveText(['Terminal', 'Claude Code']);
      await expect(yolo).toBeDisabled();
      await page.getByTestId('new-chat-tool-terminal').click();
      await expect(yolo).toHaveAttribute('aria-pressed', 'false');
      await yolo.click();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: false } });
      await expect(yolo).toBeDisabled();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: true } });
      await expect(yolo).toHaveAttribute('aria-pressed', 'false');
      await yolo.click();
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
      await expect(input).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Ctrl+C' })).toBeDisabled();
      await emit(page, { event: 'pty_exit', data: { session_id: 'pty-hidden', exit_code: 0 } });
      await expect(page.getByTestId('terminal-screen')).toContainText('进程已退出');
    });

    test('ACP client approval can be enabled independently of terminal flags', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      await emit(page, { event: 'device_policy_changed', data: { permission: 'control', allow_persistent_rules: true } });
      await page.getByTestId('new-chat-yolo').click();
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
      await page.getByText('一键切为 PTY 终端').click();
      await expect(page.getByTestId('new-chat-tool-claude')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue('Keep my draft');
      await expect(page.getByTestId('new-chat-submit-btn')).toHaveText('启动终端');
      await page.getByTestId('new-chat-submit-btn').click();
      await expect(page.getByTestId('terminal-input')).toBeEnabled();
    });

    test('new chat refreshes the enabled tools and never retains a disabled selection', async ({ page }) => {
      const open = page.getByTestId('home-new-chat-fab');
      const sheet = page.getByTestId('new-chat-sheet');
      await open.click();
      await expect(sheet.locator('[data-testid^="new-chat-tool-"]')).toHaveText(['Claude Code', 'Test Agent']);
      await page.getByTestId('new-chat-tool-custom-test').click();
      await page.getByTestId('new-chat-back-btn').click();
      if (desktop) desktop.launchTools.pop();
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.launchTools.pop(); });
      await open.click();
      await expect(page.getByTestId('new-chat-tool-claude')).toHaveAttribute('aria-pressed', 'true');
      await expect(sheet.locator('[data-testid^="new-chat-tool-"]')).toHaveCount(1);
      await page.getByTestId('new-chat-back-btn').click();
      if (desktop) desktop.launchTools = [];
      else await page.evaluate(() => { (window as any).__MOBILE_TEST__.launchTools = []; });
      await open.click();
      await expect(sheet).toContainText('暂无可用工具');
      await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
    });

    test('new chat browses folders on the selected desktop and launches in the confirmed directory', async ({ page }) => {
      await page.getByTestId('home-new-chat-fab').click();
      const sheet = page.getByTestId('new-chat-sheet');
      const click = (name: string) => sheet.getByRole('button', { name, exact: true }).click();
      const path = page.getByTestId('new-chat-custom-path');
      await page.getByTestId('new-chat-prompt-input').fill('Keep my draft');
      await click('自定义目录路径');
      await path.fill('/denied');
      await click('选择文件夹');
      await expect(sheet.getByRole('alert')).toContainText('Access denied');
      await expect(sheet.getByText('选择此目录')).toBeDisabled();
      await click('取消');
      await expect(path).toHaveValue('/denied');
      await path.clear();
      await expect(path).toBeVisible();
      await expect(page.getByTestId('new-chat-submit-btn')).toBeDisabled();
      await click('选择项目');
      await click('选择文件夹');
      await click('Other');
      await expect(sheet.getByText('/srv/project/Other')).toBeVisible();
      await click('上一级');
      await expect(sheet.getByText('Other')).toBeVisible();
      await sheet.getByText('D:\\', { exact: true }).click();
      await click('My Projects');
      await expect(sheet.getByText('此目录下没有子文件夹')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'directory picker');
      await click('选择此目录');
      await expect(path).toHaveValue('D:\\My Projects');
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

  // 1. NewChatSheet: Worktree create preview + Prompt template with {{cliora-secret:...}} + SSH target
  await page.getByTestId('home-new-chat-fab').click();
  await page.getByTestId('new-chat-more-options-btn').click();
  await expect(page.getByTestId('new-chat-advanced-panel')).toBeVisible();
  await page.getByTestId('new-chat-worktree-create').click();
  await expect(page.getByTestId('new-chat-worktree-preview')).toContainText('feat/mobile-wt-1');

  // Insert prompt template preserving {{cliora-secret:uuid-prod-1}} verbatim
  await page.getByTestId('new-chat-prompt-picker-btn').click();
  await page.getByTestId('new-chat-prompt-tpl-tpl-sec').click();
  await expect(page.getByTestId('new-chat-prompt-input')).toHaveValue(/\{\{cliora-secret:uuid-prod-1\}\}/);

  // Switch to SSH remote target and verify launch request carries target_id
  await page.getByTestId('new-chat-target-ssh-prod-box').click();
  await page.getByTestId('new-chat-submit-btn').click();
  await expect(page.getByTestId('new-chat-sheet')).toBeHidden();
  const launchCall = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().find((c: any) => c.method === 'launch_session'),
  );
  expect(launchCall.params.request.target_id).toBe('ssh-prod-box');

  // 2. ChatComposer voice dictation -> populates draft only, NEVER auto-sends
  await page.getByTestId('composer-voice-btn').click();
  await expect(page.getByTestId('chat-composer-input')).toHaveValue(/dictated from mic/);
  await page.getByTestId('voice-stop-btn').click();
  const autoSends = await page.evaluate(() =>
    (window as any).__MOBILE_TEST__.getRpcLog().filter((c: any) => c.method === 'acp_send_prompt'),
  );
  expect(autoSends).toHaveLength(0);

  // 3. Queue drawer: inline edit + reorder
  await page.getByTestId('composer-queue-strip').click();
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
